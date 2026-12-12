import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import * as vscode from "vscode";
import type { DataStory } from "./dataStory";
import type { SampleMark } from "./decorations";
import { exportTraceLogs } from "./exportLogs";
import { createInspection } from "./inspectionModel";
import { LiveRequests, runLabel, runStatus } from "./liveRequests";
import { buildPlayback, examplePlayback, Playback } from "./playback";
import type { SampleForm, SampleInput } from "./sampleCommand";
import { normalizedFilePath, sourceChanged, SourceLocation, TraceStore, ValueTrace } from "./traceStore";

export interface PanelHistory {
  state: "stopped" | "starting" | "on" | "off";
  runs: { id: string; label: string; status: string; date: number; kind: string }[];
  terminal: boolean;
  error?: string;
}

interface PanelActions {
  openRun(id: string): Promise<boolean>;
  play(id: string, input: SampleInput, showResult: boolean): Promise<void>;
  highlightSample(mark?: SampleMark): void;
}

export function inspectorHtml(script: string, styles: string, source: string, nonce: string, mark: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${source}; img-src ${source}; connect-src 'none';">
  <link rel="stylesheet" href="${styles}">
  <title>InlineTrace</title>
</head>
<body>
  <header class="topbar">
    <div class="brand"><img class="brand-mark" alt="" src="${mark}" width="20" height="20">InlineTrace</div>
    <div class="top-actions">
      <details class="menu" id="runs-menu">
        <summary><span>Runs</span> <span id="runs-count" class="count-pill" hidden></span></summary>
        <div class="menu-body" id="runs">
          <p class="muted" id="runs-empty">No runs yet.</p>
          <ul id="run-list" aria-label="Saved runs"></ul>
          <button type="button" id="clear-runs" class="quiet" hidden>Clear history</button>
        </div>
      </details>
      <details class="menu" id="record-menu">
        <summary id="record-label" aria-label="Record requests"><span class="record-full">Record requests</span><span class="record-short">Record</span></summary>
        <div class="menu-body server-menu">
          <p id="server-status" class="muted" role="status">Use your usual local server command, then send a request.</p>
          <button type="button" class="primary" id="record">Start recording</button>
          <button type="button" class="quiet" id="terminal">Open tracing terminal</button>
          <button type="button" class="quiet" id="server-command">Change server command</button>
        </div>
      </details>
      <button type="button" class="quiet theme-toggle" id="theme-toggle" aria-label="Theme: Auto. Switch to Cookie." title="Switch to Cookie">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4"/>
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>
        </svg>
        <span id="theme-label">Auto</span>
      </button>
      <button type="button" class="quiet" id="guide">Guide</button>
    </div>
  </header>
  <p id="notice" class="notice" role="status" hidden></p>
  <main>
    <section id="home" class="content home" aria-labelledby="home-title">
      <h1 id="home-title">Follow a value through Python</h1>
      <p class="home-intro">Give a function some JSON. See what changes on each line or go straight to the result, with your server off.</p>
      <div class="actions home-actions">
        <button type="button" class="primary" id="try-demo">Try the demo</button>
        <button type="button" class="secondary" id="try-function">Try a function</button>
      </div>
      <section class="quick-example" aria-labelledby="example-title">
        <h2 id="example-title">A step in InlineTrace</h2>
        <dl>
          <div><dt>Input</dt><dd><code>{<span class="json-key">"quantity"</span>: <span class="json-literal">2</span>}</code></dd></div>
          <div><dt>Line</dt><dd><code>cart[<span class="json-string">"quantity"</span>] += 1</code></dd></div>
          <div><dt>Result</dt><dd><code>{<span class="json-key">"quantity"</span>: <span class="json-literal">3</span>}</code></dd></div>
        </dl>
        <p class="muted">In your editor, look for <strong>Try with JSON</strong> above a function.</p>
      </section>
    </section>
    <section id="input" class="content input-view" aria-labelledby="input-title" hidden>
      <div class="heading">
        <div class="target">
          <p class="muted">Try with JSON</p>
          <h1 id="input-title">Try with JSON</h1>
          <button type="button" class="source" id="input-source"></button>
        </div>
        <button type="button" class="quiet" id="choose-function">Change function</button>
      </div>
      <form id="input-form" novalidate>
        <div class="argument-row" id="argument-row">
          <label for="argument">Pass into</label>
          <select id="argument"></select>
        </div>
        <p class="muted field-hint" id="input-hint" hidden></p>
        <div class="code-panel">
          <div class="code-toolbar">
            <label for="input-json">Input JSON</label>
            <button type="button" class="quiet" id="use-example">Use example</button>
          </div>
          <textarea id="input-json" rows="9" maxlength="64000" spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="input-hint" aria-errormessage="form-error"></textarea>
        </div>
        <p id="form-error" class="error" role="alert" hidden></p>
        <div class="actions play-row">
          <button type="submit" id="play" class="primary">Play sample</button>
          <button type="submit" id="play-final" class="secondary">Run to result</button>
          <span class="shortcut-hint" aria-hidden="true">Ctrl/Cmd + Enter to play</span>
        </div>
        <details class="extras" id="extras">
          <summary>Extra inputs <span id="extra-count" class="muted"></span></summary>
          <div class="extra-fields">
            <label for="sample-returns">Sample returns for skipped calls</label>
            <p class="muted" id="returns-hint">Use a call's name and the JSON it should return.</p>
            <textarea id="sample-returns" rows="3" maxlength="64000" spellcheck="false" aria-describedby="returns-hint" placeholder='{"load_user": {"name": "Asha"}, "save_user": null}'></textarea>
            <div class="argument-row">
              <label for="set-line">Set variables before line</label>
              <input id="set-line" type="number" step="1" inputmode="numeric">
            </div>
            <textarea id="set-values" rows="2" maxlength="64000" spellcheck="false" aria-label="Variables to set as JSON" placeholder='{"discount": 10}'></textarea>
          </div>
        </details>
      </form>
    </section>
    <section id="replay" class="replay" aria-labelledby="run-title" hidden>
      <div class="heading run-heading">
        <div class="target">
          <div class="run-meta"><span id="run-kind"></span><span id="run-status"></span></div>
          <h1 id="run-title"></h1>
        </div>
        <div class="actions">
          <button type="button" id="edit-input" class="secondary" hidden>Edit JSON</button>
          <details class="menu" id="more-menu">
            <summary>More</summary>
            <div class="menu-body server-menu">
              <button type="button" class="quiet" id="export">Export trace</button>
              <button type="button" class="quiet" id="copy-diagram">Copy Mermaid</button>
              <label id="scope-label" class="check"><input type="checkbox" id="scope"> Include packages</label>
            </div>
          </details>
        </div>
      </div>
      <nav class="navigation" aria-label="Step controls">
        <div class="actions step-controls">
          <button type="button" id="back" class="secondary">Back</button>
          <button type="button" id="next" class="primary">Next step</button>
          <button type="button" id="final" class="secondary">Final</button>
        </div>
        <span id="position" class="muted"></span>
        <progress id="progress" aria-hidden="true" hidden></progress>
      </nav>
      <div class="step-layout">
        <details class="path" id="step-list">
          <summary class="path-toggle">Steps</summary>
          <div class="path-content">
            <div class="path-heading" id="path-heading">
              <h2>Steps</h2>
              <label class="check" id="all-lines-label"><input id="all-lines" type="checkbox"> All lines</label>
            </div>
            <div class="path-scroll" id="path-scroll">
              <ol id="steps" aria-label="Run steps. Use the arrow keys to browse."></ol>
              <button type="button" class="quiet" id="show-more-steps" hidden>Show more steps</button>
            </div>
          </div>
        </details>
        <section class="step" id="step" aria-labelledby="step-title">
          <div class="step-content">
            <div class="step-heading">
              <h2 id="step-title" tabindex="-1" aria-live="polite"></h2>
              <button type="button" class="source" id="step-source" hidden></button>
            </div>
            <p class="muted" id="step-message" hidden></p>
            <div class="step-problem" id="step-problem" hidden>
              <p id="step-error" role="status"></p>
              <button type="button" class="primary" id="supply-return" hidden>Give sample return</button>
            </div>
            <section id="values" class="code-panel" aria-labelledby="value-label" hidden>
              <div class="code-toolbar">
                <h3 id="value-label">Values</h3>
                <select id="value-select" aria-label="Value to show"></select>
                <button type="button" class="quiet" id="copy-value" aria-live="polite">Copy JSON</button>
              </div>
              <pre id="value" tabindex="0" aria-label="JSON at this step"></pre>
            </section>
            <div id="changes" hidden></div>
            <details id="recorded-value" class="extras" hidden>
              <summary>Recorded value</summary>
              <pre id="observed" tabindex="0"></pre>
            </details>
            <ul id="run-notes" class="muted"></ul>
            <details id="technical" class="extras" hidden>
              <summary id="technical-title">Run details</summary>
              <div id="technical-content"></div>
            </details>
          </div>
        </section>
      </div>
    </section>
  </main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

export class InspectorPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private includePackages = false;
  private current?: Playback;
  private lastData?: ReturnType<TraceStore["inspection"]>;
  private lastScope?: boolean;
  private revision = 0;
  private jumpRequest = 0;
  private readonly sourceHashes = new WeakMap<vscode.TextDocument, { version: number; digest: string }>();
  private form?: SampleForm;
  private formRun?: string;
  private inputOpen = false;
  private pendingPosition?: "first" | "final";
  private example?: DataStory;
  private exampleView?: Playback;

  constructor(private readonly extensionUri: vscode.Uri, private readonly store: TraceStore,
    private readonly live: LiveRequests, private readonly actions: PanelActions) {}

  showDataStory(story: DataStory): void {
    this.example = story;
    this.exampleView = examplePlayback(story, randomUUID(), path.dirname(story.target.file));
    this.inputOpen = false;
    this.pendingPosition = "final";
    this.show();
  }

  showInput(form: SampleForm): void {
    this.example = this.exampleView = undefined;
    this.form = form;
    this.formRun = undefined;
    this.inputOpen = true;
    this.actions.highlightSample();
    this.show();
  }

  showSampleRun(id: string, final: boolean): void {
    this.formRun = id;
    this.showTrace(final ? "final" : "first");
  }

  sampleError(message: string, id: string): void {
    if (this.form?.id !== id) return;
    void this.panel?.webview.postMessage({ type: "sample-error", message });
  }

  async openDemoSource(document: vscode.TextDocument, line: number): Promise<void> {
    const existing = vscode.window.visibleTextEditors.find(editor => editor.document === document);
    const position = new vscode.Position(line, 0);
    await vscode.window.showTextDocument(document, { viewColumn: existing?.viewColumn ??
      (this.panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Beside : vscode.ViewColumn.One),
      preview: !existing, selection: new vscode.Range(position, position) });
  }

  showTrace(position: "first" | "final" = "first", reveal = true): void {
    this.example = this.exampleView = undefined;
    this.inputOpen = false;
    this.pendingPosition = position;
    if (reveal) this.show();
    else this.refresh(true);
  }

  clearSample(editedFile?: string): void {
    const story = this.example;
    if (!story) return;
    if (editedFile && ![story.target, story.entry, ...story.steps].some(location =>
      location && normalizedFilePath(location.file) === normalizedFilePath(editedFile))) return;
    this.example = this.exampleView = undefined;
    this.refresh(true);
    if (editedFile) this.notice("The code changed. Choose Show Data Shape Here to update the example.");
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      this.refresh(true);
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("inlinetrace.inspector", "InlineTrace", vscode.ViewColumn.Beside, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media],
    });
    this.panel = panel;
    this.ready = false;
    const webview = panel.webview;
    const subscription = webview.onDidReceiveMessage((raw: unknown) => {
      if (this.panel !== panel || raw === null || typeof raw !== "object") return;
      void this.handle(raw as Record<string, unknown>).catch((error: unknown) => {
        this.notice(error instanceof Error ? error.message : "Couldn't complete this action.");
      });
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      this.panel = undefined;
      this.ready = false;
      this.lastData = this.current = undefined;
      this.lastScope = undefined;
    });
    const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
    webview.html = inspectorHtml(resource("inspector.js"), resource("inspector.css"),
      webview.cspSource, randomBytes(16).toString("hex"), resource("activity.svg"));
  }

  refresh(force = false): void {
    if (!this.ready || !this.panel) return;
    const { history, state, error, mode } = this.live.view;
    const saved: PanelHistory = { state, error, terminal: mode === "terminal", runs: history.map(row => ({
      id: row.id, label: runLabel(row), status: runStatus(row), date: row.receivedAt, kind: row.kind ?? "request",
    })) };
    const data = this.store.inspection();
    const sameTrace = data === this.lastData && this.lastScope === this.includePackages;
    if (!force && sameTrace) {
      void this.panel.webview.postMessage({ type: "history", saved });
      return;
    }
    if (!sameTrace) {
      this.current = data && buildPlayback(data.run, data.trace, this.includePackages);
      this.lastData = data;
      this.lastScope = this.includePackages;
    }
    const replay = this.exampleView ?? this.current;
    void this.panel.webview.postMessage({
      type: "snapshot", saved, replay, revision: ++this.revision, includePackages: this.includePackages,
      form: this.inputOpen || data?.run.id === this.formRun ? this.form : undefined,
      inputOpen: this.inputOpen, position: this.pendingPosition,
    });
    this.pendingPosition = undefined;
  }

  private notice(message: string): void {
    void this.panel?.webview.postMessage({ type: "notice", message });
  }

  private async handle(message: Record<string, unknown>): Promise<void> {
    switch (message.type) {
      case "ready":
        this.ready = true;
        this.refresh(true);
        return;
      case "pick-function":
        await vscode.commands.executeCommand("inlinetrace.pickFunction");
        return;
      case "demo":
        await vscode.commands.executeCommand("inlinetrace.tryDemo");
        return;
      case "guide":
        await vscode.commands.executeCommand("inlinetrace.openGuide");
        return;
      case "toggle-live":
        await this.live.toggle();
        return;
      case "terminal":
        await this.live.openTerminal();
        return;
      case "server-command":
        await this.live.changeCommand();
        return;
      case "open-run":
        if (typeof message.id === "string" && await this.actions.openRun(message.id)) this.showTrace();
        return;
      case "delete-run":
        if (typeof message.id === "string") await this.live.remove(message.id);
        return;
      case "clear-runs":
        await vscode.commands.executeCommand("inlinetrace.clearHistory");
        return;
      case "edit-input":
        if (this.form && this.store.run?.id === this.formRun) {
          this.inputOpen = true;
          this.actions.highlightSample();
          this.refresh(true);
        }
        return;
      case "play-sample": {
        const form = this.form;
        const input = typeof message.input === "string" ? message.input : "";
        const returns = typeof message.returns === "string" ? message.returns : "{}";
        const argument = typeof message.argument === "string" ? message.argument : undefined;
        if (!form || form.id !== message.id || !this.inputOpen) return;
        if (!input.trim() || input.length > 64_000 || returns.length > 64_000 ||
            (argument && !form.parameters.some(item => item.name === argument && !item.variadic))) {
          this.sampleError("Check the JSON and the selected argument.", form.id);
          return;
        }
        const setValues = typeof message.setJson === "string" && message.setJson.trim()
          ? { line: Number(message.setLine) || 0, json: message.setJson } : undefined;
        if (setValues && (!Number.isSafeInteger(setValues.line) || setValues.json.length > 64_000)) {
          this.sampleError("Enter a valid line number and JSON for the variables to set.", form.id);
          return;
        }
        await this.actions.play(form.id, { input, returns: returns.trim() || "{}", argument, setValues },
          message.showResult === true);
        return;
      }
      case "copy-value":
        if (typeof message.text === "string" && message.text.length <= 128_000) {
          await vscode.env.clipboard.writeText(message.text);
          void this.panel?.webview.postMessage({ type: "value-copied", request: message.request });
        }
        return;
    }
    if (message.revision !== this.revision) return;
    const data = this.store.inspection();
    if (message.type === "scope" && data && typeof message.value === "boolean") {
      this.includePackages = message.value;
      this.refresh(true);
    } else if (message.type === "copy-diagram" && data) {
      await vscode.env.clipboard.writeText(createInspection(data.run, data.trace, this.includePackages).mermaid);
      this.notice("Mermaid copied.");
    } else if (message.type === "export" && data) {
      await exportTraceLogs(data.run, data.trace, this.includePackages);
    } else if (message.type === "jump") {
      const replay = this.exampleView ?? this.current;
      const index = message.index;
      const numbered = typeof index === "number" && Number.isSafeInteger(index) && index >= 0;
      const form = message.place === "form";
      const location = form ? this.form : message.place === "input" ? replay?.source
        : message.place === "output" ? replay?.issue ?? replay?.failure ?? replay?.end
        : message.place === "failure" ? replay?.failure?.stack[numbered ? index : -1]
        : message.place === "sql" ? replay?.sql?.[numbered ? index : -1]
        : message.place === "step" && numbered ? replay?.steps[index] : undefined;
      if (location) {
        let mark: SampleMark | undefined;
        if (!form && !this.exampleView && data?.trace.sample) {
          const step = message.place === "input" ? replay?.steps[0] : message.place === "step" && numbered ? replay?.steps[index] : undefined;
          const values = { ...step?.values };
          const output = message.place === "output" ? data.trace.sample.output : step?.output;
          if (output !== undefined) {
            const value: ValueTrace = { summary: JSON.stringify(output), preview: JSON.stringify(output, null, 2) };
            values.return = value;
          }
          const error = message.place === "output" ? data.trace.sample.issue?.message : step?.exception;
          mark = { ...location, values, error };
        }
        await this.openLine(location, message.focus !== false, form || !!this.exampleView, mark);
      }
    }
  }

  private async openLine(location: SourceLocation, focus: boolean, editorSource: boolean, mark?: SampleMark): Promise<void> {
    if (location.line < 1 || !path.isAbsolute(location.file)) return;
    const pending = ++this.jumpRequest;
    const data = this.store.inspection();
    const hash = editorSource ? undefined : data?.trace.sample?.sources[location.file];
    const recordedAt = editorSource ? undefined : data?.run.recordedAt;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(location.file)).then(value => value, () => undefined);
    if (!doc) {
      if (focus) this.notice("This source file couldn't be opened.");
      return;
    }
    let cached = this.sourceHashes.get(doc);
    if (hash && cached?.version !== doc.version) {
      cached = { version: doc.version, digest: createHash("sha256").update(doc.getText().replace(/\r\n?/g, "\n")).digest("hex") };
      this.sourceHashes.set(doc, cached);
    }
    const stale = hash ? cached?.digest !== hash
      : recordedAt !== undefined && (doc.isDirty || this.store.isSourceHidden(location.file) || await sourceChanged(location.file, recordedAt));
    if (pending !== this.jumpRequest || (!editorSource && data?.run.id !== this.store.run?.id)) return;
    if (stale || location.line > doc.lineCount) {
      if (mark) this.actions.highlightSample();
      if (focus) this.notice("The source changed since this run. Run it again to open the line.");
      return;
    }
    if (mark) this.actions.highlightSample(mark);
    const target = normalizedFilePath(doc.uri.fsPath);
    const visible = vscode.window.visibleTextEditors.find(textEditor =>
      textEditor.document.uri.scheme === "file" && normalizedFilePath(textEditor.document.uri.fsPath) === target);
    const position = new vscode.Position(location.line - 1, 0);
    const selection = new vscode.Range(position, position);
    const sourceColumn = this.panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: visible?.viewColumn ?? sourceColumn, preserveFocus: !focus, preview: !visible, selection,
    });
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  dispose(): void { this.panel?.dispose(); }
}
