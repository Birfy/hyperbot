import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { field, issue, value } from "./http.js";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolPause } from "@hyperbot/persistence/tool-store";

declare module "fastify" {
  interface FastifyContextConfig { workspaceInvitationAcceptance?: boolean }
}

function administrativeWorkspace(store: RuntimeStore, { principal }: FastifyRequest) {
  if (!principal.scopes.includes("workspace")) return undefined;
  const workspace = store.workspaces.profile(principal.userId);
  return workspace?.role === "admin" && store.access.isHuman(principal.userId) ? workspace : undefined;
}

export function issueInvitation(store: RuntimeStore, workspaceId: string, issuer: string, body: unknown, reply: FastifyReply) {
  const name = field(body, "name", 100);
  const applicationId = field(body, "applicationId", 64);
  const role = value(body, "role") ?? "member";
  if (!name || !applicationId || (role !== "member" && role !== "admin")) return issue(reply, 400, "invalid_invitation");
  const invitation = store.workspaces.invite(workspaceId, applicationId, name, role, issuer);
  return invitation ? reply.code(201).send(invitation) : issue(reply, 404, "workspace_application_not_found");
}

export function registerWorkspaceApi(app: FastifyInstance, store: RuntimeStore, stop: (id: string, pause?: ToolPause) => void) {
  app.get("/v1/workspace", async ({ principal }, reply) =>
    store.workspaces.profile(principal.userId) ?? issue(reply, 404, "workspace_not_found"));

  app.get("/v1/workspace/members", async (request, reply) => {
    const workspace = administrativeWorkspace(store, request);
    return workspace ? store.workspaces.members(workspace.id) : issue(reply, 403, "workspace_admin_required");
  });
  app.get("/v1/workspace/applications", async (request, reply) => {
    const workspace = administrativeWorkspace(store, request);
    return workspace ? store.access.listApplications(workspace.id) : issue(reply, 403, "workspace_admin_required");
  });

  app.get("/v1/workspace/invitations", async (request, reply) => {
    const workspace = administrativeWorkspace(store, request);
    return workspace ? store.workspaces.invitations(workspace.id) : issue(reply, 403, "workspace_admin_required");
  });
  app.post("/v1/workspace/invitations", async (request, reply) => {
    const workspace = administrativeWorkspace(store, request);
    return workspace ? issueInvitation(store, workspace.id, request.principal.userId, request.body, reply)
      : issue(reply, 403, "workspace_admin_required");
  });
  app.delete<{ Params: { id: string } }>("/v1/workspace/invitations/:id", async (request, reply) => {
    const workspace = administrativeWorkspace(store, request);
    if (!workspace) return issue(reply, 403, "workspace_admin_required");
    if (!store.workspaces.revoke(workspace.id, request.params.id)) return issue(reply, 404, "invitation_not_found");
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>("/v1/workspace/members/:id", async (request, reply) => {
    const workspace = administrativeWorkspace(store, request);
    if (!workspace) return issue(reply, 403, "workspace_admin_required");
    if (request.params.id === request.principal.userId) return issue(reply, 409, "cannot_remove_current_admin");
    const runs = store.removeWorkspaceMember(workspace.id, request.params.id);
    if (!runs) return issue(reply, 404, "member_not_found");
    for (const { runId, pause } of runs) stop(runId, pause);
    return reply.code(204).send();
  });

  app.post("/v1/invitations/accept", { config: { workspaceInvitationAcceptance: true }, bodyLimit: 4096 }, async ({ body, headers }, reply) => {
    const token = field(body, "token", 64);
    const accepted = token && store.workspaces.accept(token, headers.origin);
    if (accepted === "origin_not_allowed") return issue(reply, 403, accepted);
    return accepted ? reply.code(201).send(accepted) : issue(reply, 404, "invitation_unavailable");
  });
}
