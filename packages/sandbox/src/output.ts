import { maxUploadBytes } from "@hyperbot/contracts";

export const defaultOutputBytes = 256 * 1024;

export function outputLimit(name?: string): number {
  return name && /\.(?:png|jpe?g|webp)$/i.test(name) ? maxUploadBytes : defaultOutputBytes;
}
