"""Structured fixture files for the advanced acceptance exercises."""

from base64 import b64decode
from io import BytesIO
import json
from pathlib import Path
import sys


def make_pdf(path, lines):
    pages = lines["pages"] if isinstance(lines, dict) else [lines]
    page_refs = " ".join(f"{4 + 2 * index} 0 R" for index in range(len(pages)))
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{page_refs}] /Count {len(pages)} >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for index, page in enumerate(pages):
        stream = ["BT /F1 14 Tf 50 760 Td"]
        for n, line in enumerate(page):
            if n:
                stream.append("0 -22 Td")
            safe = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            stream.append(f"({safe}) Tj")
        stream.append("ET")
        contents = "\n".join(stream)
        objects.extend([
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources "
            f"<< /Font << /F1 3 0 R >> >> /Contents {5 + 2 * index} 0 R >>",
            f"<< /Length {len(contents)} >>\nstream\n{contents}\nendstream",
        ])
    doc = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(doc))
        doc.extend(f"{index} 0 obj\n{obj}\nendobj\n".encode("ascii"))
    if isinstance(lines, dict) and (padding := lines.get("padding", 0)):
        doc.extend((b"%" + b" " * 1022 + b"\n") * (padding // 1024))
    xref = len(doc)
    doc.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    doc.extend("".join(f"{offset:010d} 00000 n \n" for offset in offsets).encode())
    doc.extend(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    path.write_bytes(doc)


def make_docx(path, spec):
    from docx import Document
    from docx.enum.section import WD_ORIENT, WD_SECTION
    from docx.shared import Inches

    doc = Document()
    doc.sections[0].header.paragraphs[0].text = spec.get("header", "")
    doc.sections[0].footer.paragraphs[0].text = spec.get("footer", "")
    doc.add_heading(spec["title"], 0)
    for section in spec["sections"]:
        doc.add_heading(section["title"], 1)
        for text in section.get("paragraphs", []):
            doc.add_paragraph(text)
        for text in section.get("steps", []):
            doc.add_paragraph(text, "List Number")
        if "landscape" in section:
            style = doc.add_section(WD_SECTION.NEW_PAGE)
            style.orientation = WD_ORIENT.LANDSCAPE
            style.page_width, style.page_height = style.page_height, style.page_width
        if rows := section.get("table"):
            table = doc.add_table(rows=0, cols=len(rows[0]))
            table.style = "Table Grid"
            for row in rows:
                for cell, value in zip(table.add_row().cells, row, strict=True):
                    cell.text = str(value)
        if picture := section.get("image"):
            doc.add_picture(BytesIO(b64decode(picture)), width=Inches(3))
            doc.add_paragraph(section["caption"], "Caption")
    doc.save(path)


def make_xlsx(path, spec):
    from openpyxl import Workbook

    workbook = Workbook()
    workbook.remove(workbook.active)
    for sheet in spec["sheets"]:
        page = workbook.create_sheet(sheet["name"])
        for row in sheet["rows"]:
            page.append(row)
        page.freeze_panes = "A2"
    workbook.save(path)


def make_pptx(path, spec):
    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
    from pptx.util import Inches, Pt

    deck = Presentation()
    deck.slide_width = Inches(13.333)
    deck.slide_height = Inches(7.5)
    for page in spec["slides"]:
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        title = slide.shapes.add_textbox(Inches(0.65), Inches(0.5), Inches(12), Inches(0.75))
        title.text_frame.text = page["title"]
        title.text_frame.paragraphs[0].runs[0].font.size = Pt(30)
        for index, text in enumerate(page.get("lines", [])):
            shape = slide.shapes.add_textbox(Inches(0.65), Inches(1.35 + index * 0.4), Inches(12), Inches(0.4))
            shape.text_frame.text = text
            shape.text_frame.paragraphs[0].runs[0].font.size = Pt(18)
        if chart := page.get("chart"):
            data = CategoryChartData()
            data.categories = chart["labels"]
            for name, values in chart["series"]:
                data.add_series(name, values)
            entry = slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(0.7), Inches(3),
                                           Inches(11.9), Inches(3.9), data)
            entry.chart.has_legend = True
            entry.chart.legend.position = XL_LEGEND_POSITION.BOTTOM
            entry.chart.value_axis.has_title = True
            entry.chart.value_axis.axis_title.text_frame.text = chart.get("axis", "Amount")
        slide.notes_slide.notes_text_frame.text = page.get("notes", "")
    deck.save(path)


def inspect(path):
    if path.suffix == ".docx":
        from docx import Document

        doc = Document(path)
        return {
            "paragraphs": [[p.style.name, p.text] for p in doc.paragraphs if p.text],
            "tables": [[[cell.text for cell in row.cells] for row in table.rows] for table in doc.tables],
            "images": len(doc.inline_shapes),
            "orientations": [section.orientation.name for section in doc.sections],
            "headers": [p.text for p in doc.sections[0].header.paragraphs],
            "footers": [p.text for p in doc.sections[0].footer.paragraphs],
        }
    if path.suffix == ".xlsx":
        from openpyxl import load_workbook

        workbook = load_workbook(path, data_only="recalculated" in path.parts)
        return {page.title: list(page.values) for page in workbook}
    if path.suffix == ".pdf":
        import pdfplumber

        with pdfplumber.open(path) as doc:
            return [page.extract_text() for page in doc.pages]
    if path.suffix == ".pptx":
        from pptx import Presentation

        deck = Presentation(path)
        slides = []
        for slide in deck.slides:
            shapes = list(slide.shapes)
            assert all(shape.left >= 0 and shape.top >= 0 for shape in shapes)
            assert all(shape.left + shape.width <= deck.slide_width and
                       shape.top + shape.height <= deck.slide_height for shape in shapes)
            slides.append({
                "text": [shape.text for shape in shapes if shape.has_text_frame],
                "notes": slide.notes_slide.notes_text_frame.text,
                "charts": [{
                    "categories": [category.label for category in shape.chart.plots[0].categories],
                    "series": [[serie.name, list(serie.values)] for serie in shape.chart.series],
                    "axis": shape.chart.value_axis.axis_title.text_frame.text,
                    "legend": shape.chart.has_legend,
                } for shape in shapes if shape.has_chart],
            })
        return slides
    raise ValueError(f"Unknown office file: {path.suffix}")


def main():
    mode, raw_path, *spec = sys.argv[1:]
    path = Path(raw_path)
    if mode in {"extract", "pdf-page-pixels"}:
        from pypdfium2 import PdfDocument

        with PdfDocument(path) as source:
            page = int(spec[0])
            if mode == "extract":
                with PdfDocument.new() as destination:
                    destination.import_pages(source, [page - 1])
                    destination.save(spec[1])
            else:
                import hashlib

                selected = source[page - 1]
                bitmap = selected.render()
                try:
                    print(json.dumps(hashlib.sha256(bitmap.to_pil().tobytes()).hexdigest()))
                finally:
                    bitmap.close()
                    selected.close()
    elif mode == "inspect":
        print(json.dumps(inspect(path)))
    elif mode == "change-demand":
        from openpyxl import load_workbook

        workbook = load_workbook(path)
        for cell, value in json.loads(spec[0]).items():
            workbook["Staffing"][cell] = value
        workbook.save(path)
    else:
        writers = {".docx": make_docx, ".xlsx": make_xlsx, ".pptx": make_pptx, ".pdf": make_pdf}
        writers[path.suffix](path, json.loads(spec[0]))


if __name__ == "__main__":
    main()
