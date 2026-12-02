export interface SandboxPackages {
  apt: string[];
  pip: string[];
}

const aptName = /^[a-z0-9][a-z0-9+.-]*$/;
const pipName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:==[a-zA-Z0-9][a-zA-Z0-9.+!_-]*)?$/;
const list = (pattern: RegExp) => ({
  type: "array", maxItems: 16, items: { type: "string", pattern: pattern.source, maxLength: 128 },
});
export const packageParameter = {
  type: "object", additionalProperties: false,
  description: "Install extra Debian packages (apt) or Python wheels (pip) before this call. Omit packages to keep the current task environment, or supply a replacement set. Use package names, optionally name==version for pip.",
  properties: { apt: list(aptName), pip: list(pipName) },
};

export function parsePackages(value: unknown): SandboxPackages | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => key !== "apt" && key !== "pip")) return;
  const input = value as Record<string, unknown>;
  function names(key: string, pattern: RegExp): string[] | undefined {
    const entries = input[key] === undefined ? [] : input[key];
    if (!Array.isArray(entries) || entries.length > 16 || !entries.every(
      name => typeof name === "string" && name.length <= 128 && pattern.test(name),
    )) return;
    return [...new Set<string>(entries)].sort();
  }
  const apt = names("apt", aptName);
  const pip = names("pip", pipName);
  if (apt && pip) return { apt, pip };
}
