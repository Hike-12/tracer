import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { promptRequest, registerCodeLens, RequestPayload, TraceTarget } from "./codelens";
import { createDecorations } from "./decorations";
import { exportTraceLogs } from "./exportLogs";
import { InspectorPanel } from "./inspectorPanel";
import { LiveRequests, RunRecord } from "./liveRequests";
import { resolvePython } from "./pythonEnvironment";
import { RequestSidebar } from "./requestSidebar";
import { registerShapeCommand } from "./shapeCommand";
import { SampleCommand, SampleForm, SampleInput } from "./sampleCommand";
import { SampleReader } from "./sampleReader";
import { runTrace } from "./runnerProcess";
import { normalizedFilePath, sourceChanged, summarizeResult, TraceStore } from "./traceStore";

const selector = ["python", "javascript", "typescript"].map((language) => ({ language, scheme: "file" }));

export function activate(context: vscode.ExtensionContext): void {
  let enabled = context.workspaceState.get("enabled", true);
  let activity = new AbortController();
  if (!enabled) activity.abort();
  const tracingSignal = () => activity.signal;
  const lensesChanged = new vscode.EventEmitter<void>();
  const store = new TraceStore();
  const decorations = createDecorations(store, selector, () => enabled);
  const status = vscode.window.createStatusBarItem("inlinetrace.status", vscode.StatusBarAlignment.Left, 40);
  status.name = "InlineTrace";
  status.command = "inlinetrace.toggle";
  let run: AbortController | undefined;
  let followRequests = true;
  let savedRun: string | undefined;
  let requestRevision = 0;
  let lastPython = vscode.window.activeTextEditor?.document.languageId === "python" ? vscode.window.activeTextEditor : undefined;
  const edited = new Set<string>();
  const reader = new SampleReader(context.asAbsolutePath("runners/sample_trace.py"));
  const samples = new SampleCommand(context, reader, tracingSignal);
  const live = new LiveRequests(context, (record) => {
    if (enabled && record && record.run.id === latestRequest() && followRequests && !run) {
      void showSaved(record);
    } else if (savedRun && !live.view.history.some((row) => row.id === savedRun)) {
      savedRun = undefined;
      store.clear();
      decorations.reset();
    }
    sidebar.refresh();
    void vscode.commands.executeCommand("setContext", "inlinetrace.hasHistory", live.view.history.length > 0);
    refresh();
  }, enabled);
  const inspector = new InspectorPanel(context.extensionUri, store, live, {
    openRun: selectRun, play: playSample, highlightSample: decorations.showSampleMark, paused: () => !enabled,
  });
  const sidebar = new RequestSidebar(live);

  function canTrace(): boolean {
    if (enabled) return true;
    void vscode.window.showInformationMessage("InlineTrace is off. Click InlineTrace · Off in the status bar to turn it on.");
    return false;
  }

  async function openSample(read: (signal: AbortSignal) => Promise<SampleForm | undefined>): Promise<void> {
    if (!canTrace()) return;
    const signal = activity.signal;
    try {
      const form = await read(signal);
      if (form && !signal.aborted) inspector.showInput(form);
    } catch (error) {
      if (!signal.aborted && error instanceof Error && error.message !== "Sample cancelled.") {
        void vscode.window.showInformationMessage(error.message);
      }
    }
  }

  function latestRequest(): string | undefined {
    return live.view.history.find(row => !row.kind || row.kind === "request")?.id;
  }

  async function selectRun(id: string): Promise<boolean> {
    const revision = ++requestRevision;
    const previous = followRequests;
    followRequests = false;
    samples.cancel();
    const record = await live.read(id);
    if (revision !== requestRevision) return false;
    if (!record) {
      followRequests = previous;
      return false;
    }
    const shown = await showSaved(record);
    if (shown && record.trace.result?.kind === "request" && latestRequest() === id) followRequests = true;
    return shown;
  }

  async function showSaved(record: RunRecord): Promise<boolean> {
    const revision = ++requestRevision;
    const recordedAt = record.run.recordedAt;
    const changedFiles = recordedAt === undefined ? [] : (await Promise.all(Object.keys(record.trace.files)
      .map(async (file) => await sourceChanged(file, recordedAt) ? file : undefined)))
      .filter((file): file is string => file !== undefined);
    if (revision !== requestRevision || !live.view.history.some((row) => row.id === record.run.id)) return false;
    run?.abort();
    run = undefined;
    savedRun = record.run.id;
    display(record, changedFiles);
    refresh();
    return true;
  }

  function display(record: RunRecord, changedFiles: string[] = []): void {
    decorations.reset();
    edited.clear();
    store.begin(record.run);
    store.replace(record.trace, edited);
    for (const file of changedFiles) store.hideSource(file);
    const hashes = new Map(Object.entries(record.trace.sample?.sources ?? {}).map(([file, hash]) =>
      [normalizedFilePath(file), hash]));
    for (const doc of vscode.workspace.textDocuments) {
      if (!doc.isDirty || doc.uri.scheme !== "file" || !store.get(doc.uri.fsPath)) continue;
      const expected = hashes.get(normalizedFilePath(doc.uri.fsPath));
      const current = expected && createHash("sha256").update(doc.getText().replace(/\r\n?/g, "\n")).digest("hex");
      if (!expected || current !== expected) store.hideSource(doc.uri.fsPath);
    }
  }

  function save(record: RunRecord): void {
    void live.save(record).then(() => {
      if (store.run?.id === record.run.id) savedRun = record.run.id;
    }, () => {
      void vscode.window.showWarningMessage("Couldn't save this run to history. You can still export it.");
    });
  }

  async function playSample(form: SampleForm, input: SampleInput, showResult: boolean): Promise<void> {
    if (!enabled) {
      inspector.sampleError("Turn InlineTrace on to run this sample.", form.id);
      return;
    }
    if (!vscode.workspace.isTrusted) return;
    followRequests = false;
    const revision = ++requestRevision;
    const recordedAt = Date.now();
    try {
      const result = await samples.play(form, input);
      if (!result || revision !== requestRevision) return;
      const { trace, roots } = result;
      const issue = trace.sample?.issue;
      if (issue?.kind === "input" && !trace.steps?.length) {
        inspector.sampleError(issue.message, form.id);
        return;
      }
      run?.abort();
      run = undefined;
      const first = trace.steps?.[0];
      const record = {
        run: { id: randomUUID().replaceAll("-", ""), file: first?.file ?? form.file, line: first?.line ?? form.line,
          label: form.route && input.route ? input.route.method + " " + form.route.path : form.name,
          roots, recordedAt, includeLibraries: false },
        trace,
      };
      savedRun = undefined;
      display(record);
      inspector.showSampleRun(record.run.id, input, showResult || !!issue);
      save(record);
      refresh();
    } catch (error) {
      if (revision === requestRevision) inspector.sampleError(error instanceof Error ? error.message : "Couldn't try this function.", form.id);
    }
  }

  function supports(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
    return !!document && vscode.languages.match(selector, document) > 0;
  }

  function refresh(): void {
    const liveState = live.view.state;
    const hasServer = liveState === "on" || liveState === "off";
    status.text = "InlineTrace" + (!enabled ? " · Off" : hasServer ?
      liveState === "on" ? " · Recording" : " · Recording paused" : run ? " · Running" : "");
    const shortcut = process.platform === "darwin" ? "⌘⌥P" : "Ctrl+Alt+P";
    status.tooltip = `Turn InlineTrace ${enabled ? "off" : "on"} (${shortcut})`;
    status.accessibilityInformation = { label: status.text };
    void vscode.commands.executeCommand("setContext", "inlinetrace.hasTraces", enabled && !!store.run);
    decorations.refresh();
    inspector.refresh();
  }

  function clear(): void {
    requestRevision++;
    run?.abort();
    run = undefined;
    samples.cancel();
    followRequests = true;
    savedRun = undefined;
    store.clear();
    inspector.clearSample();
    inspector.showTrace("first", false);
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
        const reason = !enabled ? "Turn tracing on with InlineTrace: Toggle On or Off." :
          !vscode.workspace.isTrusted ? "Trust this workspace to run its code." :
          !supports(document) ? "Open a Python, JavaScript, or TypeScript file." : "Save this file, then run it again.";
        void vscode.window.showInformationMessage(reason);
      }
      return;
    }
    run?.abort();
    samples.cancel();
    followRequests = false;
    savedRun = undefined;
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
      id: randomUUID().replaceAll("-", ""), file, line: target?.line ?? 1, roots: workspaceRoots, includeLibraries,
      label: sourceLabel, recordedAt: Date.now(),
    });
    if (manual) inspector.showTrace();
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
              inspector.showTrace("final");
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
        const data = store.inspection();
        if (manual && data) save(data);
        refresh();
      }
    }
  }

  context.subscriptions.push(
    status,
    lensesChanged,
    inspector,
    samples,
    reader,
    live,
    sidebar,
    vscode.window.createTreeView("inlinetrace.requests", { treeDataProvider: sidebar }),
    ...decorations.disposables,
    { dispose: () => { activity.abort(); run?.abort(); } },
    registerCodeLens(reader, lensesChanged.event, tracingSignal),
    registerShapeCommand(context, inspector, store, tracingSignal),
    vscode.commands.registerCommand("inlinetrace.tryJson", (uri?: vscode.Uri, line?: number, version?: number) =>
      openSample(() => samples.select(uri, line, version))),
    vscode.commands.registerCommand("inlinetrace.pickFunction", () => openSample(() => samples.pick(lastPython))),
    vscode.commands.registerCommand("inlinetrace.findRoute", () =>
      openSample(async signal => {
        const form = await samples.findRoute();
        if (!form || signal.aborted) return;
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(form.file));
        if (!signal.aborted) await inspector.openSourceBeside(document, form.line - 1);
        return form;
      })),
    vscode.commands.registerCommand("inlinetrace.tryDemo", () =>
      openSample(async signal => {
        const uri = vscode.Uri.joinPath(context.extensionUri, "demo", "shop", "routes.py");
        const document = await vscode.workspace.openTextDocument(uri);
        if (signal.aborted) return;
        const line = document.getText().split(/\r?\n/).findIndex(text => text.startsWith("def quote("));
        if (line < 0) throw new Error("Couldn't find the demo route.");
        await inspector.openSourceBeside(document, line);
        if (!signal.aborted) return samples.select(uri, line + 1, undefined, "demo");
      })),
    vscode.commands.registerCommand("inlinetrace.openGuide", async () => {
      const guide = vscode.Uri.joinPath(context.extensionUri, "docs", "guide.md");
      try {
        await vscode.commands.executeCommand("markdown.showPreview", guide);
      } catch {
        await vscode.window.showTextDocument(guide);
      }
    }),
    vscode.commands.registerCommand("inlinetrace.tracePythonTarget", async (uri?: vscode.Uri, version?: number, target?: TraceTarget) => {
      if (!canTrace()) return;
      const signal = activity.signal;
      if (!uri || !target) {
        void vscode.window.showInformationMessage("Click Run real request above a Python route or Trace Test above a test.");
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      if (signal.aborted) return;
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showInformationMessage("Enable InlineTrace in a trusted workspace.");
        return;
      }
      if (document.isDirty || document.version !== version || document.languageId !== "python") {
        void vscode.window.showInformationMessage("Save the Python file and choose Run real request or Trace Test again.");
        return;
      }
      const request = target.kind === "request" ? await promptRequest(context.workspaceState, uri, target) : undefined;
      if (signal.aborted) return;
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
      if (typeof id === "string" && await selectRun(id)) inspector.showTrace();
    }),
    vscode.commands.registerCommand("inlinetrace.deleteRequest", (item?: vscode.TreeItem) => {
      if (item?.contextValue === "inlinetrace.request" && item.id) return live.remove(item.id);
    }),
    vscode.commands.registerCommand("inlinetrace.clearHistory", async () => {
      const action = await vscode.window.showWarningMessage("Clear saved runs for this workspace?", { modal: true }, "Clear History");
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
    vscode.commands.registerCommand("inlinetrace.toggle", async () => {
      enabled = !enabled;
      if (enabled) {
        activity = new AbortController();
      } else {
        activity.abort();
        samples.cancel();
        requestRevision++;
        if (run) {
          run.abort();
          run = undefined;
          store.finish("error", 0, "Turned off while tracing.");
        }
      }
      const capture = live.setEnabled(enabled).catch(() => {
        void vscode.window.showWarningMessage("Couldn't change request recording. Check the tracing server before continuing.");
      });
      void vscode.commands.executeCommand("setContext", "inlinetrace.paused", !enabled);
      lensesChanged.fire();
      refresh();
      await Promise.all([capture, context.workspaceState.update("enabled", enabled)]);
    }),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor?.document.languageId === "python") lastPython = editor;
      refresh();
    }),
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
      if (event.affectsConfiguration("inlinetrace.pythonPath") || event.affectsConfiguration("python.defaultInterpreterPath")) {
        samples.invalidateRoutes();
        lensesChanged.fire();
      }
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
      if (savedRun || store.inspection()?.trace.sample) {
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
  void vscode.commands.executeCommand("setContext", "inlinetrace.paused", !enabled);
  status.show();
  refresh();
}
