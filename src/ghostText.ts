import type { LineTrace } from "./traceStore";
import { shortValue } from "./traceValues";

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
  const label = Object.entries(line.values).slice(0, 3).map(([name, value]) =>
    name + " = " + shortValue(value)).join("  ");
  return truncateGhost(label, limit);
}
