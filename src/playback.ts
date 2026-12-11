import type { DataStory, StoryChange } from "./dataStory";
import { completedSteps } from "./dataStory";
import { shortPath, workspaceFile } from "./inspectionModel";
import type { JsonValue, SampleIssue, SourceLocation, SqlQuery, TraceFailure, TraceRun, TraceSnapshot, TraceStep } from "./traceStore";
import { readPreview } from "./traceValues";

export interface PlaybackStep extends TraceStep {
  title: string;
  changes?: StoryChange[];
}

export interface Playback {
  id: string;
  title: string;
  kind: "sample" | "request" | "file" | "test" | "example";
  roots: string[];
  state: TraceSnapshot["outcome"];
  source?: SourceLocation;
  input?: JsonValue;
  inputName?: string;
  output?: JsonValue;
  outputText?: string;
  observed?: JsonValue;
  end?: SourceLocation;
  issue?: SampleIssue;
  steps: PlaybackStep[];
  notes: string[];
  byFile?: boolean;
  status?: number;
  duration?: number;
  sql?: SqlQuery[];
  queries?: number;
  failure?: TraceFailure;
  packageCapture?: boolean;
}

function stepTitle(step: TraceStep): string {
  if (step.exception) return "Error on this line";
  if (step.note) return step.note;
  if (step.func === "<module>" && step.kind === "call") return "Start file";
  if (step.kind === "call") return step.func ? "Enter " + step.func : "Enter function";
  if (step.kind === "return") return step.func ? "Return from " + step.func : "Return";
  const names = Object.keys(step.values ?? {});
  if (names.length === 1) return "Set " + names[0];
  if (names.length) return "Set " + names.slice(0, 2).join(", ") + (names.length > 2 ? "…" : "");
  return step.removed?.length ? "Remove " + step.removed.join(", ") : "Run line " + step.line;
}

export function buildPlayback(run: TraceRun, trace: TraceSnapshot, includePackages: boolean): Playback {
  const sample = trace.sample;
  const result = trace.result;
  const request = result?.kind === "request" ? result : undefined;
  const visible = (file: string) => includePackages || !!sample || workspaceFile(file, run.roots);
  const steps: PlaybackStep[] = [];
  let byFile = false;
  if (trace.steps?.length) {
    for (const step of completedSteps(trace.steps)) {
      if (visible(step.file)) steps.push({ ...step, title: stepTitle(step) });
    }
  } else if (Object.keys(trace.files).length) {
    byFile = true;
    let id = 0;
    for (const [file, traceFile] of Object.entries(trace.files)) {
      if (!visible(file)) continue;
      for (const [line, row] of Object.entries(traceFile.lines)) {
        if (!Object.keys(row.values).length && !row.exception) continue;
        const step: TraceStep = { file, line: Number(line), kind: "line", callId: ++id, values: row.values,
          exception: row.exception && row.exception.type + ": " + row.exception.message };
        steps.push({ ...step, title: stepTitle(step) });
      }
    }
  }
  const entry = steps.find(step => step.kind === "call") ?? (run.line > 0 ? { file: run.file, line: run.line } : undefined);
  const responseIsJson = !!request?.contentType?.toLowerCase().includes("json");
  const capturedReturn = trace.steps?.at(-1);
  const returnValue = capturedReturn?.kind === "return" && capturedReturn.callId === 1 && trace.outcome === "completed" &&
    !trace.stepsTruncated ? capturedReturn.values?.return : undefined;
  const output = sample ? sample.output : request?.bodyPreview && responseIsJson
    ? readPreview({ preview: request.bodyPreview, summary: "" }) : returnValue && readPreview(returnValue);
  const notes = [];
  if (byFile) notes.push("These are the last values on each line, grouped by file.");
  if (trace.stepsTruncated) notes.push("Only the first part of the run has individual steps.");
  if (sample?.previewLimited) notes.push("Some large or non-JSON values are shown as previews.");
  return {
    id: run.id, title: run.label, kind: sample ? "sample" : request ? "request" : result?.kind ?? "file",
    state: request && request.status >= 400 ? "error" : trace.outcome, roots: run.roots,
    source: entry, input: sample ? sample.input : trace.requestSample, inputName: sample?.argument,
    output, outputText: request && !responseIsJson ? request.bodyPreview : undefined,
    end: sample?.target ?? (request && request.line > 0 ? request : returnValue ? capturedReturn : undefined),
    issue: sample?.issue ?? (trace.error ? { ...entry, file: entry?.file ?? run.file, line: entry?.line ?? run.line,
      kind: "error", message: trace.error } : undefined),
    steps, notes, byFile, status: request?.status, duration: request?.durationMs ?? trace.durationMs,
    sql: trace.sql?.filter(query => visible(query.file)), queries: trace.queryCount, failure: trace.failure,
    packageCapture: run.includeLibraries,
  };
}

export function examplePlayback(story: DataStory, id: string, root: string): Playback {
  return {
    id, roots: [root], title: story.target.variable ?? shortPath(story.target.file, [root]), kind: "example", state: "completed",
    source: story.entry, input: story.entry?.sample ?? undefined,
    steps: story.steps.map((step, index) => ({ ...step, kind: "line", callId: index + 1 })),
    output: story.target.sample, observed: story.target.observed, end: story.target, notes: story.notes,
  };
}
