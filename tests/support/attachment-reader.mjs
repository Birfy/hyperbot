import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeProfile } from "./profiles.mjs";

export async function attachmentReaderProfile(directory) {
  const extension = join(directory, "attachment-reader.mjs");
  const module = new URL("../../packages/agent-core/dist/index.js", import.meta.url);
  await writeFile(extension, `import { nativeAttachmentReaderPlugin } from ${JSON.stringify(module.href)};
export default { apiVersion: 1, id: "native-document-reader", version: "1", plugins: [nativeAttachmentReaderPlugin()] };`);
  return writeProfile(directory, [extension]);
}

export function pdfWithText(value, paddingBytes = 0) {
  const stream = `BT /F1 18 Tf 72 680 Td (${value.replace(/[()\\]/g, "\\$&")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  if (paddingBytes) pdf += "%" + " ".repeat(paddingBytes) + "\n";
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\n`;
  return Buffer.from(`${pdf}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
