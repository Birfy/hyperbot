import { toolServices, type ScopedToolProvider, type ToolProvider } from "@hyperbot/core";
import type { activatePlugins } from "@hyperbot/runtime";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function toolsFromPlugins(host: Awaited<ReturnType<typeof activatePlugins>>) {
  const bindings = new Map<ToolProvider | ScopedToolProvider, string>();
  const identities = new Set<string>();

  function bind<T extends ToolProvider | ScopedToolProvider>(provider: T, owner: Readonly<{ id: string; version: string }>): T {
    if (!provider || typeof provider.definitions !== "function" || typeof provider.execute !== "function") {
      throw new Error(`Invalid tool provider in plugin ${owner.id}`);
    }
    const identity = provider.implementation;
    if (identity && ![identity.id, identity.version].every((value) => typeof value === "string" && identifier.test(value))) {
      throw new Error("Versioned tool providers require a stable ID and version");
    }
    if (identity && identities.has(identity.id)) throw new Error(`Duplicate tool provider ID: ${identity.id}`);
    if (identity) identities.add(identity.id);
    if (bindings.has(provider)) throw new Error(`Duplicate tool provider object in plugin ${owner.id}`);
    bindings.set(provider, JSON.stringify(identity
      ? ["plugin-tool", owner.id, identity.id, identity.version]
      : ["plugin", owner.id, owner.version]));
    return provider;
  }

  const local = host.get(toolServices.local);
  const owner = host.provider(toolServices.local);
  const attachmentTextReader = host.get(toolServices.attachmentReader);
  if (attachmentTextReader && (typeof attachmentTextReader.supports !== "function" || typeof attachmentTextReader.read !== "function"
    || ![attachmentTextReader.id, attachmentTextReader.version].every((value) => typeof value === "string" && identifier.test(value)))) {
    throw new Error("Attachment reader requires a stable ID, version and supports/read methods");
  }
  return {
    localTools: local && owner ? bind(local, owner) : undefined,
    toolProviders: host.collect(toolServices.registered).map(({ value, owner }) => bind(value, owner)),
    scopedToolProviders: host.collect(toolServices.scoped).map(({ value, owner }) => bind(value, owner)),
    toolProviderBindings: bindings,
    attachmentTextReader,
  };
}
