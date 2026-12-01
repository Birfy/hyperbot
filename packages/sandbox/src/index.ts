import type { ToolDefinition } from "@hyperbot/contracts";
import { toolServices, type ToolProvider } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { dockerPythonRunner } from "./docker.js";

export interface SandboxRequest {
  code: string;
  inputs: { name: string; data: string }[];
  output?: string;
}

export interface SandboxResult {
  status: "completed" | "timed_out";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  file?: string;
}

export interface SandboxRunner {
  readonly id: string;
  run(request: SandboxRequest, signal: AbortSignal): Promise<SandboxResult>;
}

export const sandboxRunnerService = pluginService<SandboxRunner>("task-sandbox-runner");
const maxCombinedInput = 2 * 1024 * 1024;
const maxOutput = 256 * 1024;
const inputs = { type: "array", maxItems: 4, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128 } };
const code = { type: "string", minLength: 1, maxLength: 12_000 };
const filename = "[A-Za-z0-9][A-Za-z0-9 _.()-]{0,119}";
const outputName = new RegExp(`^${filename}$`);
const calculate = {
  name: "sandbox_python", version: "1", effect: "read",
  description: "Run Python in an isolated task sandbox to verify a calculation. Pass explicitly attached artifact IDs. Read staged files in inputs/ and print the verified result. Networking is unavailable.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs }, required: ["code"], additionalProperties: false },
} satisfies ToolDefinition;
const exportFile = {
  name: "sandbox_python_file", version: "1", effect: "write",
  description: "With approval, run Python in an isolated task sandbox and deliver one generated file. Read scoped files in inputs/ and write the requested filename under output/.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs, filename: { type: "string", pattern: `^${filename}$` } },
    required: ["code", "filename"], additionalProperties: false },
} satisfies ToolDefinition;

export function dockerPythonSandboxPlugin(options: { cli?: string; image: string }): HyperbotPlugin {
  return {
    id: "docker-task-sandbox", version: "1", provides: [sandboxRunnerService],
    async activate(host) { host.provide(sandboxRunnerService, await dockerPythonRunner(options)); },
  };
}

export function sandboxToolsPlugin(): HyperbotPlugin {
  const { store, artifacts } = persistenceServices;
  return {
    id: "task-sandbox-tools", version: "1",
    requires: [sandboxRunnerService, store, artifacts], contributes: [toolServices.registered],
    activate(host) {
      const state = host.require(store);
      const storage = host.require(artifacts);
      const runner = host.require(sandboxRunnerService);
      const provider: ToolProvider = {
        implementation: { id: runner.id, version: "1" },
        definitions: () => [calculate, exportFile],
        async execute(name, parameters, { runId, signal }) {
          signal.throwIfAborted();
          const output = name === exportFile.name ? parameters.filename : undefined;
          if (typeof parameters.code !== "string" || parameters.code.length > 12_000
            || (name === exportFile.name && (typeof output !== "string" || !outputName.test(output)))) {
            return { content: JSON.stringify({ status: "invalid_request" }) };
          }
          const ids = parameters.artifact_ids ?? [];
          if (!Array.isArray(ids) || ids.length > 4 || new Set(ids).size !== ids.length
            || ids.some(id => typeof id !== "string")) {
            return { content: JSON.stringify({ status: "invalid_artifact_ids" }) };
          }
          const authorized = state.authorizedInputArtifacts(runId);
          const staged: SandboxRequest["inputs"] = [];
          let bytes = 0;
          for (const id of ids) {
            const file = authorized.find(artifact => artifact.id === id);
            if (!file || (bytes += file.size) > maxCombinedInput) {
              return { content: JSON.stringify({ status: "input_unavailable_or_too_large" }) };
            }
            const data = state.tools.readContent(storage, file);
            if (!data) return { content: JSON.stringify({ status: "input_unavailable_or_too_large" }) };
            const safe = file.name.replace(/[^A-Za-z0-9 _.()-]/g, "_").slice(0, 100);
            staged.push({ name: `${staged.length + 1}-${safe}`, data: Buffer.from(data).toString("base64") });
          }
          try {
            const { file, ...result } = await runner.run({
              code: parameters.code, inputs: staged, ...(typeof output === "string" && { output }),
            }, signal);
            const content = JSON.stringify({ ...result, inputs: staged.map(item => item.name) });
            if (typeof output === "string" && file !== undefined && result.status === "completed" && result.exitCode === 0) {
              const data = Buffer.from(file, "base64");
              if (data.length <= maxOutput) return { content, artifact: { name: output, mediaType: "application/octet-stream", bytes: data } };
            }
            return { content: typeof output === "string" && result.exitCode === 0
              ? JSON.stringify({ ...result, status: "output_unavailable" }) : content };
          } catch {
            signal.throwIfAborted();
            return { content: JSON.stringify({ status: "sandbox_unavailable" }) };
          }
        },
      };
      host.contribute(toolServices.registered, provider);
    },
  };
}
