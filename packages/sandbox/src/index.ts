import type { ToolDefinition } from "@hyperbot/contracts";
import { toolServices, type ToolProvider } from "@hyperbot/core";
import { imageMediaType } from "@hyperbot/persistence/artifact-media";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { defaultOutputBytes, outputLimit } from "./output.js";
import { dockerPythonRunner } from "./docker.js";
import { packageParameter, parsePackages, type SandboxPackages } from "./packages.js";

export interface SandboxRequest {
  packages?: SandboxPackages;
  code: string;
  language?: "bash";
  inputs: { name: string; data: string }[];
  output?: string;
}

export interface SandboxResult {
  status: "completed" | "timed_out" | "package_install_failed";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  file?: string;
  outputSize?: number;
}

export interface SandboxRunner {
  readonly id: string;
  readonly supportsBash?: boolean;
  readonly supportsPackages?: boolean;
  run(request: SandboxRequest, signal: AbortSignal): Promise<SandboxResult>;
}

export const sandboxRunnerService = pluginService<SandboxRunner>("task-sandbox-runner");
export { hasDefaultSandboxImage } from "./docker.js";
const maxCombinedInput = 16 * 1024 * 1024;
const inputs = { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128 } };
const code = { type: "string", minLength: 1, maxLength: 12_000 };
const filename = "[A-Za-z0-9][A-Za-z0-9 _.()-]{0,119}";
const outputName = new RegExp(`^${filename}$`);
const sandboxRecovery = {
  invalid_request: "Supply a script up to 12,000 characters and use a simple filename if requesting output.",
  invalid_packages: "Check that the tool supports packages and supply valid apt or pip package names.",
  invalid_artifact_ids: "Supply up to eight distinct artifact IDs from this task.",
  input_unavailable_or_too_large: "Use accessible attachments or same-task artifacts within the 16 MiB combined limit.",
  sandbox_unavailable: "Report that the sandbox could not start or complete. Use another granted tool if appropriate.",
  timed_out: "Reduce the amount of work or split the script into smaller steps.",
  package_install_failed: "Check the package names and versions, or use already installed packages.",
};

function sandboxFailure(status: keyof typeof sandboxRecovery) {
  return { content: JSON.stringify({ status, next: sandboxRecovery[status] }) };
}
const calculate = {
  name: "sandbox_python", version: "3", effect: "read",
  description: "Run Python in an isolated task sandbox to verify a calculation. Pass up to eight attached or same-task generated artifact IDs (16 MiB total). Read staged files in inputs/ and print the verified result. To inspect a derived file in a later step, set intermediate_filename and write output/<that name>. The artifact ID is private to this task. PNG, JPEG and WebP files can be up to 8 MiB. For larger images crop to the relevant region or reduce the image size. Networking is unavailable.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs, intermediate_filename: { type: "string", pattern: "^" + filename + "$" } }, required: ["code"], additionalProperties: false },
} satisfies ToolDefinition;
const shell = {
  name: "sandbox_bash", version: "1", effect: "read",
  description: "Run a Bash script in the isolated task sandbox for command-line work. Pass the IDs of task attachments to make them available under inputs/. Networking is unavailable. Use web tools or a granted computer_shell for remote URLs.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs }, required: ["code"], additionalProperties: false },
} satisfies ToolDefinition;
const exportFile = {
  name: "sandbox_python_file", version: "1", effect: "write",
  description: "Generate a file with Python. Write output/<filename>. By default the returned artifact ID is private to this task for further analysis. Set delivery to conversation only when the user requested a downloadable file; that delivery requires approval.",
  parameters: { type: "object", properties: { code, artifact_ids: inputs, filename: { type: "string", pattern: "^" + filename + "$" }, delivery: { enum: ["task", "conversation"] } },
    required: ["code", "filename"], additionalProperties: false },
} satisfies ToolDefinition;

export function dockerPythonSandboxPlugin(options: { cli?: string; image?: string } = {}): HyperbotPlugin {
  return {
    id: "docker-task-sandbox", version: "1", provides: [sandboxRunnerService],
    async activate(host) { host.provide(sandboxRunnerService, await dockerPythonRunner(options)); },
  };
}

export function sandboxToolsPlugin({ defaultReadTools = false } = {}): HyperbotPlugin {
  const { store, artifacts } = persistenceServices;
  return {
    id: "task-sandbox-tools", version: "1",
    requires: [sandboxRunnerService, store, artifacts],
    contributes: defaultReadTools ? [toolServices.registered, toolServices.scoped] : [toolServices.registered],
    activate(host) {
      const state = host.require(store);
      const storage = host.require(artifacts);
      const runner = host.require(sandboxRunnerService);
      const withPackages = (tool: typeof calculate | typeof shell | typeof exportFile): ToolDefinition =>
        runner.supportsPackages ? { ...tool, version: "2",
          description: tool.description + " Declare missing tools or libraries in packages. Use them directly in code. The same task reuses its last installed set.",
          parameters: { ...tool.parameters,
          properties: { ...tool.parameters.properties, packages: packageParameter } } } : tool;
      const readTools = (runner.supportsBash ? [calculate, shell] : [calculate]).map(withPackages);
      const fileTool = withPackages(exportFile);
      const installedPackages = (runId: string) => {
        for (const receipt of state.tools.completedResultsWithArgument(runId,
          [calculate.name, shell.name, exportFile.name], "packages")) {
          // File delivery prefixes the receipt with the artifact ID.
          const payload = receipt.replace(/^Artifact ID: [^\n]+\n/, "");
          try {
            const previous = parsePackages(JSON.parse(payload).installedPackages);
            if (previous) return previous;
          } catch { /* Older or interrupted tool receipts can contain plain text. */ }
        }
      };
      const timeoutMs: ToolProvider["timeoutMs"] = (_, parameters, runId) =>
        runner.supportsPackages && (parameters.packages || installedPackages(runId)) ? 150_000 : undefined;
      const provider: ToolProvider = {
        implementation: { id: runner.id, version: "1" },
        timeoutMs,
        producesIntermediate: (name, parameters) => name === exportFile.name && parameters.delivery !== "conversation",
        definitions: () => defaultReadTools ? [fileTool] : [...readTools, fileTool],
        async execute(name, parameters, { runId, signal }) {
          signal.throwIfAborted();
          const output = name === exportFile.name ? parameters.filename : name === calculate.name ? parameters.intermediate_filename : undefined;
          if (typeof parameters.code !== "string" || parameters.code.length > 12_000
            || ((name === exportFile.name || output !== undefined) && (typeof output !== "string" || !outputName.test(output)))) {
            return sandboxFailure("invalid_request");
          }
          const packages = parameters.packages === undefined && runner.supportsPackages
            ? installedPackages(runId) : parsePackages(parameters.packages);
          if (parameters.packages !== undefined && (!runner.supportsPackages || !packages)) {
            return sandboxFailure("invalid_packages");
          }
          const ids = parameters.artifact_ids ?? [];
          if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length
            || ids.some(id => typeof id !== "string")) {
            return sandboxFailure("invalid_artifact_ids");
          }
          const authorized = [...state.authorizedInputArtifacts(runId), ...state.tools.artifacts(runId, true, true)];
          const staged: SandboxRequest["inputs"] = [];
          let bytes = 0;
          for (const id of ids) {
            const file = authorized.find(artifact => artifact.id === id);
            if (!file || (bytes += file.size) > maxCombinedInput) {
              return sandboxFailure("input_unavailable_or_too_large");
            }
            const data = state.tools.readContent(storage, file);
            if (!data) return sandboxFailure("input_unavailable_or_too_large");
            const safe = file.name.replace(/[^A-Za-z0-9 _.()-]/g, "_").slice(0, 100);
            staged.push({ name: `${staged.length + 1}-${safe}`, data: Buffer.from(data).toString("base64") });
          }
          try {
            const { file, outputSize, ...result } = await runner.run({
              code: parameters.code, inputs: staged, ...(packages && { packages }), ...(name === shell.name && { language: "bash" as const }),
              ...(typeof output === "string" && { output }),
            }, signal);
            const next = result.status !== "completed" ? sandboxRecovery[result.status]
              : result.exitCode !== 0 ? "Review stderr, correct the script, and verify its exit status." : undefined;
            const receipt = { ...result, inputs: staged.map(item => item.name), ...(next && { next }),
              ...(packages && result.status !== "package_install_failed" && { installedPackages: packages }) };
            const content = JSON.stringify(receipt);
            if (typeof output !== "string" || result.status !== "completed" || result.exitCode !== 0) return { content };
            const data = file === undefined ? undefined : Buffer.from(file, "base64");
            const image = data && imageMediaType(data);
            const limit = data && !image ? defaultOutputBytes : outputLimit(output);
            const size = data?.byteLength ?? outputSize;
            if (size !== undefined && size > limit) return { content: JSON.stringify({ ...receipt,
              status: "output_too_large", size_bytes: size, limit_bytes: limit,
              next: "Create a smaller file in output/. For a photo, crop the region of interest or save it as JPEG and set the matching filename." }) };
            if (!data) return { content: JSON.stringify({ ...receipt, status: "output_unavailable",
              next: "Write a regular file under output/ with the exact requested filename." }) };
            return { content, artifact: { name: output, mediaType: image || "application/octet-stream", bytes: data,
              ...((name === calculate.name || parameters.delivery !== "conversation") && { intermediate: true }) } };
          } catch {
            signal.throwIfAborted();
            return sandboxFailure("sandbox_unavailable");
          }
        },
      };
      host.contribute(toolServices.registered, provider);
      if (defaultReadTools) host.contribute(toolServices.scoped, {
        timeoutMs,
        implementation: { id: `${runner.id}-default-read`, version: "1" },
        definitions: () => readTools.map(definition => ({ definition, binding: runner.id })),
        execute: ({ definition }, parameters, context) => provider.execute(definition.name, parameters, context),
      });
    },
  };
}

export { localBashToolsPlugin, localBashToolDefinition } from "./local-tools.js";
export { runLocalBash, defaultLocalWorkspace, type LocalBashMode, type LocalBashResult } from "./local.js";
