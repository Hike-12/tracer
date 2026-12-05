import type { LineTrace } from "./traceStore";

const defaultLimit = 60;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function ghostLimit(configured: number, editorGroups: number): number {
  const limit = Number.isFinite(configured) ? Math.max(1, Math.min(240, Math.floor(configured))) : defaultLimit;
  return editorGroups > 1 ? Math.min(limit, Math.max(12, Math.floor(80 / editorGroups))) : limit;
}

export function truncateGhost(value: string, limit: number): string {
  if (limit <= 0) {
    return "";
  }
  if (value.length <= limit) {
    return value;
  }
  const glyphs: string[] = [];
  for (const { segment } of segmenter.segment(value)) {
    if (glyphs.length === limit) {
      return glyphs.slice(0, -1).join("").trimEnd() + "…";
    }
    glyphs.push(segment);
  }
  return glyphs.join("");
}

export function summarizeGhost(line: LineTrace, limit: number): string {
  const values = Object.entries(line.values).map(([name, value]) => `${name} = ${value.summary}`).join(", ");
  const count = line.count > 1 ? `[x${line.count}]` : "";
  const timing = line.db ? `${line.db.count} SQL · ${line.db.elapsedMs.toFixed(2)} ms`
    : line.elapsedMs >= 0.05 ? `${line.elapsedMs.toFixed(2)} ms` : "";
  const label = [count, values].filter(Boolean).join(" ");
  const suffix = label && timing ? ` · ${timing}` : timing;
  if (!label) {
    return truncateGhost(suffix, limit);
  }
  // Keep timings only when there is room to show a useful part of the value.
  return suffix && limit - suffix.length >= 16
    ? truncateGhost(label, limit - suffix.length) + suffix
    : truncateGhost(label, limit);
}
