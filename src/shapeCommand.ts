import { execFile } from "node:child_process";
import path from "node:path";
import * as vscode from "vscode";
import { DataStory, observedShape } from "./dataStory";
import type { InspectorPanel } from "./inspectorPanel";
import { resolvePython } from "./pythonEnvironment";
import { sourceChanged, TraceStore } from "./traceStore";

export function registerShapeCommand(context: vscode.ExtensionContext, inspector: InspectorPanel, store: TraceStore): vscode.Disposable {
  let request = 0;
  return vscode.commands.registerCommand("inlinetrace.showDataShape", async (uri?: vscode.Uri, line?: number) => {
    const editor = vscode.window.activeTextEditor;
    const fromEditor = typeof line !== "number";
    if (!uri && !editor) return;
    const document = uri ? await vscode.workspace.openTextDocument(uri) : editor!.document;
    if (document.languageId !== "python" || document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("Open a Python file to infer a data shape.");
      return;
    }
    const selection = editor?.document === document ? editor.selection : undefined;
    const targetLine = fromEditor ? (selection?.active.line ?? 0) + 1 : line!;
    const version = document.version;
    const selected = fromEditor && selection && !selection.isEmpty ? document.getText(selection).trim() : "";
    const variable = selected && /^[A-Za-z_]\w*$/.test(selected) ? selected : undefined;
    const root = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(document.uri.fsPath);
    const roots = [root, ...(vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file")
      .map((folder) => folder.uri.fsPath)].filter((value, index, all) => all.indexOf(value) === index);
    const overlays = Object.fromEntries(vscode.workspace.textDocuments.filter((candidate) =>
      candidate.isDirty && candidate.languageId === "python" && candidate.uri.scheme === "file")
      .map((candidate) => [candidate.uri.fsPath, candidate.getText()]));
    const current = ++request;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "InlineTrace is inferring a data shape" }, async () => {
        const python = await resolvePython(document.uri, root);
        const story = await new Promise<DataStory>((resolve, reject) => {
          const child = execFile(python.executable, [...(python.args ?? []), "-I", "-S", "-B", "-X", "utf8",
            context.asAbsolutePath("runners/shape_trace.py")], {
            cwd: root, encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
          }, (error, stdout) => {
            if (error) {
              reject(error);
              return;
            }
            try { resolve(JSON.parse(stdout) as DataStory); } catch (error) { reject(error); }
          });
          child.stdin?.on("error", () => undefined);
          child.stdin?.end(JSON.stringify({ file: document.uri.fsPath, line: targetLine, roots, overlays, variable }));
        });
        if (request !== current) return;
        if (document.version !== version) {
          void vscode.window.showInformationMessage("The Python buffer changed during analysis. Run Show Data Shape Here again.");
          return;
        }
        const data = store.inspection();
        if (data && !document.isDirty && !store.isSourceHidden(document.uri.fsPath) &&
            (data.run.recordedAt === undefined || !await sourceChanged(document.uri.fsPath, data.run.recordedAt)) &&
            store.run?.id === data.run.id) {
          story.target.observed = observedShape(data.trace, story.target);
        }
        if (request === current) inspector.showDataStory(story);
      });
    } catch {
      if (request === current) void vscode.window.showWarningMessage("InlineTrace could not analyze this file. Check the selected Python interpreter and try again.");
    }
  });
}
