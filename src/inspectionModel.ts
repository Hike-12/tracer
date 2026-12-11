import { STATUS_CODES } from "node:http";
import path from "node:path";
import { DataStory, runtimeStory } from "./dataStory";
import { CallHop, normalizedFilePath, SourceLocation, SqlQuery, TraceRun, TraceSnapshot, TraceStep, ValueTrace } from "./traceStore";

export interface Participant extends SourceLocation {
  id: string;
  label: string;
}

export interface InspectorHop extends CallHop {
  index: number;
  from: string;
  to: string;
  label: string;
}

export interface InspectorModel {
  runId: string;
  target: string;
  status: string;
  outcome: TraceSnapshot["outcome"];
  durationMs?: number;
  queryCount: number;
  queryDurationMs: number;
  packageCapture: boolean;
  participants: Participant[];
  hops: InspectorHop[];
  mermaid: string;
  sql: SqlQuery[];
  failure: TraceSnapshot["failure"];
  response?: { preview: string; contentType?: string };
  error?: string;
  steps?: TraceStep[];
  stepsTruncated?: boolean;
  story: DataStory;
}

const packageDirectories = new Set(["node_modules", ".venv", "venv", "site-packages", "dist-packages", ".git"]);

export function workspaceFile(file: string, roots: string[]): boolean {
  if (!path.isAbsolute(file) || file.split(path.sep).some((part) => packageDirectories.has(part.toLowerCase()))) {
    return false;
  }
  return roots.some((root) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

export function shortPath(file: string, roots: string[]): string {
  const relative = roots.map((root) => path.relative(root, file)).filter((candidate) =>
    candidate !== ".." && !candidate.startsWith(`..${path.sep}`) && !path.isAbsolute(candidate));
  return relative.sort((a, b) => a.length - b.length)[0]?.split(path.sep).join("/") || path.basename(file);
}

// Mermaid sequence labels are grammar tokens. Encode punctuation and line separators
// so values can never add participants, notes, directives, or new messages.
export function diagramLabel(input: string, limit = 140): string {
  const compact = input.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return Array.from(compact.slice(0, limit) + (compact.length > limit ? "…" : "")).map((char) =>
    /[\p{L}\p{N}_ .,/=+()·→…-]/u.test(char) ? char : `#${char.codePointAt(0)};`).join("");
}

export function redactedValues(values: Record<string, ValueTrace> | undefined): Record<string, ValueTrace> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) =>
    [name, /KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE/i.test(name) ? { summary: "***", preview: "***" } : value]));
}

function crossFileCalls(trace: TraceSnapshot): CallHop[] {
  const unique = new Map<string | number, CallHop>();
  for (const { calls } of Object.values(trace.files)) {
    for (const call of calls) {
      if (normalizedFilePath(call.callerFile) !== normalizedFilePath(call.calleeFile)) {
        unique.set(call.id ?? JSON.stringify(call), call);
      }
    }
  }
  return [...unique.values()].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

export function createInspection(run: TraceRun, trace: TraceSnapshot, includePackages: boolean): InspectorModel {
  const participants = new Map<string, Participant>();
  const membership = new Map<string, boolean>();
  function visible(file: string): boolean {
    if (includePackages) return true;
    let isLocal = membership.get(file);
    if (isLocal === undefined) {
      isLocal = workspaceFile(file, run.roots);
      membership.set(file, isLocal);
    }
    return isLocal;
  }
  function actor(file: string, line: number, func: string): string {
    const key = JSON.stringify([normalizedFilePath(file), line, func]);
    if (!participants.has(key)) {
      participants.set(key, { id: `p${participants.size}`, file, line, func,
        label: `${shortPath(file, run.roots)} · ${func}` });
    }
    return participants.get(key)!.id;
  }

  const hops = crossFileCalls(trace)
    .filter((hop) => visible(hop.callerFile) && visible(hop.calleeFile))
    .map((hop, index): InspectorHop => {
      const argsSummary = redactedValues(hop.argsSummary);
      const args = Object.entries(argsSummary).map(([name, value]) => `${name}=${value.summary}`).join(", ");
      const returned = hop.returnSummary?.summary;
      const result = hop.failure ? ` · ${hop.failure.type}` : returned === undefined ? "" : ` → ${returned}`;
      const call = `${hop.funcName}(${args})${result}`;
      const label = `${call.length > 110 ? `${call.slice(0, 109)}…` : call} · ${hop.durationMs.toFixed(2)} ms`;
      const from = actor(hop.callerFile, hop.callerDefinitionLine ?? hop.callerLine, hop.callerFunc ?? "<module>");
      const to = actor(hop.calleeFile, hop.calleeLine, hop.funcName);
      return { ...hop, argsSummary, locals: redactedValues(hop.locals), from, to, label, index };
    });
  const actors = [...participants.values()];
  const callSites = trace.steps?.filter(step => step.kind === "call" && visible(step.file)) ?? [];
  const stops = callSites.length
    ? callSites.map(step => `${step.func ?? "Call"} · ${shortPath(step.file, run.roots)}:${step.line}`)
    : hops.map(hop => `${hop.funcName} · ${shortPath(hop.calleeFile, run.roots)}:${hop.calleeLine}`);
  const mermaid = [
    "flowchart TD",
    `    start["${diagramLabel(run.label)}"]`,
    ...stops.slice(0, 150).flatMap((label, index) => [
      `    s${index}["${diagramLabel(label)}"]`,
      `    ${index === 0 ? "start" : "s" + (index - 1)} --> s${index}`,
    ]),
    ...(stops.length > 150 ? ['    s149 --> truncated["More calls in the trace"]'] : []),
  ].join("\n");
  const request = trace.result?.kind === "request" ? trace.result : undefined;
  const target = request ? `${request.method} ${request.path}` : run.label;
  const status = request ? request.status ? `${request.status} ${trace.failure?.type ?? STATUS_CODES[request.status] ?? "HTTP response"}` : "No response"
    : trace.failure?.type ?? ({ running: "Running", completed: "Completed", error: "Failed", timeout: "Timed out" }[trace.outcome]);
  const sql = (trace.sql ?? []).filter((query) => visible(query.file));
  const steps = trace.steps?.filter((step) => visible(step.file))
    .map((step) => ({ ...step, values: step.values && redactedValues(step.values) }));
  const storyTrace = includePackages || steps ? trace : { ...trace, files: Object.fromEntries(
    Object.entries(trace.files).filter(([file]) => visible(file))) };
  return {
    runId: run.id, target, status, outcome: request && request.status >= 400 ? "error" : trace.outcome,
    durationMs: trace.result?.durationMs ?? trace.durationMs,
    queryCount: request?.queryCount ?? trace.queryCount ?? sql.length,
    queryDurationMs: request?.queryDurationMs ?? trace.queryDurationMs ?? sql.reduce((total, query) => total + query.elapsedMs, 0),
    packageCapture: run.includeLibraries, participants: actors, hops, mermaid, sql, failure: trace.failure, error: trace.error,
    response: request && { preview: request.bodyPreview, contentType: request.contentType },
    steps, story: runtimeStory(run, storyTrace, steps, target),
    stepsTruncated: trace.stepsTruncated,
  };
}
