import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../../packages/persistence/dist/store.js";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { writeProfile } from "./profiles.mjs";

export async function mcpFixture(directory, { output = "Notes from MCP.", authorization = "Bearer fixture-mcp" } = {}) {
  const database = join(directory, "mcp.sqlite");
  const store = new Store(database);
  let allowed, other;
  try {
    const persona = "For a request to read the team bulletin, call mcp_bulletin_read if available. Return the tool output exactly as plain text. If unavailable, reply exactly Unavailable.";
    allowed = store.createBot("Bulletin", persona);
    other = store.createBot("Other", persona);
  } finally { store.close(); }

  const state = { writes: [], reads: 0, schemaChanged: false, dropWrite: false, deniedRequests: 0, pages: 0, redirectedRequests: 0 };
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
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const rpc = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    let result;
    switch (rpc.method) {
      case "initialize":
        result = { protocolVersion: rpc.params.protocolVersion, serverInfo: { name: "test-bulletin", version: "1" },
          capabilities: { tools: {} } };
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
        result = rpc.params?.cursor === "page-2"
          ? { tools: [write] }
          : { tools: [{ name: "read", description: "Read the team bulletin.", inputSchema }], nextCursor: "page-2" };
        break;
      }
      case "tools/call":
        if (rpc.params.name === "append") {
          state.writes.push(rpc.params.arguments.text);
          if (state.dropWrite) {
            request.socket.destroy();
            return;
          }
          result = { content: [{ type: "text", text: "Bulletin updated." }] };
        } else {
          state.reads += 1;
          result = { content: [{ type: "text", text: output }] };
        }
        break;
      default:
        response.writeHead(400).end();
        return;
    }
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));

  try {
    const profile = await prepareMcpProfile(directory, `http://127.0.0.1:${server.address().port}/mcp`, authorization, allowed.id);
    return { profile, allowed, other, database, server, state };
  } catch (error) {
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
}

async function prepareMcpProfile(directory, url, authorization, botId) {
  const library = new URL("../../packages/mcp/dist/index.js", import.meta.url);
  const grant = [{ botId, userId: localAdmin.userId }];
  const servers = [{ name: "bulletin", url, authorization, tools: [
    { name: "read", effect: "read", grants: grant }, { name: "append", grants: grant },
  ] }];
  const extension = join(directory, "mcp.mjs");
  await writeFile(extension, `import { mcpPlugin } from ${JSON.stringify(library.href)};
    export default { apiVersion: 1, id: "fixture-mcp", version: "1", plugins: [mcpPlugin(${JSON.stringify(servers)})] };`);
  return writeProfile(directory, [extension]);
}
