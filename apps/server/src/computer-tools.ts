import type { ToolDefinition } from "@hyperbot/contracts";
import type { ToolContext, ToolProvider, ToolResult, ToolScope } from "@hyperbot/core";
import { ComputerError, type ComputerManager } from "./computers.js";
import { computerInputSchema, parseComputerInput } from "./computer-input.js";
import type { Store } from "./store.js";

const definitions = [
  {
    name: "computer_view", version: "1", effect: "read", description: "View a screenshot of this Bot's desktop. Coordinates are measured in screen pixels.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "computer_input", version: "1", effect: "desktop",
    description: "Use this Bot's mouse and keyboard or open an HTTP(S) URL in its browser. Observe the screen before clicking. A text action pastes into the active window.",
    parameters: computerInputSchema,
  },
  {
    name: "computer_request_takeover", version: "1", effect: "user_input",
    description: "Pause the task and give the user control of this Bot's desktop, for example to sign in. Resume using a fresh screen after the user returns control.",
    parameters: { type: "object", required: ["reason"], additionalProperties: false,
      properties: { reason: { type: "string", minLength: 1, maxLength: 500 } } },
  },
] satisfies ToolDefinition[];

export class DesktopTools implements ToolProvider {
  constructor(private store: Store, private computers: ComputerManager) {}

  definitions(): readonly ToolDefinition[] { return definitions; }

  available(_name: string, scope: ToolScope): boolean {
    return this.store.ownsBot(scope.botId, scope.userId) && this.store.access.canUse(scope.appId, "computers");
  }

  async execute(name: string, parameters: Record<string, unknown>, scope: ToolContext): Promise<ToolResult> {
    const identity = this.store.computer(scope.botId);
    if (!identity || !this.available(name, scope)) return { content: "This run does not have access to the Bot's computer." };
    const input = name === "computer_input" ? parseComputerInput(parameters, this.computers.width, this.computers.height) : undefined;
    if (name === "computer_input" && !input) return { content: "Invalid desktop input coordinates or parameters." };
    try {
      const frame = await this.computers.withAgent(identity, scope, scope.signal, input);
      return frame ? { content: "Current screen of the assigned Bot computer.", image: frame } : { content: "Desktop input sent." };
    } catch (error) {
      if (error instanceof ComputerError) {
        return { content: error.code === "computer_taken_over" ? "The user has the desktop. Request takeover, then wait for handback before using it."
          : `Desktop unavailable (${error.code}).` };
      }
      throw error;
    }
  }
}
