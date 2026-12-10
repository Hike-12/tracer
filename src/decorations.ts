import * as vscode from "vscode";
import { ghostLimit, summarizeGhost, truncateGhost } from "./ghostText";
import { FileTrace, normalizedFilePath, summarizeResult, TraceStore } from "./traceStore";

export function createDecorations(store: TraceStore, selector: vscode.DocumentSelector) {
  const closedFiles = new Set<string>();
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

  function refresh(): void {
    const groups = vscode.window.tabGroups.all.length;
    for (const editor of vscode.window.visibleTextEditors) {
      const values: vscode.DecorationOptions[] = [];
      const errors: vscode.DecorationOptions[] = [];
      const uri = editor.document.uri;
      const trace = uri.scheme === "file" && !closedFiles.has(normalizedFilePath(uri.fsPath)) && store.get(uri.fsPath);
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
      content.appendText(`${line.count} execution${line.count === 1 ? "" : "s"} · ${line.elapsedMs.toFixed(3)} ms`);
      if (line.exception) {
        content.appendMarkdown("\n\n");
        content.appendCodeblock(`${line.exception.type}: ${line.exception.message}`, "text");
      }
      for (const [name, value] of Object.entries(line.values)) {
        content.appendMarkdown("\n\n");
        content.appendCodeblock(`${name} = ${value.preview}`, "text");
      }
      if (line.count > 1) {
        const samples = [...line.first, ...line.last.filter((sample) => sample.iteration > line.first.length)];
        content.appendMarkdown("\n\n");
        content.appendCodeblock(samples.map((sample) =>
          `#${sample.iteration} ${Object.entries(sample.values).map(([name, value]) => `${name} = ${value.summary}`).join(", ")}`,
        ).join("\n"), "text");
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
      const file = document.uri.fsPath;
      if (closedFiles.has(normalizedFilePath(file)) || store.isSourceHidden(file)) {
        return undefined;
      }
      const trace = store.get(file);
      return hover(trace, file, position.line + 1);
    },
  });
  return {
    refresh,
    hide(file: string) { closedFiles.add(normalizedFilePath(file)); },
    reset() { closedFiles.clear(); },
    disposables: [ghost, error, provider],
  };
}
