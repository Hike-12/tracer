import type { JsonValue, ValueTrace } from "./traceStore";

export const secretName = /KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE/i;

export function readPreview(value: ValueTrace): JsonValue {
  try {
    // Keep the digits of integers outside JavaScript's safe range.
    return JSON.parse(value.preview, (_key: string, item: unknown, context?: { source?: string }) =>
      typeof item === "number" && !Number.isSafeInteger(item) && context?.source && /^-?\d+$/.test(context.source)
        ? context.source : item) as JsonValue;
  } catch {
    if (value.preview === "None") return null;
    if (value.preview === "True") return true;
    if (value.preview === "False") return false;
    return value.preview;
  }
}

export function decoded(values?: Record<string, ValueTrace>): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) =>
    [key, secretName.test(key) ? "***" : readPreview(value)]));
}

export function shortValue(value: ValueTrace): string {
  if (!value.preview || !/^\s*[\[{]/.test(value.preview)) return value.summary;
  const parsed = readPreview(value);
  return typeof parsed === "string" ? value.preview.trim().replace(/\s*\n\s*/g, " ") :
    JSON.stringify(parsed).replace(/("(?:[^"\\]|\\.)*")|([,:])/g, (_, text: string | undefined, separator: string | undefined) =>
      text ?? separator + " ");
}
