import type { ToolDefinition } from "@hyperbot/contracts";
import { toolServices, type ScopedToolProvider } from "@hyperbot/core";
import { type HyperbotPlugin } from "@hyperbot/runtime";
import { defaultLocalWorkspace, runLocalBash, type LocalBashMode } from "./local.js";

const modes = new Set<LocalBashMode>(["read-only", "workspace-write", "danger-full-access"]);

const localBash = {
  name: "local_bash",
  version: "1",
  effect: "read",
  description:
    "Run a Bash command on the host under OS process confinement from DeepSeek Harness (Linux bubblewrap or Landlock, macOS Seatbelt, Windows restricted token). Default mode is workspace-write: the command can read broadly but may only write under HYPERBOT_LOCAL_WORKSPACE (or the process working directory). If no confinement runner is available, the tool fails closed and does not run unconfined. Set mode to danger-full-access only when unrestricted host access is explicitly required. Prefer sandbox_bash when the Docker image hyperbot-sandbox:python3.12 is installed.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string", minLength: 1, maxLength: 12_000 },
      mode: {
        type: "string",
        enum: ["read-only", "workspace-write", "danger-full-access"],
        description:
          "File-effect mode. workspace-write (default) confines writes to the workspace. read-only denies host writes. danger-full-access runs without OS confinement.",
      },
    },
  },
} satisfies ToolDefinition;

/** Host Bash under DSH OS confinement. Offered like Docker sandbox read tools when local-tools are enabled. */
export function localBashToolsPlugin(options: {
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
} = {}): HyperbotPlugin {
  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? defaultLocalWorkspace(env);
  return {
    id: "local-bash-tools",
    version: "1",
    contributes: [toolServices.scoped],
    activate(host) {
      const provider: ScopedToolProvider = {
        implementation: { id: "dsh-local-bash", version: "1" },
        timeoutMs: () => 75_000,
        definitions: () => [{ definition: localBash, binding: "local_bash" }],
        async execute(_tool, parameters, { signal }) {
          signal.throwIfAborted();
          const mode = parameters.mode === undefined ? "workspace-write" : parameters.mode;
          if (typeof mode !== "string" || !modes.has(mode as LocalBashMode)) {
            return {
              content: JSON.stringify({
                status: "invalid_request",
                next: "Set mode to read-only, workspace-write, or danger-full-access.",
              }),
            };
          }
          if (typeof parameters.command !== "string") {
            return {
              content: JSON.stringify({
                status: "invalid_request",
                next: "Supply a Bash command up to 12,000 characters.",
              }),
            };
          }
          const result = await runLocalBash({
            command: parameters.command,
            workspaceRoot,
            mode: mode as LocalBashMode,
            signal,
          });
          return { content: JSON.stringify(result) };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}

export { localBash as localBashToolDefinition };
