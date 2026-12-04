import type { ArtifactStore, AuthorizationPolicy, GroupTeamPlanner, HandoffPolicy, MemoryStore, MessageRouter, ModelUsagePolicy,
  ResultPublisher, HostExecutionProfile } from "@hyperbot/core";
import type { EventTransport } from "@hyperbot/events";
import type { StorageSelection } from "./data-storage.js";
import type { FeatureSwitches } from "./features.js";
import type { Store } from "./store.js";

type StorePorts = Pick<Store, "access" | "workspaces" | "conversations" | "groups" | "webhooks" | "schedules" |
  "tools" | "actions" | "connections" | "connectorTriggers" | "features" | "eventUpdates">;
type ExecutionEventStorage = Pick<Store, "canReadExecutionEvents" | "executionEventPage">;
type HostExecutionStorage = Pick<Store, "canSubmitHostExecution" | "enqueueHostExecution" | "getHostExecution" | "retryHostExecution"
  | "hostExecutionRequest" | "hostModelConnection" | "hostSubmittedTools" | "parkHostTool" | "claimHostTool" | "resolveHostTool">;

/** Public state operations and transaction semantics shared by runtime storage providers. */
export type RuntimeStore = Omit<Store, keyof StorePorts | keyof ExecutionEventStorage | keyof HostExecutionStorage>
  & Partial<ExecutionEventStorage & HostExecutionStorage> & {
  readonly [Port in keyof StorePorts]: Pick<StorePorts[Port], keyof StorePorts[Port]>;
};

export interface RuntimeStorePolicies {
  authorization?: AuthorizationPolicy;
  messageRouter?: MessageRouter;
  teamPlanner?: GroupTeamPlanner;
  handoffPolicy?: HandoffPolicy;
  usagePolicy?: ModelUsagePolicy;
  eventTransport?: EventTransport;
  hostExecutions?: readonly HostExecutionProfile[];
}

export interface RuntimeStorageOptions {
  path: string;
  features: FeatureSwitches;
  publisher?: ResultPublisher;
  policies: RuntimeStorePolicies;
  adapters: StorageSelection;
}

export interface RuntimeStorage {
  store: RuntimeStore;
  artifacts?: ArtifactStore;
  memories?: MemoryStore;
  close(): void | Promise<void>;
}

export type RuntimeStoreFactory = (options: RuntimeStorageOptions) => RuntimeStorage | Promise<RuntimeStorage>;
