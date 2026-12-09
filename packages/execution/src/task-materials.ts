import { isArtifactImage, maxUploadBytes, type ToolDefinition } from "@hyperbot/contracts";
import type { ArtifactStore, AttachmentTextReader, BoundTool, ScopedToolProvider, ToolContext, ToolResult, ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import { imageMediaType } from "@hyperbot/persistence/artifact-media";

const artifactId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const maxOffset = 100_000;
const pageSize = 1_000;
export const hostedAttachmentToolName = "read_hyperbot_artifact";
const readArtifact = {
  name: "read_artifact", version: "1", effect: "read", discovery: "eager",
  // Hosted discovery may defer other native tools until tool_search. Attachment
  // reading stays on the first model call, including the read_hyperbot_artifact alias.
  description: "Read a task attachment by ID, including PDFs, Office documents, text, and images. For document summaries start with this tool and use next_offset for additional text. Use the desktop for files that need a desktop app.",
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

  timeoutMs(_name: string, parameters: Readonly<Record<string, unknown>>, runId: string) {
    const file = this.store.authorizedInputArtifacts(runId).find(item => item.id === parameters.artifact_id);
    return file && this.reader?.supports(file) ? this.reader.timeoutMs?.(file) : undefined;
  }

  definitions(scope: ToolScope): BoundTool[] {
    const tools = this.store.tools;
    const enabled = tools.enabled(scope.botId);
    const submitted = scope.hostExecution?.toolCatalog ? this.store.hostSubmittedTools?.(scope.runId) ?? [] : [];
    const hostOwnsReaderName = submitted.some(tool => tool.name === readArtifact.name);
    if (hostOwnsReaderName && submitted.some(tool => tool.name === hostedAttachmentToolName)) return [];
    // Hosted web tools can create an attachment after the initial tool list is frozen.
    const hostedWebAttachments = scope.hostExecution && (enabled.has("web_search") || enabled.has("fetch_webpage"));
    if (!hostOwnsReaderName && !hostedWebAttachments && !this.store.authorizedInputArtifacts(scope.runId).length
        && !tools.artifacts(scope.runId, true, true).length
        && !enabled.has("sandbox_python") && !enabled.has("computer_read_task_file")) return [];

    // Advertise the alias before the model's first call. A native tool can create
    // an attachment later, after the host's tool names and bindings are frozen.
    const aliasNote = hostOwnsReaderName ? "Read a Hyperbot task attachment, including files produced by native tools. " : "";
    const definition = hostOwnsReaderName ? {
      ...readArtifact, name: hostedAttachmentToolName, description: aliasNote + readArtifact.description,
    } : readArtifact;
    return [this.reader ? {
      binding: JSON.stringify(["read-input-artifact", this.reader.id, this.reader.version]),
      definition: { ...definition,
        description: aliasNote + "Inspect an attached image or read a file by ID, including PDF, DOCX, XLSX, PPTX, ZIP, MP3, and WAV. A ZIP lists its entries by default. To read one supported ZIP file, pass its exact path as member. If next_offset is set, continue at that offset with the same member. For structured files, use an available sandbox tool with the artifact ID.",
        parameters: { ...readArtifact.parameters, properties: { ...readArtifact.parameters.properties,
          member: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^\\x00-\\x1f\\x7f]+$" },
        } },
      },
    } : { binding: "read-input-artifact", definition }];
  }

  async execute(_tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    context.signal.throwIfAborted();

    const local = this.store.tools.artifacts(context.runId, true, true).find(({ id }) => id === parameters.artifact_id);
    const file = local ?? this.store.authorizedInputArtifacts(context.runId).find(({ id }) => id === parameters.artifact_id);
    if (!file) throw new Error("Artifact is unavailable to this task");
    const { id, name, size, mediaType } = file;
    const reference = Object.freeze({ id, name, size, mediaType });
    const reader = !isArtifactImage(mediaType) && this.reader?.supports(reference) ? this.reader : undefined;
    const member = parameters.member as string | undefined;
    if (member !== undefined && (!reader || !name.toLowerCase().endsWith(".zip"))) {
      return { content: "The member parameter requires a supported ZIP attachment." };
    }
    if (!reader && mediaType === "application/octet-stream") return { content: JSON.stringify({
      media_type: file.mediaType, size: file.size, message: "Binary attachment. Pass this artifact ID to an available sandbox tool to inspect its contents. Stage it on the Bot desktop if a visual application is required.",
    }) };
    const offset = (parameters.offset ?? 0) as number;
    const bytes = this.store.tools.readContent(this.artifacts, file);
    if (!bytes) throw new Error("The artifact file could not be read");
    if (reader) {
      const page = await reader.read(reference, bytes, offset, context.signal, member, context.runId);
      context.signal.throwIfAborted();
      if (!local && !this.store.inputArtifactContextAvailable(context.runId, [id])) throw new Error("Artifact is unavailable to this task");
      const textLimit = size > maxUploadBytes && name.toLowerCase().endsWith(".pdf") ? 6000 : pageSize;
      if (typeof page?.text !== "string" || page.text.length > 2 * textLimit || Array.from(page.text).length > textLimit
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
    const characters = Array.from(new TextDecoder().decode(bytes));
    const end = Math.min(offset + pageSize, characters.length);
    return { content: JSON.stringify({ text: characters.slice(offset, end).join(""),
      next_offset: end < characters.length ? end : null }) };
  }
}
