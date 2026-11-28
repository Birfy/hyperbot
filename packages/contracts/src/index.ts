export interface Bot { id: string; name: string; instructions: string }
export interface Conversation { id: string; botId: string }
export interface Memory { id: string; botId: string; text: string }

export type RunState = "queued" | "running" | "succeeded" | "failed" | "interrupted";
export interface Run {
  id: string;
  botId: string;
  conversationId: string | null;
  input: string;
  state: RunState;
  output: string | null;
  error: string | null;
}

export interface RunEvent {
  id: number;
  type: "run.state_changed";
  runId: string;
  state: RunState;
  at: string;
}

export interface Turn {
  input: string;
  output: string;
}

export interface ExecutionRequest {
  protocol: 1;
  runId: string;
  bot: Bot;
  input: string;
  history: Turn[];
  memories: string[];
}

export interface ExecutionResult {
  protocol: 1;
  runId: string;
  output: string;
}

export const isTerminal = (state: RunState): boolean =>
  state === "succeeded" || state === "failed" || state === "interrupted";
