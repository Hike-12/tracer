import { realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { createInspection, redactedValues, shortPath, workspaceFile } from "./inspectionModel";
import { TraceFailure, TraceRun, TraceSnapshot, ValueTrace } from "./traceStore";

function fence(value: string, language = "text"): string {
  const longest = (value.match(/`+/g) ?? []).reduce((length, part) => Math.max(length, part.length), 2);
  const marks = "`".repeat(longest + 1);
  return `${marks}${language}\n${value}\n${marks}`;
}

function formatValues(values: Record<string, ValueTrace> | undefined): string {
  return Object.entries(redactedValues(values)).map(([name, value]) => `${name} = ${value.preview}`).join("\n");
}

function crashText(failure: TraceFailure): string {
  return [
    `${failure.type}: ${failure.message}`,
    `Location: ${failure.file}:${failure.line}`,
    ...failure.stack.map((frame) => `  ${frame.file}:${frame.line}${frame.func ? ` in ${frame.func}` : ""}`),
  ].join("\n");
}

export function formatTraceLog(run: TraceRun, trace: TraceSnapshot, includePackages = true): string {
  const model = createInspection(run, trace, includePackages);
  const queryList = model.sql.map((query) =>
    `[${query.id}] ${query.driver}${query.connectionSetup ? " connection setup" : ""} · ${query.elapsedMs.toFixed(3)} ms · ${query.file}:${query.line}\n${query.statement || "(Statement unavailable)"}`);
  const files = Object.entries(trace.files).filter(([file]) => includePackages || workspaceFile(file, run.roots));
  const lineTrace = files.flatMap(([file, details]) => {
    const rows = Object.entries(details.lines).sort(([a], [b]) => Number(a) - Number(b));
    return rows.length ? [
      `### ${shortPath(file, run.roots).replace(/[\r\n]/g, " ")}`,
      fence(rows.map(([number, row]) => [
        `Line ${number} · ${row.count} executions · ${row.elapsedMs.toFixed(3)} ms`,
        formatValues(row.values),
        row.exception && `${row.exception.type}: ${row.exception.message}`,
        ...[...row.first, ...row.last.filter((sample) => sample.iteration > row.first.length)]
          .filter((sample) => row.count > 1 && Object.keys(sample.values).length)
          .map((sample) => `Iteration ${sample.iteration}\n${formatValues(sample.values)}`),
      ].filter(Boolean).join("\n")).join("\n\n")),
    ] : [];
  });
  const response = trace.result?.kind === "request" && trace.result.bodyPreview;
  const timeline = model.steps?.map((step) => [
    `${step.kind} ${shortPath(step.file, run.roots)}:${step.line} ${step.func || ""}`.trimEnd(),
    step.note, formatValues(step.values), step.output !== undefined && `Return: ${JSON.stringify(step.output)}`, step.exception,
  ].filter(Boolean).join("\n")).join("\n\n");
  return [
    "# InlineTrace log",
    "## Target",
    fence([`Target: ${model.target}`, `Source: ${run.file}:${run.line}`, `Status: ${model.status}`,
      model.durationMs === undefined ? "Duration unavailable" : `Duration: ${model.durationMs.toFixed(3)} ms`,
      `Database: ${model.queryCount} queries · ${model.queryDurationMs.toFixed(3)} ms`,
      trace.error && `Runner error: ${trace.error}`].filter(Boolean).join("\n")),
    ...(response ? ["## Response preview", fence(response)] : []),
    ...(trace.sample?.input !== undefined ? ["## Sample input", fence(JSON.stringify(trace.sample.input, null, 2), "json")] : []),
    ...(trace.sample?.output !== undefined ? ["## Sample result", fence(JSON.stringify(trace.sample.output, null, 2), "json")] : []),
    ...(trace.sample?.issue ? ["## Sample stopped", fence(`${trace.sample.issue.file}:${trace.sample.issue.line} · ${trace.sample.issue.message}`)] : []),
    "## Calls in order",
    fence(model.mermaid, "mermaid"),
    ...(model.steps ? ["## Steps", ...(timeline ? [fence(timeline)] : ["No steps recorded."]),
      ...(model.stepsTruncated ? ["Only the first part of this run has individual steps."] : [])] : []),
    "## SQL queries",
    queryList.length ? fence(queryList.join("\n\n"), "text") : "No SQL statement records captured.",
    "## Line-by-line trace",
    ...(lineTrace.length ? lineTrace : ["No line records captured."]),
    "## Crash state",
    ...(model.failure ? [
      fence(crashText(model.failure)),
      "### Locals at the exception",
      formatValues(model.failure.locals) ? fence(formatValues(model.failure.locals)) : "No local values captured.",
    ] : ["No exception traceback captured."]),
  ].join("\n\n") + "\n";
}

function contained(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function saveTraceFile(
  downloads: string, selection: string, roots: string[], markdown: string,
): Promise<void> {
  if (!path.isAbsolute(selection) || path.extname(selection).toLowerCase() !== ".md") {
    throw new Error("Choose a Markdown file in Downloads.");
  }
  const [folder, selectedParent] = await Promise.all([realpath(downloads), realpath(path.dirname(selection))]);
  if (!contained(downloads, selection) || !contained(folder, selectedParent)) {
    throw new Error("Choose a location inside Downloads.");
  }
  const workspaceRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => path.resolve(root))));
  const file = path.join(selectedParent, path.basename(selection));
  if (workspaceRoots.some((root) => contained(root, file))) {
    throw new Error("Choose a Downloads location outside the open workspace.");
  }
  await writeFile(file, markdown, { encoding: "utf8", flag: "wx" });
}

function logFilename(now: Date): string {
  const two = (part: number) => String(part).padStart(2, "0");
  return `inlinetrace-${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.md`;
}

export async function exportTraceLogs(run: TraceRun, trace: TraceSnapshot, includePackages = true): Promise<void> {
  const choice = await vscode.window.showQuickPick(["Save to Downloads", "Copy to Clipboard"], {
    title: "Export Trace Logs",
    placeHolder: "Choose where to send this Markdown trace",
  });
  if (!choice) {
    return;
  }
  try {
    if (choice === "Copy to Clipboard") {
      await vscode.env.clipboard.writeText(formatTraceLog(run, trace, includePackages));
      void vscode.window.showInformationMessage("Trace logs copied to the clipboard.");
      return;
    }
    const downloads = path.join(os.homedir(), "Downloads");
    const selection = await vscode.window.showSaveDialog({
      title: "Save Trace Logs to Downloads",
      defaultUri: vscode.Uri.file(path.join(downloads, logFilename(new Date()))),
      filters: { Markdown: ["md"] },
    });
    if (!selection) {
      return;
    }
    if (selection.scheme !== "file") {
      throw new Error("Choose a local Downloads file.");
    }
    await saveTraceFile(downloads, selection.fsPath, run.roots, formatTraceLog(run, trace, includePackages));
    void vscode.window.showInformationMessage(`Trace logs saved to ${selection.fsPath}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`InlineTrace couldn't export the trace. ${reason}`);
  }
}
