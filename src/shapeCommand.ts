import { execFile } from "node:child_process";
import path from "node:path";
import * as vscode from "vscode";
import { DataStory, observedShape } from "./dataStory";
import type { InspectorPanel } from "./inspectorPanel";
import { resolvePython } from "./pythonEnvironment";
import { sourceChanged, TraceStore } from "./traceStore";

export function registerShapeCommand(context: vscode.ExtensionContext, inspector: InspectorPanel, store: TraceStore,
  tracingSignal: () => AbortSignal): vscode.Disposable {
  let active: AbortController | undefined;
  const command = vscode.commands.registerCommand("inlinetrace.showDataShape", async (uri?: vscode.Uri, line?: number) => {
    const activity = tracingSignal();
    if (activity.aborted) {
      void vscode.window.showInformationMessage("Turn InlineTrace on to see a data shape.");
      return;
    }
    const editor = vscode.window.activeTextEditor;
    const fromEditor = typeof line !== "number";
    if (!uri && !editor) return;
    active?.abort();
    const current = new AbortController();
    active = current;
    const signal = AbortSignal.any([activity, current.signal]);
    const document = uri ? await vscode.workspace.openTextDocument(uri) : editor!.document;
    if (signal.aborted) return;
    if (document.languageId !== "python" || document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("Open a Python file to see a sample at this line.");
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
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Reading Python code…" }, async () => {
        const python = await resolvePython(document.uri, root);
        if (signal.aborted) return;
        const story = await new Promise<DataStory>((resolve, reject) => {
          const child = execFile(python.executable, [...(python.args ?? []), "-I", "-S", "-B", "-X", "utf8",
            context.asAbsolutePath("runners/shape_trace.py")], {
            cwd: root, encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal,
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
        if (signal.aborted) return;
        if (document.version !== version) {
          void vscode.window.showInformationMessage("This file changed. Choose Show Data Shape Here again.");
          return;
        }
        const data = store.inspection();
        if (data && !document.isDirty && !store.isSourceHidden(document.uri.fsPath) &&
            (data.run.recordedAt === undefined || !await sourceChanged(document.uri.fsPath, data.run.recordedAt)) &&
            store.run?.id === data.run.id) {
          story.target.observed = observedShape(data.trace, story.target);
        }
        if (!signal.aborted) inspector.showDataStory(story);
      });
    } catch {
      if (!signal.aborted) void vscode.window.showWarningMessage("Couldn't read this file. Check the selected Python interpreter and try again.");
    } finally {
      if (active === current) active = undefined;
    }
  });
  return vscode.Disposable.from(command, new vscode.Disposable(() => active?.abort()));
}
