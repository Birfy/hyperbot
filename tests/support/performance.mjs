import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function distribution(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  if (!sorted.length || sorted.some((sample) => !Number.isFinite(sample) || sample < 0)) {
    throw new Error("Expected a nonempty series of nonnegative timings");
  }
  const round = (sample) => Math.round(sample * 100) / 100;
  const percentile = (p) => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { samples: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

export async function writePerformanceReport(path, report) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(report, null, 2) + "\n");
}
