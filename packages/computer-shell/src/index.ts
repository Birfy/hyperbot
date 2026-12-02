import { desktopShellTimeoutMs, maxShellCommandLength, parseShellCommand } from "@hyperbot/computer-protocol";
import { platformServices } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

const definition = {
  name: "computer_shell", version: "1", effect: "desktop",
  description: "Run a non-interactive Bash command as the desktop user on this Bot's computer. The bundled desktop includes curl and python3 with Pillow. curl reports HTTP status and content type on stderr by default; override --connect-timeout and --max-time when needed. Each call starts in the same task directory on the desktop volume. Save large responses to a file and inspect the file in later calls. The receipt includes cwd, exitCode, stdout, stderr, and truncation flags. Use computer_export_file for an approved copy from this directory into the task, then read_artifact with the returned ID to inspect a document.",
  parameters: { type: "object", additionalProperties: false, required: ["command"],
    properties: { command: { type: "string", minLength: 1, maxLength: maxShellCommandLength } } },
} as const;

export function computerShellPlugin(): HyperbotPlugin {
  const service = platformServices.computerShell;
  return { id: service.id, version: "1", provides: [service], activate(host) {
    host.provide(service, { definition, timeoutMs: desktopShellTimeoutMs + 15_000,
      async execute(parameters, run) {
        const command = parseShellCommand(parameters.command);
        return { content: command ? await run(command) : '{"status":"invalid_request"}' };
      },
    });
  } };
}
