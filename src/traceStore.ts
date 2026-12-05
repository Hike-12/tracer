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

export interface TraceSnapshot {
  files: Record<string, FileTrace>;
  outcome: "running" | "completed" | "error" | "timeout";
}

export function normalizedFilePath(file: string): string {
  const absolute = path.resolve(file);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export class TraceStore {
  private readonly files = new Map<string, FileTrace>();

  get(file: string): FileTrace | undefined {
    return this.files.get(normalizedFilePath(file));
  }

  get hasTraces(): boolean {
    return this.files.size > 0;
  }

  replace(snapshot: TraceSnapshot, excluded: ReadonlySet<string>): void {
    this.clear();
    for (const [file, trace] of Object.entries(snapshot.files)) {
      const key = normalizedFilePath(file);
      if (!excluded.has(key)) {
        this.files.set(key, trace);
      }
    }
  }

  delete(file: string): boolean {
    return this.files.delete(normalizedFilePath(file));
  }

  clear(): void {
    this.files.clear();
  }
}
