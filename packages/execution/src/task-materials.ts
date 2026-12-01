import { isArtifactImage, maxUploadBytes, type ToolDefinition } from "@hyperbot/contracts";
import type { ArtifactStore, AttachmentTextReader, BoundTool, ScopedToolProvider, ToolContext, ToolResult, ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import { imageMediaType } from "@hyperbot/persistence/artifact-media";

const artifactId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const maxOffset = 100_000;
const pageSize = 1_000;
const readArtifact = {
  name: "read_artifact", version: "1", effect: "read",
  description: "Inspect an explicitly attached image or read an attached text file by ID. Use this before opening the attachment on the desktop. If next_offset is set, call again at that offset. For other binary attachments use computer_stage_artifact when available.",
  parameters: { type: "object", additionalProperties: false, required: ["artifact_id"],
    properties: { artifact_id: artifactId, offset: { type: "integer", minimum: 0, maximum: maxOffset } } },
} satisfies ToolDefinition;

export class HandoffTools implements ScopedToolProvider {
  constructor(private store: RuntimeStore) {}

  definitions(scope: ToolScope): BoundTool[] {
    const targets = scope.groupId ? this.store.handoffTargets(scope.runId) : undefined;
    const first = targets?.bots[0];
    if (!targets || !first) return [];
    const recipient = targets.assigned
      ? { const: first.id }
      : { enum: targets.bots.map(({ id }) => id),
        description: `Choose the requested teammate's ID from this JSON roster: ${JSON.stringify(targets.bots)}` };
    return [{ binding: targets.assigned ? `handoff:${first.id}` : "handoff:group", definition: {
      name: "delegate", version: "1", effect: "handoff",
      description: targets.assigned
        ? `Hand off once to the authorized Bot ${first.name} (ID ${first.id}). Finish your stage first. Provide the next task, a brief summary, and the IDs of the exact files to pass. A successful handoff ends your stage.`
        : "Ask one eligible teammate to speak or take over in this group when the user requests it or the task calls for that teammate. Use public_reply for work the user asked you to show before the teammate takes over. The teammate receives the instruction and replies as itself. Use an empty file list when no files are needed. A successful handoff ends your stage.",
      parameters: { type: "object", additionalProperties: false, required: ["bot_id", "instruction", "summary", "artifact_ids"],
        properties: {
          bot_id: { type: "string", ...recipient },
          instruction: { type: "string", minLength: 1, maxLength: 4_000, pattern: "\\S" },
          summary: { type: "string", minLength: 1, maxLength: 12_000, pattern: "\\S" },
          artifact_ids: { type: "array", maxItems: 8, uniqueItems: true, items: artifactId },
          ...(!targets.assigned ? { public_reply: { type: "string", minLength: 1, maxLength: 12_000, pattern: "\\S",
            description: "Your user-visible contribution, such as the complete draft the user asked you to write before a teammate reviews it." } } : {}),
        } },
    } }];
  }

  async execute(_tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();
    return { content: "Delegation requested.", delegation: {
      botId: parameters.bot_id as string,
      instruction: (parameters.instruction as string).trim(), summary: (parameters.summary as string).trim(),
      artifactIds: parameters.artifact_ids as string[],
      ...(typeof parameters.public_reply === "string" && { publicReply: parameters.public_reply.trim().toWellFormed() }),
    } };
  }
}

export class AttachmentTools implements ScopedToolProvider {
  constructor(private store: RuntimeStore, private artifacts: ArtifactStore, private reader?: AttachmentTextReader) {}

  definitions(scope: ToolScope): BoundTool[] {
    if (!this.store.authorizedInputArtifacts(scope.runId).length) return [];
    return [this.reader ? {
      binding: JSON.stringify(["read-input-artifact", this.reader.id, this.reader.version]),
      definition: { ...readArtifact,
        description: "Inspect an attached image or read a file by ID, including PDF, DOCX, XLSX, PPTX, ZIP, MP3, and WAV. A ZIP lists its entries by default. To read one supported ZIP file, pass its exact path as member. If next_offset is set, continue at that offset with the same member. Use the desktop for unsupported files.",
        parameters: { ...readArtifact.parameters, properties: { ...readArtifact.parameters.properties,
          member: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^\\x00-\\x1f\\x7f]+$" },
        } },
      },
    } : { binding: "read-input-artifact", definition: readArtifact }];
  }

  async execute(_tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();

    const file = this.store.authorizedInputArtifacts(context.runId).find(({ id }) => id === parameters.artifact_id);
    if (!file) throw new Error("Artifact is unavailable to this task");
    const { id, name, size, mediaType } = file;
    const reference = Object.freeze({ id, name, size, mediaType });
    const reader = !isArtifactImage(mediaType) && this.reader?.supports(reference) ? this.reader : undefined;
    const member = parameters.member as string | undefined;
    if (member !== undefined && (!reader || !name.toLowerCase().endsWith(".zip"))) {
      return { content: "The member parameter requires a supported ZIP attachment." };
    }
    const offset = (parameters.offset ?? 0) as number;
    const binary = !reader && mediaType === "application/octet-stream";
    const binaryHint = () => ({ content: JSON.stringify({ media_type: mediaType, size,
      message: "Binary attachment. Use computer_stage_artifact to copy it to the Bot's desktop." }) });
    if (binary && !/\.(?:py|js|mjs|cjs|jsx|ts|tsx|java|c|h|cpp|hpp|rs|go|rb|sh|sql|toml|ini|jsonld|jsonl|ndjson|pdb)$/i.test(name)) return binaryHint();
    // A UTF-8 scalar occupies at most four bytes. Keep oversized binary files on
    // the desktop path if their text cannot possibly fit the addressable pages.
    const addressableCharacters = maxOffset + pageSize;
    if (binary && size > 4 * addressableCharacters + 3) return binaryHint();
    const bytes = this.store.tools.readContent(this.artifacts, file);
    if (!bytes) throw new Error("The artifact file could not be read");
    if (reader) {
      const page = await reader.read(reference, bytes, offset, context.signal, member, context.runId);
      context.signal.throwIfAborted();
      if (!this.store.inputArtifactContextAvailable(context.runId, [id])) throw new Error("Artifact is unavailable to this task");
      if (typeof page?.text !== "string" || page.text.length > 2 * pageSize || Array.from(page.text).length > pageSize
          || (page.nextOffset !== null && (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset || page.nextOffset > maxOffset))) {
        throw new Error("Invalid attachment text page");
      }
      const result = { text: page.text.toWellFormed(), next_offset: page.nextOffset };
      if (!page.preview) return { content: JSON.stringify(result) };
      if (page.preview.byteLength > maxUploadBytes || !imageMediaType(page.preview)) throw new Error("Invalid attachment preview");
      return {
        content: JSON.stringify({ ...result, preview: "The first PDF page is provided as an image alongside this tool result." }),
        image: page.preview,
        imageFallbackContent: JSON.stringify({ ...result, preview: "The selected model cannot see the PDF page preview. Use the extracted text or explain that a vision-capable model is needed." }),
      };
    }
    if (isArtifactImage(file.mediaType)) {
      if (imageMediaType(bytes) !== file.mediaType) throw new Error("Invalid image content");
      if (bytes.byteLength > maxUploadBytes) return { content: "This image exceeds the 8 MiB inspection limit. Ask the user for a smaller image." };
      return { content: `Attached image: ${file.name}`, image: bytes };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: binary }).decode(bytes);
    } catch {
      return binaryHint();
    }
    if (binary && /[\x00-\x08\x0b\x0e-\x1f\x7f]/u.test(text)) return binaryHint();
    const characters = Array.from(text);
    if (binary && characters.length > addressableCharacters) return binaryHint();
    const end = Math.min(offset + pageSize, characters.length);
    return { content: JSON.stringify({ text: characters.slice(offset, end).join(""),
      next_offset: end < characters.length ? end : null }) };
  }
}
