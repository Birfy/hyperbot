# Run inside the selected Bot's desktop; the URL and passage are positional arguments.
exec python3 -I - "$@" <<'PY'
import http.client
import ipaddress
import json
import re
import socket
import ssl
import sys
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

LIMIT = 1_000_000

class Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.hidden += 1
        if tag in ("tr", "p", "div", "br", "li", "h1", "h2", "h3"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.hidden = max(0, self.hidden - 1)

    def handle_data(self, value):
        if not self.hidden:
            self.parts.append(value)

def fetch(url, query):
    for hop in range(4):
        parsed = urlsplit(url)
        if parsed.scheme not in ("https", "http") or not parsed.hostname or parsed.username is not None or parsed.password is not None:
            raise ValueError("invalid_url")
        host = parsed.hostname.encode("idna").decode("ascii")
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        for family, _, _, _, address in addresses:
            ip = ipaddress.ip_address(address[0])
            ip = getattr(ip, "ipv4_mapped", None) or ip
            if not ip.is_global or ip.is_multicast or ip.is_reserved or getattr(ip, "sixtofour", None) or getattr(ip, "teredo", None):
                raise ValueError("nonpublic_url")
        connection = http.client.HTTPConnection(host, port, timeout=6)
        try:
            # Pin the resolved destination while preserving SNI and certificate validation.
            connection.sock = socket.create_connection((addresses[0][4][0], port), timeout=6)
            if parsed.scheme == "https":
                connection.sock = ssl.create_default_context().wrap_socket(connection.sock, server_hostname=host)
            target = parsed.path or "/"
            if parsed.query:
                target += "?" + parsed.query
            connection.request("GET", target, headers={"User-Agent": "Hyperbot/1.0", "Accept-Encoding": "identity"})
            reply = connection.getresponse()
            if reply.status in (301, 302, 303, 307, 308) and reply.getheader("Location"):
                url = urljoin(url, reply.getheader("Location"))
                continue
            if reply.status != 200:
                return {"status": "http_error", "http": reply.status, "url": url}
            mime = reply.headers.get_content_type()
            if not (mime.startswith("text/") or any(t in mime for t in ("json", "xml", "csv", "javascript"))):
                return {"status": "unsupported_type", "url": url}
            raw = reply.read(LIMIT + 1)
            text = raw[:LIMIT].decode(reply.headers.get_content_charset() or "utf-8", errors="replace")
            if "html" in mime:
                parser = Text()
                parser.feed(text)
                text = "\n".join(line.strip() for line in " ".join(parser.parts).splitlines() if line.strip())
            if not text.strip():
                return {"status": "empty", "url": url}
            index = text.casefold().find(query.casefold()) if query else 0
            if index < 0:
                return {"status": "passage_not_found", "url": url, "characters": len(text)}
            start = max(0, index - 700)
            return {"status": "ok", "url": url, "http": reply.status, "type": mime, "text": text[start:start+16000],
                    "offset": start, "truncated": len(raw) > LIMIT or start > 0 or len(text) > 16000}
        finally:
            connection.close()
    return {"status":"redirect_limit", "url":url}

try:
    result = fetch(sys.argv[1], sys.argv[2])
except (ValueError, OSError, LookupError, http.client.HTTPException) as exc:
    result = {"status": "unavailable", "reason": type(exc).__name__}
print(json.dumps(result, ensure_ascii=False))
PY
