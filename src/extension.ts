import path from "node:path";
import * as vscode from "vscode";
import { promptRequest, registerCodeLens, RequestPayload, TraceTarget } from "./codelens";
import { createDecorations } from "./decorations";
import { resolvePython } from "./pythonEnvironment";
import { runTrace } from "./runnerProcess";
import { normalizedFilePath, summarizeResult, TraceStore } from "./traceStore";

const selector = ["python", "javascript", "typescript"].map((language) => ({ language, scheme: "file" }));

export function activate(context: vscode.ExtensionContext): void {
  const store = new TraceStore();
  const decorations = createDecorations(store, selector);
  const status = vscode.window.createStatusBarItem("inlinetrace.status", vscode.StatusBarAlignment.Left);
  status.name = "InlineTrace";
  status.command = "inlinetrace.toggle";
  let enabled = context.workspaceState.get("enabled", true);
  let run: AbortController | undefined;
  const edited = new Set<string>();

  function supports(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
    return !!document && vscode.languages.match(selector, document) > 0;
  }

  function refresh(): void {
    status.text = `InlineTrace: ${enabled ? (run ? "Running" : "Ready") : "Off"}`;
    status.tooltip = enabled ? "Click to turn InlineTrace off" : "Click to turn InlineTrace on";
    if (run || supports(vscode.window.activeTextEditor?.document)) {
      status.show();
    } else {
      status.hide();
    }
    void vscode.commands.executeCommand("setContext", "inlinetrace.hasTraces", Boolean(run) || store.hasTraces);
    decorations.refresh();
  }

  function clear(): void {
    run?.abort();
    run = undefined;
    store.clear();
    edited.clear();
    refresh();
  }

  async function trace(
    document: vscode.TextDocument | undefined, manual: boolean,
    target?: TraceTarget, request?: RequestPayload,
  ): Promise<void> {
    if (!enabled || !vscode.workspace.isTrusted || !supports(document) || document.isDirty || document.isUntitled) {
      if (manual) {
        void vscode.window.showInformationMessage("InlineTrace runs saved Python, JavaScript, and TypeScript files in trusted workspaces while enabled.");
      }
      return;
    }
    run?.abort();
    const current = new AbortController();
    run = current;
    store.clear();
    edited.clear();
    refresh();
    const file = document.uri.fsPath;
    const root = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(file);
    const roots = vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file")
      .map((folder) => folder.uri.fsPath) ?? [];
    const config = vscode.workspace.getConfiguration("inlinetrace", document.uri);
    const timeoutMs = target ? config.get<number>("pythonTargetTimeoutMs", 15000) : config.get<number>("timeoutMs", 5000);
    let runnerError: string | undefined;
    try {
      const python = document.languageId === "python" ? await resolvePython(document.uri, root) : undefined;
      if (current.signal.aborted) {
        return;
      }
      const command = python
        ? { executable: python.executable,
          args: [...(python.args ?? []), "-B", "-u", context.asAbsolutePath(target ? "runners/api_trace.py" : "runners/py_trace.py")] }
        : { executable: config.get("nodePath", "node"), args: ["--enable-source-maps", "--require", context.asAbsolutePath("dist/js_trace.cjs")] };
      const input = target && JSON.stringify({
        target, request, pythonApp: config.get("pythonApp", ""), djangoSettingsModule: config.get("djangoSettingsModule", ""),
      });
      const outcome = await runTrace(command, file, root, [...new Set([root, ...roots])], timeoutMs,
        config.get("includeLibraries", false), current.signal, (snapshot) => {
          if (run === current) {
            runnerError = snapshot.error;
            store.replace(snapshot, edited);
            refresh();
          }
        }, input);
      if (run !== current) {
        return;
      }
      if (outcome === "timeout") {
        void vscode.window.showWarningMessage(`InlineTrace stopped the run after ${timeoutMs} ms.`);
      } else if (runnerError) {
        void vscode.window.showErrorMessage(runnerError);
      } else if (store.result) {
        const result = store.result;
        const summary = summarizeResult(result);
        if (result.kind === "request") {
          void vscode.window.showInformationMessage(summary, "Show Response").then((choice) => {
            if (choice === "Show Response" && store.result === result) {
              void vscode.window.showInformationMessage(result.bodyPreview || "Empty response body", { modal: true, detail: summary });
            }
          });
        } else if (outcome === "error") {
          void vscode.window.showWarningMessage(summary);
        } else {
          void vscode.window.showInformationMessage(summary);
        }
      } else if (outcome === "error" && !store.hasTraces) {
        void vscode.window.showWarningMessage("The program exited with an error before any trace lines were captured.");
      }
    } catch (error) {
      if (run === current) {
        void vscode.window.showErrorMessage(`InlineTrace couldn't run the file. ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      if (run === current) {
        run = undefined;
        refresh();
      }
    }
  }

  context.subscriptions.push(
    status,
    ...decorations.disposables,
    { dispose: () => run?.abort() },
    registerCodeLens(context),
    vscode.commands.registerCommand("inlinetrace.tracePythonTarget", async (uri?: vscode.Uri, version?: number, target?: TraceTarget) => {
      if (!uri || !target) {
        void vscode.window.showInformationMessage("Open a Python route or test and use its InlineTrace CodeLens.");
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      if (!enabled || !vscode.workspace.isTrusted || document.isDirty || document.version !== version || document.languageId !== "python") {
        void vscode.window.showInformationMessage("Enable InlineTrace in a trusted workspace, save the Python file, and select its current CodeLens.");
        return;
      }
      const request = target.kind === "request" ? await promptRequest(context.workspaceState, uri, target) : undefined;
      if (target.kind === "request" && (!request || document.version !== version)) {
        return;
      }
      await trace(document, true, target, request);
    }),
    vscode.commands.registerCommand("inlinetrace.runFile", () => trace(vscode.window.activeTextEditor?.document, true)),
    vscode.commands.registerCommand("inlinetrace.clear", clear),
    vscode.commands.registerCommand("inlinetrace.toggle", () => {
      enabled = !enabled;
      void context.workspaceState.update("enabled", enabled);
      if (enabled) {
        refresh();
      } else {
        clear();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(refresh),
    vscode.window.onDidChangeVisibleTextEditors(refresh),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (document.uri.scheme !== "file" || !contentChanges.length) {
        return;
      }
      if (run) {
        edited.add(normalizedFilePath(document.uri.fsPath));
      }
      if (store.delete(document.uri.fsPath)) {
        refresh();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (supports(document) && vscode.workspace.getConfiguration("inlinetrace", document.uri).get("runOnSave", false)) {
        void trace(document, false);
      }
    }),
  );
  refresh();
}
