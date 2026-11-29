import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { SteeringPolicy, ToolScope } from "@hyperbot/core";
import type { AgentHostGrant, WorkerToolCall } from "@hyperbot/contracts";
import type { PreparedCall } from "@hyperbot/persistence/tool-store";
import type { ClaimedRun, Store } from "@hyperbot/persistence/store";

export const agentStateEndpoint = "/internal/v1/agent-state";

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
  private readonly grants = new Map<string, { run: ClaimedRun; prepare: (tools: WorkerToolCall[]) => PreparedCall[]; steering?: string }>();

  constructor(private store: Store, private address: () => AddressInfo | string | null, private steeringPolicy?: SteeringPolicy) {}

  ready(): boolean { return this.address() !== null; }

  open(run: ClaimedRun, principalId: string, prepare: (tools: WorkerToolCall[]) => PreparedCall[],
       steering?: string): { grant: AgentHostGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Agent state bridge requires a loopback listener");
    const principal = this.store.access.getUser(principalId);
    const receivedAt = this.store.runCreatedAt(run.id);
    if (!principal || !receivedAt) throw new Error("Agent source is unavailable");
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, { run, prepare, steering });
    const url = `http://127.0.0.1:${address.port}${agentStateEndpoint}`;
    const grant = { url, token, executionId: run.leaseId, sessionId: this.store.nativeAgentSessionId(run), principalId,
      principalName: principal.name, receivedAt,
      ...(run.groupId ? { groupId: run.groupId } : {}) };
    return { grant, close: () => { this.grants.delete(token); } };
  }

  apply(authorization: string | undefined, body: unknown): unknown {
    const grant = authorization?.startsWith("Bearer ") && this.grants.get(authorization.slice(7));
    if (!grant) return;
    const operation: unknown = body && typeof body === "object" ? Reflect.get(body, "operation") : undefined;
    if (operation === "steeringPull" || operation === "steeringOffer" || operation === "steeringAck") {
      const scope = this.store.toolScope(grant.run.id);
      if (!grant.steering || steeringRevision(this.steeringPolicy, scope) !== grant.steering) return;
    }
    return this.store.agentStateOperation(grant.run, body, grant.prepare, !!grant.steering);
  }
}
