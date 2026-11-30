import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { ActionInbox } from "./action-inbox.js";
import { ConversationStore } from "./conversations.js";
import { AgentState } from "./agent-state.js";
import type { Sqlite } from "./database.js";

export interface StateFactories {
  conversation: (database: Sqlite) => Pick<ConversationStore, keyof ConversationStore>;
  approvals: (database: Sqlite) => Pick<ActionInbox, keyof ActionInbox>;
  agentSession: (database: Sqlite) => Omit<Pick<AgentState, keyof AgentState>, "settleCancelled">
    & Partial<Pick<AgentState, "settleCancelled">>;
}

export const stateServices = Object.freeze({
  conversation: pluginService<StateFactories["conversation"]>("conversation-storage"),
  approvals: pluginService<StateFactories["approvals"]>("approval-storage"),
  agentSession: pluginService<StateFactories["agentSession"]>("agent-session-storage"),
});

export const sqliteStateFactories: StateFactories = {
  conversation: (database) => new ConversationStore(database),
  approvals: (database) => new ActionInbox(database),
  agentSession: (database) => new AgentState(database),
};

export const sqliteStatePlugins: readonly HyperbotPlugin[] = [
  { id: "sqlite-conversations", version: "1", provides: [stateServices.conversation], activate(host) {
    host.provide(stateServices.conversation, sqliteStateFactories.conversation);
  } },
  { id: "sqlite-approvals", version: "1", provides: [stateServices.approvals], activate(host) {
    host.provide(stateServices.approvals, sqliteStateFactories.approvals);
  } },
  { id: "sqlite-agent-sessions", version: "1", provides: [stateServices.agentSession], activate(host) {
    host.provide(stateServices.agentSession, sqliteStateFactories.agentSession);
  } },
];
