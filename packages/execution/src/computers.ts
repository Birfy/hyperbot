import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isTerminal, type Artifact, type BotComputer, type ComputerInput, type ComputerLease, type Run } from "@hyperbot/contracts";
import { platformServices, type ComputerBackend, type DesktopBrowserCommand, type ToolContext, type ToolScope } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { pluginService, type HyperbotPlugin, type PluginContext } from "@hyperbot/runtime";
import type { Principal } from "@hyperbot/persistence/access";
import type { ComputerHandbackAction, RuntimeStore } from "@hyperbot/persistence";
import { desktopRevision, DesktopCapacityReached, DesktopExportError, DesktopTransportUnavailable } from "@hyperbot/computer-protocol";

type Identity = { id: string; botId: string };
type ViewState = "sleeping" | "starting" | "stopping" | "ready" | "fault";
type HumanPrincipal = Pick<Principal, "userId" | "appId" | "credentialId" | "requestOrigin">;
export type ComputerService = Omit<ComputerManager, "start" | "close">;
export const computerServices = Object.freeze({ manager: pluginService<ComputerService | null>("computer-manager") });

export function computerBackendRevision(host: Pick<PluginContext, "get" | "provider">, external: ReadonlySet<string>): string | undefined {
  const binding = host.get(platformServices.computerBackend);
  const owner = host.provider(platformServices.computerBackend);
  return owner && external.has(owner.id) ? JSON.stringify([owner.id, owner.version, binding?.revision ?? null]) : binding?.revision;
}

export function computerManagerPlugin({ maxActive, idleMs, external }: { maxActive?: number; idleMs?: number; external: ReadonlySet<string> }): HyperbotPlugin {
  const { manager } = computerServices;
  const { store } = persistenceServices;
  const { computerBackend } = platformServices;
  return { id: manager.id, version: "1", provides: [manager], requires: [store], optional: [computerBackend], async activate(host) {
    const binding = host.get(computerBackend);
    if (!binding) return host.provide(manager, null);
    const computers = new ComputerManager(host.require(store), binding.backend, maxActive, idleMs, Date.now,
      computerBackendRevision(host, external));
    host.onDispose(() => computers.close());
    await computers.start();
    host.provide(manager, computers);
  } };
}

type HumanLease = HumanPrincipal & {
  digest: Buffer; runId: string | null; runAttempt?: number; actionId: string | null; expiresAt: number;
  botOperatorRevision?: number; runOperatorRevision?: number;
};
type Desktop = Identity & {
  state: ViewState; touched: number; uses: number; gate: Mutex; human?: HumanLease; agentRunId?: string;
  humanClipboard?: boolean;
};

export class ComputerError extends Error {
  constructor(readonly code: string, readonly status = 409, cause?: unknown) { super(code, { cause }); }
}

export class ComputerBackendChanged extends ComputerError {
  constructor() { super("computer_backend_changed"); }
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  with<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(operation);
    this.tail = pending.catch(() => {});
    return pending;
  }
}

export class ComputerManager {
  private desktops = new Map<string, Desktop>();
  private activation = new Mutex();
  private maintenance?: ReturnType<typeof setInterval>;
  private starting?: Promise<void>;
  private sweeping?: Promise<void>;
  private initialized = false;
  private connectionEpoch = 0;
  private readonly shutdown = new AbortController();

  constructor(private store: RuntimeStore, private backend: ComputerBackend, private maxActive = 2,
              private idleMs = 10 * 60_000, private clock: () => number = Date.now, private providerRevision = "embedded") {
    if (!Number.isSafeInteger(maxActive) || maxActive < 1 || maxActive > 20
      || !Number.isSafeInteger(idleMs) || idleMs < 500) throw new Error("Invalid desktop capacity or idle timeout");
  }

  get width() { return this.backend.width; }
  get height() { return this.backend.height; }
  get canExportFiles() { return typeof this.backend.exportFile === "function"; }
  get canStageArtifacts() { return typeof this.backend.stageArtifact === "function"; }
  get canReadWindow() { return typeof this.backend.readWindow === "function"; }
  get hasShell() { return typeof this.backend.runShell === "function"; }
  get canUseShell() { return this.hasShell && this.backend.shellAvailable !== false; }
  get hasBrowser() { return typeof this.backend.browser === "function"; }
  get canUseBrowser() { return this.hasBrowser && this.backend.browserAvailable !== false; }
  get available() { return this.initialized; }

  private get revision(): string | undefined {
    const implementation = this.backend.checkpointRevision?.();
    if (this.backend.checkpointRevision && implementation === undefined) return undefined;
    return desktopRevision(this.providerRevision, implementation ?? "");
  }

  compatible(runId: string): boolean {
    const revision = this.revision;
    const recorded = this.store.desktopRevision(runId);
    return revision === undefined || recorded === undefined || recorded === revision;
  }

  bindRun(runId: string): void {
    const revision = this.revision;
    if (revision !== undefined && !this.store.bindDesktopRevision(runId, revision)) throw new ComputerBackendChanged();
  }

  private async initialize(): Promise<void> {
    const running = new Set(await this.callBackend(() => this.backend.running()));
    const revision = this.revision;
    if (revision === undefined) throw new DesktopTransportUnavailable("Desktop backend revision unavailable");
    this.store.interruptChangedDesktopRuns(revision);
    for (const { id, botId, reservedRunId } of this.store.allComputers()) {
      const desktop = this.desktop({ id, botId });
      const isRunning = running.has(id);
      desktop.state = isRunning ? "ready" : "sleeping";
      desktop.humanClipboard = isRunning;
      desktop.agentRunId = reservedRunId ?? undefined;
      this.prune(desktop);
    }
    this.connectionEpoch++;
    this.initialized = true;
  }

  async ensureInitialized(): Promise<void> {
    if (!this.initialized) await this.activation.with(async () => { if (!this.initialized) await this.initialize(); });
  }

  start(): Promise<void> {
    this.shutdown.signal.throwIfAborted();
    return this.starting ??= (async () => {
      // Maintenance and requests can reconnect when the desktop host comes up later.
      await this.ensureInitialized().catch(() => {});
      if (this.shutdown.signal.aborted) return;
      this.maintenance = setInterval(() => {
        if (this.sweeping) return;
        this.sweeping = this.sweep().catch(() => {}).finally(() => { this.sweeping = undefined; });
      }, Math.min(5_000, this.idleMs)).unref();
    })();
  }

  async close(): Promise<void> {
    clearInterval(this.maintenance);
    this.shutdown.abort(new ComputerError("computer_lease_invalid"));
    for (const desktop of this.desktops.values()) desktop.human = undefined;
    await this.starting;
    await this.sweeping;
  }

  describe(identity: Identity): BotComputer {
    const desktop = this.desktop(identity);
    this.prune(desktop);
    const state = desktop.state === "stopping" ? "sleeping" : desktop.state === "ready" && desktop.human ? "takeover"
      : desktop.state === "ready" && desktop.agentRunId ? "agent" : desktop.state;
    return { ...identity, state, width: this.width, height: this.height,
      leaseExpiresAt: desktop.human ? new Date(desktop.human.expiresAt).toISOString() : null,
      runId: desktop.human?.runId ?? desktop.agentRunId ?? null };
  }

  async wake(identity: Identity): Promise<BotComputer> {
    return this.use(identity, async (desktop) => {
      await this.ensureReady(desktop);
      return this.describe(identity);
    });
  }

  async sleep(identity: Identity, options?: { refreshIdle: boolean }): Promise<BotComputer> {
    return this.use(identity, async (desktop) => {
      this.prune(desktop);
      if (desktop.human || desktop.agentRunId) throw new ComputerError("computer_in_use");
      await this.activation.with(() => this.stop(desktop));
      return this.describe(identity);
    }, options);
  }

  async view(identity: Identity, principal: Principal, delegated?: { runId: string; token?: string }): Promise<Uint8Array> {
    return this.use(identity, async (desktop) => {
      await this.ensureInitialized();
      const assertAccess = () => {
        if (delegated) {
          if (!delegated.token) throw new ComputerError("computer_lease_required");
          const held = this.requireLease(desktop, principal, delegated.token);
          if (held.runId !== delegated.runId) throw new ComputerError("computer_lease_invalid");
        } else {
          this.prune(desktop);
          if (desktop.human && !this.store.access.isHuman(principal.userId)) throw new ComputerError("computer_taken_over");
        }
      };
      assertAccess();
      const frame = await this.readFrame(desktop);
      assertAccess();
      return frame;
    }, { refreshIdle: false });
  }

  async acquire(identity: Identity, principal: Principal, runId: string | null, actionId: string | null,
                expectedAttempt?: number): Promise<ComputerLease> {
    const attempt = runId ? expectedAttempt ?? this.store.getRun(runId)?.attempt ?? 0 : undefined;
    return this.use(identity, async (desktop) => {
      const requireTarget = () => {
        const run = runId ? this.allowedRun(runId, principal, desktop.botId) : undefined;
        if (!this.allowedHuman(principal, desktop.botId)
          || (runId ? !run : !this.store.ownsBot(desktop.botId, principal.userId))
          || (actionId && !this.pendingTakeover(desktop.botId, runId, actionId))) throw new ComputerError("computer_not_found", 404);
        if (run && (run.attempt ?? 0) !== attempt) throw new ComputerError("run_attempt_changed");
      };
      requireTarget();
      if (runId && !this.compatible(runId)) throw new ComputerBackendChanged();
      await this.ensureReady(desktop);
      if (runId && !this.compatible(runId)) throw new ComputerBackendChanged();
      requireTarget();
      this.prune(desktop);
      if (desktop.human && (!sameHolder(desktop.human, principal)
        || desktop.human.actionId !== actionId || desktop.human.runId !== runId)) throw new ComputerError("computer_already_leased");
      if (desktop.agentRunId && desktop.agentRunId !== runId) throw new ComputerError("computer_reserved_for_run");
      const token = randomBytes(32).toString("base64url");
      const expiresAt = this.clock() + 5 * 60_000;
      if (!desktop.human) await this.clearHumanClipboard(desktop);
      requireTarget();
      if (runId) {
        this.bindRun(runId);
        this.reserve(desktop, runId);
      }
      desktop.humanClipboard = true;
      desktop.human = { digest: this.leaseDigest(token), userId: principal.userId, appId: principal.appId,
        credentialId: principal.credentialId, requestOrigin: principal.requestOrigin, expiresAt, runId, runAttempt: attempt, actionId,
        botOperatorRevision: this.store.operatorRevision("bots", desktop.botId, principal.userId),
        runOperatorRevision: runId ? this.store.operatorRevision("runs", runId, principal.userId) : undefined };
      return { token, computerId: desktop.id, expiresAt: new Date(expiresAt).toISOString(),
        ...(attempt === undefined ? {} : { runAttempt: attempt }) };
    });
  }

  async humanInput(identity: Identity, principal: Principal, token: string, input: ComputerInput, disconnected: AbortSignal): Promise<void> {
    await this.use(identity, async (desktop) => {
      disconnected.throwIfAborted();
      const lease = this.requireLease(desktop, principal, token);
      const revoked = new AbortController();
      const signal = AbortSignal.any([disconnected, revoked.signal, this.shutdown.signal]);
      const monitor = setInterval(() => {
        if (signal.aborted) return;
        try { this.requireLease(desktop, principal, token); }
        catch (error) { revoked.abort(error); }
      }, 100).unref();
      try {
        if (lease.runId) this.store.recordHumanDesktopInput(lease.runId);
        await this.performInput(desktop, input, signal);
        signal.throwIfAborted();
        this.requireLease(desktop, principal, token);
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        clearInterval(monitor);
      }
    });
  }

  async release(identity: Identity, principal: Principal, token: string,
                getHandback: (actionId: string | null, frame: Uint8Array | undefined) => ComputerHandbackAction | undefined): Promise<boolean> {
    return this.use(identity, async (desktop) => {
      const digest = this.leaseDigest(token);
      const holder = JSON.stringify([principal.userId, principal.appId, principal.credentialId, principal.requestOrigin]);
      if (this.allowedHuman(principal, desktop.botId)
        && this.store.hasComputerHandback(desktop.id, digest, holder, this.clock())) return false;
      const { actionId, runId } = this.requireLease(desktop, principal, token);
      await this.clearHumanClipboard(desktop);
      const run = runId ? this.store.getRun(runId) : undefined;
      const model = run && (this.store.runModel(run.id) ?? this.store.nativeAgentSnapshot(run)?.request.model);
      const frame = actionId && model?.acceptsImages !== false ? await this.readFrame(desktop).catch((error: unknown) => {
        if (!(error instanceof ComputerError) || error.code !== "computer_frame_unavailable") throw error;
        return undefined;
      }) : undefined;
      this.requireLease(desktop, principal, token);
      const changed = this.store.completeComputerHandback(desktop.id, digest, holder, this.clock(), getHandback(actionId, frame));
      desktop.human = undefined;
      return changed;
    });
  }

  async withAgent(identity: Identity, scope: ToolScope, signal: AbortSignal, input?: ComputerInput): Promise<Uint8Array | undefined> {
    return this.withAgentDesktop(identity, scope, signal, async (desktop) => {
      if (!input) return this.readFrame(desktop, signal);
      try {
        await this.performInput(desktop, input, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (input.type !== "open_url" || error instanceof ComputerError) throw error;
        throw new ComputerError("computer_navigation_unconfirmed", 503, error);
      }
      return undefined;
    });
  }

  readWindow(identity: Identity, scope: ToolScope, application: string | null, signal: AbortSignal): Promise<string> {
    return this.withAgentDesktop(identity, scope, signal, async (desktop) => {
      const readWindow = this.backend.readWindow?.bind(this.backend);
      if (!readWindow) throw new ComputerError("computer_window_read_unavailable", 503);
      try {
        const text = await this.callBackend(() => readWindow(desktop.id, application, signal));
        signal.throwIfAborted();
        this.requireAgent(desktop, scope);
        return text;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DesktopTransportUnavailable) throw new ComputerError("computer_backend_unavailable", 503);
        if (error instanceof ComputerError) throw error;
        throw new ComputerError("computer_window_unavailable", 404);
      }
    });
  }

  runShell(identity: Identity, scope: ToolContext, command: string): Promise<string> {
    return this.withAgentDesktop(identity, scope, scope.signal, async desktop => {
      const execute = this.backend.runShell?.bind(this.backend);
      if (!execute || !this.canUseShell) throw new ComputerError("computer_shell_unavailable", 503);
      const text = await this.callBackend(() => execute(desktop.id, { runId: scope.runId, command }, scope.signal));
      scope.signal.throwIfAborted();
      this.requireAgent(desktop, scope);
      return text;
    });
  }

  browser(identity: Identity, scope: ToolContext, action: DesktopBrowserCommand): Promise<string> {
    return this.withAgentDesktop(identity, scope, scope.signal, async (desktop) => {
      const execute = this.backend.browser?.bind(this.backend);
      if (!execute || !this.canUseBrowser) throw new ComputerError("computer_browser_unavailable", 503);
      let text: string;
      try {
        text = await this.callBackend(() => execute(desktop.id, action, scope.signal));
      } catch (error) {
        scope.signal.throwIfAborted();
        if (action.operation !== "open" || error instanceof ComputerError) throw error;
        if (!this.compatible(scope.runId)) throw new ComputerBackendChanged();
        this.requireAgent(desktop, scope);
        // A missing receipt may follow a committed navigation or download. Only observe.
        const receipt = { status: "navigation_unconfirmed", operation: "open", requested_url: action.url,
          next: "Inspect this Bot's tabs or Downloads before considering another navigation. An alternate source may be available." };
        if (error instanceof DesktopTransportUnavailable) return JSON.stringify(receipt);
        let tabs: unknown;
        try {
          tabs = JSON.parse(await this.callBackend(() => execute(desktop.id, { operation: "tabs" }, scope.signal)));
        } catch (observationError) {
          if (observationError instanceof ComputerError) throw observationError;
        }
        scope.signal.throwIfAborted();
        if (!this.compatible(scope.runId)) throw new ComputerBackendChanged();
        this.requireAgent(desktop, scope);
        const match = Array.isArray(tabs) && tabs.reverse().find(tab =>
          tab?.url === action.url && typeof tab.tab_id === "string" && /^[a-f0-9]{32}$/.test(tab.tab_id));
        return JSON.stringify(match ? { ...receipt, observed_tab_id: match.tab_id,
          next: "A tab currently has the requested URL. Inspect observed_tab_id to verify the page content." } : receipt);
      }
      scope.signal.throwIfAborted();
      this.requireAgent(desktop, scope);
      return text;
    });
  }

  exportFile(identity: Identity, scope: ToolScope, path: string, signal: AbortSignal): Promise<Uint8Array> {
    return this.withAgentDesktop(identity, scope, signal, async (desktop) => {
      if (!this.backend.exportFile) throw new ComputerError("computer_file_export_unavailable", 503);
      try {
        return await this.callBackend(() => this.backend.exportFile!(desktop.id, path, signal));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DesktopTransportUnavailable) throw new ComputerError("computer_backend_unavailable", 503);
        if (error instanceof DesktopExportError) throw new ComputerError(error.code, error.status);
        throw new ComputerError("computer_export_failed", 502);
      }
    });
  }

  stageArtifact(identity: Identity, scope: ToolScope, file: Pick<Artifact, "id" | "name">,
                bytes: Uint8Array, signal: AbortSignal): Promise<string> {
    return this.withAgentDesktop(identity, scope, signal, async (desktop) => {
      if (!this.backend.stageArtifact) throw new ComputerError("computer_file_import_unavailable", 503);
      // The backend can have completed the copy even if its receipt is lost.
      return this.callBackend(() => this.backend.stageArtifact!(desktop.id, scope.runId, file, bytes, signal));
    });
  }

  reserveForAgent(identity: Identity, scope: ToolScope, signal: AbortSignal): Promise<void> {
    return this.use(identity, (desktop) => this.prepareAgentDesktop(desktop, scope, signal));
  }

  private withAgentDesktop<T>(identity: Identity, scope: ToolScope, signal: AbortSignal,
                              operation: (desktop: Desktop) => Promise<T>): Promise<T> {
    return this.use(identity, async (desktop) => {
      await this.prepareAgentDesktop(desktop, scope, signal);
      if (!this.compatible(scope.runId)) throw new ComputerBackendChanged();
      return operation(desktop);
    });
  }

  private async prepareAgentDesktop(desktop: Desktop, scope: ToolScope, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.prune(desktop);
    this.requireAgent(desktop, scope);
    await this.ensureReady(desktop);
    signal.throwIfAborted();
    this.bindRun(scope.runId);
    await this.clearHumanClipboard(desktop);
    signal.throwIfAborted();
    this.requireAgent(desktop, scope);
    if (!this.compatible(scope.runId)) throw new ComputerBackendChanged();
    this.reserve(desktop, scope.runId);
  }

  private reserve(desktop: Desktop, runId: string): void {
    if (desktop.agentRunId === runId) return;
    if (!this.store.reserveComputer(desktop.id, runId)) throw new ComputerError("computer_in_use");
    desktop.agentRunId = runId;
  }

  private requireAgent(desktop: Desktop, scope: ToolScope): void {
    const current = this.store.toolScope(scope.runId);
    if (!current || current.botId !== desktop.botId || current.userId !== scope.userId || current.appId !== scope.appId
      || !this.store.access.canUse(scope, "computers")
      || !this.store.ownsBot(desktop.botId, scope.userId)) throw new ComputerError("computer_not_found", 404);
    if (desktop.human) throw new ComputerError("computer_taken_over");
    if (desktop.agentRunId && desktop.agentRunId !== scope.runId) throw new ComputerError("computer_in_use");
  }

  private async ensureReady(desktop: Desktop): Promise<void> {
    if (desktop.state === "ready") return;
    await this.activation.with(async () => {
      try {
        if (!this.initialized) await this.initialize();
        if (desktop.state === "ready") return;
        if (desktop.state === "fault") await this.stop(desktop);
        const active = Array.from(this.desktops.values()).filter(({ state }) => state !== "sleeping");
        if (active.length >= this.maxActive) {
          const idle = active.sort((a, b) => a.touched - b.touched).find((other) => {
            this.prune(other);
            return other !== desktop && (other.state === "ready" || other.state === "fault")
              && other.uses === 0 && !other.human && !other.agentRunId;
          });
          if (!idle) throw new ComputerError("computer_capacity_reached", 429);
          await this.stop(idle);
        }
        desktop.state = "starting";
        await this.callBackend(() => this.backend.start(desktop.id));
        desktop.state = "ready";
      } catch (error) {
        if (error instanceof ComputerError) throw error;
        if (error instanceof DesktopCapacityReached) {
          desktop.state = "sleeping";
          throw new ComputerError("computer_capacity_reached", 429);
        }
        desktop.state = "fault";
        throw new ComputerError("computer_backend_unavailable", 503, error);
      }
    });
  }

  private async stop(desktop: Desktop): Promise<void> {
    if (desktop.state === "sleeping") return;
    desktop.state = "stopping";
    try {
      await this.callBackend(() => this.backend.stop(desktop.id));
      desktop.state = "sleeping";
      desktop.humanClipboard = false;
    } catch (error) {
      desktop.state = "fault";
      throw new ComputerError("computer_backend_unavailable", 503, error);
    }
  }

  private async sweep(): Promise<void> {
    await this.ensureInitialized();
    const jobs = [];
    for (const desktop of this.desktops.values()) {
      if (desktop.uses > 0) continue;
      this.prune(desktop);
      if (desktop.human || desktop.agentRunId || this.clock() - desktop.touched < this.idleMs) continue;
      // Failed desktop operations can leave their container running.
      if (desktop.state === "ready" || desktop.state === "fault") {
        jobs.push(this.sleep(desktop, { refreshIdle: false }).catch(() => {}));
      }
    }
    await Promise.all(jobs);
  }

  private requireLease(desktop: Desktop, principal: Principal, token: string): HumanLease {
    this.prune(desktop);
    const lease = desktop.human;
    if (!lease || !sameHolder(lease, principal)
      || !timingSafeEqual(lease.digest, this.leaseDigest(token))) throw new ComputerError("computer_lease_invalid");
    return lease;
  }

  private pendingTakeover(botId: string, runId: string | null, actionId: string): boolean {
    const action = this.store.actions.get(actionId);
    return action?.kind === "takeover" && action.status === "pending" && action.runId === runId
      && action.botId === botId && Date.parse(action.expiresAt) > this.clock();
  }

  private prune(desktop: Desktop): void {
    const lease = desktop.human;
    const permittedRun = lease?.runId ? this.allowedRun(lease.runId, lease, desktop.botId) : undefined;
    if (lease && (lease.expiresAt <= this.clock() || !this.allowedHuman(lease, desktop.botId)
      || this.store.operatorRevision("bots", desktop.botId, lease.userId) !== lease.botOperatorRevision
      || (lease.runId && (!permittedRun || (permittedRun.attempt ?? 0) !== lease.runAttempt))
      || (lease.runId && !this.compatible(lease.runId))
      || (lease.runId && this.store.operatorRevision("runs", lease.runId, lease.userId) !== lease.runOperatorRevision)
      || (lease.actionId && !this.pendingTakeover(desktop.botId, lease.runId, lease.actionId)))) desktop.human = undefined;
    if (desktop.agentRunId && !this.activeRun(desktop.agentRunId, desktop.botId)) {
      this.store.clearComputerReservation(desktop.id, desktop.agentRunId);
      desktop.agentRunId = undefined;
    }
  }

  private allowedHuman(principal: HumanPrincipal, botId: string): boolean {
    return !this.shutdown.signal.aborted && this.store.access.isHuman(principal.userId) && this.store.access.canUsePrincipal(principal, "computers")
      && this.store.canOperateBot(botId, principal.userId);
  }

  private activeRun(id: string, botId: string): Run | undefined {
    const run = this.store.getRun(id);
    if (run && run.botId === botId && !isTerminal(run.state) && run.state !== "waiting_child" && this.store.canExecute(id)) return run;
  }

  private allowedRun(id: string, principal: HumanPrincipal, botId: string): Run | undefined {
    const run = this.activeRun(id, botId);
    if (!run || !this.store.canManageRun(id, principal.userId)) return undefined;
    const allowed = run.groupId ? this.store.access.canUsePrincipal(principal, "groups") && this.store.groups.hasMember(run.groupId, "user", principal.userId)
      : this.store.access.canUsePrincipal(principal, "bots");
    return allowed ? run : undefined;
  }

  private leaseDigest(token: string): Buffer {
    return createHash("sha256").update(token).digest();
  }

  private async readFrame(desktop: Desktop, signal?: AbortSignal): Promise<Uint8Array> {
    if (desktop.state !== "ready") throw new ComputerError("computer_not_ready");
    try {
      return await this.callBackend(() => this.backend.snapshot(desktop.id, signal), () => {
        // A capture failure alone does not invalidate a human lease.
        if (!signal?.aborted && !desktop.human) desktop.state = "fault";
      });
    } catch {
      signal?.throwIfAborted();
      throw new ComputerError("computer_frame_unavailable", 503);
    }
  }

  private async clearHumanClipboard(desktop: Desktop): Promise<void> {
    if (!desktop.humanClipboard) return;
    try {
      await this.callBackend(() => this.backend.clearClipboard(desktop.id), () => {
        desktop.state = "fault";
        desktop.human = undefined;
      });
      desktop.humanClipboard = false;
    } catch (error) {
      throw new ComputerError("computer_clipboard_unavailable", 503, error);
    }
  }

  private async performInput(desktop: Desktop, input: ComputerInput, signal?: AbortSignal): Promise<void> {
    if (desktop.state !== "ready") throw new ComputerError("computer_not_ready");
    signal?.throwIfAborted();
    try {
      await this.callBackend(() => this.backend.input(desktop.id, input, signal), () => {
        desktop.state = "fault";
        desktop.human = undefined;
      });
    } catch (cause) {
      throw new Error("Desktop input outcome unavailable", { cause });
    }
  }

  private async callBackend<T>(operation: () => Promise<T>, onFailure?: () => void): Promise<T> {
    const epoch = this.connectionEpoch;
    try {
      const result = await operation();
      if (epoch !== this.connectionEpoch) throw new DesktopTransportUnavailable("The desktop connection changed while the request was pending");
      return result;
    } catch (error) {
      // Other desktops may already be in use on the replacement connection.
      if (epoch !== this.connectionEpoch) throw error;
      if (error instanceof DesktopTransportUnavailable) {
        this.connectionEpoch++;
        this.initialized = false;
        for (const desktop of this.desktops.values()) {
          desktop.human = undefined;
          if (desktop.state !== "sleeping") desktop.state = "fault";
        }
      }
      onFailure?.();
      throw error;
    }
  }

  private use<T>(identity: Identity, operation: (desktop: Desktop) => Promise<T>, options?: { refreshIdle: boolean }): Promise<T> {
    const desktop = this.desktop(identity);
    desktop.uses++;
    return desktop.gate.with(() => operation(desktop)).finally(() => {
      desktop.uses--;
      if (options?.refreshIdle !== false) desktop.touched = this.clock();
    });
  }

  private desktop(identity: Identity): Desktop {
    const existing = this.desktops.get(identity.id);
    if (existing) return existing;
    const desktop: Desktop = { ...identity, state: "sleeping", touched: this.clock(), uses: 0, gate: new Mutex() };
    this.desktops.set(identity.id, desktop);
    return desktop;
  }
}

function sameHolder(lease: HumanLease, principal: HumanPrincipal): boolean {
  return lease.userId === principal.userId && lease.appId === principal.appId
    && lease.credentialId === principal.credentialId && lease.requestOrigin === principal.requestOrigin;
}
