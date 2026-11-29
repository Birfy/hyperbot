"""Bounded text extraction using Agent Core's local document parsers."""

import asyncio
from base64 import b64decode
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile


MAX_FILE = 8 * 1024 * 1024
MAX_TEXT = 100_000
PAGE_SIZE = 1000
PARSERS = asyncio.Semaphore(2)
UNREADABLE = "Unable to extract text from this document. It may be invalid, encrypted, or outside the reader limits."


async def read_attachment(request):
    try:
        data = b64decode(request.data, validate=True)
    except ValueError:
        return {"text": UNREADABLE, "nextOffset": None}
    if not 0 < len(data) <= MAX_FILE:
        return {"text": UNREADABLE, "nextOffset": None}
    async with PARSERS:
        with TemporaryDirectory(prefix="hyperbot-attachment-") as directory:
            child = await asyncio.create_subprocess_exec(
                sys.executable, "-I", str(Path(__file__).resolve()), request.format, str(request.offset),
                cwd=directory, env={"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"},
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                output, _ = await asyncio.wait_for(child.communicate(data), timeout=14)
                if child.returncode == 0:
                    return json.loads(output)
            except (TimeoutError, ValueError):
                pass
            finally:
                if child.returncode is None:
                    try:
                        child.kill()
                    except ProcessLookupError:
                        pass
                    await child.wait()
    return {"text": UNREADABLE, "nextOffset": None}


def check_office(path, kind):
    with ZipFile(path) as archive:
        entries = archive.infolist()
        if (len(entries) > 512 or sum(entry.file_size for entry in entries) > 32 * 1024 * 1024
                or any(entry.file_size > 8 * 1024 * 1024 or entry.flag_bits & 1 for entry in entries)):
            raise ValueError("Office archive exceeds the reader limits")
        archive.getinfo("word/document.xml" if kind == "docx" else "xl/workbook.xml")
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


async def parse(kind, path):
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
    return "\n".join(rows)


def main(kind, offset):
    import logging
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (10, 11))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_FILE, MAX_FILE))
    if sys.platform == "linux":
        memory = 1024 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    from openjiuwen.core.common.logging.log_config import configure_log_config

    configure_log_config({"level": logging.CRITICAL + 1, "output": [], "interface_output": [], "performance_output": []})
    path = Path(f"attachment.{kind}")
    data = sys.stdin.buffer.read(MAX_FILE + 1)
    if len(data) > MAX_FILE or (kind == "pdf" and not data.startswith(b"%PDF-")):
        raise ValueError("Invalid attachment")
    path.write_bytes(data)
    if kind != "pdf":
        check_office(path, kind)
    text = asyncio.run(parse(kind, path)).strip()[:MAX_TEXT]
    if not text:
        text = "No readable text was extracted. An image-only scan requires a visual reader."
    end = offset + PAGE_SIZE
    print(json.dumps({"text": text[offset:end], "nextOffset": end if end < len(text) else None}))


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]))
