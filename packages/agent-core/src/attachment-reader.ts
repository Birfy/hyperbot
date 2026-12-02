import { extname } from "node:path";
import { agentServices, toolServices } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

function formatOf(name: string) {
  const extension = extname(name).toLowerCase().slice(1);
  if (extension === "pdf" || extension === "docx" || extension === "xlsx" || extension === "pptx" || extension === "zip"
      || extension === "mp3" || extension === "wav") return extension;
}

export function nativeAttachmentReaderPlugin(): HyperbotPlugin {
  return {
    id: "agent-core-attachment-reader", version: "2",
    requires: [agentServices.runtime], provides: [toolServices.attachmentReader],
    activate(host) {
      const runtime = host.require(agentServices.runtime);
      const readAttachment = runtime.readAttachment?.bind(runtime);
      if (!readAttachment) throw new Error("The Agent Core runtime does not provide native document reading");
      host.provide(toolServices.attachmentReader, {
        id: "agent-core-attachment-reader", version: "2",
        timeoutMs: ({ name }) => /\.(mp3|wav)$/i.test(name) ? 127_000 : undefined,
        supports: ({ name, mediaType }) => mediaType === "application/octet-stream" && !!formatOf(name),
        read({ name }, bytes, offset, signal, member, scope) {
          const format = formatOf(name);
          if (!format) throw new Error("Unsupported document format");
          return readAttachment(format, bytes, offset, signal, member, scope);
        },
      });
    },
  };
}
