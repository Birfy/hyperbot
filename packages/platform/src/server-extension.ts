import type { HyperbotPlugin } from "@hyperbot/runtime";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ServerExtensionV1 } from "@hyperbot/core";

const componentId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const fields = new Set(["apiVersion", "id", "version", "plugins"]);

function hasIdentity(value: unknown): value is { id: string; version: string } {
  if (!value || typeof value !== "object") return false;
  const { id, version } = value as { id?: unknown; version?: unknown };
  return typeof id === "string" && typeof version === "string" && componentId.test(id) && componentId.test(version);
}

export async function loadServerExtension(path: string): Promise<ServerExtensionV1> {
  const loaded = (await import(pathToFileURL(resolve(path)).href)).default as ServerExtensionV1 | undefined;
  if (!loaded || loaded.apiVersion !== 1 || !hasIdentity(loaded)) {
    throw new Error("Server extension requires apiVersion 1, an ID and a version");
  }
  for (const key of Object.keys(loaded)) {
    if (!fields.has(key)) throw new Error(`Unknown server extension component: ${key}`);
  }
  if (!Array.isArray(loaded.plugins) || loaded.plugins.some((plugin) => !hasIdentity(plugin) || typeof Reflect.get(plugin, "activate") !== "function")) {
    throw new Error("Server extension requires a plugins array");
  }
  return loaded;
}

export async function loadServerExtensions(paths: readonly string[]) {
  const modules = new Map<string, string>();
  const plugins = new Map<string, HyperbotPlugin>();
  for (const path of paths) {
    const extension = await loadServerExtension(path);
    if (modules.has(extension.id)) throw new Error(`Duplicate server extension ID: ${extension.id}`);
    modules.set(extension.id, extension.version);
    for (const plugin of extension.plugins) {
      if (plugins.has(plugin.id)) throw new Error(`Duplicate plugin ID across server extensions: ${plugin.id}`);
      plugins.set(plugin.id, plugin);
    }
  }
  return { modules, plugins };
}
