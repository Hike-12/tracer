import * as vscode from "vscode";
import { ghostLimit, summarizeGhost, truncateGhost } from "./ghostText";
import { FileTrace, normalizedFilePath, SourceLocation, summarizeResult, TraceStore, ValueTrace } from "./traceStore";

export interface SampleMark extends SourceLocation {
  values: Record<string, ValueTrace>;
  error?: string;
}

export function createDecorations(store: TraceStore, selector: vscode.DocumentSelector, enabled: () => boolean) {
  const closedFiles = new Set<string>();
  let samplePreview: { run: string; key: string; trace: FileTrace } | undefined;
  const painted = new WeakMap<vscode.TextEditor, { trace: FileTrace; limit: number; version: number }>();
  const ghost = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorGhostText.foreground"), margin: "0 0 0 1ch" },
  });
  const error = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorError.foreground"),
      backgroundColor: new vscode.ThemeColor("editorError.background"),
      margin: "0 0 0 1ch",
    },
  });

  function traceFor(file: string): FileTrace | undefined {
    if (!enabled()) return undefined;
    const key = normalizedFilePath(file);
    if (closedFiles.has(key) || store.isSourceHidden(file)) return undefined;
    if (!store.isSample) return store.get(file);
    return samplePreview?.key === key && samplePreview.run === store.run?.id ? samplePreview.trace : undefined;
  }

  function refresh(): void {
    const groups = vscode.window.tabGroups.all.length;
    for (const editor of vscode.window.visibleTextEditors) {
      const values: vscode.DecorationOptions[] = [];
      const errors: vscode.DecorationOptions[] = [];
      const uri = editor.document.uri;
      const trace = uri.scheme === "file" && traceFor(uri.fsPath);
      if (trace) {
        const limit = ghostLimit(vscode.workspace.getConfiguration("inlinetrace", uri).get("maxValueLength", 60), groups);
        const previous = painted.get(editor);
        if (previous?.trace === trace && previous.limit === limit && previous.version === editor.document.version) continue;
        painted.set(editor, { trace, limit, version: editor.document.version });
        for (const [lineNumber, line] of Object.entries(trace.lines)) {
          const index = Number(lineNumber) - 1;
          if (index < 0 || index >= editor.document.lineCount) {
            continue;
          }
          const end = editor.document.lineAt(index).range.end;
          const range = new vscode.Range(end, end);
          const badge = line.exception ? truncateGhost(line.exception.type, Math.min(28, limit)) : "";
          const budget = badge ? Math.max(0, limit - badge.length - 2) : limit;
          const contentText = summarizeGhost(line, budget);
          if (contentText) {
            values.push({ range, renderOptions: { after: { contentText } } });
          }
          if (badge) {
            errors.push({ range, renderOptions: { after: { contentText: ` ${badge} ` } } });
          }
        }
      } else if (!painted.delete(editor)) continue;
      editor.setDecorations(ghost, values);
      editor.setDecorations(error, errors);
    }
  }

  function hover(trace: FileTrace | undefined, file: string, lineNumber: number): vscode.Hover | undefined {
    const line = trace?.lines[lineNumber];
    const key = normalizedFilePath(file);
    const calls = trace?.calls.filter((call) =>
      (call.calleeLine === lineNumber && normalizedFilePath(call.calleeFile) === key) ||
      (call.callerLine === lineNumber && normalizedFilePath(call.callerFile) === key)) ?? [];
    const result = store.result?.line === lineNumber && normalizedFilePath(store.result.file) === key ? store.result : undefined;
    if (!line && !calls.length && !result) {
      return undefined;
    }
    const content = new vscode.MarkdownString();
    if (result) {
      content.appendText(summarizeResult(result));
      if (result.kind === "request" && result.bodyPreview) {
        content.appendMarkdown("\n\n");
        content.appendCodeblock(result.bodyPreview, "text");
      }
      content.appendMarkdown("\n\n");
    }
    if (line) {
      if (line.exception) {
        content.appendMarkdown("\n\n");
        content.appendCodeblock(`${line.exception.type}: ${line.exception.message}`, "text");
      }
      for (const [name, value] of Object.entries(line.values)) {
        content.appendMarkdown("\n\n");
        content.appendCodeblock(`${name} = ${value.preview}`, "text");
      }
      if (!store.isSample && line.count > 1) {
        const samples = [...line.first, ...line.last.filter((sample) => sample.iteration > line.first.length)];
        content.appendMarkdown("\n\n");
        content.appendCodeblock(samples.map((sample) =>
          `#${sample.iteration} ${Object.entries(sample.values).map(([name, value]) => `${name} = ${value.summary}`).join(", ")}`,
        ).join("\n"), "text");
      }
      if (!store.isSample && line.elapsedMs > 0) {
        content.appendMarkdown("\n\n");
        content.appendText(`${line.count} execution${line.count === 1 ? "" : "s"} · ${line.elapsedMs.toFixed(3)} ms`);
      }
      if (line.db) {
        content.appendMarkdown("\n\n");
        content.appendText(`SQL · ${line.db.count} queries · ${line.db.elapsedMs.toFixed(3)} ms`);
      }
    }
    for (const call of calls.slice(-10)) {
      content.appendMarkdown("\n\n");
      const args = Object.entries(call.argsSummary).map(([name, value]) => `${name}=${value.summary}`).join(", ");
      const result = call.returnSummary ? ` → ${call.returnSummary.summary}` : "";
      content.appendText(`${call.funcName}(${args})${result} · ${call.durationMs.toFixed(3)} ms`);
    }
    return new vscode.Hover(content);
  }

  const provider = vscode.languages.registerHoverProvider(selector, {
    provideHover(document, position) {
      if (!enabled()) return undefined;
      const file = document.uri.fsPath;
      if (closedFiles.has(normalizedFilePath(file)) || store.isSourceHidden(file)) {
        return undefined;
      }
      const trace = traceFor(file);
      return hover(trace, file, position.line + 1);
    },
  });
  return {
    refresh,
    hide(file: string) { closedFiles.add(normalizedFilePath(file)); },
    reset() { closedFiles.clear(); samplePreview = undefined; },
    showSampleMark(mark?: SampleMark) {
      const run = store.run?.id;
      samplePreview = mark && run ? { run, key: normalizedFilePath(mark.file), trace: {
        calls: [], lines: { [mark.line]: { count: 1, elapsedMs: 0, first: [], last: [], values: mark.values,
          exception: mark.error ? { type: "Sample stopped", message: mark.error, line: mark.line } : undefined } },
      } } : undefined;
      refresh();
    },
    disposables: [ghost, error, provider],
  };
}
