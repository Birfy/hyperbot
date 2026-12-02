"""Bounded text extraction using Agent Core's local document parsers."""

import asyncio
from base64 import b64decode, b64encode
from collections import OrderedDict
from hashlib import sha256
import json
import os
from io import BytesIO
from math import isfinite
from pathlib import Path, PurePosixPath
from stat import S_IFMT, S_IFREG
import sys
from tempfile import TemporaryDirectory
from time import monotonic
from zipfile import ZipFile


MAX_FILE = 8 * 1024 * 1024
MAX_PDF = 32 * 1024 * 1024
MAX_TEXT = 100_000
MAX_SPREADSHEET_FILLS = 12_000
PAGE_SIZE = 1000
PARSERS = asyncio.Semaphore(2)
AUDIO_PARSERS = asyncio.Semaphore(2)
AUDIO_PROCESS_TIMEOUT = 110
EXTRACTION_CACHE = OrderedDict()
EXTRACTION_TTL = 240
MAX_CACHED_DOCUMENTS = 12
AUDIO_FORMATS = {"mp3", "wav"}
AUDIO_DISABLED = "Audio transcription requires a configured audio provider."
AUDIO_FAILED = "The audio provider could not transcribe this attachment."
UNREADABLE = "Unable to extract text from this document. It may be invalid, encrypted, or outside the reader limits."


async def read_attachment(request):
    try:
        data = b64decode(request.data, validate=True)
    except ValueError:
        return {"text": UNREADABLE, "nextOffset": None}
    if not 0 < len(data) <= (MAX_PDF if request.format == "pdf" else MAX_FILE):
        return {"text": UNREADABLE, "nextOffset": None}
    large_pdf = request.format == "pdf" and len(data) > MAX_FILE
    page_size = 6000 if large_pdf else PAGE_SIZE
    env = {"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
    audio = request.format in AUDIO_FORMATS
    if audio:
        if not os.environ.get("AUDIO_API_KEY") or not os.environ.get("AUDIO_TRANSCRIPTION_MODEL"):
            return {"text": AUDIO_DISABLED, "nextOffset": None}
        env.update({name: os.environ[name] for name in
                    ("AUDIO_API_KEY", "AUDIO_BASE_URL", "AUDIO_TRANSCRIPTION_MODEL", "SSL_CERT_FILE")
                    if os.environ.get(name)})
    key = request.runId, request.format, request.member, sha256(data).digest()
    async with AUDIO_PARSERS if audio else PARSERS:
        now = monotonic()
        while EXTRACTION_CACHE and next(iter(EXTRACTION_CACHE.values()))[0] <= now:
            EXTRACTION_CACHE.popitem(last=False)
        cached = EXTRACTION_CACHE.get(key)
        if cached is not None:
            return document_page(cached[1], request.offset, page_size)
        with TemporaryDirectory(prefix="hyperbot-attachment-") as directory:
            child = await asyncio.create_subprocess_exec(
                sys.executable, "-I", str(Path(__file__).resolve()), request.format,
                *([request.member] if request.member is not None else []),
                cwd=directory, env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                output, _ = await asyncio.wait_for(child.communicate(data), timeout=AUDIO_PROCESS_TIMEOUT if audio else 14)
                if child.returncode == 0:
                    extracted = json.loads(output)
                    EXTRACTION_CACHE[key] = monotonic() + EXTRACTION_TTL, extracted
                    while len(EXTRACTION_CACHE) > MAX_CACHED_DOCUMENTS:
                        EXTRACTION_CACHE.popitem(last=False)
                    return document_page(extracted, request.offset, page_size)
            except (TimeoutError, ValueError):
                pass
            finally:
                if child.returncode is None:
                    try:
                        child.kill()
                    except ProcessLookupError:
                        pass
                    await child.wait()
    return {"text": AUDIO_FAILED if audio else UNREADABLE, "nextOffset": None}


def document_page(extracted, offset, page_size=PAGE_SIZE):
    text = extracted["text"]
    end = offset + page_size
    result = {"text": text[offset:end], "nextOffset": end if end < len(text) else None}
    if offset == 0 and extracted.get("preview"):
        result["preview"] = extracted["preview"]
    return result


def check_office(path, kind):
    with ZipFile(path) as archive:
        entries = archive.infolist()
        if (len(entries) > 512 or sum(entry.file_size for entry in entries) > 32 * 1024 * 1024
                or any(entry.file_size > 8 * 1024 * 1024 or entry.flag_bits & 1 for entry in entries)):
            raise ValueError("Office archive exceeds the reader limits")
        archive.getinfo({"docx": "word/document.xml", "xlsx": "xl/workbook.xml",
                         "pptx": "ppt/presentation.xml"}[kind])
        if kind == "xlsx":
            check_workbook_size(archive, entries)


def check_workbook_size(archive, entries):
    from lxml.etree import iterparse
    from openpyxl.utils.cell import range_boundaries

    cells = 0
    for entry in entries:
        if not entry.filename.startswith("xl/worksheets/") or not entry.filename.endswith(".xml"):
            continue
        rows, columns = 0, 0
        with archive.open(entry) as xml:
            for _, node in iterparse(xml, events=("end",), resolve_entities=False, no_network=True):
                tag = node.tag.rsplit("}", 1)[-1]
                if tag in ("c", "dimension") and node.get("r" if tag == "c" else "ref"):
                    _, _, col, row = range_boundaries(node.get("r" if tag == "c" else "ref"))
                    rows, columns = max(rows, row or 0), max(columns, col or 0)
                elif tag == "row":
                    rows = max(rows, int(node.get("r", "0")))
                if cells + rows * max(columns, 1) > 50_000 or rows > 5000 or columns > 128:
                    raise ValueError("Workbook exceeds the reader grid limits")
                node.clear()
        cells += rows * max(columns, 1)


def pdf_preview(page):
    x0, top, x1, bottom = page.mediabox
    longest = max(x1 - x0, bottom - top)
    if not isfinite(longest) or longest <= 0:
        return None
    image = page.to_image(resolution=min(180, 1400 * 72 / longest), force_mediabox=True).original
    with BytesIO() as output:
        image.convert("RGB").save(output, format="JPEG", quality=82)
        data = output.getvalue()
    return b64encode(data).decode("ascii") if len(data) <= 1_500_000 else None


def spreadsheet_fills(path):
    """Keep the color and coordinates of directly filled cells, including empty cells."""
    from openpyxl import load_workbook

    book = load_workbook(path, read_only=True, data_only=True, keep_links=False)
    remaining = MAX_SPREADSHEET_FILLS
    sections = []
    try:
        for sheet in book.worksheets:
            sheet.reset_dimensions()
            coordinates = {}
            for row in sheet.iter_rows():
                for cell in row:
                    fill = getattr(cell, "fill", None)
                    if getattr(fill, "patternType", None) != "solid":
                        continue
                    color = fill.fgColor
                    if color.type == "rgb":
                        label = f"#{color.rgb[-6:]}"
                    else:
                        label = f"{color.type} {color.value}"
                    if color.tint:
                        label += f" (tint {color.tint:g})"
                    coordinates.setdefault(label, []).append(cell.coordinate)
            if not coordinates:
                continue
            heading = f"Solid cell fills in sheet {sheet.title!r}:"
            sections.append(heading)
            remaining -= len(heading) + 1
            for label, cells in coordinates.items():
                line = f"{label}: {' '.join(cells)}"
                if len(line) + 1 > remaining:
                    excerpt = line[:max(0, remaining - 1)].rpartition(" ")[0]
                    if excerpt.startswith(f"{label}: "):
                        sections.append(excerpt)
                    sections.append("[Solid cell fill listing reached the reader limit.]")
                    return sections
                sections.append(line)
                remaining -= len(line) + 1
    finally:
        book.close()
    return sections


async def parse(kind, path):
    if kind == "pptx":
        from openjiuwen.harness.personal_context.fetch.local_markdown import render_document

        result = render_document(path.read_bytes(), ".pptx", "attachment.pptx", MAX_TEXT)
        text = result["content"]
        if result["content_truncated"]:
            notice = "\n[Presentation extraction reached the reader limit.]"
            return text[:MAX_TEXT - len(notice)] + notice
        return text
    if kind == "pdf":
        from openjiuwen.core.retrieval.indexing.processor.parser.pdf_parser import PDFParser

        class TextPdf(PDFParser):
            @staticmethod
            async def _extract_images_from_pdf_page(pdf_page, pdf_page_num, filename):
                if pdf_page_num > 200:
                    raise ValueError("PDF exceeds the reader page limit")
                return []

        parser = TextPdf()
    elif kind == "docx":
        from openjiuwen.core.retrieval.indexing.processor.parser.word_parser import WordParser

        class TextWord(WordParser):
            @staticmethod
            def _extract_images_from_paragraph(element, doc, paragraph_num, filename):
                return []

        parser = TextWord()
    else:
        from openjiuwen.core.retrieval.indexing.processor.parser.excel_parser import ExcelParser

        parser = ExcelParser()
    documents = await parser.parse(str(path), doc_id="attachment")
    if kind != "xlsx":
        return documents[0].text if documents else ""
    rows = []
    sheets = set()
    sheets_with_rows = {document.metadata.get("sheet_name") for document in documents
                        if document.metadata.get("source_type") == "row"}
    for document in documents:
        sheet = document.metadata.get("sheet_name")
        if document.metadata.get("source_type") != "row" and sheet in sheets_with_rows:
            continue
        if sheet not in sheets:
            rows.append(f"Sheet: {sheet}")
            sheets.add(sheet)
        rows.append(document.text)
    fills = spreadsheet_fills(path)
    if fills:
        rows.extend(["", *fills])
    return "\n".join(rows)


def readable_member(entry):
    name = entry.filename
    if (entry.is_dir() or len(name) > 512 or any(ord(char) < 32 or ord(char) == 127 for char in name)
            or name.startswith("/") or "\\" in name or ":" in name
            or any(part in {"", ".", ".."} for part in name.split("/"))):
        return False
    return S_IFMT(entry.external_attr >> 16) in (0, S_IFREG)


async def read_zip(data, member):
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 512:
            raise ValueError("ZIP exceeds the entry limit")
        if member is None:
            rows = ["ZIP entries (path and uncompressed bytes):"]
            rows.extend(f"{entry.filename} ({entry.file_size})" for entry in entries if readable_member(entry))
            return "\n".join(rows)
        matches = [entry for entry in entries if entry.filename == member]
        if len(matches) != 1 or not readable_member(matches[0]):
            return "The selected ZIP member is unavailable."
        entry = matches[0]
        if entry.flag_bits & 1 or not 0 < entry.file_size <= MAX_FILE:
            return "The selected ZIP member is empty, encrypted, or outside the reader limits."
        kind = PurePosixPath(entry.filename).suffix.lower().removeprefix(".")
        document = kind in {"pdf", "docx", "xlsx", "pptx"}
        if not document and kind not in {"txt", "md", "csv", "tsv", "json", "xml", "html", "log", "py"}:
            return "The selected ZIP member has an unsupported format."
        with archive.open(entry) as stream:
            raw = stream.read(MAX_FILE + 1)
        if len(raw) != entry.file_size:
            raise ValueError("Invalid ZIP member length")
        if not document:
            return raw.decode("utf-8-sig", errors="replace")
        return await read_document(kind, raw)


async def read_document(kind, data):
    if kind == "pdf":
        if not data.startswith(b"%PDF-"):
            raise ValueError("Invalid PDF")
        if len(data) > MAX_FILE:
            return read_large_pdf(data)
    path = Path(f"attachment.{kind}")
    path.write_bytes(data)
    if kind != "pdf":
        check_office(path, kind)
    return await parse(kind, path)


def read_large_pdf(data):
    # PDFium is also used by pdfplumber for rendering. Extract text without
    # building and retaining pdfminer layout objects for the entire document.
    from pypdfium2 import PdfDocument

    text = ""
    with PdfDocument(data) as document:
        if len(document) > 200:
            raise ValueError("PDF exceeds the reader page limit")
        for index in range(len(document)):
            page = document[index]
            try:
                page_text = page.get_textpage()
                try:
                    text += page_text.get_text_bounded() + "\n"
                finally:
                    page_text.close()
            finally:
                page.close()
            if len(text) >= MAX_TEXT:
                break
    return text[:MAX_TEXT]


async def transcribe(kind, data):
    from urllib.parse import urlsplit
    from openjiuwen.harness.schema.config import AudioModelConfig
    from openjiuwen.harness.tools.multimodal.audio import AudioTranscriptionTool

    if kind == "wav" and not (data.startswith(b"RIFF") and data[8:12] == b"WAVE"):
        raise ValueError("Invalid WAV")
    if kind == "mp3" and not (data.startswith(b"ID3") or
                              (len(data) > 3 and data[0] == 255 and data[1] & 224 == 224)):
        raise ValueError("Invalid MP3")
    config = AudioModelConfig.from_env()
    endpoint = urlsplit(config.base_url)
    secure = endpoint.scheme == "https" or (endpoint.scheme == "http" and
                                             endpoint.hostname in {"127.0.0.1", "::1", "localhost"})
    if not secure or not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment:
        raise ValueError("Invalid audio provider URL")
    config.max_retries = 2
    config.max_audio_bytes = MAX_FILE
    path = Path(f"speech.{kind}").resolve()
    path.write_bytes(data)
    outcome = await AudioTranscriptionTool(audio_model_config=config).invoke({"audio_path_or_url": str(path)})
    if not outcome.success:
        raise ValueError("Transcription failed")
    return outcome.data["text"]


def main(kind, member=None):
    import logging
    import resource

    file_limit = MAX_PDF if kind == "pdf" else MAX_FILE
    resource.setrlimit(resource.RLIMIT_CPU, (10, 11))
    resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit, file_limit))
    if sys.platform == "linux":
        memory = 1024 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    from openjiuwen.core.common.logging.log_config import configure_log_config

    configure_log_config({"level": logging.CRITICAL + 1, "output": [], "interface_output": [], "performance_output": []})
    data = sys.stdin.buffer.read(file_limit + 1)
    if len(data) > file_limit or (member is not None and kind != "zip"):
        raise ValueError("Invalid attachment")
    if kind in AUDIO_FORMATS:
        content = transcribe(kind, data)
    elif kind == "zip":
        content = read_zip(data, member)
    else:
        content = read_document(kind, data)
    text = asyncio.run(content).strip()[:MAX_TEXT]
    preview = None
    if kind == "pdf":
        try:
            import pdfplumber

            with pdfplumber.open(BytesIO(data)) as pdf:
                page = pdf.pages[0]
                if page.images or page.curves or not page.chars:
                    preview = pdf_preview(page)
        except (OSError, RuntimeError, ValueError, OverflowError, IndexError):
            pass
    if not text:
        text = "No readable text was extracted."
    print(json.dumps({"text": text, "preview": preview}))


if __name__ == "__main__":
    main(sys.argv[1], *sys.argv[2:])
