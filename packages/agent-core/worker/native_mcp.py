"""Single-dispatch MCP tools built on the pinned Agent Core client."""

import asyncio
from contextlib import asynccontextmanager
from hashlib import sha256
import json
from urllib.parse import urlsplit

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from openjiuwen.core.foundation.tool import McpServerConfig
from openjiuwen.core.foundation.tool.mcp.base import extract_mcp_tool_result_content
from openjiuwen.core.foundation.tool.mcp.client.streamable_http_client import StreamableHttpClient


async def reject_redirect(response):
    if response.has_redirect_location:
        raise httpx.HTTPStatusError("MCP redirects are disabled", request=response.request, response=response)


class ScopedMcpClient(StreamableHttpClient):
    async def _do_connect(self, *, timeout):
        # Reuse Agent Core's owner-task lifecycle with an origin-bound HTTP client.
        async with asyncio.timeout(timeout):
            http = await self._exit_stack.enter_async_context(httpx.AsyncClient(
                timeout=timeout, trust_env=False, follow_redirects=False, headers=self._auth_headers,
                event_hooks={"response": [reject_redirect]},
            ))
            self._client = streamable_http_client(self._server_path, http_client=http)
            self._read, self._write, _ = await self._exit_stack.enter_async_context(self._client)
            self._session = await self._exit_stack.enter_async_context(ClientSession(self._read, self._write))
            await self._session.initialize()
        return True

    async def catalog(self, names):
        selected = {}
        cursor = None
        cursors = set()
        async with asyncio.timeout(5):
            for _ in range(16):
                page = await self._session.list_tools(cursor=cursor)
                for tool in page.tools:
                    if tool.name not in names:
                        continue
                    if tool.name in selected:
                        raise ValueError("Duplicate MCP tool")
                    description = (tool.description or tool.name).strip()[:3000] or tool.name
                    parameters = tool.inputSchema
                    canonical = json.dumps([tool.name, description, parameters, tool.outputSchema],
                                           sort_keys=True, separators=(",", ":"))
                    if len(canonical.encode("utf-8")) > 32_000 or parameters.get("type") != "object":
                        raise ValueError("Unsupported MCP tool schema")
                    selected[tool.name] = {
                        "name": tool.name, "description": description, "parameters": parameters,
                        "revision": sha256(canonical.encode()).hexdigest(),
                    }
                cursor = page.nextCursor
                if cursor is None:
                    return selected
                if cursor in cursors:
                    break
                cursors.add(cursor)
        raise ValueError("MCP tool catalog is too large or has invalid pagination")

    async def invoke_once(self, name, arguments):
        # A timeout, broken response or lost session after submission is ambiguous.
        async with asyncio.timeout(10):
            response = await self._session.call_tool(name, arguments=arguments)
        if response.isError:
            raise RuntimeError("MCP tool returned an error")
        result = response.structuredContent
        if result is None:
            result = extract_mcp_tool_result_content(response, tool_name=name)
        text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        return text[:4096] or "MCP tool completed."


@asynccontextmanager
async def connect(server):
    url = urlsplit(server.url)
    if (url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"})):
        raise ValueError("MCP requires HTTPS or a loopback HTTP endpoint")
    if url.username is not None or url.password is not None or url.fragment or not url.hostname:
        raise ValueError("Invalid MCP endpoint")
    headers = {"Authorization": server.authorization} if server.authorization else {}
    client = ScopedMcpClient(McpServerConfig(
        server_name=server.name, server_path=server.url, client_type="streamable-http", auth_headers=headers,
    ))
    try:
        if not await client.connect(timeout=4):
            raise RuntimeError("MCP unavailable")
        yield client
    finally:
        await client.disconnect(timeout=2)


async def discover(request):
    async with connect(request.server) as client:
        return list((await client.catalog(set(request.names))).values())


async def call(request):
    dispatched = False
    result = None
    try:
        async with connect(request.server) as client:
            expected = (await client.catalog({request.name})).get(request.name)
            if not expected or expected["revision"] != request.revision:
                return "changed", ""
            dispatched = True
            result = await client.invoke_once(request.name, request.arguments)
    except Exception:
        if result is not None:
            return "completed", result
        if not dispatched:
            return "unavailable", ""
        raise
    return "completed", result
