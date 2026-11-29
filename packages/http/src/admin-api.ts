import type { FastifyInstance } from "fastify";
import { parseApplicationOrigin, type AppScope } from "@hyperbot/contracts";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolPause } from "@hyperbot/persistence/tool-store";
import { field, issue, value } from "./http.js";
import { localWorkspaceId } from "@hyperbot/persistence/access";
import { issueInvitation } from "./workspace-api.js";

const knownScopes: readonly AppScope[] = ["bots", "groups", "connections", "computers", "workspace"];

function parseOrigins(input: unknown): string[] | undefined {
  if (!Array.isArray(input) || input.length > 32) return undefined;
  const origins = input.map(parseApplicationOrigin);
  return origins.every((origin) => origin !== undefined) ? [...new Set(origins)] : undefined;
}

export function registerAdminApi(app: FastifyInstance, store: RuntimeStore, stop: (runId: string, pause?: ToolPause) => void) {
  const { access, workspaces } = store;
  app.register(async (admin) => {
    admin.addHook("onRequest", async ({ principal }, reply) => {
      if (principal.appId !== null) return issue(reply, 403, "owner_required");
    });

    admin.post("/users", async (request, reply) => {
      const name = field(request.body, "name", 100);
      if (!name) return issue(reply, 400, "invalid_name");
      const workspaceId = value(request.body, "workspaceId") === undefined ? localWorkspaceId : field(request.body, "workspaceId", 64);
      if (!workspaceId || !workspaces.get(workspaceId)) return issue(reply, 404, "workspace_not_found");
      return reply.code(201).send(access.createUser(name, workspaceId));
    });
    admin.get("/workspaces", async () => workspaces.list());
    admin.post("/workspaces", async ({ body }, reply) => {
      const name = field(body, "name", 100);
      return name ? reply.code(201).send(workspaces.create(name)) : issue(reply, 400, "invalid_name");
    });
    admin.post<{ Params: { id: string } }>("/workspaces/:id/invitations", async ({ params, principal, body }, reply) => {
      if (!workspaces.get(params.id)) return issue(reply, 404, "workspace_not_found");
      return issueInvitation(store, params.id, principal.userId, body, reply);
    });
    admin.post("/service-principals", async ({ body }, reply) => {
      const name = field(body, "name", 100);
      const rawOperator = value(body, "operatorId");
      const operator = field(body, "operatorId", 64);
      if (!name) return issue(reply, 400, "invalid_name");
      const workspaceId = value(body, "workspaceId") === undefined ? localWorkspaceId : field(body, "workspaceId", 64);
      if (!workspaceId || !workspaces.get(workspaceId)) return issue(reply, 404, "workspace_not_found");
      if (rawOperator != null && (!operator || !access.isHuman(operator) || access.workspaceOf(operator) !== workspaceId)) {
        return issue(reply, 400, "invalid_service_operator");
      }
      return reply.code(201).send(access.createServicePrincipal(name, operator ?? null, workspaceId));
    });
    admin.put<{ Params: { id: string } }>("/service-principals/:id/operator", async ({ params, body }, reply) => {
      const operator = value(body, "operatorId") === null ? null : field(body, "operatorId", 64);
      if (operator !== null && (!operator || !access.isHuman(operator))) return issue(reply, 400, "invalid_service_operator");
      const workspaceId = access.workspaceOf(params.id);
      if (!workspaceId || access.getUser(params.id)?.kind !== "service") return issue(reply, 404, "service_principal_not_found");
      if (operator && access.workspaceOf(operator) !== workspaceId) return issue(reply, 400, "invalid_service_operator");
      return access.setServiceOperator(params.id, operator) ?? issue(reply, 404, "service_principal_not_found");
    });
    admin.get("/apps", async () => access.listApplications());
    admin.post("/apps", async (request, reply) => {
      const name = field(request.body, "name", 100);
      const scopes = value(request.body, "scopes");
      const origins = value(request.body, "allowedOrigins");
      const allowedOrigins = parseOrigins(origins === undefined ? [] : origins);
      if (!name || !Array.isArray(scopes) || scopes.length < 1 || scopes.length > knownScopes.length
        || !scopes.every((scope): scope is AppScope => knownScopes.includes(scope)) || !allowedOrigins) {
        return issue(reply, 400, "invalid_application");
      }
      const workspaceId = value(request.body, "workspaceId") === undefined ? localWorkspaceId : field(request.body, "workspaceId", 64);
      if (!workspaceId || !workspaces.get(workspaceId)) return issue(reply, 404, "workspace_not_found");
      return reply.code(201).send(access.createApplication(name, [...new Set(scopes)], allowedOrigins, workspaceId));
    });
    admin.put<{ Params: { id: string } }>("/apps/:id/origins", async ({ params, body }, reply) => {
      const origins = parseOrigins(value(body, "allowedOrigins"));
      if (!origins) return issue(reply, 400, "invalid_application_origins");
      return access.setOrigins(params.id, origins) ?? issue(reply, 404, "app_not_found");
    });
    admin.get<{ Params: { id: string } }>("/apps/:id/credentials", async ({ params }, reply) =>
      access.listCredentials(params.id) ?? issue(reply, 404, "app_not_found"));
    admin.post<{ Params: { id: string } }>("/apps/:id/credentials", async ({ params, body }, reply) => {
      const userId = field(body, "userId", 64);
      const label = field(body, "label", 100);
      if (value(body, "label") !== undefined && !label) return issue(reply, 400, "invalid_credential_label");
      const issued = userId && access.issueCredential(params.id, userId, label ?? null);
      if (!issued) return issue(reply, 404, "app_or_user_not_found");
      return reply.code(201).send(issued);
    });
    admin.delete<{ Params: { id: string; credentialId: string } }>("/apps/:id/credentials/:credentialId", async ({ params }, reply) => {
      if (!access.revokeCredential(params.id, params.credentialId)) return issue(reply, 404, "credential_not_found");
      return reply.code(204).send();
    });
    admin.delete<{ Params: { id: string } }>("/apps/:id", async ({ params }, reply) => {
      const jobs = store.disableApplication(params.id);
      if (!jobs) return issue(reply, 404, "app_not_found");
      for (const { runId, pause } of jobs) stop(runId, pause);
      return reply.code(204).send();
    });
  }, { prefix: "/v1/admin" });
}
