import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Run } from "@hyperbot/contracts";
import type { RuntimeStore } from "@hyperbot/persistence";
import { field, issue, requestKey, validExpectedAttempt, value } from "./http.js";

export function steerMessage(store: RuntimeStore, canSteer: (run: Run) => boolean,
                             request: FastifyRequest, reply: FastifyReply, id: string, key: string, input: string,
                             group = false, mentions: string[] = [], canonical = true): FastifyReply | undefined {
  const result = store.steerConversation(id, group, request.principal, key, input, mentions, canSteer);
  if (!result) return undefined;
  if (typeof result === "string") return issue(reply, result === "invalid_steering" ? 400 : 409, result);
  const { message, ...dispatch } = result.dispatch;
  const { conversationId, ...groupMessage } = message;
  return reply.code(result.replayed ? 200 : 201).send({
    ...dispatch, message: canonical ? message : { ...groupMessage, groupId: conversationId },
  });
}

export function registerSteeringApi(app: FastifyInstance, store: RuntimeStore, canSteer: (run: Run) => boolean): void {
  app.get<{ Params: { id: string }; Querystring: { attempt?: string } }>("/v1/runs/:id/steering", async ({ params, principal, query }, reply) => {
    const attempt = query.attempt === undefined ? undefined : /^\d+$/.test(query.attempt) ? Number(query.attempt) : NaN;
    if (!validExpectedAttempt(attempt)) return issue(reply, 400, "invalid_run_attempt");
    return store.listSteering(params.id, principal, attempt) ?? issue(reply, 404, "run_not_found");
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/steering", async ({ params, principal, headers, body }, reply) => {
    const text = field(body, "text", 2000)?.toWellFormed();
    const expectedAttempt = value(body, "expectedAttempt");
    const key = headers["idempotency-key"];
    if (!text || !requestKey(key) || !validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_steering");
    const run = store.visibleRun(params.id, principal);
    if (!run) return issue(reply, 404, "run_not_found");
    const result = store.submitSteering(run.id, principal, expectedAttempt, key, text, () => canSteer(run));
    if (result === undefined) return issue(reply, 404, "run_not_found");
    if (typeof result === "string") return issue(reply, 409, result);
    return reply.code(result.replayed ? 200 : 202).send(result.receipt);
  });
}
