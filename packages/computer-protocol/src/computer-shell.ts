export const maxShellCommandLength = 16_384;

export function parseShellCommand(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= maxShellCommandLength && !value.includes("\0")
    ? value : undefined;
}
