import test from "node:test";
import { verifyMinimalInstallation } from "../support/minimal-install.mjs";

test("the deployed minimal profile runs Agent Core without optional packages", { timeout: 85_000 }, (t) =>
  verifyMinimalInstallation(t, {
    directory: process.env.HYPERBOT_MINIMAL_DIR,
    live: process.env.HYPERBOT_MINIMAL_LIVE === "1",
  }));
