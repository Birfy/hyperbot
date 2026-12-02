"""Extract public webpage text with the native Agent Core reader."""

import asyncio
import ipaddress
import socket
from contextlib import asynccontextmanager
from urllib.parse import unquote, urljoin, urlsplit

import aiohttp
from aiohttp.abc import AbstractResolver
from openjiuwen.harness.tools.web._decode import _decode_response_text
from openjiuwen.harness.tools.web._quality import challenge_reason
from openjiuwen.harness.tools.web.fetch_webpage import WebFetchWebpageTool, _require_text_response


_REDIRECT = {301, 302, 303, 307, 308}
_LIMIT = 2 * 1024 * 1024
_FILE_LIMIT = 32 * 1024 * 1024


def public_address(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


def public_url(url):
    if "\\" in url or any(ord(char) < 33 or ord(char) == 127 for char in url):
        raise ValueError("Invalid public webpage URL")
    parsed = urlsplit(url)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username is not None or parsed.password is not None
            or parsed.port not in {None, 80 if parsed.scheme == "http" else 443}
            or "%" in parsed.hostname or len(url) > 2048):
        raise ValueError("Invalid public webpage URL")
    try:
        ipaddress.ip_address(parsed.hostname)
    except ValueError:
        return
    if not public_address(parsed.hostname):
        raise ValueError("Non-public address")


class PublicResolver(AbstractResolver):
    async def resolve(self, host, port=0, family=socket.AF_INET):
        addresses = await asyncio.get_running_loop().getaddrinfo(host, port, family=family, type=socket.SOCK_STREAM)
        if not addresses or any(not public_address(address[0]) for _, _, _, _, address in addresses):
            raise OSError("Non-public DNS result")
        return [
            {"hostname": host, "host": address[0], "port": address[1], "family": af, "proto": proto, "flags": 0}
            for af, _, proto, _, address in addresses
        ]

    async def close(self):
        return None


def extract_page(body, content_type, url, status):
    _require_text_response(body, content_type)
    source = _decode_response_text(body, content_type=content_type)
    if "html" in content_type:
        title, content = WebFetchWebpageTool._extract_main_text_from_html(source, url)
    else:
        title, content = "", source
    if not content.strip() or challenge_reason(source, title=title, status=status):
        raise ValueError("The source did not return usable text")
    return title, content


@asynccontextmanager
async def public_response(url, timeout):
    connector = aiohttp.TCPConnector(resolver=PublicResolver(), use_dns_cache=False)
    async with asyncio.timeout(timeout), aiohttp.ClientSession(
        connector=connector, trust_env=False, auto_decompress=False,
        headers={"Accept-Encoding": "identity", "User-Agent": "Hyperbot/1.0 (https://github.com/Birfy/hyperbot)"},
    ) as session:
        for redirects in range(4):
            public_url(url)
            async with session.get(url, allow_redirects=False) as response:
                if response.status in _REDIRECT and response.headers.get("Location") and redirects < 3:
                    url = urljoin(url, response.headers["Location"])
                    continue
                if response.status != 200 or response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise ValueError("Unusable public response")
                yield response
                return


async def read_webpage(url):
    try:
        async with public_response(url, 12) as response:
            content_type = response.headers.get("Content-Type", "").lower()
            if not content_type:
                raise ValueError("Missing web content type")
            _require_text_response(b"", content_type)
            body = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                body.extend(chunk)
                if len(body) >= _LIMIT:
                    break
            title, content = extract_page(bytes(body[:_LIMIT]), content_type, str(response.url), response.status)
            return {"status": "ok", "url": str(response.url), "title": title[:160],
                    "text": content[:7000], "truncated": len(body) >= _LIMIT or len(content) > 7000}
    except (ValueError, OSError, aiohttp.ClientError, TimeoutError):
        pass
    return {"status": "unavailable", "url": url, "title": "", "text": "", "truncated": False}


async def download_public_file(url):
    try:
        async with public_response(url, 20) as response:
            if response.content_type in {"text/html", "application/xhtml+xml"}:
                return "webpage", None
            if response.content_length is not None and response.content_length > _FILE_LIMIT:
                return "too_large", None
            disposition = response.content_disposition
            filename = (disposition.filename if disposition else None) or unquote(response.url.raw_path.rsplit("/", 1)[-1])
            filename = "".join("_" if c in "/\\:" or ord(c) < 32 or ord(c) == 127 else c for c in filename).strip(" .")[:60]
            body = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                if len(body) + len(chunk) > _FILE_LIMIT:
                    return "too_large", None
                body.extend(chunk)
            if body:
                return filename or "download", body
    except (ValueError, OSError, aiohttp.ClientError, TimeoutError):
        pass
    return "unavailable", None
