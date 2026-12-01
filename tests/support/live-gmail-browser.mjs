import { randomUUID } from "node:crypto";
import { startGaiaBrowser } from "./gaia-browser.mjs";

const cleanups = [];
const context = {
  after(callback) { cleanups.push(callback); },
  diagnostic(message) { console.error(message); },
};
try {
  const accessKey = randomUUID();
  const { address } = await startGaiaBrowser(context, { liveMail: true, seedMailbox: false, accessKey });
  console.log(address);
  console.log(`Temporary Chat access key: ${accessKey}`);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}
