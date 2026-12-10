import { randomBytes } from "node:crypto";
import path from "node:path";
import * as vscode from "vscode";
import type { DataStory } from "./dataStory";
import { exportTraceLogs } from "./exportLogs";
import { createInspection } from "./inspectionModel";
import type { LiveRequests } from "./liveRequests";
import { normalizedFilePath, sourceChanged, SourceLocation, TraceStore } from "./traceStore";

export function inspectorHtml(script: string, styles: string, source: string, nonce: string, diagram: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${source} 'unsafe-inline'; img-src ${source} data:; connect-src 'none';">
  <link rel="stylesheet" href="${styles}">
  <title>InlineTrace Flow Inspector</title>
</head>
<body>
  <header class="header">
    <div class="live-bar">
      <span id="live-state" role="status">Capture off</span>
      <button id="live-toggle" class="primary" disabled>Start capture</button>
    </div>
    <div class="summary">
      <div class="target"><h1 id="target">No trace yet</h1></div>
      <dl class="metrics">
        <div><dt>Status</dt><dd id="status">Not run</dd></div>
        <div><dt>Duration</dt><dd id="duration">-</dd></div>
        <div><dt>Database</dt><dd id="database">-</dd></div>
      </dl>
    </div>
    <div class="toolbar">
      <div class="segment" role="tablist" aria-label="Inspector view">
        <button id="story-view" role="tab" aria-selected="true" aria-controls="story">Data Story</button>
        <button id="flow-view" role="tab" aria-selected="false" aria-controls="flow" tabindex="-1">Flow</button>
      </div>
      <div id="trace-scope" class="segment" role="group" aria-label="Trace scope" hidden>
        <button id="workspace" aria-pressed="true">Workspace Only</button>
        <button id="packages" aria-pressed="false">Include Packages</button>
      </div>
      <div class="actions">
        <button id="copy" hidden disabled>Copy Mermaid</button>
        <button id="export" class="primary" disabled>Export Trace Logs</button>
      </div>
    </div>
    <p id="feedback" class="feedback" role="status" hidden></p>
  </header>
  <main class="layout" data-view="story">
    <aside class="history" aria-label="Local request history">
      <div class="section-bar"><h2>Requests <span id="request-count" class="count"></span></h2>
        <button id="clear-history" disabled>Clear</button></div>
      <div id="request-list" class="request-list"></div>
    </aside>
    <section id="story" class="story" role="tabpanel" aria-labelledby="story-view" tabindex="0">
      <p class="empty">Capture a request or choose Show Data Shape Here in a Python editor.</p>
    </section>
    <section id="flow" class="flow" role="tabpanel" aria-labelledby="flow-view" hidden>
    <section class="canvas" aria-label="Call sequence">
      <div class="section-bar">
        <h2>Call sequence <span id="hop-count" class="count"></span></h2>
        <div class="zoom" role="group" aria-label="Diagram zoom">
          <button id="zoom-fit" title="Fit diagram to width">Fit</button>
          <button id="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
          <button id="zoom-reset" title="Reset view" aria-label="Reset view">100%</button>
          <button id="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
        </div>
      </div>
      <div id="viewport" class="viewport" tabindex="0" aria-label="Sequence diagram. Drag empty space to pan.">
        <p id="empty" class="empty">Run a file, request, or test to see its calls here.</p>
        <div id="diagram" hidden></div>
      </div>
    </section>
    <aside class="drawer" aria-label="Trace details">
      <div class="section-bar"><h2>Trace details</h2><button id="all-hops" hidden>All calls</button></div>
      <div class="segment tabs" role="tablist" aria-label="Trace details">
        <button id="hop-tab" role="tab" aria-selected="true" aria-controls="details">Calls</button>
        <button id="timeline-tab" role="tab" aria-selected="false" aria-controls="details" tabindex="-1" hidden>Timeline</button>
        <button id="sql-tab" role="tab" aria-selected="false" aria-controls="details" tabindex="-1">SQL <span id="sql-count"></span></button>
        <button id="exception-tab" role="tab" aria-selected="false" aria-controls="details" tabindex="-1">Exception</button>
        <button id="response-tab" role="tab" aria-selected="false" aria-controls="details" tabindex="-1" hidden>Response</button>
      </div>
      <div id="details" class="details" role="tabpanel" aria-labelledby="hop-tab" tabindex="0"></div>
    </aside>
    </section>
  </main>
  <script nonce="${nonce}" src="${script}" data-diagram="${diagram}"></script>
</body>
</html>`;
}

export class InspectorPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private includePackages = false;
  private lastPayload?: ReturnType<typeof createInspection>;
  private lastData?: ReturnType<TraceStore["inspection"]>;
  private lastScope?: boolean;
  private revision = 0;
  private preferredTab?: "response" | "story";
  private lineStory?: DataStory;

  constructor(private readonly extensionUri: vscode.Uri, private readonly store: TraceStore,
    private readonly live: LiveRequests, private readonly selectRequest: (id: string) => Promise<boolean>) {}

  showDataStory(story: DataStory): void {
    this.lineStory = story;
    this.show("story");
  }

  showTrace(): void {
    this.lineStory = undefined;
    this.show("story");
  }

  clearSample(editedFile?: string): void {
    const story = this.lineStory;
    if (!story) return;
    if (editedFile) {
      const key = normalizedFilePath(editedFile);
      if (![story.target, story.entry, ...story.steps].some(place => place && normalizedFilePath(place.file) === key)) return;
    }
    this.lineStory = undefined;
    this.preferredTab = "story";
    this.refresh();
    if (editedFile) void this.panel?.webview.postMessage({ type: "notice",
      message: "The code changed. Choose Show Data Shape Here to update the sample." });
  }

  show(preferredTab?: "response" | "story"): void {
    if (preferredTab === "response") this.lineStory = undefined;
    this.preferredTab = preferredTab;
    if (this.panel) {
      this.panel.reveal();
      if (preferredTab) {
        this.refresh();
      }
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("inlinetrace.inspector", "InlineTrace Flow Inspector", vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel = panel;
    this.ready = false;
    const webview = panel.webview;
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = false;
      this.lastPayload = undefined;
      this.lastData = undefined;
      this.lastScope = undefined;
    });
    const subscription = webview.onDidReceiveMessage((raw: unknown) => {
      if (this.panel === panel && raw && typeof raw === "object") {
        void this.handle(raw as Record<string, unknown>).catch((error: unknown) => {
          void vscode.window.showErrorMessage(`InlineTrace: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    });
    panel.onDidDispose(() => subscription.dispose());
    const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
    webview.html = inspectorHtml(resource("inspector.js"), resource("inspector.css"), webview.cspSource,
      randomBytes(16).toString("hex"), resource("diagram.js"));
  }

  refresh(): void {
    if (!this.ready || !this.panel) {
      return;
    }
    const data = this.store.inspection();
    if (data === this.lastData && this.lastScope === this.includePackages && !this.preferredTab) {
      void this.panel.webview.postMessage({ type: "history", live: this.live.view });
      return;
    }
    if (data !== this.lastData || this.lastScope !== this.includePackages) {
      this.lastPayload = data && createInspection(data.run, data.trace, this.includePackages);
      this.lastData = data;
      this.lastScope = this.includePackages;
    }
    void this.panel.webview.postMessage({
      type: "snapshot", model: this.lastPayload, revision: ++this.revision, includePackages: this.includePackages,
      preferredTab: this.preferredTab,
      lineStory: this.lineStory,
      live: this.live.view,
    });
    this.preferredTab = undefined;
  }

  private async handle(message: Record<string, unknown>): Promise<void> {
    switch (message.type) {
      case "ready":
        this.ready = true;
        this.lastScope = undefined;
        this.refresh();
        return;
      case "scope":
        if (typeof message.includePackages === "boolean") {
          this.includePackages = message.includePackages;
          this.refresh();
        }
        return;
      case "toggle-live":
        await this.live.toggle();
        return;
      case "select-request":
        if (typeof message.id === "string" && await this.selectRequest(message.id)) this.showTrace();
        return;
      case "delete-request":
        if (typeof message.id === "string") await this.live.remove(message.id);
        return;
      case "clear-history":
        await vscode.commands.executeCommand("inlinetrace.clearHistory");
        return;
    }
    const data = this.store.inspection();
    const model = this.lastPayload;
    if (message.revision !== this.revision) return;
    if (message.type === "copy" && model?.hops.length) {
      await vscode.env.clipboard.writeText(model.mermaid);
      void this.panel?.webview.postMessage({ type: "notice", message: "Mermaid copied." });
    } else if (message.type === "export" && data) {
      await exportTraceLogs(data.run, data.trace, this.includePackages);
    } else if (message.type === "jump") {
      const index = message.index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
        return;
      }
      let location: SourceLocation | undefined;
      const story = this.lineStory ?? model?.story;
      const fromStory = message.source === "story-entry" || message.source === "story-target" || message.source === "story-step";
      if (fromStory) {
        location = message.source === "story-entry" ? story?.entry :
          message.source === "story-target" ? story?.target : story?.steps[index];
      } else if (message.source === "hop") {
        const hop = model?.hops[index];
        location = hop && (message.side === "caller" ? { file: hop.callerFile, line: hop.callerLine }
          : { file: hop.calleeFile, line: hop.calleeLine });
      } else if (message.source === "participant") {
        location = model?.participants[index];
      } else if (message.source === "sql") {
        location = model?.sql[index];
      } else if (message.source === "exception") {
        location = model?.failure?.stack[index];
      } else if (message.source === "crash") {
        location = model?.failure;
      } else if (message.source === "step") {
        location = model?.steps?.[index];
      }
      if (location && location.line > 0 && path.isAbsolute(location.file)) {
        const run = fromStory && this.lineStory ? undefined : data?.run;
        const recordedAt = run?.recordedAt;
        if (recordedAt !== undefined && (this.store.isSourceHidden(location.file) || await sourceChanged(location.file, recordedAt))) {
          void this.panel?.webview.postMessage({ type: "notice", message: "This source file changed after the request was recorded." });
          return;
        }
        if (run && this.store.run?.id !== run.id) return;
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(location.file));
        if (recordedAt !== undefined && doc.isDirty) {
          void this.panel?.webview.postMessage({ type: "notice", message: "This source file has unsaved changes." });
          return;
        }
        if (location.line > 0 && location.line <= doc.lineCount) {
          const target = normalizedFilePath(doc.uri.fsPath);
          const visible = vscode.window.visibleTextEditors.find((editor) =>
            editor.document.uri.scheme === "file" && normalizedFilePath(editor.document.uri.fsPath) === target);
          const position = new vscode.Position(location.line - 1, 0);
          const selection = new vscode.Range(position, position);
          const sourceColumn = this.panel?.viewColumn === vscode.ViewColumn.One
            ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
          const editor = await vscode.window.showTextDocument(doc, {
            viewColumn: visible?.viewColumn ?? sourceColumn,
            preview: visible ? undefined : true,
            selection,
          });
          editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
      }
    }
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
