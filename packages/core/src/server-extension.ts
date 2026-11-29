import type { AppConnection, AppScope, ArtifactReference, BotModelCatalog, ContextStrategy, Memory, MemoryRevision } from "@hyperbot/contracts";
import type { ContextCompressor, SummarizeContext } from "./context.js";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import type { ArtifactStore, ComputerBackend, MemoryCapture, MemoryRetriever, MemoryStore, ResultPublisher, ScopedToolProvider, ToolProvider } from "./index.js";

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

export interface SchedulePoller {
  /** Select candidate IDs. Return no credentials or run parameters. The host rechecks each rule at dispatch. */
  due(now: number, signal: AbortSignal): readonly { id: string }[] | Promise<readonly { id: string }[]>;
}

export type ContextCompressorFactory = (engine: Readonly<{
  defaultCompressor: ContextCompressor;
  summarize: SummarizeContext;
}>) => ContextCompressor;

export interface AttachmentTextReader extends ContextStrategy {
  supports(file: Readonly<ArtifactReference>): boolean;
  /** Return at most 1,000 Unicode characters. Offsets are measured in characters in the extracted text. */
  read(file: Readonly<ArtifactReference>, bytes: Uint8Array, offset: number, signal: AbortSignal):
    { text: string; nextOffset: number | null } | Promise<{ text: string; nextOffset: number | null }>;
}

export interface ModelCatalog {
  list(signal: AbortSignal): Promise<BotModelCatalog>;
}

export interface WebhookIngress {
  verify(receipt: Readonly<{
    secret: string; body: Uint8Array; eventId: string; timestamp?: string; signature?: string;
  }>, signal?: AbortSignal): boolean | Promise<boolean>;
  /** Verify a Bearer rule using the hex SHA-256 digest of its issued secret. */
  verifyBearer?(receipt: Readonly<{
    secretHash: string; body: Uint8Array; eventId: string; authorization?: string;
  }>, signal?: AbortSignal): boolean | Promise<boolean>;
}

export interface ConnectorAccount extends AppConnection {
  userId: string;
  authConfigId: string;
  remoteId: string;
}

export interface VerifiedTriggerEvent {
  triggerId: string;
  triggerSlug: string;
  accountId: string;
  userId: string;
  authConfigId: string;
  /** Verified event creation time in Unix milliseconds. Required after a trigger is rebound. */
  occurredAt?: number;
  payload: Record<string, unknown>;
}

export interface ConnectorTransport {
  /** Stable receipt binding when the provider can resume an uncertain trigger upsert. */
  readonly triggerUpsertBinding?: string;
  link(userId: string, authConfigId: string, callbackUrl: string): Promise<{ remoteId: string; url: string }>;
  isActive(account: Pick<ConnectorAccount, "userId" | "toolkit" | "authConfigId" | "remoteId">): Promise<boolean>;
  disableAccount(remoteId: string): Promise<void>;
  loadTool(slug: string): Promise<{ toolkit: string; description: string; parameters: Record<string, unknown> }>;
  /** Bind the operation to this account and check authorization immediately before invoking the provider. */
  execute(account: Readonly<ConnectorAccount>, tool: string, input: Record<string, unknown>, signal: AbortSignal,
          stillAuthorized: () => boolean): Promise<unknown>;
  createTrigger(account: Readonly<ConnectorAccount>, slug: string, config: Record<string, unknown>,
                stillAuthorized: () => boolean): Promise<string>;
  disableTrigger(remoteId: string): Promise<void>;
  verifyEvent(raw: Uint8Array, headers: Record<string, string | string[] | undefined>, secret: string, signal?: AbortSignal):
    Promise<VerifiedTriggerEvent | undefined>;
}

export interface VersionedConnectorTransport extends ConnectorTransport {
  readonly id: string;
  readonly version: string;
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

export interface DesktopArchives {
  readonly id: string;
  readonly version: string;
  readonly format: string;
  readonly restoreFormats: readonly string[];
  /** Select persisted, offline profiles from the supplied computer IDs. */
  captureIds(ids: readonly string[]): Promise<readonly string[]>;
  /** Write a new archive file for this computer. */
  capture(id: string, target: string): Promise<void>;
  /** Reject existing profiles unless they belong to this unpublished restore operation. */
  checkRestore(ids: readonly string[], operation: string, format: string): Promise<void>;
  /** Restore or rebuild this operation's profile without replacing another operation's data. */
  restore(id: string, source: string, operation: string, format: string): Promise<void>;
}

export interface ServerExtensionV1 {
  readonly apiVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly plugins?: readonly HyperbotPlugin[];
  readonly identity?: IdentityProvider;
  readonly authorization?: AuthorizationPolicy;
  readonly messageRouter?: MessageRouter;
  readonly handoffPolicy?: HandoffPolicy;
  readonly contextCompressor?: ContextCompressor | ContextCompressorFactory;
  readonly memoryRetriever?: MemoryRetriever;
  readonly memoryCapture?: MemoryCapture;
  readonly memoryStore?: StorageAdapter<PortableMemoryStore>;
  readonly artifactStore?: StorageAdapter<PortableArtifactStore>;
  readonly attachmentTextReader?: AttachmentTextReader;
  readonly modelCatalog?: (native: ModelCatalog) => ModelCatalog;
  readonly computerBackend?: ComputerBackend;
  readonly desktopArchives?: DesktopArchives;
  readonly localTools?: ToolProvider;
  readonly toolProviders?: readonly ToolProvider[];
  readonly scopedToolProviders?: readonly ScopedToolProvider[];
  readonly connectorTransport?: VersionedConnectorTransport;
  readonly resultPublisher?: ResultPublisher;
}
