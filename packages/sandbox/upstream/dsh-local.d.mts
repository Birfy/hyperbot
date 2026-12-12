export type ConfinedSandboxMode = "read-only" | "workspace-write";
export type SandboxMode = ConfinedSandboxMode | "danger-full-access";
export type SandboxPolicy = {
  mode: ConfinedSandboxMode;
  workspaceRoot: string;
  additionalWritableRoots?: readonly string[];
};
export type ConfinedArgv = {
  argv: string[];
  enforcement: "full" | "partial";
  denialSignatures?: string[];
  runnerFailureRules?: { fatalSignatures: string[] }[];
};
export function localSandbox(): Promise<{
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>;
}>;
export function confine(
  argv: readonly string[],
  policy: SandboxPolicy,
  signal?: AbortSignal,
): Promise<ConfinedArgv>;
export class SandboxUnavailableError extends Error {
  code: "SANDBOX_UNAVAILABLE";
}
