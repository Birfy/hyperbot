"""Work with the visible Chromium profile through a per-desktop Unix socket."""

import asyncio
import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

PROFILE = Path.home() / ".hyperbot" / "chromium"
CHROMIUM = "/usr/bin/chromium"
BROWSER_SOCKET = Path(os.environ["XDG_RUNTIME_DIR"]) / "browser.sock"
REQUEST_LIMIT = 24_000
REPLY_LIMIT = 27_000
ROLES = {"button", "link", "checkbox", "radio", "tab", "menuitem", "option"}


class BrowserRequestError(ValueError):
    pass


def web_url(url):
    if not isinstance(url, str) or not 1 <= len(url) <= 2048 or any(ord(char) < 32 for char in url):
        raise BrowserRequestError("Use an HTTP(S) page URL.")
    try:
        parsed = urlsplit(url)
    except ValueError:
        raise BrowserRequestError("Use an HTTP(S) page URL.") from None
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise BrowserRequestError("Use an HTTP(S) page URL.")
    return url


def browser_request(command, timeout=11):
    payload = json.dumps(command, ensure_ascii=False).encode() + b"\n"
    if len(payload) > REQUEST_LIMIT:
        raise ValueError("browser command is too large")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(timeout)
        client.connect(str(BROWSER_SOCKET))
        client.sendall(payload)
        with client.makefile("rb") as reader:
            reply = reader.readline(REPLY_LIMIT + 1)
    if not reply.endswith(b"\n") or len(reply) > REPLY_LIMIT:
        raise ValueError("invalid browser response")
    response = json.loads(reply)
    if response["status"] == "failed":
        raise RuntimeError("browser operation did not return a receipt")
    return response


class DesktopBrowser:
    def __init__(self):
        self.playwright = None
        self.context = None
        self.tab_ids = {}

    async def start(self):
        if self.context:
            return self.context
        if self.playwright is None:
            from playwright.async_api import async_playwright

            self.playwright = await async_playwright().start()
        context = await self.playwright.chromium.launch_persistent_context(
            PROFILE,
            executable_path=CHROMIUM,
            headless=False,
            no_viewport=True,
            timeout=6000,
            ignore_default_args=["--enable-automation", "--disable-popup-blocking"],
            args=["--force-renderer-accessibility=complete"],
        )
        self.context = context
        context.set_default_timeout(3200)
        context.set_default_navigation_timeout(4000)
        context.once("close", lambda _: self.clear_context(context))
        session = await context.browser.new_browser_cdp_session()
        try:
            # Keep Chromium's filenames and Downloads directory instead of Playwright's temporary GUIDs.
            await session.send("Browser.setDownloadBehavior", {"behavior": "default"})
        except Exception:
            await context.close()
            raise
        finally:
            if self.context is context:
                await session.detach()
        return context

    def clear_context(self, context):
        if self.context is context:
            self.context = None
            self.tab_ids.clear()

    def tab_id(self, page):
        if page not in self.tab_ids:
            self.tab_ids[page] = uuid4().hex
            page.once("close", lambda _: self.tab_ids.pop(page, None))
        return self.tab_ids[page]

    def tab(self, tab_id):
        page = next((page for page, key in self.tab_ids.items() if key == tab_id), None)
        if page is None or page.is_closed():
            raise BrowserRequestError("Tab unavailable. List this Bot's tabs again.")
        web_url(page.url)
        return page

    def list_tabs(self):
        tabs = []
        if self.context:
            for page in self.context.pages:
                try:
                    url = web_url(page.url)
                except BrowserRequestError:
                    continue
                tabs.append({"tab_id": self.tab_id(page), "url": url})
        recent = tabs[-30:]
        while len(inventory := json.dumps(recent, ensure_ascii=False)) > 6000:
            recent.pop(0)
        return inventory

    async def execute(self, command):
        operation = command["operation"]
        if operation == "shutdown":
            if self.context:
                await self.context.close()
            return "Browser closed."
        if operation == "system_open_url":
            url = web_url(command["url"])
            await self.start()
            # Chromium's CLI forwards to the running profile and preserves native downloads.
            subprocess.run([CHROMIUM, "--no-sandbox", f"--user-data-dir={PROFILE}", url], check=True, timeout=2,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return "Browser navigation requested."
        if operation == "tabs":
            return self.list_tabs()
        if operation == "open":
            from playwright.async_api import Error as PlaywrightError, TimeoutError as NavigationTimeout

            url = web_url(command["url"])
            context = await self.start()
            page = await context.new_page()
            download_started = asyncio.get_running_loop().create_future()

            def on_download(download):
                if not download_started.done():
                    download_started.set_result(download.suggested_filename)

            page.on("download", on_download)
            try:
                await page.goto(url, wait_until="domcontentloaded")
            except PlaywrightError as error:
                # Direct downloads abort the navigation before a document loads.
                # Require the download event so an unrelated aborted navigation still fails.
                if "Download is starting" not in error.message and "net::ERR_ABORTED" not in error.message:
                    if isinstance(error, NavigationTimeout) or "net::ERR_" in error.message:
                        return json.dumps({"status": "navigation_unavailable", "next":
                            "The tab did not finish loading. Inspect the tab list or use another source."})
                    raise
                try:
                    filename = await asyncio.wait_for(download_started, timeout=1)
                except TimeoutError:
                    raise error from None
                return json.dumps({
                    "status": "download_started",
                    "suggested_filename": filename,
                    "next": "Check Downloads for the completed file. If it exceeds the desktop export limit, share the source URL.",
                }, ensure_ascii=False)
            finally:
                page.remove_listener("download", on_download)
            await page.bring_to_front()
            return json.dumps({"tab_id": self.tab_id(page), "url": web_url(page.url)}, ensure_ascii=False)

        page = self.tab(command["tab_id"])
        if operation == "inspect":
            snapshot = await page.locator("body").aria_snapshot()
            text = f"{page.url}\n{snapshot}"
            return text if len(text) <= 6000 else text[:6000] + "\n[Page snapshot truncated]"
        if page.url != web_url(command["expected_url"]):
            raise BrowserRequestError("The tab navigated. Inspect the current page before acting.")
        name = command["name"]
        if not isinstance(name, str) or not name.strip() or len(name) > 200:
            raise BrowserRequestError("An exact visible label or accessible name is required.")
        if operation == "click" and command["role"] in ROLES:
            locator = page.get_by_role(command["role"], name=name, exact=True)
            await locator.click()
        elif operation == "fill":
            text = command["text"]
            if not isinstance(text, str) or len(text) > 4000 or "\0" in text:
                raise BrowserRequestError("Invalid form text.")
            editable = page.locator("input:not([type=password]), textarea, [contenteditable=true]")
            locator = page.get_by_label(name, exact=True).and_(editable)
            await locator.fill(text)
        else:
            raise BrowserRequestError("Unknown browser operation.")
        return "Browser action completed. Inspect the tab for the updated result."


async def serve():
    os.umask(0o077)
    browser = DesktopBrowser()
    gate = asyncio.Lock()

    async def handle(reader, writer):
        try:
            async with asyncio.timeout(10):
                raw = await reader.readline()
                async with gate:
                    command = json.loads(raw)
                    timeout = 3 if command.get("operation") == "shutdown" else 9
                    async with asyncio.timeout(timeout):
                        content = await browser.execute(command)
            response = {"status": "ok", "content": content}
        except BrowserRequestError as error:
            response = {"status": "rejected", "content": str(error)}
        except Exception as error:
            print(f"Browser operation failed ({type(error).__name__})", file=sys.stderr, flush=True)
            response = {"status": "failed"}
        try:
            writer.write(json.dumps(response, ensure_ascii=False).encode() + b"\n")
            await writer.drain()
        except (ConnectionError, OSError):
            pass
        finally:
            writer.close()

    server = await asyncio.start_unix_server(handle, BROWSER_SOCKET, limit=REQUEST_LIMIT)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(serve())
