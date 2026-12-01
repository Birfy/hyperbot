import type { ExecutionRequest } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

export const awaitingTeam = `EXISTS (
  SELECT 1 FROM group_team_tasks task JOIN runs draft ON draft.id = task.draft_id
  WHERE task.coordinator_id = runs.id AND task.decision <> 'superseded' AND draft.state IN ('queued', 'running')
)`;

export class GroupTeamStore {
  constructor(private db: Sqlite) {}

  record(coordinatorId: string, draftId: string, policy: Readonly<{ id: string; version: string }>, tools: readonly string[], revision = 0) {
    this.db.prepare("INSERT INTO group_team_tasks (coordinator_id, draft_id, policy_id, policy_version, allowed_tools, revision) VALUES (?, ?, ?, ?, ?, ?)")
      .run(coordinatorId, draftId, policy.id, policy.version, JSON.stringify(tools), revision);
  }

  task(draftId: string) {
    return this.db.get<{ coordinatorId: string; policyId: string; policyVersion: string; tools: string; revision: number }>(
      "SELECT coordinator_id AS coordinatorId, policy_id AS policyId, policy_version AS policyVersion, allowed_tools AS tools, revision FROM group_team_tasks WHERE draft_id = ?",
      draftId);
  }

  decide(draftId: string, decision: "accepted" | "rejected" | "superseded") {
    this.db.prepare("UPDATE group_team_tasks SET decision = ? WHERE draft_id = ? AND decision = 'pending'").run(decision, draftId);
  }

  draftIds(coordinatorId: string): string[] {
    return this.db.all<{ id: string }>("SELECT draft_id AS id FROM group_team_tasks WHERE coordinator_id = ? ORDER BY rowid", coordinatorId)
      .map(({ id }) => id);
  }

  progress(coordinatorId: string) {
    const row = this.db.get<{ total: number; completed: number; unavailable: number }>(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(draft.state = 'succeeded' AND task.decision = 'accepted'), 0) AS completed,
        COALESCE(SUM(draft.state IN ('failed', 'interrupted') OR task.decision = 'rejected'), 0) AS unavailable
      FROM group_team_tasks task JOIN runs draft ON draft.id = task.draft_id WHERE task.coordinator_id = ? AND task.decision <> 'superseded'`, coordinatorId)!;
    return row.total ? row : undefined;
  }

  drafts(coordinatorId: string, authorized: (id: string) => boolean): NonNullable<ExecutionRequest["teamDrafts"]> {
    return this.db.all<{ name: string; state: string; output: string | null; id: string; decision: string }>(`
      SELECT bot.name, draft.state, draft.output, draft.id, task.decision FROM group_team_tasks task
      JOIN runs draft ON draft.id = task.draft_id JOIN bots bot ON bot.id = draft.bot_id
      WHERE task.coordinator_id = ? AND task.decision <> 'superseded' ORDER BY task.rowid`, coordinatorId)
      .map(({ name, state, output, id, decision }) => state === "succeeded" && decision === "accepted" && output && authorized(id)
        ? { author: name.slice(0, 80).toWellFormed(), output: output.slice(0, 3000).toWellFormed(), status: "available" }
        : { author: name.slice(0, 80).toWellFormed(), status: "unavailable" });
  }
}
