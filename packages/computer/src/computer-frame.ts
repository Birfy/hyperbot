export const maxComputerFrameBytes = 1_500_000;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function validComputerFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 33 || bytes.byteLength > maxComputerFrameBytes) return false;
  const header = Buffer.from(bytes.subarray(0, 24));
  return header.subarray(0, 8).equals(pngSignature) && header.readUInt32BE(8) === 13
    && header.toString("ascii", 12, 16) === "IHDR" && header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0;
}
