import path from "node:path";
import { stat } from "node:fs/promises";

export interface ValueTrace {
  summary: string;
  preview: string;
}

export type JsonValue = null | string | number | boolean | JsonValue[] | { [key: string]: JsonValue };

interface IterationSample {
  iteration: number;
  values: Record<string, ValueTrace>;
}

export interface CallHop {
  id?: number;
  callerFile: string;
  callerLine: number;
  callerFunc?: string;
  callerDefinitionLine?: number;
  calleeFile: string;
  calleeLine: number;
  funcName: string;
  argsSummary: Record<string, ValueTrace>;
  returnSummary?: ValueTrace;
  durationMs: number;
  locals?: Record<string, ValueTrace>;
  failure?: TraceFailure;
}

export interface SourceLocation {
  file: string;
  line: number;
  func?: string;
}

export interface TraceStep extends SourceLocation {
  kind: "call" | "line" | "return";
  callId: number;
  order?: number;
  values?: Record<string, ValueTrace>;
  removed?: string[];
  exception?: string;
  note?: string;
  branch?: boolean;
  output?: JsonValue;
}

export interface TraceFailure extends SourceLocation {
  type: string;
  message: string;
  stack: SourceLocation[];
  locals?: Record<string, ValueTrace>;
}

export interface SqlQuery extends SourceLocation {
  id: number;
  driver: string;
  elapsedMs: number;
  statement?: string;
  hopId?: number;
  connectionSetup?: boolean;
}

export interface TraceRun {
  id: string;
  file: string;
  line: number;
  label: string;
  roots: string[];
  includeLibraries: boolean;
  recordedAt?: number;
}

export interface SampleIssue extends SourceLocation {
  kind: "input" | "unsupported" | "error" | "limit";
  message: string;
  call?: string;
}

interface SampleTrace {
  target: SourceLocation;
  route?: { method: string; path: string; status?: number };
  input?: JsonValue;
  argument?: string;
  output?: JsonValue;
  issue?: SampleIssue;
  stack?: SourceLocation[];
  sources: Record<string, string>;
  previewLimited?: boolean;
}

export interface LineTrace {
  count: number;
  elapsedMs: number;
  values: Record<string, ValueTrace>;
  first: IterationSample[];
  last: IterationSample[];
  exception?: { type: string; message: string; line: number };
  db?: { count: number; elapsedMs: number };
}

export interface FileTrace {
  lines: Record<string, LineTrace>;
  calls: CallHop[];
}

export type TraceResult =
  | { kind: "request"; file: string; line: number; method: string; path: string; status: number;
    durationMs: number; queryCount: number; queryDurationMs?: number; bodyPreview: string; contentType?: string }
  | { kind: "test"; file: string; line: number; name: string; exitCode: number;
    durationMs: number; passed: number; failed: number; skipped: number };

export interface TraceSnapshot {
  files: Record<string, FileTrace>;
  outcome: "running" | "completed" | "error" | "timeout";
  result?: TraceResult;
  error?: string;
  durationMs?: number;
  sql?: SqlQuery[];
  queryCount?: number;
  queryDurationMs?: number;
  failure?: TraceFailure;
  steps?: TraceStep[];
  stepsTruncated?: boolean;
  requestSample?: JsonValue;
  sample?: SampleTrace;
}

export function summarizeResult(result: TraceResult): string {
  const duration = `${result.durationMs.toFixed(1)} ms`;
  return result.kind === "request"
    ? `HTTP ${result.status} · ${duration} · ${result.queryCount} SQL ${result.queryCount === 1 ? "query" : "queries"}`
    : `Pytest · ${result.passed} passed · ${result.failed} failed · ${result.skipped} skipped · ${duration}`;
}

export function normalizedFilePath(file: string): string {
  const absolute = path.resolve(file);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export async function sourceChanged(file: string, recordedAt: number): Promise<boolean> {
  try {
    return Math.floor((await stat(file)).mtimeMs) > recordedAt;
  } catch {
    return true;
  }
}

export class TraceStore {
  private readonly files = new Map<string, FileTrace>();
  private readonly hiddenSources = new Set<string>();
  private latestResult?: TraceResult;
  private summary: Omit<TraceSnapshot, "files"> = { outcome: "running" };
  private inspectionData?: { run: TraceRun; trace: TraceSnapshot };
  run?: TraceRun;

  get(file: string): FileTrace | undefined {
    const key = normalizedFilePath(file);
    return this.hiddenSources.has(key) ? undefined : this.files.get(key);
  }

  isSourceHidden(file: string): boolean {
    return this.hiddenSources.has(normalizedFilePath(file));
  }

  hideSource(file: string): boolean {
    const key = normalizedFilePath(file);
    if (!this.files.has(key) || this.hiddenSources.has(key)) return false;
    this.hiddenSources.add(key);
    return true;
  }

  get hasTraces(): boolean {
    return this.files.size > 0 || !!this.latestResult;
  }

  get result(): TraceResult | undefined {
    return this.latestResult;
  }

  get isSample(): boolean {
    return !!this.summary.sample;
  }

  begin(run: TraceRun): void {
    this.clear();
    this.run = run;
  }

  inspection(): { run: TraceRun; trace: TraceSnapshot } | undefined {
    if (this.run) {
      return this.inspectionData ??= { run: this.run, trace: { ...this.summary, result: this.result, files: Object.fromEntries(this.files) } };
    }
    return undefined;
  }

  replace(snapshot: TraceSnapshot, excluded: ReadonlySet<string>): void {
    this.files.clear();
    this.inspectionData = undefined;
    const { files, result, sql, failure, ...summary } = snapshot;
    this.summary = !excluded.size ? { ...summary, sql, failure } : {
      ...summary,
      sql: sql?.filter((query) => !excluded.has(normalizedFilePath(query.file))),
      failure: failure && !excluded.has(normalizedFilePath(failure.file)) ? failure : undefined,
      steps: summary.steps?.filter((step) => !excluded.has(normalizedFilePath(step.file))),
    };
    this.latestResult = undefined;
    for (const [file, trace] of Object.entries(files)) {
      const key = normalizedFilePath(file);
      if (!excluded.has(key)) {
        this.files.set(key, excluded.size ? { ...trace, calls: trace.calls.filter((call) =>
          !excluded.has(normalizedFilePath(call.callerFile)) && !excluded.has(normalizedFilePath(call.calleeFile))) } : trace);
      }
    }
    if (result && !excluded.has(normalizedFilePath(result.file))) {
      this.latestResult = result;
    }
  }

  finish(outcome: TraceSnapshot["outcome"], elapsedMs: number, error?: string): void {
    this.inspectionData = undefined;
    const durationMs = this.summary.outcome === "running" ? elapsedMs : this.summary.durationMs ?? elapsedMs;
    this.summary = { ...this.summary, outcome, durationMs,
      error: error ?? this.summary.error };
  }

  delete(file: string): boolean {
    const key = normalizedFilePath(file);
    if (!this.files.has(key) && (!this.latestResult || normalizedFilePath(this.latestResult.file) !== key)) return false;
    this.inspectionData = undefined;
    for (const [name, trace] of this.files) {
      if (name === key) continue;
      const calls = trace.calls.filter((call) => normalizedFilePath(call.callerFile) !== key && normalizedFilePath(call.calleeFile) !== key);
      if (calls.length !== trace.calls.length) this.files.set(name, { ...trace, calls });
    }
    this.summary.steps = this.summary.steps?.filter((step) => normalizedFilePath(step.file) !== key);
    this.summary.sql = this.summary.sql?.filter((query) => normalizedFilePath(query.file) !== key);
    if (this.summary.failure && normalizedFilePath(this.summary.failure.file) === key) {
      this.summary.failure = undefined;
    }
    if (this.latestResult && normalizedFilePath(this.latestResult.file) === key) {
      this.latestResult = undefined;
      this.files.delete(key);
      return true;
    }
    return this.files.delete(key);
  }

  clear(): void {
    this.inspectionData = undefined;
    this.files.clear();
    this.hiddenSources.clear();
    this.latestResult = undefined;
    this.summary = { outcome: "running" };
    this.run = undefined;
  }
}
