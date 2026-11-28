import type { AppScope, Memory, MemoryRevision } from "@hyperbot/contracts";
import type { ContextCompressor } from "./context.js";
import type { ArtifactStore, ComputerBackend, MemoryRetriever, MemoryStore, ResultPublisher, ToolProvider } from "./index.js";

export interface ApplicationSubject { userId: string; appId: string | null }

export interface IdentityProvider {
  /** Verify a presented application credential and return its registered Hyperbot bearer token. */
  resolve(request: Readonly<{ authorization?: string; origin?: string }>): string | undefined;
}

export interface AuthorizationPolicy {
  /** Restrict an application's effective scope for this subject. The host also checks resource grants. */
  allows(subject: Readonly<ApplicationSubject>, scope: AppScope): boolean;
}

export interface MessageRouter {
  route(message: Readonly<ApplicationSubject & {
    groupId: string; text: string; mentionedBotIds: readonly string[]; memberBotIds: readonly string[];
  }>): readonly string[];
}

export interface HandoffPolicy {
  allows(handoff: Readonly<ApplicationSubject & { groupId: string; fromBotId: string; toBotId: string }>): boolean;
}

export interface ScheduleSource {
  /** Select candidate schedule IDs. The host checks current rules, due time and idempotency. */
  due(now: number): readonly { id: string }[];
}

export interface WebhookIngress {
  verify(receipt: Readonly<{
    secret: string; body: Uint8Array; eventId: string; timestamp?: string; signature?: string;
  }>): boolean;
}

export type StoredMemory = Pick<Memory, "id" | "botId" | "text" | "tags" | "visibility" | "pinned" | "version"> & {
  deletedAt: string | null;
  revisions: readonly MemoryRevision[];
};

export interface PortableMemoryStore extends MemoryStore {
  /** Export all entries and deletion records in their original insertion order. */
  exportState(): readonly StoredMemory[];
  /** Install the given state atomically in an empty store or accept an identical retry. */
  importState(records: readonly StoredMemory[]): void;
  close?(): void;
}

export interface PortableArtifactStore extends ArtifactStore {
  /** Install a new artifact under its original ID or accept identical bytes. Reject an existing different file. */
  importArtifact(id: string, bytes: Uint8Array): void;
  close?(): void;
}

export interface StorageAdapter<Storage> {
  readonly id: string;
  readonly version: string;
  /** Open storage assigned exclusively to the given Hyperbot data directory. */
  open(dataDirectory: string): Storage;
}

export interface ServerExtensionV1 {
  readonly apiVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly identity?: IdentityProvider;
  readonly authorization?: AuthorizationPolicy;
  readonly messageRouter?: MessageRouter;
  readonly handoffPolicy?: HandoffPolicy;
  readonly contextCompressor?: ContextCompressor;
  readonly memoryRetriever?: MemoryRetriever;
  readonly memoryStore?: StorageAdapter<PortableMemoryStore>;
  readonly artifactStore?: StorageAdapter<PortableArtifactStore>;
  readonly computerBackend?: ComputerBackend;
  readonly localTools?: ToolProvider;
  readonly toolProviders?: readonly ToolProvider[];
  readonly scheduleSource?: (native: ScheduleSource) => ScheduleSource;
  readonly webhookIngress?: WebhookIngress;
  readonly resultPublisher?: ResultPublisher;
}
