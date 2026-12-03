import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { SteeringPolicy } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { AgentStateConflict, InvalidAgentState } from "@hyperbot/persistence/agent-state";
import type { RuntimeStore } from "@hyperbot/persistence";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { AgentStateBridge, agentStateEndpoint, type AgentStatePort } from "./agent-state.js";

const maxBodyBytes = 1_600_000;

export interface AgentStateChannel {
  readonly bridge: AgentStatePort;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type AgentStateChannelFactory = (steering?: SteeringPolicy) => AgentStateChannel;
export const agentStateChannelService = pluginService<AgentStateChannelFactory>("agent-state-channel");

export const agentStateChannelPlugin: HyperbotPlugin = {
  id: agentStateChannelService.id, version: "1", provides: [agentStateChannelService], requires: [persistenceServices.store],
  activate(host) {
    const store = host.require(persistenceServices.store);
    let channel: AgentStateChannel | undefined;
    host.onDispose(() => channel?.stop());
    host.provide(agentStateChannelService, (steering) => {
      if (channel) throw new Error("The profile already has an Agent Core state channel");
      return channel = createAgentStateChannel(store, steering);
    });
  },
};

export function createAgentStateChannel(store: RuntimeStore, steering?: SteeringPolicy): AgentStateChannel {
  const bridge = new AgentStateBridge(store, () => server.address(), steering);
  const server = createServer({
    headersTimeout: 5_000, requestTimeout: 10_000, connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    void receive(bridge, request, response).catch((error: unknown) => {
      if (response.destroyed || response.writableEnded) return;
      if (error instanceof InvalidAgentState) return send(response, 400, { error: "invalid_agent_state" });
      if (error instanceof AgentStateConflict) return send(response, 409, { error: "agent_state_conflict" });
      send(response, 500, { error: "internal_error" });
    });
  });
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  return {
    bridge,
    start() {
      if (stopping) return Promise.reject(new Error("Agent Core state channel is closed"));
      return starting ??= new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    },
    stop() {
      return stopping ??= (async () => {
        await starting?.catch(() => {});
        if (!server.listening) return;
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      })();
    },
  };
}

async function receive(bridge: AgentStateBridge, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "POST" || request.url !== agentStateEndpoint) return send(response, 404, { error: "not_found" });
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") {
    return send(response, 415, { error: "unsupported_media_type" });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      response.setHeader("Connection", "close");
      return send(response, 413, { error: "agent_state_too_large" });
    }
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); }
  catch { throw new InvalidAgentState(); }
  const value = bridge.apply(request.headers.authorization, body);
  if (value === undefined) return send(response, 401, { error: "invalid_execution_grant" });
  send(response, 200, { value });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": bytes.length, "Cache-Control": "no-store" });
  response.end(bytes);
}
