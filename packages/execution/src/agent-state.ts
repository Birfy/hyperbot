import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { ModelBudgetGrant, SteeringPolicy, ToolScope } from "@hyperbot/core";
import type { AgentHostGrant, ToolDefinition, WorkerToolCall } from "@hyperbot/contracts";
import type { PreparedCall } from "@hyperbot/persistence/tool-store";
import type { ClaimedRun, MemoryCaptureJob, RuntimeStore } from "@hyperbot/persistence";

export const agentStateEndpoint = "/internal/v1/agent-state";
export type AgentStatePort = Pick<AgentStateBridge, "ready" | "open" | "openBudget">;

export function steeringRevision(policy: SteeringPolicy | undefined, scope: ToolScope | undefined): string | undefined {
  if (!policy || !scope) return undefined;
  try {
    if (policy.permits(scope)) return createHash("sha256").update(JSON.stringify([policy.id, policy.version])).digest("hex");
  } catch {
    // A failing extension cannot grant steering.
  }
  return undefined;
}

export class AgentStateBridge {
  private readonly grants = new Map<string, { run: ClaimedRun; prepare: (tools: WorkerToolCall[]) => PreparedCall[];
    steering?: string; toolSchemas?: (names: readonly string[]) => ToolDefinition[] }>();

  private readonly budgets = new Map<string, { claim: ClaimedRun } | { job: MemoryCaptureJob }>();

  constructor(private store: RuntimeStore, private address: () => AddressInfo | string | null, private steeringPolicy?: SteeringPolicy) {}

  ready(): boolean { return this.address() !== null; }

  openBudget(target: { claim: ClaimedRun } | { job: MemoryCaptureJob }): { grant: ModelBudgetGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Model budget requires a loopback listener");
    const token = randomBytes(32).toString("hex");
    this.budgets.set(token, target);
    const runId = "claim" in target ? target.claim.id : target.job.runId;
    const modelConnection = this.store.hostModelConnection?.(runId);
    return { grant: { url: `http://127.0.0.1:${address.port}${agentStateEndpoint}`, token, ...(modelConnection && { modelConnection }) },
      close: () => { this.budgets.delete(token); } };
  }

  open(run: ClaimedRun, principalId: string, prepare: (tools: WorkerToolCall[]) => PreparedCall[],
       steering?: string, toolSchemas?: (names: readonly string[]) => ToolDefinition[]): { grant: AgentHostGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Agent state bridge requires a loopback listener");
    const principal = this.store.access.getUser(principalId);
    const receivedAt = this.store.runCreatedAt(run.id);
    if (!principal || !receivedAt) throw new Error("Agent source is unavailable");
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, { run, prepare, steering, toolSchemas });
    const url = `http://127.0.0.1:${address.port}${agentStateEndpoint}`;
    const grant = { url, token, executionId: run.leaseId, sessionId: this.store.nativeAgentSessionId(run), principalId,
      principalName: principal.name, receivedAt,
      ...(run.groupId ? { groupId: run.groupId } : {}) };
    return { grant, close: () => { this.grants.delete(token); } };
  }

  apply(authorization: string | undefined, body: unknown): unknown {
    if (!authorization?.startsWith("Bearer ")) return;
    const token = authorization.slice(7);
    const budget = this.budgets.get(token);
    if (budget) return this.store.helperBudgetOperation(budget, body);
    const grant = this.grants.get(token);
    if (!grant) return;
    const operation: unknown = body && typeof body === "object" ? Reflect.get(body, "operation") : undefined;
    if (operation === "steeringPull" || operation === "steeringOffer" || operation === "steeringAck") {
      const scope = this.store.toolScope(grant.run.id);
      if (!grant.steering || steeringRevision(this.steeringPolicy, scope) !== grant.steering) return;
    }
    return this.store.agentStateOperation(grant.run, body, grant.prepare, !!grant.steering, grant.toolSchemas);
  }
}
