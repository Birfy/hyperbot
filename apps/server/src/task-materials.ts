import { isArtifactImage, type ToolDefinition } from "@hyperbot/contracts";
import type { ArtifactStore, BoundTool, ScopedToolProvider, ToolContext, ToolResult, ToolScope } from "@hyperbot/core";
import type { Store } from "./store.js";
import { imageMediaType } from "./artifact-media.js";
import { maxComputerFrameBytes } from "./computer-frame.js";

const artifactId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const readArtifact = {
  name: "read_artifact", version: "1", effect: "read",
  description: "Read an explicitly attached text file or image by ID. If next_offset is set, call again at that offset. For other binary attachments use computer_stage_artifact when available.",
  parameters: { type: "object", additionalProperties: false, required: ["artifact_id"],
    properties: { artifact_id: artifactId, offset: { type: "integer", minimum: 0, maximum: 100_000 } } },
} satisfies ToolDefinition;

export class TaskMaterialTools implements ScopedToolProvider {
  constructor(private store: Store, private artifacts: ArtifactStore) {}

  definitions(scope: ToolScope): BoundTool[] {
    const offers: BoundTool[] = [];
    const target = scope.groupId ? this.store.handoffTarget(scope.runId) : undefined;
    if (target) offers.push({ binding: `handoff:${target.id}`, definition: {
      name: "delegate", version: "1", effect: "handoff",
      description: `Hand off once to the authorized Bot ${target.name} (ID ${target.id}). Finish your stage first. Provide the next task, a brief summary, and the IDs of the exact files to pass. A successful handoff ends your stage.`,
      parameters: { type: "object", additionalProperties: false, required: ["bot_id", "instruction", "summary", "artifact_ids"],
        properties: {
          bot_id: { type: "string", const: target.id },
          instruction: { type: "string", minLength: 1, maxLength: 4_000, pattern: "\\S" },
          summary: { type: "string", minLength: 1, maxLength: 12_000, pattern: "\\S" },
          artifact_ids: { type: "array", maxItems: 8, uniqueItems: true, items: artifactId },
        } },
    } });
    if (this.store.authorizedInputArtifacts(scope.runId).length) offers.push({ binding: "read-input-artifact", definition: readArtifact });
    return offers;
  }

  async execute(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();
    if (tool.definition.name === "delegate") return { content: "Delegation requested.", delegation: {
      botId: parameters.bot_id as string,
      instruction: (parameters.instruction as string).trim(), summary: (parameters.summary as string).trim(),
      artifactIds: parameters.artifact_ids as string[],
    } };

    const file = this.store.authorizedInputArtifacts(context.runId).find(({ id }) => id === parameters.artifact_id);
    if (!file) throw new Error("Artifact is unavailable to this task");
    if (file.mediaType === "application/octet-stream") return { content: JSON.stringify({
      media_type: file.mediaType, size: file.size, message: "Binary attachment. Use computer_stage_artifact to copy it to the Bot's desktop.",
    }) };
    const offset = (parameters.offset ?? 0) as number;
    const bytes = this.store.tools.readContent(this.artifacts, file);
    if (!bytes) throw new Error("The artifact file could not be read");
    if (isArtifactImage(file.mediaType)) {
      if (imageMediaType(bytes) !== file.mediaType) throw new Error("Invalid image content");
      if (bytes.byteLength > maxComputerFrameBytes) return { content: "This image is too large for direct model inspection. Use computer_stage_artifact if available or ask for a smaller image." };
      return { content: `Attached image: ${file.name}`, image: bytes };
    }
    const characters = Array.from(new TextDecoder().decode(bytes));
    const end = Math.min(offset + 1_000, characters.length);
    return { content: JSON.stringify({ text: characters.slice(offset, end).join(""),
      next_offset: end < characters.length ? end : null }) };
  }
}
