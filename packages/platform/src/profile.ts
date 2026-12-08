import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { FeatureSwitches, type OptionalFeature } from "@hyperbot/persistence/features";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const presets = {
  application: [],
  personal: ["group-chat"],
  minimal: ["subagents", "session-search", "group-chat", "schedules", "webhooks", "app-connections", "desktop-cua"],
} as const satisfies Record<string, readonly OptionalFeature[]>;
type Preset = keyof typeof presets;

function isPreset(value: unknown): value is Preset {
  return typeof value === "string" && Object.hasOwn(presets, value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && !!entry.trim());
}

export async function loadProfile(env: NodeJS.ProcessEnv = process.env) {
  const selected = env.HYPERBOT_PROFILE || "personal";
  let preset: Preset;
  let extensions: string[] = [];
  let disabled: string[] = [];
  if (isPreset(selected)) preset = selected;
  else if (selected.endsWith(".json")) {
    const path = resolve(selected);
    const profile: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isObject(profile) || !isPreset(profile.base) || Object.keys(profile).some((key) =>
      !["base", "extensions", "disableFeatures"].includes(key))) throw new Error("Invalid Hyperbot profile");
    preset = profile.base;
    if (profile.extensions !== undefined) {
      if (!strings(profile.extensions)) throw new Error("Hyperbot profile extensions must be local module paths");
      extensions = profile.extensions.map((entry) => resolve(dirname(path), entry));
    }
    if (profile.disableFeatures !== undefined) {
      if (!strings(profile.disableFeatures) || profile.disableFeatures.some((entry) => entry.includes(","))) {
        throw new Error("Hyperbot profile disableFeatures must be a list of feature IDs");
      }
      disabled = profile.disableFeatures;
    }
  } else throw new Error("HYPERBOT_PROFILE must be application, personal, minimal, or a local JSON profile");

  const features = new FeatureSwitches([...presets[preset], ...disabled].join(","));
  return { features, extensions };
}
