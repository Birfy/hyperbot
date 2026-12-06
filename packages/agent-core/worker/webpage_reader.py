"""Extract public webpage text with the native Agent Core reader."""

import asyncio
from contextlib import asynccontextmanager, redirect_stdout
import ipaddress
import json
from pathlib import Path
import sys
import socket
from urllib.parse import unquote, urljoin, urlsplit

# The bundled Worker installs its dependencies beside this module. The HTML
# parser deliberately uses -I, so it cannot inherit the Worker's PYTHONPATH.
if __name__ == "__main__" and sys.flags.isolated:
    bundled_packages = Path(__file__).resolve().with_name("site-packages")
    if bundled_packages.is_dir():
        sys.path.insert(0, str(bundled_packages))

import aiohttp
from aiohttp.abc import AbstractResolver


_REDIRECT = {301, 302, 303, 307, 308}
_LIMIT = 2 * 1024 * 1024
_FILE_LIMIT = 32 * 1024 * 1024
WEBPAGE_TIMEOUT = 22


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
    from openjiuwen.harness.tools.web._decode import _decode_response_text
    from openjiuwen.harness.tools.web._quality import challenge_reason
    from openjiuwen.harness.tools.web.fetch_webpage import WebFetchWebpageTool, _require_text_response

    _require_text_response(body, content_type)
    source = _decode_response_text(body, content_type=content_type)
    if "html" in content_type:
        title, content = WebFetchWebpageTool._extract_main_text_from_html(source, url)
    else:
        title, content = "", source
    if not content.strip() or challenge_reason(source, title=title, status=status):
        raise ValueError("The source did not return usable text")
    return title, content


def bounded_text(body, content_type, url, status, extended=False):
    title, content = extract_page(body, content_type, url, status)
    limit = 131072 if extended else 12000
    return title[:160], content[:limit], len(content) > limit


class HtmlParsers:
    """Lease one native parser per process so a busy DOM cannot stall Agent Core."""
    def __init__(self, size=2):
        self.closed = False
        self.slots = asyncio.Queue()
        for _ in range(size):
            self.slots.put_nowait(None)

    async def parse(self, body, content_type, url, status, extended=False):
        if self.closed:
            raise RuntimeError("HTML parsers are closed")
        child = await self.slots.get()
        try:
            if child is None or child.returncode is not None:
                child = await asyncio.create_subprocess_exec(
                    sys.executable, "-I", str(Path(__file__).resolve()),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL, limit=2 * 1024 * 1024,
                    env={"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"},
                )
            header = json.dumps([len(body), content_type, url, status, extended]).encode() + b"\n"
            child.stdin.writelines([header, body])
            await child.stdin.drain()
            reply = json.loads(await child.stdout.readline())
        except BaseException:
            if child is not None:
                await self.stop(child)
            child = None
            raise
        finally:
            if self.closed and child is not None:
                await self.stop(child)
            self.slots.put_nowait(child if not self.closed else None)
        if reply is None:
            raise ValueError("Unusable HTML source")
        return reply

    @staticmethod
    async def stop(child):
        if child.returncode is None:
            try:
                child.kill()
            except ProcessLookupError:
                pass
        await child.wait()

    async def close(self):
        self.closed = True
        while not self.slots.empty():
            child = self.slots.get_nowait()
            if child is not None:
                await self.stop(child)


html_parsers = HtmlParsers()


def serve_parser():
    for line in sys.stdin.buffer:
        size, content_type, url, status, extended = json.loads(line)
        if not 0 <= size <= _LIMIT:
            return
        body = sys.stdin.buffer.read(size)
        if len(body) != size:
            return
        try:
            with redirect_stdout(sys.stderr):
                reply = bounded_text(body, content_type, url, status, extended)
        except (ValueError, RecursionError):
            reply = None
        print(json.dumps(reply), flush=True)


class PublicResponseError(ValueError):
    def __init__(self, reason, status=None):
        super().__init__(reason)
        self.reason = reason
        self.status = status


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
                if response.status != 200:
                    raise PublicResponseError("http_status", response.status)
                if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise PublicResponseError("unsupported_encoding")
                yield response
                return


async def read_webpage(url, extended=False):
    from openjiuwen.harness.tools.web.fetch_webpage import _require_text_response

    deadline = asyncio.get_running_loop().time() + WEBPAGE_TIMEOUT
    reason = "invalid_source"
    status_code = None
    try:
        async with public_response(url, 12) as response:
            content_type = response.headers.get("Content-Type", "").lower()
            reason = "unsupported_content"
            if not content_type:
                raise ValueError("Missing web content type")
            _require_text_response(b"", content_type)
            body = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                body.extend(chunk)
                if len(body) >= _LIMIT:
                    break
            source, status = str(response.url), response.status
        reason = "parse_failed"
        payload = bytes(body[:_LIMIT])
        if "html" in content_type:
            async with asyncio.timeout_at(deadline):
                title, content, truncated = await html_parsers.parse(payload, content_type, source, status, extended)
        else:
            title, content, truncated = bounded_text(payload, content_type, source, status, extended)
        return {"status": "ok", "url": source, "title": title, "text": content,
                "truncated": len(body) >= _LIMIT or truncated}
    except PublicResponseError as error:
        reason, status_code = error.reason, error.status
    except TimeoutError:
        reason = "timeout"
    except (OSError, aiohttp.ClientError):
        reason = "transport_error"
    except ValueError:
        pass
    return {"status": "unavailable", "url": url, "title": "", "text": "", "truncated": False,
            "reason": reason, **({"httpStatus": status_code} if status_code is not None else {})}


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


if __name__ == "__main__":
    serve_parser()
