import { spawn } from "node:child_process";
import { once } from "node:events";

export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill();
  const timeout = setTimeout(() => child.kill("SIGKILL"), 4_000);
  try {
    await exit;
  } finally {
    clearTimeout(timeout);
  }
}

export async function start(testContext, executable, file, env, label, { includeDiagnostics = true, cwd, expectedAddress } = {}) {
  const child = spawn(executable, [file], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  testContext.after(() => stop(child));
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  const address = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label} startup timed out: ${includeDiagnostics ? stdout + stderr : ""}`)), 60_000);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`${label} exited (${code}): ${includeDiagnostics ? stderr : ""}`));
    });
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-8_000);
      const completeLines = stdout.split("\n").slice(0, -1);
      const line = completeLines.find((text) => expectedAddress ? text === label + expectedAddress
        : text.startsWith(label) && /http:\/\/127\.0\.0\.1:\d+$/.test(text));
      if (line) {
        clearTimeout(timeout);
        resolve(line.slice(label.length));
      }
    });
  });
  return { child, address, diagnostics: () => includeDiagnostics ? stdout + stderr : "" };
}
