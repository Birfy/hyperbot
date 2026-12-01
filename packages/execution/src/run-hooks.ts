import { createHash } from "node:crypto";
import { runHookServices, type ResolveRunHooks } from "@hyperbot/core";
import type { activatePlugins } from "@hyperbot/runtime";

const toolName = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function runHooksFromPlugins(host: Awaited<ReturnType<typeof activatePlugins>>): ResolveRunHooks | undefined {
  const providers = host.collect(runHookServices.policies);
  if (!providers.length) return;
  for (const { owner, value } of providers) {
    if (typeof value !== "function") throw new Error(`Invalid run hook provider in plugin ${owner.id}`);
  }
  return (scope, offeredTools) => {
    const input = Object.freeze({ ...scope });
    const toolsOffered = Object.freeze([...offeredTools]);
    const guidance: string[] = [];
    const denied = new Set<string>();
    const owners = [];
    for (const { owner, value } of providers) {
      const result = value(input, toolsOffered);
      if (result === undefined) continue;
      const { guidance: parts = [], deniedTools: tools = [] } = result;
      if (!Array.isArray(parts) || parts.some((part) => typeof part !== "string" || !part.trim() || part.length > 600)
        || !Array.isArray(tools) || tools.some((name) => typeof name !== "string" || !toolName.test(name))) {
        throw new Error(`Invalid run hooks returned by plugin ${owner.id}`);
      }
      if (!parts.length && !tools.length) continue;
      if (guidance.length + parts.length > 8) throw new Error("Too many before-model hook instructions for one run");
      guidance.push(...parts);
      for (const tool of tools) denied.add(tool);
      if (denied.size > 32) throw new Error("Too many before-tool hook restrictions for one run");
      owners.push(owner);
    }
    if (!owners.length) return;
    const deniedTools = [...denied].sort();
    const revision = createHash("sha256").update(JSON.stringify([owners, guidance, deniedTools])).digest("hex");
    return { revision, guidance, deniedTools };
  };
}
