import { lstatSync } from "node:fs";
import { request } from "node:http";
import type { Artifact, ComputerInput } from "@hyperbot/contracts";
import { maxDesktopArtifactBytes, type ComputerBackend, type DesktopBrowserCommand, type ComputerShellRequest } from "@hyperbot/core";
import { DesktopExportError, desktopArtifactHeader, desktopFilenameHeader, desktopHeight, desktopIdPattern, desktopInstanceHeader, desktopRunHeader,
  desktopRevision, desktopRevisionPattern, desktopShellTimeoutMs, desktopSocketOwner, desktopSocketPath, desktopToken, desktopWidth, DesktopCapacityReached, DesktopTransportUnavailable,
  maxComputerFrameBytes, maxDesktopBrowserBytes, maxDesktopShellBytes, maxDesktopWindowBytes, validComputerFrame } from "@hyperbot/computer-protocol";

const catalog = "/v1/desktops";
const binary = "application/octet-stream";
type Call = {
  method: "GET" | "POST"; path: string; timeout: number; maxBytes?: number; signal?: AbortSignal;
  body?: Uint8Array | string; headers?: Record<string, string>;
};
type Response = { status: number; instance?: string; bytes: Buffer };

export class RemoteComputerBackend implements ComputerBackend {
  readonly width = desktopWidth;
  readonly height = desktopHeight;
  private readonly socket: string;
  private readonly authorization: string;
  private instance?: string;
  private revision?: string;
  private supportsBrowser = false;

  private supportsShell = false;
  get shellAvailable() { return this.supportsShell; }

  get browserAvailable() { return this.supportsBrowser; }

  constructor(socket: string, token: string) {
    this.socket = desktopSocketPath(socket);
    this.authorization = `Bearer ${desktopToken(token)}`;
  }

  checkpointRevision(): string | undefined { return this.revision; }

  async running(): Promise<string[]> {
    this.supportsShell = false;
    this.supportsBrowser = false;
    const { status, instance, bytes } = await this.call({ method: "GET", path: catalog, timeout: 8_000, maxBytes: 65_536 });
    if (status !== 200 || !instance || !desktopIdPattern.test(instance)) throw new DesktopTransportUnavailable("Desktop host handshake failed");
    const result = JSON.parse(bytes.toString("utf8")) as { running?: unknown; browser?: unknown; shell?: unknown; revision?: unknown };
    if (!Array.isArray(result.running) || !result.running.every((id) => typeof id === "string" && desktopIdPattern.test(id))
      || (result.revision !== undefined && (typeof result.revision !== "string" || !desktopRevisionPattern.test(result.revision)))) {
      throw new DesktopTransportUnavailable("Desktop host returned invalid catalog metadata");
    }
    this.instance = instance;
    this.revision = desktopRevision(this.socket, typeof result.revision === "string" ? result.revision : `legacy-host:${instance}`);
    this.supportsBrowser = result.browser === true;
    this.supportsShell = result.shell === true;
    return result.running;
  }

  async start(id: string): Promise<void> {
    await this.command(id, "wake", { method: "POST", timeout: 55_000 });
  }

  async stop(id: string): Promise<void> {
    await this.command(id, "sleep", { method: "POST", timeout: 23_000 });
  }

  async snapshot(id: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const bytes = await this.command(id, "frame", { method: "GET", timeout: 13_000, maxBytes: maxComputerFrameBytes });
    signal?.throwIfAborted();
    if (!validComputerFrame(bytes)) throw new Error("Desktop host returned an invalid frame");
    return bytes;
  }

  async readWindow(id: string, application: string | null, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const bytes = await this.command(id, "window", { method: "POST", timeout: 16_000, maxBytes: maxDesktopWindowBytes,
      body: JSON.stringify({ application }) });
    signal?.throwIfAborted();
    return bytes.toString("utf8");
  }

  async input(id: string, action: ComputerInput, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // Once issued, keep waiting for the bounded input operation to finish before releasing the caller's gate.
    await this.command(id, "input", { method: "POST", timeout: action.type === "open_url" ? 18_000 : 12_000,
      body: JSON.stringify(action) });
  }

  async runShell(id: string, request: ComputerShellRequest, signal?: AbortSignal): Promise<string> {
    const bytes = await this.command(id, "shell", { method: "POST", timeout: desktopShellTimeoutMs + 12_000,
      maxBytes: maxDesktopShellBytes, body: JSON.stringify(request), signal });
    return bytes.toString("utf8");
  }

  async browser(id: string, action: DesktopBrowserCommand, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const bytes = await this.command(id, "browser", { method: "POST", timeout: 18_000, maxBytes: maxDesktopBrowserBytes,
      body: JSON.stringify(action) });
    signal?.throwIfAborted();
    return bytes.toString("utf8");
  }

  async clearClipboard(id: string): Promise<void> {
    await this.command(id, "clipboard", { method: "POST", timeout: 11_000 });
  }

  exportFile(id: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.command(id, "export", { method: "POST", timeout: 12_000, maxBytes: maxDesktopArtifactBytes,
      body: JSON.stringify({ path }), signal });
  }

  async stageArtifact(id: string, runId: string, artifact: Pick<Artifact, "id" | "name">,
                      bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (bytes.byteLength > maxDesktopArtifactBytes) throw new Error("Desktop attachment is too large");
    const receipt = await this.command(id, "stage", { method: "POST", timeout: 15_000, maxBytes: 2048, body: bytes,
      headers: { "content-type": binary, [desktopRunHeader]: runId, [desktopArtifactHeader]: artifact.id,
        [desktopFilenameHeader]: encodeURIComponent(artifact.name) } });
    signal?.throwIfAborted();
    const { path } = JSON.parse(receipt.toString("utf8")) as { path?: unknown };
    if (path !== `/tmp/hyperbot-inputs/${runId}/${artifact.id}/${artifact.name}`) throw new Error("Invalid desktop attachment receipt");
    return path;
  }

  private async command(id: string, operation: string, options: Omit<Call, "path">): Promise<Buffer> {
    if (!desktopIdPattern.test(id)) throw new Error("Invalid computer identifier");
    if (!this.instance) await this.running();
    const instance = this.instance!;
    const result = await this.call({ ...options, path: `${catalog}/${id}/${operation}`,
      headers: { ...options.headers, [desktopInstanceHeader]: instance } });
    if (result.instance !== instance || result.status === 409) throw new DesktopTransportUnavailable("Desktop host connection changed");
    if (operation === "export" && result.status !== 200) {
      if (result.status === 404) throw new DesktopExportError("computer_file_unavailable");
      if (result.status === 422) throw new DesktopExportError("computer_file_rejected");
      if (result.status === 504) throw new DesktopExportError("computer_export_timeout");
      if (result.status === 502) throw new DesktopExportError("computer_export_failed");
    }
    if (result.status === 429) throw new DesktopCapacityReached("Desktop host capacity reached");
    if (result.status !== (options.maxBytes === undefined ? 204 : 200)) throw new Error("Desktop host operation failed");
    return result.bytes;
  }

  private async call(options: Call): Promise<Response> {
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeout)]) : AbortSignal.timeout(options.timeout);
    try {
      desktopSocketOwner(this.socket);
      const entry = lstatSync(this.socket);
      if (!entry.isSocket() || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0) throw new Error("Unsafe desktop socket");
      return await new Promise<Response>((resolve, reject) => {
        const headers: Record<string, string | number> = { authorization: this.authorization, ...options.headers };
        if (options.body !== undefined) {
          headers["content-type"] ??= "application/json";
          headers["content-length"] = typeof options.body === "string" ? Buffer.byteLength(options.body) : options.body.byteLength;
        }
        const connection = request({ socketPath: this.socket, method: options.method, path: options.path, headers, signal, agent: false }, (reply) => {
          let size = 0;
          const chunks: Buffer[] = [];
          reply.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > Math.max(1024, options.maxBytes ?? 0)) {
              reply.destroy(new Error("Desktop response exceeds its size limit"));
            } else chunks.push(chunk);
          });
          reply.on("error", reject);
          reply.on("end", () => {
            const instance = reply.headers[desktopInstanceHeader];
            resolve({ status: reply.statusCode ?? 503, bytes: Buffer.concat(chunks),
              instance: typeof instance === "string" ? instance : undefined });
          });
        });
        connection.on("error", reject);
        connection.end(options.body);
      });
    } catch (cause) {
      options.signal?.throwIfAborted();
      throw new DesktopTransportUnavailable("Desktop host is unavailable", { cause });
    }
  }
}
