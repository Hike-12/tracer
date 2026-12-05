import path from "node:path";

export interface ValueTrace {
  summary: string;
  preview: string;
}

export interface IterationSample {
  iteration: number;
  values: Record<string, ValueTrace>;
}

export interface CallHop {
  callerFile: string;
  callerLine: number;
  calleeFile: string;
  calleeLine: number;
  funcName: string;
  argsSummary: Record<string, ValueTrace>;
  returnSummary?: ValueTrace;
  durationMs: number;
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
    durationMs: number; queryCount: number; bodyPreview: string }
  | { kind: "test"; file: string; line: number; name: string; exitCode: number;
    durationMs: number; passed: number; failed: number; skipped: number };

export interface TraceSnapshot {
  files: Record<string, FileTrace>;
  outcome: "running" | "completed" | "error" | "timeout";
  result?: TraceResult;
  error?: string;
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

export class TraceStore {
  private readonly files = new Map<string, FileTrace>();
  private latestResult?: TraceResult;

  get(file: string): FileTrace | undefined {
    return this.files.get(normalizedFilePath(file));
  }

  get hasTraces(): boolean {
    return this.files.size > 0 || !!this.latestResult;
  }

  get result(): TraceResult | undefined {
    return this.latestResult;
  }

  replace(snapshot: TraceSnapshot, excluded: ReadonlySet<string>): void {
    this.clear();
    for (const [file, trace] of Object.entries(snapshot.files)) {
      const key = normalizedFilePath(file);
      if (!excluded.has(key)) {
        this.files.set(key, trace);
      }
    }
    if (snapshot.result && !excluded.has(normalizedFilePath(snapshot.result.file))) {
      this.latestResult = snapshot.result;
    }
  }

  delete(file: string): boolean {
    const key = normalizedFilePath(file);
    if (this.latestResult && normalizedFilePath(this.latestResult.file) === key) {
      this.latestResult = undefined;
      this.files.delete(key);
      return true;
    }
    return this.files.delete(key);
  }

  clear(): void {
    this.files.clear();
    this.latestResult = undefined;
  }
}
