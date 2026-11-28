import type { FastifyInstance } from "fastify";
import type { AppScope } from "@hyperbot/contracts";
import type { AccessStore } from "./access.js";
import { field, issue, value } from "./http.js";

export function registerAdminApi(app: FastifyInstance, access: AccessStore) {
  app.post("/v1/admin/users", async (request, reply) => {
    if (request.principal.appId !== null) return issue(reply, 403, "owner_required");
    const name = field(request.body, "name", 100);
    if (!name) return issue(reply, 400, "invalid_name");
    return reply.code(201).send(access.createUser(name));
  });
  app.post("/v1/admin/apps", async (request, reply) => {
    if (request.principal.appId !== null) return issue(reply, 403, "owner_required");
    const name = field(request.body, "name", 100);
    const scopes = value(request.body, "scopes");
    if (!name || !Array.isArray(scopes) || scopes.length < 1 || scopes.length > 4
      || !scopes.every((scope): scope is AppScope => scope === "groups" || scope === "bots" || scope === "connections" || scope === "computers")) {
      return issue(reply, 400, "invalid_application");
    }
    return reply.code(201).send(access.createApplication(name, [...new Set(scopes)]));
  });
  app.post<{ Params: { id: string } }>("/v1/admin/apps/:id/credentials", async (request, reply) => {
    if (request.principal.appId !== null) return issue(reply, 403, "owner_required");
    const userId = field(request.body, "userId", 64);
    const token = userId && access.issueCredential(request.params.id, userId);
    if (!token) return issue(reply, 404, "app_or_user_not_found");
    return reply.code(201).send({ token });
  });
  app.delete<{ Params: { id: string } }>("/v1/admin/apps/:id", async (request, reply) => {
    if (request.principal.appId !== null) return issue(reply, 403, "owner_required");
    if (!access.disableApplication(request.params.id)) return issue(reply, 404, "app_not_found");
    return reply.code(204).send();
  });
}
