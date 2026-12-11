"""Scoped MCP tools and resources built on the pinned Agent Core clients."""

import asyncio
from contextlib import asynccontextmanager
from hashlib import sha256
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

import httpx
from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.client.streamable_http import streamable_http_client
from mcp.types import TextContent, TextResourceContents
from openjiuwen.core.foundation.tool import McpServerConfig
from openjiuwen.core.foundation.tool.mcp.base import extract_mcp_tool_result_content
from openjiuwen.core.foundation.tool.mcp.client.sse_client import SseClient
from openjiuwen.core.foundation.tool.mcp.client.stdio_client import StdioClient
from openjiuwen.core.foundation.tool.mcp.client.streamable_http_client import StreamableHttpClient
from pydantic import AnyUrl


MCP_READ_TIMEOUT_SECONDS = 10
MAX_TOOL_ERROR_CHARS = 512
ERROR_CODE = re.compile(r"[-A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
ERROR_URL = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
AUTH_VALUE = re.compile(r"\b(?:Bearer|Basic)\s+[^\s,;\"']+", re.IGNORECASE)
SECRET_FIELD = re.compile(
    r"\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|client[_ -]?secret|authorization)\b"
    r"[\"']?\s*[:=]\s*(?:\"[^\"]*\"|'[^']*'|[^\s,;}]+)", re.IGNORECASE,
)


async def reject_redirect(response):
    if response.has_redirect_location:
        raise httpx.HTTPStatusError("MCP redirects are disabled", request=response.request, response=response)


def http_client(**kwargs):
    return httpx.AsyncClient(**kwargs, trust_env=False, follow_redirects=False,
                             event_hooks={"response": [reject_redirect]})


def revision(values, *, max_bytes=32_000):
    canonical = json.dumps(values, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if len(canonical) > max_bytes:
        raise ValueError("Unsupported MCP descriptor size")
    return sha256(canonical).hexdigest()


def redact_tool_error(text, server):
    if server.transport == "stdio":
        secrets = server.env.values()
    else:
        authorization = server.authorization or ""
        secrets = (authorization, authorization.partition(" ")[2])
    for secret in sorted(set(secrets) - {""}, key=len, reverse=True):
        text = text.replace(secret, "[redacted]")
    text = ERROR_URL.sub("[url omitted]", AUTH_VALUE.sub("[redacted]", text))
    return SECRET_FIELD.sub(r"\1=[redacted]", text)


def tool_error_receipt(response, server):
    text = next((part.text for part in response.content if isinstance(part, TextContent) and part.text.strip()), "")
    details = response.structuredContent
    if text.lstrip().startswith(("{", "[")):
        if not details and len(text) <= 16_384:
            try:
                details = json.loads(text)
            except ValueError:
                pass
        text = ""
    code = None
    if isinstance(details, dict):
        error = details.get("error", details)
        if isinstance(error, dict):
            provided_code = error.get("code")
            if isinstance(provided_code, str) or type(provided_code) is int:
                supplied = str(provided_code)
                if ERROR_CODE.fullmatch(supplied) and redact_tool_error(supplied, server) == supplied:
                    code = supplied
            message = error.get("message")
            if isinstance(message, str) and message.strip():
                text = message
        elif isinstance(error, str) and error.strip():
            text = error
    reason = " ".join(redact_tool_error(text, server).split())[:MAX_TOOL_ERROR_CHARS]
    return "failed", reason, code


class McpOperations:
    async def entries(self, method, field):
        cursor = None
        cursors = set()
        async with asyncio.timeout(5):
            for _ in range(16):
                page = await method(cursor=cursor)
                for entry in getattr(page, field):
                    yield entry
                cursor = page.nextCursor
                if cursor is None:
                    return
                if cursor in cursors:
                    break
                cursors.add(cursor)
        raise ValueError("MCP catalog is too large or has invalid pagination")

    async def catalog(self, names):
        selected = {}
        async for tool in self.entries(self._session.list_tools, "tools"):
            if tool.name not in names:
                continue
            if tool.name in selected:
                raise ValueError("Duplicate MCP tool")
            description = (tool.description or tool.name).strip()[:3000] or tool.name
            parameters = tool.inputSchema
            if parameters.get("type") != "object":
                raise ValueError("Unsupported MCP tool schema")
            selected[tool.name] = {
                "name": tool.name, "description": description, "parameters": parameters,
                "revision": revision([tool.name, description, parameters, tool.outputSchema]),
            }
        return selected

    async def resources(self, uris):
        names = {str(AnyUrl(uri)): uri for uri in uris}
        if len(names) != len(uris):
            raise ValueError("Duplicate MCP resource URI")
        selected = {}
        async for resource in self.entries(self._session.list_resources, "resources"):
            uri = str(resource.uri)
            if uri not in names:
                continue
            configured = names[uri]
            if configured in selected:
                raise ValueError("Duplicate MCP resource")
            description = (resource.description or resource.name or configured).strip()[:3000] or configured
            selected[configured] = {
                "uri": configured, "description": description,
                "revision": revision([uri, resource.name, description, resource.mimeType]),
            }
        return selected

    async def read_once(self, uri):
        expected = AnyUrl(uri)
        async with asyncio.timeout(MCP_READ_TIMEOUT_SECONDS):
            result = await self._session.read_resource(expected)
        if any(part.uri != expected for part in result.contents):
            raise ValueError("MCP returned a different resource URI")
        if any(not isinstance(part, TextResourceContents) for part in result.contents):
            return "This MCP resource contains binary data."
        text = "\n".join(part.text for part in result.contents)
        return (text[:4070] + "\n[Resource truncated]") if len(text) > 4096 else text or "This MCP resource is empty."

    async def invoke_once(self, name, arguments, server):
        # A timeout, broken response or lost session after submission is ambiguous.
        async with asyncio.timeout(MCP_READ_TIMEOUT_SECONDS):
            response = await self._session.call_tool(name, arguments=arguments)
        if response.isError:
            return tool_error_receipt(response, server)
        result = response.structuredContent
        if result is None:
            result = extract_mcp_tool_result_content(response, tool_name=name)
        text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        return "completed", text[:4096] or "MCP tool completed.", None


class ScopedMcpClient(McpOperations, StreamableHttpClient):
    async def _do_connect(self, *, timeout):
        # Keep the Agent Core lifecycle and bind HTTP requests to the configured server.
        async with asyncio.timeout(timeout):
            # The initialization deadline stays short. Once connected, a request can
            # use its own deadline even when the server sends no interim HTTP bytes.
            http_timeout = httpx.Timeout(timeout, read=MCP_READ_TIMEOUT_SECONDS)
            http = await self._exit_stack.enter_async_context(http_client(timeout=http_timeout, headers=self._auth_headers))
            self._client = streamable_http_client(self._server_path, http_client=http)
            self._read, self._write, _ = await self._exit_stack.enter_async_context(self._client)
            self._session = await self._exit_stack.enter_async_context(ClientSession(self._read, self._write))
            await self._session.initialize()
        return True


class ScopedSseClient(McpOperations, SseClient):
    async def _do_connect(self, *, timeout):
        async with asyncio.timeout(timeout):
            self._client = sse_client(self._server_path, timeout=timeout, sse_read_timeout=22,
                                      headers=self._auth_headers, httpx_client_factory=http_client)
            self._read, self._write = await self._exit_stack.enter_async_context(self._client)
            self._session = await self._exit_stack.enter_async_context(ClientSession(self._read, self._write))
            await self._session.initialize()
        return True


class ScopedStdioClient(McpOperations, StdioClient):
    pass


def create_client(server):
    if server.transport == "stdio":
        if not Path(server.command).is_absolute() or (server.cwd and not Path(server.cwd).is_absolute()):
            raise ValueError("MCP stdio requires absolute process paths")
        params = {"command": server.command, "args": server.args, "cwd": server.cwd, "env": server.env}
        return ScopedStdioClient(McpServerConfig(server_name=server.name, server_path=server.command,
                                                client_type="stdio", params=params))


    url = urlsplit(server.url)
    if (url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"})):
        raise ValueError("MCP requires HTTPS or a loopback HTTP endpoint")
    if url.username is not None or url.password is not None or url.fragment or not url.hostname:
        raise ValueError("Invalid MCP endpoint")
    headers = {"Authorization": server.authorization} if server.authorization else {}
    transport = ScopedSseClient if server.transport == "sse" else ScopedMcpClient
    return transport(McpServerConfig(
        server_name=server.name, server_path=server.url, client_type=server.transport, auth_headers=headers,
    ))


@asynccontextmanager
async def connect(server):
    client = create_client(server)
    try:
        if not await client.connect(timeout=4):
            raise RuntimeError("MCP unavailable")
        yield client
    finally:
        await client.disconnect(timeout=2)


async def discover(request):
    async with connect(request.server) as client:
        return list((await client.catalog(set(request.names))).values())


async def discover_resources(request):
    async with connect(request.server) as client:
        return list((await client.resources(request.uris)).values())


async def read_resource(request):
    try:
        async with connect(request.server) as client:
            resource = (await client.resources([request.uri])).get(request.uri)
            if not resource or resource["revision"] != request.revision:
                return "changed", ""
            return "completed", await client.read_once(request.uri)
    except Exception:
        return "unavailable", ""


async def call(request):
    dispatched = False
    result = None
    try:
        async with connect(request.server) as client:
            expected = (await client.catalog({request.name})).get(request.name)
            if not expected or expected["revision"] != request.revision:
                return "changed", "", None
            dispatched = True
            result = await client.invoke_once(request.name, request.arguments, request.server)
    except Exception:
        if result is not None:
            return result
        if not dispatched:
            return "unavailable", "", None
        raise
    return result
