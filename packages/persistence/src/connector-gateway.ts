import type { ConnectorToolkit, ToolDefinition } from "@hyperbot/contracts";
import type { ConnectorTransport, ScopedToolProvider } from "@hyperbot/core";
import { pluginService } from "@hyperbot/runtime";
import type { AccountRecord } from "./connections.js";

export interface ConnectorToolkitPolicy {
  authConfigId: string;
  tools: Record<string, "read" | "write">;
  triggers: string[];
}
export type ConnectorPolicy = ReadonlyMap<string, ConnectorToolkitPolicy>;

/** Account linking and scoped tools exposed by a profile's connector gateway. */
export interface ConnectorGateway extends ScopedToolProvider {
  readonly transport: ConnectorTransport;
  readonly policy: ConnectorPolicy;
  readonly publicUrl: URL;
  readonly webhookSecret?: string;
  readonly triggerUpsertBinding: string | null;
  toolkits(): ConnectorToolkit[];
  toolDefinition(account: AccountRecord, slug: string, fixed: Record<string, string>): Promise<ToolDefinition | undefined>;
}

export const connectorServices = Object.freeze({ gateway: pluginService<ConnectorGateway | null>("connector-gateway") });
