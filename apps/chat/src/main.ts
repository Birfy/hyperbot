import { createChatApp } from "./server.js";

const credential = process.env.HYPERBOT_CHAT_CREDENTIAL;
const accessKey = process.env.HYPERBOT_CHAT_ACCESS_KEY;
if (!credential || !accessKey || accessKey.length < 24) throw new Error("Set HYPERBOT_CHAT_CREDENTIAL and a 24-character HYPERBOT_CHAT_ACCESS_KEY");
const base = new URL(process.env.HYPERBOT_API_URL ?? "http://127.0.0.1:8701");
const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
if (base.username || base.password || !(base.protocol === "https:" || (loopback && base.protocol === "http:"))) {
  throw new Error("Use HTTPS for a remote Hyperbot API");
}
const app = createChatApp({ baseUrl: base.href, credential, accessKey });
const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.HYPERBOT_CHAT_PORT ?? 8710) });
console.log(`Hyperbot Chat listening at ${address}`);
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { void app.close(); });
