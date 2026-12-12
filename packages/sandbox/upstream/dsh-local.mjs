import { Context } from "@deepseek-ai/cordis";
import LocalSandboxProvider from "@deepseek-ai/dsh-sandbox-local";
import { SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";

// DSH owns OS confinement (bwrap → Landlock, Seatbelt, Windows ACL) and fails closed.
// Hyperbot supplies the Bot tool surface, workspace root, and approvals.
let shared;

export async function localSandbox() {
  if (!shared) {
    const ctx = new Context();
    await ctx.plugin(LocalSandboxProvider);
    shared = { ctx, provider: ctx.sandbox };
  }
  return shared.provider;
}

export async function confine(argv, policy, signal) {
  const provider = await localSandbox();
  return provider.confine(argv, policy, signal);
}

export { SandboxUnavailableError };
