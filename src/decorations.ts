import * as vscode from "vscode";
import { FileTrace, LineTrace, normalizedFilePath, summarizeResult, TraceStore } from "./traceStore";

const MAX_GHOST_LENGTH = 120;
const summarize = (line: LineTrace): string => {
  const values = Object.entries(line.values).map(([name, value]) => `${name} = ${value.summary}`);
  const parts = [
    line.count > 1 ? `[x${line.count}]${values.length ? " last:" : ""}` : "",
    values.join(", "),
    line.db ? `· ${line.db.count} SQL · ${line.db.elapsedMs.toFixed(2)} ms` : "",
    line.elapsedMs >= 0.05 ? `· ${line.elapsedMs.toFixed(2)} ms` : "",
  ].filter(Boolean).join(" ");
  return parts.length > MAX_GHOST_LENGTH ? `${parts.slice(0, MAX_GHOST_LENGTH - 1)}…` : parts;
};

export function createDecorations(store: TraceStore, selector: vscode.DocumentSelector) {
  const ghost = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorGhostText.foreground"), margin: "0 0 0 1.5em" },
  });
  const error = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorError.foreground"),
      backgroundColor: new vscode.ThemeColor("editorError.background"),
      margin: "0 0 0 1em",
    },
  });

  function refresh(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const values: vscode.DecorationOptions[] = [];
      const errors: vscode.DecorationOptions[] = [];
      const trace = editor.document.uri.scheme === "file" && store.get(editor.document.uri.fsPath);
      if (trace) {
        for (const [lineNumber, line] of Object.entries(trace.lines)) {
          const index = Number(lineNumber) - 1;
          if (index < 0 || index >= editor.document.lineCount) {
            continue;
          }
          const end = editor.document.lineAt(index).range.end;
          const range = new vscode.Range(end, end);
          const contentText = summarize(line);
          if (contentText) {
            values.push({ range, renderOptions: { after: { contentText } } });
          }
          if (line.exception) {
            errors.push({ range, renderOptions: { after: { contentText: ` ${line.exception.type} ` } } });
          }
        }
      }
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
      const trace = store.get(file);
      return hover(trace, file, position.line + 1);
    },
  });
  return { refresh, disposables: [ghost, error, provider] };
}
