import path from "node:path";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { promptRequest, registerCodeLens, RequestPayload, TraceTarget } from "./codelens";
import { createDecorations } from "./decorations";
import { exportTraceLogs } from "./exportLogs";
import { InspectorPanel } from "./inspectorPanel";
import { LiveRequests, RequestRecord } from "./liveRequests";
import { resolvePython } from "./pythonEnvironment";
import { RequestSidebar } from "./requestSidebar";
import { registerShapeCommand } from "./shapeCommand";
import { runTrace } from "./runnerProcess";
import { normalizedFilePath, sourceChanged, summarizeResult, TraceStore } from "./traceStore";

const selector = ["python", "javascript", "typescript"].map((language) => ({ language, scheme: "file" }));

export function activate(context: vscode.ExtensionContext): void {
  const store = new TraceStore();
  const decorations = createDecorations(store, selector);
  const status = vscode.window.createStatusBarItem("inlinetrace.status", vscode.StatusBarAlignment.Left, 40);
  const flowStatus = vscode.window.createStatusBarItem("inlinetrace.flow", vscode.StatusBarAlignment.Left, 39);
  flowStatus.name = "InlineTrace Flow Inspector";
  flowStatus.text = "$(graph)";
  flowStatus.tooltip = "Open InlineTrace Flow Inspector";
  flowStatus.command = "inlinetrace.openInspector";
  const exportStatus = vscode.window.createStatusBarItem("inlinetrace.export", vscode.StatusBarAlignment.Left, 38);
  exportStatus.name = "InlineTrace Export Trace Logs";
  exportStatus.text = "$(export)";
  exportStatus.tooltip = "Export Trace Logs";
  exportStatus.command = "inlinetrace.exportLogs";
  status.name = "InlineTrace";
  status.command = "inlinetrace.toggle";
  let enabled = context.workspaceState.get("enabled", true);
  let run: AbortController | undefined;
  let pinnedRequest: string | undefined;
  let liveRun: string | undefined;
  let requestRevision = 0;
  const edited = new Set<string>();
  const live = new LiveRequests(context, (record) => {
    if (pinnedRequest && !live.view.history.some((row) => row.id === pinnedRequest)) pinnedRequest = undefined;
    if (record && record.run.id === live.view.history[0]?.id && !pinnedRequest && !run) {
      void showRequest(record);
    } else if (liveRun && !live.view.history.some((row) => row.id === liveRun)) {
      liveRun = undefined;
      store.clear();
      decorations.reset();
    }
    sidebar.refresh();
    void vscode.commands.executeCommand("setContext", "inlinetrace.hasHistory", live.view.history.length > 0);
    refresh();
  });
  const inspector = new InspectorPanel(context.extensionUri, store, live, selectRequest);
  const sidebar = new RequestSidebar(live);

  async function selectRequest(id: string): Promise<boolean> {
    const revision = ++requestRevision;
    const previous = pinnedRequest;
    pinnedRequest = id;
    const record = await live.read(id);
    if (revision !== requestRevision) return false;
    if (!record) {
      pinnedRequest = previous;
      return false;
    }
    const shown = await showRequest(record);
    if (shown && pinnedRequest === id && live.view.history[0]?.id === id) pinnedRequest = undefined;
    return shown;
  }

  async function showRequest(record: RequestRecord): Promise<boolean> {
    const revision = ++requestRevision;
    const recordedAt = record.run.recordedAt;
    const changedFiles = recordedAt === undefined ? [] : (await Promise.all(Object.keys(record.trace.files)
      .map(async (file) => await sourceChanged(file, recordedAt) ? file : undefined)))
      .filter((file): file is string => file !== undefined);
    if (revision !== requestRevision || !live.view.history.some((row) => row.id === record.run.id)) return false;
    run?.abort();
    run = undefined;
    liveRun = record.run.id;
    decorations.reset();
    edited.clear();
    store.begin(record.run);
    store.replace(record.trace, edited);
    for (const file of changedFiles) store.hideSource(file);
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.isDirty && doc.uri.scheme === "file") store.hideSource(doc.uri.fsPath);
    }
    refresh();
    return true;
  }

  function supports(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
    return !!document && vscode.languages.match(selector, document) > 0;
  }

  function refresh(): void {
    const liveState = live.view.state;
    const hasServer = liveState === "on" || liveState === "off";
    status.text = `InlineTrace: ${hasServer ? liveState === "on" ? "Recording" : "Paused" :
      enabled ? run ? "Running" : "Ready" : "Off"}`;
    status.command = hasServer ? "inlinetrace.toggleLive" : "inlinetrace.toggle";
    status.tooltip = hasServer ? "Toggle live request capture" : enabled ? "Turn InlineTrace off" : "Turn InlineTrace on";
    status.accessibilityInformation = { label: status.text };
    if (run || hasServer || supports(vscode.window.activeTextEditor?.document)) {
      status.show();
    } else {
      status.hide();
    }
    if (store.run || live.view.history.length || vscode.workspace.workspaceFolders?.length) {
      flowStatus.show();
    } else {
      flowStatus.hide();
    }
    if (store.run) {
      exportStatus.show();
    } else {
      exportStatus.hide();
    }
    void vscode.commands.executeCommand("setContext", "inlinetrace.hasTraces", !!store.run);
    decorations.refresh();
    inspector.refresh();
  }

  function clear(): void {
    requestRevision++;
    run?.abort();
    run = undefined;
    pinnedRequest = liveRun = undefined;
    store.clear();
    inspector.clearSample();
    decorations.reset();
    edited.clear();
    refresh();
  }

  async function trace(
    document: vscode.TextDocument | undefined, manual: boolean,
    target?: TraceTarget, request?: RequestPayload,
  ): Promise<void> {
    if (!enabled || !vscode.workspace.isTrusted || !supports(document) || document.isDirty || document.isUntitled) {
      if (manual) {
        const reason = !enabled ? "Turn on InlineTrace in the status bar to run a file." :
          !vscode.workspace.isTrusted ? "Trust this workspace to run its code." :
          !supports(document) ? "Open a Python, JavaScript, or TypeScript file." : "Save this file, then run it again.";
        void vscode.window.showInformationMessage(reason);
      }
      return;
    }
    run?.abort();
    pinnedRequest = liveRun = undefined;
    requestRevision++;
    const current = new AbortController();
    run = current;
    decorations.reset();
    edited.clear();
    const file = document.uri.fsPath;
    const root = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(file);
    const roots = vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file")
      .map((folder) => folder.uri.fsPath) ?? [];
    const config = vscode.workspace.getConfiguration("inlinetrace", document.uri);
    const timeoutMs = target ? config.get<number>("pythonTargetTimeoutMs", 15000) : config.get<number>("timeoutMs", 5000);
    const includeLibraries = config.get("includeLibraries", false);
    const workspaceRoots = [...new Set([root, ...roots])];
    const started = performance.now();
    const sourceLabel = target?.kind === "request" ? `${request?.method ?? "GET"} ${target.path || target.name}`
      : target?.name ?? path.basename(file);
    store.begin({
      id: randomUUID(), file, line: target?.line ?? 1, roots: workspaceRoots, includeLibraries,
      label: sourceLabel, recordedAt: Date.now(),
    });
    refresh();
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
      const outcome = await runTrace(command, file, root, workspaceRoots, timeoutMs,
        includeLibraries, current.signal, (snapshot) => {
          if (run === current) {
            runnerError = snapshot.error;
            store.replace(snapshot, edited);
            refresh();
          }
        }, input);
      if (run !== current) {
        return;
      }
      if (outcome !== "cancelled") {
        store.finish(outcome, performance.now() - started);
      }
      if (outcome === "timeout") {
        void vscode.window.showWarningMessage(`InlineTrace stopped the run after ${timeoutMs} ms.`);
      } else if (runnerError) {
        void vscode.window.showErrorMessage(runnerError);
      } else if (store.result) {
        const result = store.result;
        const summary = summarizeResult(result);
        if (result.kind === "request") {
          void vscode.window.showInformationMessage(summary, "Inspect Response").then((choice) => {
            if (choice === "Inspect Response" && store.result === result) {
              inspector.show("response");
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
        const reason = error instanceof Error ? error.message : String(error);
        store.finish("error", performance.now() - started, reason);
        void vscode.window.showErrorMessage(`InlineTrace couldn't run the file. ${reason}`);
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
    flowStatus,
    exportStatus,
    inspector,
    live,
    sidebar,
    vscode.window.createTreeView("inlinetrace.requests", { treeDataProvider: sidebar }),
    ...decorations.disposables,
    { dispose: () => run?.abort() },
    registerCodeLens(context),
    registerShapeCommand(context, inspector, store),
    vscode.commands.registerCommand("inlinetrace.tracePythonTarget", async (uri?: vscode.Uri, version?: number, target?: TraceTarget) => {
      if (!uri || !target) {
        void vscode.window.showInformationMessage("Click Trace Request above a Python route or Trace Test above a test.");
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      if (!enabled || !vscode.workspace.isTrusted) {
        void vscode.window.showInformationMessage("Enable InlineTrace in a trusted workspace.");
        return;
      }
      if (document.isDirty || document.version !== version || document.languageId !== "python") {
        void vscode.window.showInformationMessage("Save the Python file and select Trace Request or Trace Test again.");
        return;
      }
      const request = target.kind === "request" ? await promptRequest(context.workspaceState, uri, target) : undefined;
      if (target.kind === "request" && (!request || document.version !== version)) {
        return;
      }
      await trace(document, true, target, request);
    }),
    vscode.commands.registerCommand("inlinetrace.runFile", () => trace(vscode.window.activeTextEditor?.document, true)),
    vscode.commands.registerCommand("inlinetrace.openInspector", () => inspector.show()),
    vscode.commands.registerCommand("inlinetrace.toggleLive", () => live.toggle()),
    vscode.commands.registerCommand("inlinetrace.openTracingTerminal", () => live.openTerminal()),
    vscode.commands.registerCommand("inlinetrace.inspectRequest", async (id: unknown) => {
      if (typeof id === "string" && await selectRequest(id)) inspector.showTrace();
    }),
    vscode.commands.registerCommand("inlinetrace.deleteRequest", (item?: vscode.TreeItem) => {
      if (item?.contextValue === "inlinetrace.request" && item.id) return live.remove(item.id);
    }),
    vscode.commands.registerCommand("inlinetrace.clearHistory", async () => {
      const action = await vscode.window.showWarningMessage("Clear local request history?", { modal: true }, "Clear History");
      if (action === "Clear History") await live.remove();
    }),
    vscode.commands.registerCommand("inlinetrace.changeServerCommand", () => live.changeCommand()),
    vscode.commands.registerCommand("inlinetrace.exportLogs", () => {
      const data = store.inspection();
      if (data) {
        return exportTraceLogs(data.run, data.trace);
      }
      void vscode.window.showInformationMessage("Run a file, request, or test before exporting trace logs.");
    }),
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
    vscode.window.tabGroups.onDidChangeTabGroups(decorations.refresh),
    vscode.window.tabGroups.onDidChangeTabs(({ closed }) => {
      if (!closed.length || !store.run) {
        return;
      }
      const fileTabs = (tabs: readonly vscode.Tab[]) => tabs.flatMap(({ input }) =>
        input instanceof vscode.TabInputText ? [input.uri]
          : input instanceof vscode.TabInputTextDiff ? [input.original, input.modified] : [],
      ).filter((uri) => uri.scheme === "file").map((uri) => normalizedFilePath(uri.fsPath));
      const openFiles = new Set(vscode.window.tabGroups.all.flatMap(({ tabs }) => fileTabs(tabs)));
      for (const file of fileTabs(closed)) {
        if (!openFiles.has(file)) {
          decorations.hide(file);
        }
      }
      decorations.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("inlinetrace.maxValueLength")) {
        decorations.refresh();
      }
    }),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (document.uri.scheme !== "file" || !contentChanges.length) {
        return;
      }
      if (document.languageId === "python") inspector.clearSample(document.uri.fsPath);
      if (run) {
        edited.add(normalizedFilePath(document.uri.fsPath));
      }
      if (liveRun) {
        if (store.hideSource(document.uri.fsPath)) refresh();
        return;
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
