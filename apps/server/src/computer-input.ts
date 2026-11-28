import type { ComputerInput } from "@hyperbot/contracts";

const keyNames = /^(?:[a-zA-Z0-9]|Enter|Escape|BackSpace|Tab|Space|Delete|Home|End|PageUp|PageDown|Arrow(Left|Right|Up|Down)|Control|Alt|Shift|Super|F(?:[1-9]|1[0-2]))$/;
type InputMap = Record<string, unknown>;

export function parseComputerInput(value: unknown, width: number, height: number): ComputerInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as InputMap;
  if (input.type === "move" || input.type === "click") {
    if (!coordinate(input.x, width) || !coordinate(input.y, height)) return undefined;
    const { type, x, y, button, count } = input;
    if (type === "move") return { type, x, y };
    if (button !== undefined && button !== "left" && button !== "middle" && button !== "right") return undefined;
    if (count !== undefined && count !== 1 && count !== 2) return undefined;
    return { type, x, y, button, count };
  }
  if (input.type === "scroll" && (input.direction === "up" || input.direction === "down") && coordinate(input.amount, 13)
    && input.amount >= 1) return { type: input.type, direction: input.direction, amount: input.amount };
  if (input.type === "key" && Array.isArray(input.keys) && input.keys.length >= 1 && input.keys.length <= 4
    && input.keys.every((key): key is string => typeof key === "string" && keyNames.test(key))) {
    return { type: input.type, keys: input.keys };
  }
  if (input.type === "text" && typeof input.text === "string" && input.text.length >= 1 && input.text.length <= 4000
    && !input.text.includes("\0")) return { type: input.type, text: input.text };
  if (input.type === "open_url") {
    const url = parseComputerUrl(input.url);
    if (url) return { type: input.type, url };
  }
  return undefined;
}

export function parseComputerUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && url.hostname && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function coordinate(value: unknown, limit: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < limit;
}

export const computerInputSchema = {
  type: "object", additionalProperties: false, required: ["type"],
  properties: {
    type: { type: "string", enum: ["move", "click", "scroll", "key", "text", "open_url"] },
    x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 },
    button: { type: "string", enum: ["left", "middle", "right"] }, count: { type: "integer", enum: [1, 2] },
    direction: { type: "string", enum: ["up", "down"] }, amount: { type: "integer", minimum: 1, maximum: 12 },
    keys: { type: "array", items: { type: "string", pattern: keyNames.source }, minItems: 1, maxItems: 4 },
    text: { type: "string", minLength: 1, maxLength: 4000 }, url: { type: "string", maxLength: 2048 },
  },
};
