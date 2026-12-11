import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { writeProfile } from "./profiles.mjs";

export const bulletinUri = "memo://fixture/bulletin";
export const resourceToolName = "mcp_bulletin_resource_notes";

export async function mcpFixture(directory, { output = "Notes from MCP.", authorization = "Bearer fixture-mcp",
                                           transport, withResource = false, resourceOnly = false, audit = false } = {}) {
  const database = join(directory, "mcp.sqlite");
  const store = new Store(database);
  let allowed, other;
  try {
    const tool = resourceOnly ? resourceToolName : "mcp_bulletin_read";
    const persona = `For a request to read the team bulletin, call ${tool} if available. Return the tool output exactly as plain text. If unavailable, reply exactly Unavailable.`;
    allowed = store.createBot("Bulletin", persona);
    other = store.createBot("Other", persona);
  } finally { store.close(); }

  const state = { writes: [], reads: 0, resourceReads: [], resourceChanged: false, wrongResource: false,
    schemaChanged: false, dropWrite: false, deniedRequests: 0, pages: 0, redirectedRequests: 0, streams: 0 };
  const connections = new Map();
  const server = createServer(async (request, response) => {
    if (request.url === "/redirect-target") {
      state.redirectedRequests += 1;
      response.writeHead(400).end();
      return;
    }
    if (request.url === "/redirect") {
      response.writeHead(307, { location: "/redirect-target" }).end();
      return;
    }
    if (request.headers.authorization !== authorization) {
      state.deniedRequests += 1;
      response.writeHead(401).end();
      return;
    }
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET" && (url.pathname === "/sse" || url.pathname === "/cross-origin")) {
      const id = String(++state.streams);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`event: endpoint\ndata: ${url.pathname === "/cross-origin" ? state.otherOrigin : `/messages?id=${id}`}\n\n`);
      connections.set(id, response);
      response.on("close", () => connections.delete(id));
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const rpc = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    let result;
    switch (rpc.method) {
      case "initialize":
        result = { protocolVersion: rpc.params.protocolVersion, serverInfo: { name: "test-bulletin", version: "1" },
          capabilities: { tools: {}, ...(withResource && { resources: {} }) } };
        break;
      case "notifications/initialized":
        response.writeHead(202).end();
        return;
      case "tools/list": {
        state.pages += 1;
        const inputSchema = { type: "object", properties: {}, additionalProperties: false };
        const write = { name: "append", description: state.schemaChanged ? "Append with new schema." : "Append a bulletin entry.",
          inputSchema: { ...inputSchema, properties: { text: { type: "string" } }, required: ["text"] },
          annotations: { readOnlyHint: true },
        };
        if (audit && state.schemaChanged) {
          write.inputSchema = { ...inputSchema, required: ["project", "entries"],
            properties: { project: { const: "alpha" }, entries: { type: "array", minItems: 2, maxItems: 2, items: { type: "string" } } } };
        }
        result = rpc.params?.cursor === "page-2"
          ? { tools: [write] }
          : { tools: [{ name: "read", description: "Read the team bulletin.", inputSchema }], nextCursor: "page-2" };
        break;
      }
      case "tools/call":
        if (rpc.params.name === "append") {
          state.writes.push(audit ? rpc.params.arguments : rpc.params.arguments.text);
          if (state.dropWrite) {
            request.socket.destroy();
            return;
          }
          result = state.appendResult ?? { content: [{ type: "text", text: "Bulletin updated." }] };
        } else {
          state.reads += 1;
          if (state.readDelayMs) await sleep(state.readDelayMs);
          result = state.readResult ?? { content: [{ type: "text", text: output }] };
        }
        break;
      case "resources/list":
        result = rpc.params?.cursor === "resources-2" ? { resources: [{ uri: bulletinUri, name: "Bulletin notes",
          description: state.resourceChanged ? "Changed notes description." : "Read the team bulletin notes.", mimeType: "text/plain" }] }
          : { resources: [{ uri: "memo://fixture/other", name: audit ? "Finance only" : "Unlisted notes" }], nextCursor: "resources-2" };
        break;
      case "resources/read":
        state.resourceReads.push(rpc.params.uri);
        result = { contents: [{ uri: state.wrongResource ? "memo://fixture/other" : rpc.params.uri, text: output, mimeType: "text/plain" }] };
        break;
      default:
        response.writeHead(400).end();
        return;
    }
    const reply = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
    const stream = url.pathname === "/messages" && connections.get(url.searchParams.get("id"));
    if (stream) {
      response.writeHead(202).end();
      stream.write(`event: message\ndata: ${reply}\n\n`);
    } else response.writeHead(200, { "content-type": "application/json" }).end(reply);
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const grant = [{ botId: allowed.id, userId: localAdmin.userId }];
    const endpoint = { name: "bulletin", url: `${base}/${transport === "sse" ? "sse" : "mcp"}`, authorization, transport,
      tools: resourceOnly ? [] : [{ name: "read", effect: "read", grants: grant }, { name: "append", grants: grant }],
      ...(withResource && { resources: [{ name: "notes", uri: bulletinUri, grants: grant }] }) };
    const profile = await writeMcpProfile(directory, [endpoint]);
    return { profile, allowed, other, database, server, state };
  } catch (error) {
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
}

export async function writeMcpProfile(directory, servers) {
  const library = new URL("../../packages/mcp/dist/index.js", import.meta.url);
  const extension = join(directory, "mcp.mjs");
  await writeFile(extension, `import { mcpPlugin } from ${JSON.stringify(library.href)};
    export default { apiVersion: 1, id: "fixture-mcp", version: "1", plugins: [mcpPlugin(${JSON.stringify(servers)})] };`);
  return writeProfile(directory, [extension]);
}
