import type { FastifyInstance, FastifyRequest } from "fastify";
import { hostExecutionBodyLimit } from "@hyperbot/contracts";
import type { createExecutionSession } from "@hyperbot/execution";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { Principal } from "@hyperbot/persistence/access";
import { serveEvents } from "./events.js";
import { issue, validExpectedAttempt, value } from "./http.js";

type HostExecutions = NonNullable<ReturnType<typeof createExecutionSession>["hostExecutions"]>;

export function registerHostExecutionApi(app: FastifyInstance, service: HostExecutions, store: RuntimeStore,
                                         authorize: (request: FastifyRequest) => Principal | undefined): void {
  app.post("/v1/host-executions", { bodyLimit: hostExecutionBodyLimit }, async ({ body, principal }, reply) => {
    const result = service.submit(body, principal);
    if (result === "host_execution_forbidden") return issue(reply, 403, result);
    if (result === "invalid_host_execution") return issue(reply, 400, result);
    if (result === "host_model_route_unavailable") return issue(reply, 400, result);
    if (result === "host_tool_catalog_unavailable") return issue(reply, 400, result);
    if (result === "host_execution_conflict") return issue(reply, 409, result);
    return reply.code(result.created ? 202 : 200).send(result.execution);
  });
  app.post<{ Params: { id: string; callId: string } }>("/v1/host-executions/:id/tools/:callId/claim",
    async ({ params, principal, body }, reply) => {
      const result = service.claimTool(params.id, params.callId, value(body, "claimant"), principal);
      if (result === "invalid_host_tool_claim") return issue(reply, 400, result);
      if (typeof result === "string") return issue(reply, 409, result);
      return result ?? issue(reply, 404, "host_tool_wait_not_found");
    });
  app.get<{ Params: { id: string } }>("/v1/host-executions/:id", async ({ params, principal }, reply) => (
    service.get(params.id, principal) ?? issue(reply, 404, "run_not_found")
  ));
  app.post<{ Params: { id: string } }>("/v1/host-executions/:id/cancel", async ({ params, principal, body }, reply) => {
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_run_attempt");
    const execution = service.cancel(params.id, principal, expectedAttempt);
    if (execution === "invalid_run_attempt") return issue(reply, 400, execution);
    if (execution === "run_attempt_changed") return issue(reply, 409, execution);
    return execution ?? issue(reply, 404, "run_not_found");
  });
  app.post<{ Params: { id: string } }>("/v1/host-executions/:id/retry", async ({ params, principal, body }, reply) => {
    const expectedAttempt = value(body, "expectedAttempt");
    if (typeof expectedAttempt !== "number" || !validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_run_attempt");
    const result = service.retry(params.id, principal, expectedAttempt);
    if (result === "invalid_run_attempt") return issue(reply, 400, result);
    if (typeof result === "string") return issue(reply, 409, result);
    if (!result) return issue(reply, 404, "run_not_found");
    return reply.code(result.created ? 202 : 200).send(result.execution);
  });
  app.post<{ Params: { id: string; callId: string } }>("/v1/host-executions/:id/tools/:callId/resolve",
    { bodyLimit: 160 * 1024 }, async ({ params, principal, body }, reply) => {
      const result = service.resolveTool(params.id, params.callId, body, principal);
      if (result === "invalid_host_tool_resolution") return issue(reply, 400, result);
      if (result === "host_tool_wait_unavailable") return issue(reply, 503, result);
      if (typeof result === "string") return issue(reply, 409, result);
      return result ?? issue(reply, 404, "host_tool_wait_not_found");
    });
  app.get<{ Params: { id: string } }>("/v1/host-executions/:id/events", async (request, reply) => {
    const { id } = request.params;
    const initial = request.principal;
    const execution = service.get(id, initial);
    if (!execution) return issue(reply, 404, "run_not_found");
    const subscriber = () => {
      const current = authorize(request);
      return current && current.userId === initial.userId && current.appId === initial.appId
        && current.credentialId === initial.credentialId ? current : undefined;
    };
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `run:${execution.run.id}` },
      () => {
        const principal = subscriber();
        return !!principal && !!service.get(id, principal);
      }, (cursor) => {
        const principal = subscriber();
        const page = principal && service.events(id, cursor, principal);
        return page ? { events: page.events, done: page.terminal && !page.more, drain: page.terminal && page.more }
          : { events: [], done: true };
      });
  });
}
