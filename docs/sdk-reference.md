# TypeScript SDK method reference

These public signatures are generated from the built SDK declarations and preserve overloads, optional arguments and return types. Call static methods on the class. See the [SDK guide](sdk-guide.md) for authentication and usage, and the [contracts](../packages/contracts/src/index.ts) for returned objects and event fields.

## Client construction

```ts
constructor(baseUrl: string, token: string, options?: { origin?: string; fetch?: typeof fetch; requestTimeoutMs?: number; });
capabilities(): Promise<{ apiVersion: number; execution: string; features: string[]; botTools?: string[]; }>;
health(): Promise<HyperbotHealth>;
currentUser(): Promise<LocalUser>;
```

## Workspace, members and application credentials

```ts
currentWorkspace(): Promise<WorkspaceProfile>;
createWorkspace(name: string): Promise<Workspace>;
listWorkspaces(): Promise<Workspace[]>;
listWorkspaceMembers(): Promise<WorkspaceMember[]>;
listWorkspaceApplications(): Promise<ApplicationRegistration[]>;
inviteWorkspaceMember(name: string, applicationId: string, options?: { role?: WorkspaceRole; workspaceId?: string; }): Promise<IssuedWorkspaceInvitation>;
listWorkspaceInvitations(): Promise<WorkspaceInvitation[]>;
revokeWorkspaceInvitation(id: string): Promise<void>;
removeWorkspaceMember(id: string): Promise<void>;
static acceptWorkspaceInvitation(baseUrl: string, token: string, options?: { origin?: string; }): Promise<AcceptedWorkspaceInvitation>;
createUser(name: string, workspaceId?: string): Promise<LocalUser>;
createServicePrincipal(name: string, operatorId?: string, workspaceId?: string): Promise<ServicePrincipal>;
setServiceOperator(id: string, operatorId: string | null): Promise<ServicePrincipal>;
createApplication(name: string, scopes: AppScope[], options?: { allowedOrigins?: string[]; workspaceId?: string; }): Promise<ApplicationRegistration>;
listApplications(): Promise<ApplicationRegistration[]>;
setApplicationOrigins(appId: string, allowedOrigins: string[]): Promise<ApplicationRegistration>;
listAppCredentials(appId: string): Promise<ApplicationCredential[]>;
createAppCredential(appId: string, userId: string, label?: string): Promise<IssuedApplicationCredential>;
issueAppCredential(appId: string, userId: string): Promise<string>;
revokeAppCredential(appId: string, credentialId: string): Promise<void>;
disableApplication(appId: string): Promise<void>;
```

## Connected accounts, tool grants and triggers

```ts
connectorToolkits({ fresh }?: { fresh?: boolean; }): Promise<ConnectorToolkit[]>;
listConnections(): Promise<AppConnection[]>;
connectionLinkStatus(id: string): Promise<ConnectionLinkStatus>;
connectToolkit(toolkit: string): Promise<ConnectionLink>;
revokeConnection(id: string): Promise<void>;
listConnectionGrants(id: string): Promise<ConnectionGrant[]>;
listConnectionTools(id: string): Promise<string[]>;
grantConnection(id: string, spec: ConnectionGrantSpec): Promise<ConnectionGrant>;
removeConnectionGrant(id: string, grantId: string): Promise<void>;
listConnectorTriggers(options?: { includeLatest?: boolean; }): Promise<ConnectorTrigger[]>;
connectorTriggerHistory(id: string): Promise<AutomationDelivery[]>;
```

## Automations, webhooks and schedules

```ts
automationDestinations(botId: string): Promise<AutomationDestinations>;
createAutomation(source: "schedule", spec: ScheduleSpec, key?: string): Promise<Schedule>;
createAutomation(source: "webhook", spec: WebhookSpec, key: string): Promise<WebhookCreation>;
createAutomation(source: "composio", spec: ConnectorTriggerSpec, key: string): Promise<ConnectorTrigger>;
createAutomation<Source extends AutomationSource>(source: Source, spec: AutomationSpecs[Source]): Promise<AutomationRegistrations[Source]>;
createConnectorTrigger(spec: ConnectorTriggerSpec, key?: string): Promise<ConnectorTrigger>;
disableConnectorTrigger(id: string): Promise<void>;
createWebhook(spec: WebhookSpec): Promise<WebhookRegistration>;
createWebhook(spec: WebhookSpec, key: string | undefined): Promise<WebhookCreation>;
listWebhooks(options?: { includeLatest?: boolean; }): Promise<WebhookRule[]>;
webhookHistory(id: string): Promise<AutomationDelivery[]>;
disableWebhook(id: string): Promise<void>;
rotateWebhookSecret(id: string, rotation?: WebhookRotation): Promise<string>;
createSchedule(spec: ScheduleSpec, key?: string): Promise<Schedule>;
listSchedules(options?: { includeLatest?: boolean; }): Promise<Schedule[]>;
setScheduleEnabled(id: string, enabled: boolean): Promise<Schedule>;
scheduleHistory(id: string): Promise<ScheduleOccurrence[]>;
runScheduleNow(id: string, key: string): Promise<ScheduleOccurrence>;
```

## Groups, members and handoff

```ts
listGroups(): Promise<Group[]>;
createGroup(name: string): Promise<Group>;
listGroupMembers(groupId: string): Promise<GroupMember[]>;
addGroupMember(groupId: string, kind: MemberKind, memberId: string): Promise<void>;
removeGroupMember(groupId: string, kind: MemberKind, memberId: string): Promise<void>;
listGroupMessages(groupId: string, after?: string): Promise<GroupMessage[]>;
groupRunContext(groupId: string, runId: string): Promise<GroupRunContext>;
groupChat(groupId: string, before?: string, options?: { includePendingDeliveries?: boolean; }): Promise<GroupChatPage>;
listGroupArtifacts(groupId: string): Promise<Artifact[]>;
postGroupMessage(groupId: string, message: GroupMessageInput, key: string): Promise<GroupDispatch>;
```

## Bot configuration, models and tools

```ts
listBots(): Promise<Bot[]>;
createBot(name: string, instructions: string, { idempotencyKey, ...options }?: BotCreateOptions): Promise<Bot>;
getBot(botId: string): Promise<Bot>;
listModels(): Promise<BotModelCatalog>;
shareBot(id: string, applicationId: string, userId: string): Promise<BotShare>;
listBotShares(id: string): Promise<BotShare[]>;
revokeBotShare(id: string, shareId: string): Promise<void>;
updateBot(botId: string, edit: BotEdit): Promise<Bot>;
botAvatar(botId: string, groupId?: string): Promise<Response>;
listBotTools(botId: string, signal?: AbortSignal): Promise<BotTool[]>;
setBotTool(botId: string, name: string, enabled: boolean): Promise<void>;
```

## Bot computers and takeover

```ts
botComputer(botId: string, runId?: string): Promise<BotComputer>;
wakeComputer(botId: string): Promise<BotComputer>;
sleepComputer(botId: string): Promise<BotComputer>;
computerFrame(botId: string, signal?: AbortSignal, runId?: string, leaseToken?: string): Promise<Response>;
takeOverComputer(botId: string, target?: ComputerTakeoverTarget): Promise<ComputerLease>;
sendComputerInput(botId: string, leaseToken: string, input: ComputerInput, signal?: AbortSignal): Promise<void>;
returnComputer(botId: string, leaseToken: string): Promise<void>;
```

## Approvals and clarifications

```ts
listActions(runId?: string, signal?: AbortSignal): Promise<ActionRequest[]>;
actionInbox(): Promise<ActionInboxSnapshot>;
actionEvents(cursor?: number, signal?: AbortSignal): AsyncGenerator<ActionInboxEvent>;
resolveAction(id: string, resolution: ActionSubmission, signal?: AbortSignal): Promise<ActionRequest>;
```

## Attachments, artifacts and delivery

```ts
listArtifacts(runId: string): Promise<Artifact[]>;
listInputArtifacts(runId: string): Promise<Artifact[]>;
listResultDeliveries(runId: string): Promise<ResultDelivery[]>;
retryResultDelivery(runId: string, deliveryId: string): Promise<ResultDelivery>;
publishArtifact(id: string): Promise<Artifact>;
downloadArtifact(id: string): Promise<Response>;
uploadArtifact(name: string, body: Blob | ArrayBuffer, key: string, groupId?: string): Promise<Artifact>;
artifactImage(id: string): Promise<Response>;
previewArtifact(id: string): Promise<ArtifactPreview>;
listSharedArtifacts(): Promise<Artifact[]>;
shareArtifact(id: string, applicationId: string, userId: string): Promise<ArtifactShare>;
listArtifactShares(id: string): Promise<ArtifactShare[]>;
revokeArtifactShare(id: string, shareId: string): Promise<void>;
```

## Conversations and messages

```ts
createConversation(botId: string, key?: string, options?: { reuseExisting?: boolean; }): Promise<Conversation>;
listConversations(botId: string, options?: { includePreview?: boolean; }): Promise<Conversation[]>;
createRun(botId: string, input: string, key: string, destination?: string | RunOptions): Promise<Run>;
sendMessage(conversationId: string, input: string, key: string): Promise<Run>;
conversation(conversationId: string): Promise<ConversationDetails>;
conversationMembers(conversationId: string): Promise<ConversationMember[]>;
conversationChat(conversationId: string, before?: string): Promise<ConversationPage>;
conversationMessages(conversationId: string, after?: string): Promise<Message[]>;
postMessage(conversationId: string, message: GroupMessageInput, key: string): Promise<MessageDispatch>;
messageEvents(conversationId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<MessageEvent>;
listRuns(conversationId: string): Promise<Run[]>;
conversationRunSnapshot(conversationId: string): Promise<ConversationRunSnapshot>;
listSubagents(runId: string): Promise<import("@hyperbot/contracts").Subagent[]>;
```

## Run state, context, usage and steering

```ts
getRun(id: string, signal?: AbortSignal): Promise<Run>;
runs({ before, limit, state, includeEventCursor }?: RunQuery): Promise<RunPage>;
runSummary(id: string): Promise<RunSummary>;
runContext(id: string, attempt?: number): Promise<RunContext>;
usage({ from, to, botId, groupBy }?: UsageQuery): Promise<UsageReport>;
runUsage(id: string, attempt?: number): Promise<UsageReport>;
steerRun(runId: string, text: string, key: string, expectedAttempt?: number): Promise<RunSteeringReceipt>;
runSteering(runId: string, attempt?: number): Promise<RunSteeringReceipt[]>;
cancelRun(id: string, expectedAttempt?: number): Promise<Run>;
retryHandoff(runId: string, idempotencyKey: string, expectedAttempt?: number): Promise<Run>;
retryAutomation(runId: string, idempotencyKey: string, expectedAttempt?: number): Promise<Run>;
```

## Bot memory

```ts
memoryCapture(botId: string): Promise<{ enabled: boolean; }>;
setMemoryCapture(botId: string, enabled: boolean): Promise<{ enabled: boolean; }>;
listMemories(botId: string): Promise<Memory[]>;
addMemory(botId: string, text: string, settings?: MemorySettings & { sourceRunId?: string; }): Promise<Memory>;
updateMemory(botId: string, memoryId: string, edit: MemoryEdit & { sourceRunId?: string; }): Promise<Memory>;
memoryHistory(botId: string, memoryId: string): Promise<MemoryRevision[]>;
deleteMemory(botId: string, memoryId: string, expectedVersion?: number): Promise<void>;
```

## Run events

```ts
runEvents(filter?: RunEventFilter, cursor?: number, signal?: AbortSignal): AsyncGenerator<RunEvent>;
events(runId: string, cursor?: number, signal?: AbortSignal, options?: { follow?: boolean; }): AsyncGenerator<RunEvent>;
executionEvents(runId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<ExecutionEvent>;
```

## Host-managed execution

```ts
submitHostExecution(request: HostExecutionRequest, signal?: AbortSignal): Promise<HostExecution>;
getHostExecution(externalId: string, signal?: AbortSignal): Promise<HostExecution>;
cancelHostExecution(externalId: string, expectedAttempt?: number, signal?: AbortSignal): Promise<HostExecution>;
retryHostExecution(externalId: string, expectedAttempt: number, signal?: AbortSignal): Promise<HostExecution>;
resolveHostTool(externalId: string, callId: string, result: HostToolResolution, signal?: AbortSignal): Promise<HostToolWait>;
claimHostTool(externalId: string, callId: string, claimant: string, signal?: AbortSignal): Promise<HostToolInvocation>;
hostExecutionEvents(externalId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<ExecutionEvent>;
```

## Group and conversation events and completion

```ts
groupEvents(groupId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<GroupEvent>;
groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, includeMembers: true): AsyncGenerator<GroupEvent | GroupMembershipEvent>;
groupEvents(groupId: string, cursor: number, signal: AbortSignal | undefined, options: { includeMembers?: boolean; includeDeliveries: true; }): AsyncGenerator<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent>;
conversationEvents(conversationId: string, cursor?: number, signal?: AbortSignal): AsyncGenerator<RunEvent>;
waitForRun(runId: string, onEvent?: (event: RunEvent) => void, signal?: AbortSignal): Promise<Run>;
```
