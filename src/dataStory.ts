import type { JsonValue, SourceLocation, TraceRun, TraceSnapshot, TraceStep, ValueTrace } from "./traceStore";
import { normalizedFilePath } from "./traceStore";

export interface StoryChange {
  kind: "added" | "changed" | "removed";
  path: string;
  before?: JsonValue;
  value?: JsonValue;
}

export interface StoryStep extends SourceLocation {
  title: string;
  changes: StoryChange[];
}

export interface DataStory {
  entry?: SourceLocation & { label: string; sample?: JsonValue };
  steps: StoryStep[];
  target: SourceLocation & { variable?: string; sample?: JsonValue; observed?: JsonValue };
  notes: string[];
}

const secretName = /KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE/i;

function preview(value: ValueTrace): JsonValue {
  try {
    // JSON numbers beyond the editor's integer precision keep their original digits.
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

function decoded(values?: Record<string, ValueTrace>): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) =>
    [key, secretName.test(key) ? "***" : preview(value)]));
}

function namedObject(value: JsonValue): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function differences(before: JsonValue, after: JsonValue, location: string): StoryChange[] {
  if (before === after) return [];
  if (namedObject(before) && namedObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key): StoryChange[] => {
      const path = location ? location + "." + key : key;
      if (!Object.hasOwn(before, key)) return [{ kind: "added", path, value: after[key] }];
      if (!Object.hasOwn(after, key)) return [{ kind: "removed", path, before: before[key] }];
      return differences(before[key], after[key], path);
    });
  }
  return Array.isArray(before) && Array.isArray(after) && JSON.stringify(before) === JSON.stringify(after)
    ? [] : [{ kind: "changed", path: location, before, value: after }];
}

// A line starts before its nested calls, but its assignments become visible after they return.
function completedSteps(steps: TraceStep[]): TraceStep[] {
  return steps.some((step) => step.order !== undefined)
    ? steps.filter((step) => step.order !== undefined).sort((a, b) => a.order! - b.order!)
    : steps;
}

export function observedShape(trace: TraceSnapshot, target: DataStory["target"]): JsonValue | undefined {
  const file = normalizedFilePath(target.file);
  const matches = (step: TraceStep) => normalizedFilePath(step.file) === file && step.line === target.line;
  const timeline = completedSteps(trace.steps ?? []);
  let last = timeline.length - 1;
  while (last >= 0 && !matches(timeline[last])) last--;
  let values: Record<string, JsonValue>;
  if (last >= 0) {
    const at = timeline[last];
    const frame = new Map<string, JsonValue>();
    for (const step of timeline.slice(0, last + 1)) {
      if (step.callId !== at.callId) continue;
      for (const [key, value] of Object.entries(decoded(step.values))) frame.set(key, value);
      for (const key of step.removed ?? []) frame.delete(key);
    }
    values = Object.fromEntries(frame);
  } else {
    const lines = Object.entries(trace.files).find(([name]) => normalizedFilePath(name) === file)?.[1].lines;
    values = decoded(lines?.[target.line]?.values);
  }
  const name = target.variable === "return value" ? "return" : target.variable;
  return name ? Object.hasOwn(values, name) ? values[name] : undefined :
    Object.keys(values).length ? values : undefined;
}

export function runtimeStory(run: TraceRun, trace: TraceSnapshot, steps: TraceStep[] | undefined, target: string): DataStory {
  const entry = steps?.find((step) => step.kind === "call");
  const response = trace.result?.kind === "request" ? trace.result : undefined;
  const frames = new Map<number, Record<string, JsonValue>>();
  const story: StoryStep[] = [];
  let truncated = trace.stepsTruncated;
  let final: JsonValue | undefined;
  let location: SourceLocation = { file: run.file, line: run.line };
  for (const event of completedSteps(steps ?? [])) {
    const frame: Record<string, JsonValue> = frames.get(event.callId) ?? Object.create(null);
    const changes: StoryChange[] = [];
    for (const [path, value] of Object.entries(decoded(event.values))) {
      if (Object.hasOwn(frame, path)) changes.push(...differences(frame[path], value, path));
      else changes.push({ kind: "added", path, value });
      frame[path] = value;
    }
    for (const path of event.removed ?? []) {
      if (Object.hasOwn(frame, path)) changes.push({ kind: "removed", path, before: frame[path] });
      delete frame[path];
    }
    if (event.kind === "return") frames.delete(event.callId);
    else frames.set(event.callId, frame);
    if (event.kind === "line" && !changes.length && !event.exception) continue;
    const title = event.kind === "call" ? "Enter " + event.func : event.kind === "return" ? "Return from " + event.func :
      event.exception ? event.exception : "Update values";
    if (story.length < 300) story.push({ file: event.file, line: event.line, func: event.func, title, changes: changes.slice(0, 48) });
    else truncated = true;
    location = { file: event.file, line: event.line, func: event.func };
    final = event.kind === "return" ? frame.return : frame;
  }
  if (!steps) {
    for (const [file, details] of Object.entries(trace.files)) {
      for (const [line, row] of Object.entries(details.lines)) {
        const values = decoded(row.values);
        if (!Object.keys(values).length && !row.exception) continue;
        const changes: StoryChange[] = Object.entries(values).map(([path, value]) => ({ kind: "changed", path, value }));
        if (story.length < 300) story.push({ file, line: Number(line), title: "Last values recorded on this line", changes });
        else truncated = true;
      }
    }
  }
  const notes = steps ? [] : ["Lines are grouped by file. Their execution order is unknown."];
  if (truncated) notes.push("Only part of this run is shown.");
  if (response) {
    location = response;
    final = response.bodyPreview ? response.contentType && !response.contentType.toLowerCase().includes("json")
      ? response.bodyPreview : preview({ preview: response.bodyPreview, summary: "" }) : undefined;
  } else if (trace.failure) {
    location = trace.failure;
    final = trace.failure.locals && decoded(trace.failure.locals);
  } else if (trace.stepsTruncated) {
    final = undefined;
  }
  return {
    entry: { file: entry?.file ?? run.file, line: entry?.line ?? run.line, label: target,
      sample: trace.requestSample !== undefined ? trace.requestSample :
        entry?.values && Object.keys(entry.values).length ? decoded(entry.values) : undefined },
    steps: story,
    target: { file: location.file, line: location.line, observed: final,
      variable: response ? "HTTP response" : trace.failure ? "Values at the error" : undefined },
    notes,
  };
}
