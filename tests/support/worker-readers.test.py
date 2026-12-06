"""Unit tests for native-reader boundaries without networking or credentials."""

import asyncio
from io import BytesIO
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch
from zipfile import ZipFile, ZipInfo

from aiohttp import web
from aiohttp.test_utils import TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "agent-core" / "worker"))
from attachment_parser import readable_member, read_zip
import webpage_reader
from webpage_reader import HtmlParsers, PublicResolver, download_public_file, extract_page, public_address, public_url, read_webpage


class ReaderBoundaries(unittest.IsolatedAsyncioTestCase):
    def test_isolated_bundled_html_parser_can_load_sibling_dependencies(self):
        with TemporaryDirectory() as directory:
            worker = Path(directory)
            script = worker / "webpage_reader.py"
            shutil.copyfile(webpage_reader.__file__, script)
            dependency = worker / "site-packages" / "aiohttp"
            dependency.mkdir(parents=True)
            (dependency / "__init__.py").write_text("", encoding="utf-8")
            (dependency / "abc.py").write_text("class AbstractResolver: pass\n", encoding="utf-8")
            result = subprocess.run([sys.executable, "-I", "-S", str(script)], input=b"", capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr.decode())

    async def test_public_download_keeps_binary_bytes_and_checks_redirects_and_size(self):
        body = b"%PDF-1.6\n" + b"\0" * (9 * 1024 * 1024)

        async def file(request):
            return web.Response(body=body, content_type="application/pdf",
                                headers={"Content-Disposition": "attachment; filename*=UTF-8''file%20name.pdf"})

        async def redirect(request):
            raise web.HTTPFound(location="http://169.254.169.254/")

        app = web.Application()
        app.router.add_get("/file", file)
        app.router.add_get("/redirect", redirect)
        async with TestServer(app) as fixture:
            file_url = str(fixture.make_url("/file"))
            redirect_url = str(fixture.make_url("/redirect"))

            def validate(url):
                if url not in (file_url, redirect_url):
                    public_url(url)

            with patch("webpage_reader.public_url", side_effect=validate):
                self.assertEqual(await download_public_file(file_url), ("file name.pdf", body))
                self.assertEqual(await download_public_file(redirect_url), ("unavailable", None))
                with patch("webpage_reader._FILE_LIMIT", 128):
                    self.assertEqual(await download_public_file(file_url), ("too_large", None))

    async def test_extended_page_preserves_the_tail_and_reports_truncation(self):
        async def article(request):
            return web.Response(text="a" * 20000 + "end")

        app = web.Application()
        app.router.add_get("/long", article)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"):
                url = str(fixture.make_url("/long"))
                preview = await read_webpage(url)
                extended = await read_webpage(url, extended=True)
        self.assertTrue(preview["truncated"])
        self.assertEqual(len(preview["text"]), 12000)
        self.assertFalse(extended["truncated"])
        self.assertTrue(extended["text"].endswith("end"))

    async def test_native_fetch_identifies_the_bot_to_public_sources(self):
        async def article(request):
            agent = request.headers.get("User-Agent", "")
            if "Hyperbot/" not in agent or "https://github.com/Birfy/hyperbot" not in agent:
                raise web.HTTPForbidden()
            return web.Response(text="Public article text")

        app = web.Application()
        app.router.add_get("/article", article)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"):
                page = await read_webpage(str(fixture.make_url("/article")))
        self.assertEqual((page["status"], page["text"]), ("ok", "Public article text"))

    async def test_native_html_read_yields_to_worker_while_parser_is_busy(self):
        entered = asyncio.Event()
        release = asyncio.Event()

        async def busy_parser(body, content_type, url, status, extended=False):
            entered.set()
            await release.wait()
            return "Title", "Extracted article", False

        async def article(request):
            return web.Response(text="<article>Source</article>", content_type="text/html")

        app = web.Application()
        app.router.add_get("/article", article)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"), patch("webpage_reader.html_parsers.parse", busy_parser):
                read = asyncio.create_task(read_webpage(str(fixture.make_url("/article"))))
                try:
                    await asyncio.wait_for(entered.wait(), 2)
                    self.assertFalse(read.done())
                finally:
                    release.set()
                    result = await read
        self.assertEqual((result["status"], result["text"]), ("ok", "Extracted article"))

    def test_public_sources_accept_native_text_formats_and_reject_binary(self):
        url = "https://example.com/data"
        for content, media_type in (
            (b'{"status":"open"}', "application/json; charset=utf-8"),
            (b"id,status\n1,open", "text/csv"),
            (b"<entry><status>open</status></entry>", "application/atom+xml"),
        ):
            with self.subTest(media_type=media_type):
                self.assertEqual(extract_page(content, media_type, url, 200), ("", content.decode()))
        with self.assertRaises(ValueError):
            extract_page(b"%PDF-1.6", "text/plain", url, 200)
        with self.assertRaises(ValueError):
            extract_page(b"\x89PNG\r\n\x1a\n", "application/json", url, 200)

    async def test_html_parsers_release_cancelled_work_and_preserve_native_text(self):
        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        url = "https://example.org/article"
        body = b"<html><title>Fixture</title><article>Native source text.</article></html>"
        expected = list(extract_page(body, "text/html", url, 200)) + [False]
        async def parse(payload):
            return await pool.parse(payload, "text/html", url, 200)

        self.assertEqual(await asyncio.wait_for(parse(body), 30), expected)
        # A dense DOM keeps the child busy across this deadline; the worker loop
        # must remain responsive and return the single parser slot on cancellation.
        dense = b"<article>" + b"<div><span>sample</span></div>" * 55000 + b"</article>"
        async with asyncio.timeout(2):
            with self.assertRaises(TimeoutError):
                await asyncio.wait_for(parse(dense), .05)
        self.assertEqual(await asyncio.wait_for(parse(body), 30), expected)
        self.assertEqual(await parse(body), expected)

    async def test_mixed_dns_answers_are_rejected(self):
        loop = asyncio.get_running_loop()
        good = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 443))
        private = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("10.0.0.1", 443))
        resolver = PublicResolver()
        with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=[good, private])):
            with self.assertRaisesRegex(OSError, "Non-public DNS"):
                await resolver.resolve("example.com", 443)
        with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=[good])):
            result = await resolver.resolve("example.com", 443)
        self.assertEqual([(item["host"], item["port"]) for item in result], [("8.8.8.8", 443)])

    def test_unsafe_targets_are_rejected_before_fetching(self):
        for address in ("127.0.0.1", "169.254.169.254", "224.0.0.9", "fe80::1", "::ffff:192.168.10.2"):
            with self.subTest(address=address):
                self.assertFalse(public_address(address))
        for url in ("file:///etc/hosts", "http://localhost:81", "https://abc@example.com",
                    "https://127.0.0.1", "https://[::ffff:127.0.0.1]", "https://example.com/with space"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                public_url(url)
        public_url("https://example.com/")
        public_url("http://8.8.8.8:80")

    async def test_archive_selection_has_strict_paths_and_allowed_formats(self):
        raw = BytesIO()
        with ZipFile(raw, "w") as archive:
            archive.writestr("records/deck.txt", "expected")
            archive.writestr("records/binary.bin", b"private input")
            archive.writestr("../outside.txt", "unavailable")
            alias = ZipInfo("records/alias.txt")
            alias.create_system = 3
            alias.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(alias, "/etc/hosts")
        self.assertIn("records/deck.txt", await read_zip(raw.getvalue(), None))
        self.assertNotIn("records/alias.txt", await read_zip(raw.getvalue(), None))
        self.assertEqual(await read_zip(raw.getvalue(), "records/deck.txt"), "expected")
        self.assertIn("unavailable", await read_zip(raw.getvalue(), "../outside.txt"))
        self.assertIn("unavailable", await read_zip(raw.getvalue(), "records/alias.txt"))
        self.assertIn("unsupported format", await read_zip(raw.getvalue(), "records/binary.bin"))
        for path in ("a//b.txt", "folder/./a.txt", "C:/file.txt", "folder\\file.txt", "/etc/hosts", "x\nfile.txt"):
            with self.subTest(path=path):
                self.assertFalse(readable_member(ZipInfo(path)))


if __name__ == "__main__":
    unittest.main()
