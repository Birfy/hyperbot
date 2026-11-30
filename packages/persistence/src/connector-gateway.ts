import type { ConnectorToolkit, ToolDefinition } from "@hyperbot/contracts";
import type { ConnectorTransport, ScopedToolProvider, ToolScope } from "@hyperbot/core";
import { pluginService } from "@hyperbot/runtime";
import type { AccountRecord } from "./connections.js";

export interface ConnectorToolkitPolicy {
  authConfigId: string;
  tools: Record<string, "read" | "write">;
  triggers: string[];
}
export type ConnectorPolicy = ReadonlyMap<string, ConnectorToolkitPolicy>;
export const publicConnectorAuthConfigId = "hyperbot-public-toolkit";

/** Account linking and scoped tools exposed by a profile's connector gateway. */
export interface ConnectorGateway extends ScopedToolProvider {
  readonly transport: ConnectorTransport;
  readonly policy: ConnectorPolicy;
  readonly publicUrl: URL;
  readonly webhookSecret?: string;
  readonly triggerUpsertBinding: string | null;
  toolkits(options?: { fresh?: boolean }): ConnectorToolkit[] | Promise<ConnectorToolkit[]>;
  toolkitTools?(account: AccountRecord): Promise<string[]>;
  resolveToolkitAuth?(toolkit: string): Promise<string | undefined>;
  acceptsToolkitAuth?(toolkit: string, authConfigId: string): boolean;
  canSearchGmail?(scope: ToolScope): boolean;
  searchGmail?(account: AccountRecord, query: string, signal: AbortSignal,
               stillAuthorized: () => boolean): Promise<string>;
  toolDefinition(account: AccountRecord, slug: string, fixed: Record<string, string>): Promise<ToolDefinition | undefined>;
}

export const connectorServices = Object.freeze({ gateway: pluginService<ConnectorGateway | null>("connector-gateway") });
