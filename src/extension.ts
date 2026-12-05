import path from "node:path";
import * as vscode from "vscode";
import { createDecorations } from "./decorations";
import { resolvePython } from "./pythonEnvironment";
import { runTrace } from "./runnerProcess";
import { normalizedFilePath, TraceStore } from "./traceStore";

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

  async function trace(document: vscode.TextDocument | undefined, manual: boolean): Promise<void> {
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
    const timeoutMs = config.get<number>("timeoutMs", 5000);
    try {
      const python = document.languageId === "python" ? await resolvePython(document.uri, root) : undefined;
      if (current.signal.aborted) {
        return;
      }
      const command = python
        ? { executable: python.executable, args: [...(python.args ?? []), "-B", "-u", context.asAbsolutePath("runners/py_trace.py")] }
        : { executable: config.get("nodePath", "node"), args: ["--enable-source-maps", "--require", context.asAbsolutePath("dist/js_trace.cjs")] };
      const outcome = await runTrace(command, file, root, [...new Set([root, ...roots])], timeoutMs,
        config.get("includeLibraries", false), current.signal, (snapshot) => {
          if (run === current) {
            store.replace(snapshot, edited);
            refresh();
          }
        });
      if (run === current && outcome === "timeout") {
        void vscode.window.showWarningMessage(`InlineTrace stopped the run after ${timeoutMs} ms.`);
      } else if (run === current && outcome === "error" && !store.hasTraces) {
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
