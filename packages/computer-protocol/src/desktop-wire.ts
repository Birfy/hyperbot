import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export const desktopWidth = 1024;
export const dockerDesktopArchivesId = "docker-desktop-home";
export const desktopHeight = 768;
export const maxDesktopWindowBytes = 24_128;
export const desktopShellTimeoutMs = 240_000;
export const maxDesktopShellBytes = 110_000;
export const maxDesktopBrowserBytes = 24_128;
export const desktopIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const desktopInstanceHeader = "x-hyperbot-desktop-instance";
export const desktopRunHeader = "x-hyperbot-desktop-run";
export const desktopArtifactHeader = "x-hyperbot-desktop-artifact";
export const desktopFilenameHeader = "x-hyperbot-desktop-filename";
export const desktopRevisionPattern = /^[a-f0-9]{64}$/;

export function desktopRevision(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export class DesktopTransportUnavailable extends Error {}
export class DesktopExportError extends Error {
  constructor(readonly code: "computer_file_unavailable" | "computer_file_rejected" | "computer_export_timeout" | "computer_export_failed",
              readonly exitStatus?: number) {
    super(code);
  }

  get status(): number {
    return { computer_file_unavailable: 404, computer_file_rejected: 422, computer_export_timeout: 504, computer_export_failed: 502 }[this.code];
  }
}

export class DesktopCapacityReached extends Error {}

export function desktopSocketPath(path: string): string {
  if (!isAbsolute(path) || path !== resolve(path) || path.includes("\0") || Buffer.byteLength(path) > 100) {
    throw new Error("HYPERBOT_DESKTOP_SOCKET requires an absolute Unix socket path of at most 100 bytes");
  }
  return path;
}

export function desktopSocketOwner(path: string) {
  const directory = lstatSync(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new Error("The desktop socket requires a private directory owned by the current user");
  }
}

export function desktopToken(value: string | undefined): string {
  if (!value || !/^[\x21-\x7e]{24,256}$/.test(value)) {
    throw new Error("HYPERBOT_DESKTOP_TOKEN requires 24 to 256 printable characters");
  }
  return value;
}

export function safeDesktopName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value !== "." && value !== ".." && !/[\\/\x00-\x1f\x7f]/.test(value);
}

export function safeDesktopAppName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\x00-\x1f]/.test(value);
}

export function safeDesktopExport(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  const [root, ...parts] = value.split("/");
  const name = parts.at(-1);
  return (root === "Downloads" || root === "Exports") && !!name && name.length <= 120
    && !name.endsWith(".crdownload") && parts.every(safeDesktopName);
}
