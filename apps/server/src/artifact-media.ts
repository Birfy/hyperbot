import type { ArtifactMediaType } from "@hyperbot/contracts";

export function imageMediaType(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length >= 24 && buffer.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      && buffer.toString("ascii", 12, 16) === "IHDR") return "image/png";
  if (buffer.length >= 4 && buffer.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (buffer.length >= 16 && buffer.toString("ascii", 0, 4) === "RIFF"
      && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

export function uploadMediaType(name: string, bytes: Uint8Array): ArtifactMediaType {
  const image = imageMediaType(bytes);
  if (image) return image;
  if (/\.(txt|md|markdown|csv|tsv|json|log|xml|yaml|yml)$/i.test(name) && !bytes.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return /\.(md|markdown)$/i.test(name) ? "text/markdown" : "text/plain";
    } catch {
      return "application/octet-stream";
    }
  }
  return "application/octet-stream";
}
