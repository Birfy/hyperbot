import type { ExecutionRequest, NativeToolResume, WorkerToolCall, WorkerToolReply } from "@hyperbot/contracts";
import schema from "@hyperbot/contracts/worker-protocol-v1.json" with { type: "json" };
import { Ajv2020 } from "ajv/dist/2020.js";

const validators = new Ajv2020().addSchema(schema);

type RunEnvelope = Pick<ExecutionRequest, "protocol" | "runId">;
type Continuation = RunEnvelope & { continuation: string; persistent?: NativeToolResume | null };
type Answer = RunEnvelope & { output: string };
type Pause = RunEnvelope & { continuation: string; tools: WorkerToolCall[] };
type WorkerError = { error: string };

export interface WorkerMessages {
  RunRequest: RunEnvelope;
  ExecutionRequest: ExecutionRequest;
  Continuation: Continuation;
  ResumeRequest: Continuation & { replies: WorkerToolReply[] };
  HealthReply: { protocol: 1; workerId: string };
  WorkerAnswer: Answer;
  WorkerPause: Pause;
  WorkerError: WorkerError;
  AnswerFrame: Answer & { type: "result" };
  PauseFrame: Pause & { type: "result" };
  OutputFrame: { type: "output"; text: string };
  ErrorFrame: WorkerError & { type: "error"; status: 409 | 410 | 502 | 503 | 504 };
}

export function isWorkerMessage<Name extends keyof WorkerMessages>(name: Name, value: unknown): value is WorkerMessages[Name] {
  const validate = validators.getSchema(`${schema.$id}#/$defs/${name}`);
  if (!validate) throw new Error(`Missing Worker protocol schema for ${name}`);
  return validate(value) === true;
}
