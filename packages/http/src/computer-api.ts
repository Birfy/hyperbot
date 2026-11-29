import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ComputerError, type ComputerService } from "@hyperbot/execution/computers";
import { parseComputerInput } from "@hyperbot/computer";
import { validComputerFrame } from "@hyperbot/computer";
import { field, issue, validExpectedAttempt, value } from "./http.js";
import { featureUnavailable } from "./features.js";
import type { RuntimeStore } from "@hyperbot/persistence";

type BotRoute = { Params: { id: string }; Querystring: { runId?: string } };

export function registerComputerApi(app: FastifyInstance, store: RuntimeStore, computers: ComputerService | undefined, wake: () => void) {
  function owned(request: FastifyRequest<BotRoute>) {
    const { principal, params } = request;
    if (!principal.scopes.includes("computers") || !store.ownsBot(params.id, principal.userId)) return undefined;
    return store.computer(params.id);
  }

  function humanComputer(request: FastifyRequest<BotRoute>) {
    const { principal, params } = request;
    if (!store.access.isHuman(principal.userId) || !store.access.canUsePrincipal(principal, "computers")
      || !store.canOperateBot(params.id, principal.userId)) return undefined;
    return store.computer(params.id);
  }

  function managedRun(request: FastifyRequest<BotRoute>, runId: string) {
    const { principal } = request;
    const run = store.visibleRun(runId, principal);
    return run?.botId === request.params.id && store.canManageRun(runId, principal.userId)
      && store.access.canUsePrincipal(principal, run.groupId ? "groups" : "bots");
  }

  function viewTarget(request: FastifyRequest<BotRoute>) {
    const id = owned(request);
    if (id) return { id };
    const runId = field(request.query, "runId", 64);
    const delegated = humanComputer(request);
    if (delegated && runId && store.canExecute(runId) && managedRun(request, runId)) return { id: delegated, runId };
    return undefined;
  }

  function token(request: FastifyRequest) {
    const item = request.headers["x-hyperbot-computer-lease"];
    return typeof item === "string" && /^[A-Za-z0-9_-]{43}$/.test(item) ? item : undefined;
  }

  async function perform<T>(reply: FastifyReply, action: () => Promise<T>) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ComputerError) return issue(reply, error.status, error.code);
      return issue(reply, 503, "computer_backend_unavailable");
    }
  }

  app.get<BotRoute>("/v1/bots/:id/computer", async (request, reply) => {
    const target = viewTarget(request);
    if (!target) return issue(reply, 404, "computer_not_found");
    const status = computers?.describe(target.id)
      ?? { ...target.id, state: "disabled", width: 0, height: 0, leaseExpiresAt: null, runId: null };
    if (!target.runId) return status;
    return { ...status, requiresLeaseForFrame: true, runId: target.runId,
      leaseExpiresAt: status.runId === target.runId ? status.leaseExpiresAt : null };
  });
  if (!computers) {
    app.route<BotRoute>({ method: ["GET", "POST", "DELETE"], url: "/v1/bots/:id/computer/:action",
      handler: async (request, reply) => owned(request) ? featureUnavailable(reply, "desktop-cua") : issue(reply, 404, "computer_not_found") });
    return;
  }

  app.post<BotRoute>("/v1/bots/:id/computer/wake", async (request, reply) => {
    const id = owned(request);
    if (!id) return issue(reply, 404, "computer_not_found");
    return perform(reply, () => computers.wake(id));
  });
  app.post<BotRoute>("/v1/bots/:id/computer/sleep", async (request, reply) => {
    const id = owned(request);
    if (!id) return issue(reply, 404, "computer_not_found");
    return perform(reply, () => computers.sleep(id));
  });
  app.get<BotRoute>("/v1/bots/:id/computer/frame", async (request, reply) => {
    const target = viewTarget(request);
    if (!target) return issue(reply, 404, "computer_not_found");
    return perform(reply, async () => {
      const delegated = target.runId ? { runId: target.runId, token: token(request) } : undefined;
      const frame = await computers.view(target.id, request.principal, delegated);
      if (!viewTarget(request) || !store.access.canUsePrincipal(request.principal, "computers")) return issue(reply, 404, "computer_not_found");
      if (!validComputerFrame(frame)) return issue(reply, 503, "computer_frame_unavailable");
      return reply.type("image/png").header("X-Content-Type-Options", "nosniff").send(Buffer.from(frame));
    });
  });
  app.post<BotRoute>("/v1/bots/:id/computer/lease", async (request, reply) => {
    const id = humanComputer(request);
    if (!id) return issue(reply, 404, "computer_not_found");
    const body = request.body;
    const explicitRun = field(body, "runId", 64);
    const actionId = field(body, "actionId", 64);
    const expectedAttempt = value(body, "expectedAttempt");
    if ((value(body, "runId") !== undefined && !explicitRun) || (value(body, "actionId") !== undefined && !actionId)
      || !validExpectedAttempt(expectedAttempt) || (expectedAttempt !== undefined && !explicitRun && !actionId)) {
      return issue(reply, 400, "invalid_takeover_target");
    }
    const action = actionId ? store.actions.get(actionId) : undefined;
    if (actionId && (!action || action.kind !== "takeover" || action.botId !== id.botId
      || (explicitRun && action.runId !== explicitRun))) return issue(reply, 404, "action_not_found");
    const runId = explicitRun ?? action?.runId ?? null;
    if (runId && !managedRun(request, runId)) {
      return issue(reply, 404, "run_not_found");
    }
    return perform(reply, async () => reply.code(201).send(await computers.acquire(id, request.principal, runId, actionId ?? null, expectedAttempt)));
  });
  app.post<BotRoute>("/v1/bots/:id/computer/input", async (request, reply) => {
    const id = humanComputer(request);
    if (!id) return issue(reply, 404, "computer_not_found");
    const lease = token(request);
    if (!lease) return issue(reply, 409, "computer_lease_invalid");
    const input = parseComputerInput(request.body, computers.width, computers.height);
    if (!input) return issue(reply, 400, "invalid_computer_input");
    return perform(reply, async () => {
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      if (reply.raw.destroyed) disconnect();
      else reply.raw.once("close", disconnect);
      try {
        await computers.humanInput(id, request.principal, lease, input, controller.signal);
        return reply.code(204).send();
      } finally {
        reply.raw.off("close", disconnect);
      }
    });
  });
  app.delete<BotRoute>("/v1/bots/:id/computer/lease", async (request, reply) => {
    const id = humanComputer(request);
    if (!id) return issue(reply, 404, "computer_not_found");
    const lease = token(request);
    if (!lease) return issue(reply, 409, "computer_lease_invalid");
    return perform(reply, async () => {
      const changed = await computers.release(id, request.principal, lease, (actionId, frame) => {
        const action = actionId ? store.actions.get(actionId) : undefined;
        if (action?.status !== "pending" || !store.canExecute(action.runId) || !managedRun(request, action.runId)
          || !store.access.canUsePrincipal(request.principal, "computers")) return undefined;
        const image = frame && validComputerFrame(frame) ? Buffer.from(frame).toString("base64") : undefined;
        const text = image ? "The user handed the computer back. Continue from the current screen."
          : "The user handed the computer back. Read the current window with computer_read_window if it is available.";
        return { action, userId: request.principal.userId, text, image };
      });
      if (changed) wake();
      return reply.code(204).send();
    });
  });
}
