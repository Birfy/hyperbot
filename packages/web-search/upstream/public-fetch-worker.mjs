// The DSH HTTP provider takes its dispatcher from undici. Keep its configuration private to this worker.
import { parentPort, workerData } from "node:worker_threads";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, setGlobalDispatcher } from "undici";
import { DEFAULT_USER_AGENT, HttpFetchProvider } from "@deepseek-ai/dsh-web-fetch-http";

async function readPublic(url) {
  const request = new URL(url);
  if (!["https:", "http:"].includes(request.protocol) || request.username || request.password) throw Error();
  const host = request.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== "unicast")) throw Error();
  const dispatcher = new Agent({ connect: { lookup(name, options, done) {
    if (name !== host) return done(new Error("Unexpected host"));
    if (options.all) return done(null, addresses);
    done(null, addresses[0].address, addresses[0].family);
  } } });
  setGlobalDispatcher(dispatcher);
  try {
    const http = new HttpFetchProvider({ maxResponseBytes: 2_000_000, maxBodyChars: 100_000,
      timeoutMs: 16_000, maxRedirects: 5, userAgent: DEFAULT_USER_AGENT });
    return await http.fetch({ url: request.href });
  } finally { await dispatcher.destroy(); }
}
try {
  parentPort.postMessage({ page: await readPublic(workerData) });
} catch (error) {
  parentPort.postMessage({ error: error?.code?.startsWith?.("WEB_") ? error.code : "public_fetch_unavailable" });
}
