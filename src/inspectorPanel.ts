import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import * as vscode from "vscode";
import type { DataStory } from "./dataStory";
import type { SampleMark } from "./decorations";
import { exportTraceLogs } from "./exportLogs";
import { createInspection } from "./inspectionModel";
import { LiveRequests, runLabel, runStatus } from "./liveRequests";
import { buildPlayback, compareSamples, examplePlayback, Playback } from "./playback";
import type { SampleForm, SampleInput } from "./sampleCommand";
import { normalizedFilePath, sourceChanged, SourceLocation, TraceStore, ValueTrace } from "./traceStore";

export interface PanelHistory {
  state: "stopped" | "starting" | "on" | "off";
  paused: boolean;
  runs: { id: string; label: string; status: string; date: number; kind: string }[];
  terminal: boolean;
  error?: string;
}

interface PanelActions {
  openRun(id: string): Promise<boolean>;
  play(form: SampleForm, input: SampleInput, showResult: boolean): Promise<void>;
  highlightSample(mark?: SampleMark): void;
  paused(): boolean;
}

// Use the same small stroke icons at every panel width. Button labels remain
// available to screen readers when a narrow editor only has room for the icon.
const iconPaths = {
  auto: "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM12 17v4m-4 0h8",
  dark: "M20.5 14A9 9 0 0 1 10 3.5a9 9 0 1 0 10.5 10.5Z",
  light: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5",
  guide: "M12 6C9 4 6 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1Zm0 0v14",
  back: "m14.5 5-7 7 7 7",
  next: "m9.5 5 7 7-7 7",
  final: "m5 5 7 7-7 7M18 5v14",
  steps: "M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  copy: "M10 9h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1Zm5-4V4a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h1",
  edit: "M14 6l4 4M4 20l4.5-1L21 6.5 17.5 3 5 15.5 4 20Z",
};

function icon(name: keyof typeof iconPaths): string {
  return `<svg class="icon icon-${name}" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${iconPaths[name]}"/></svg>`;
}

export function inspectorHtml(script: string, styles: string, source: string, nonce: string, mark: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${source}; img-src ${source}; connect-src 'none'; form-action 'none'; base-uri 'none';">
  <link rel="stylesheet" href="${styles}">
  <title>InlineTrace</title>
</head>
<body>
  <header class="topbar">
    <div class="brand"><img class="brand-mark" alt="" src="${mark}" width="20" height="20"><span>InlineTrace</span></div>
    <div class="top-actions">
      <details class="menu" id="runs-menu">
        <summary><span>Runs</span> <span id="runs-count" class="count-pill" hidden></span></summary>
        <div class="menu-body" id="runs">
          <div class="new-sample">
            <button type="button" class="quiet" id="new-route">Find Flask route</button>
            <button type="button" class="quiet" id="new-function">Try a function</button>
          </div>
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
        ${icon("auto")}${icon("dark")}${icon("light")}
        <span id="theme-label">Auto</span>
      </button>
      <button type="button" class="quiet" id="guide" aria-label="Guide" title="Open the guide">${icon("guide")}<span>Guide</span></button>
    </div>
  </header>
  <div>
    <div id="paused" class="notice" hidden>
      <span role="status">InlineTrace is off.</span>
      <button type="button" id="resume-tracing" class="secondary">Turn on</button>
    </div>
    <p id="notice" class="notice" role="status" hidden></p>
  </div>
  <main>
    <section id="home" class="content home" aria-labelledby="home-title">
      <h1 id="home-title">Trace your JSON</h1>
      <p class="home-intro">Follow sample data through a Flask route or Python function. Your app and database stay off.</p>
      <div class="actions home-actions">
        <button type="button" class="primary" id="find-route">Find Flask route</button>
        <button type="button" class="secondary" id="try-function">Try a function</button>
      </div>
      <section class="quick-example" aria-labelledby="example-title">
        <div class="heading"><h2 id="example-title">Follow a checkout</h2><span class="muted">8 files</span></div>
        <dl>
          <div><dt>Route</dt><dd><code>POST /quotes</code></dd></div>
          <div><dt>Item</dt><dd><code>{<span class="json-key">"sku"</span>: <span class="json-string">"canvas"</span>, <span class="json-key">"qty"</span>: <span class="json-literal">2</span>}</code></dd></div>
          <div><dt>Price</dt><dd><code>2 × 1,250 cents</code></dd></div>
          <div><dt>Line total</dt><dd><code>{<span class="json-key">"line_cents"</span>: <span class="json-literal">2500</span>}</code></dd></div>
        </dl>
        <button type="button" class="secondary" id="try-demo">Try the demo ${icon("next")}</button>
      </section>
    </section>
    <section id="input" class="content input-view" aria-labelledby="input-title" hidden>
      <div class="heading">
        <div class="target">
          <button type="button" class="quiet" id="cancel-edit" title="Return to this run without applying edits" hidden>${icon("back")} Cancel edits</button>
          <p class="muted" id="input-kind">Try with JSON</p>
          <h1 id="input-title">Try with JSON</h1>
          <button type="button" class="source" id="input-source"></button>
        </div>
        <button type="button" class="quiet" id="choose-function">Change function</button>
      </div>
      <form id="input-form" novalidate>
        <div id="route-fields" hidden>
          <div class="url-row">
            <select id="route-method" aria-label="HTTP method"></select>
            <input id="route-url" type="text" aria-label="Request URL" aria-describedby="route-hint"
              placeholder="/orders/42?discount=10" spellcheck="false" autocomplete="off" maxlength="8192">
          </div>
          <p id="route-hint" class="muted field-hint">Include any query parameters. No request is sent.</p>
        </div>
        <div class="argument-row" id="argument-row">
          <label for="argument">Pass into</label>
          <select id="argument"></select>
        </div>
        <p class="muted field-hint" id="input-hint" hidden></p>
        <div class="code-panel">
          <div class="code-toolbar">
            <label for="input-json">Input JSON</label>
            <div class="format-actions">
              <button type="button" class="quiet" id="format-input" title="Indent the JSON without changing its values">Format</button>
              <button type="button" class="quiet" id="use-example">Use example</button>
            </div>
          </div>
          <textarea id="input-json" rows="9" maxlength="64000" spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="input-hint" aria-errormessage="form-error"></textarea>
        </div>
        <p id="form-error" class="error" role="alert" hidden></p>
        <div class="actions play-row">
          <button type="submit" id="play" class="primary">Play sample</button>
          <button type="submit" id="play-final" class="secondary">Run to result</button>
          <span class="shortcut-hint" id="play-shortcut" aria-hidden="true"></span>
        </div>
        <details class="extras" id="extras">
          <summary>Extra inputs <span id="extra-count" class="muted"></span></summary>
          <div class="extra-fields">
            <label for="route-headers" id="headers-label" hidden>Headers</label>
            <textarea id="route-headers" rows="2" maxlength="64000" spellcheck="false" autocomplete="off"
              placeholder='{"X-Region": "IN"}' hidden></textarea>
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
        <h1 id="run-title"></h1>
        <div class="run-meta"><span id="run-kind"></span><span id="run-status"></span><span id="file-count"></span></div>
        <div class="actions">
          <button type="button" id="edit-input" class="secondary" hidden>${icon("edit")} Edit JSON</button>
          <details class="menu" id="more-menu">
            <summary aria-label="More" title="More actions"><span>More</span></summary>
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
          <button type="button" id="back" aria-label="Back" aria-keyshortcuts="ArrowLeft" title="Previous step (←)">${icon("back")}<span>Back</span></button>
          <button type="button" id="next" class="primary" aria-label="Next step" aria-keyshortcuts="ArrowRight" title="Next step (→)">Next step${icon("next")}</button>
          <button type="button" id="final" aria-label="Final" aria-keyshortcuts="End" title="Go to the final value (End)"><span>Final</span>${icon("final")}</button>
        </div>
        <button type="button" class="path-toggle" id="step-toggle" aria-controls="step-list" aria-expanded="false">
          ${icon("steps")}<span>Steps</span><span id="position" class="muted"></span>
        </button>
        <progress id="progress" aria-hidden="true" hidden></progress>
      </nav>
      <div class="step-layout">
        <aside class="path" id="step-list" aria-label="Steps" hidden>
          <div class="path-content">
            <div class="path-heading" id="path-heading">
              <label for="step-filter">Show</label>
              <select id="step-filter" aria-label="Steps to show">
                <option value="changes">Changes</option>
                <option value="calls">Calls only</option>
                <option value="all">All lines</option>
              </select>
              <div id="step-query" hidden>
                ${icon("search")}
                <input id="step-search" type="search" aria-label="Find a step" placeholder="Find a step" title="Find a file, function, variable or line number" autocomplete="off" spellcheck="false">
              </div>
            </div>
            <div class="path-scroll" id="path-scroll">
              <p id="no-matches" class="muted" role="status" hidden>No matching steps.</p>
              <button type="button" class="quiet" id="show-earlier-steps" hidden>Show earlier steps</button>
              <ol id="steps" aria-label="Run steps. Use the arrow keys to browse."></ol>
              <button type="button" class="quiet" id="show-more-steps" hidden>Show later steps</button>
            </div>
          </div>
        </aside>
        <section class="step" id="step" aria-labelledby="step-title">
          <div class="step-content">
            <p class="muted" id="step-function" hidden></p>
            <div class="step-heading">
              <h2 id="step-title" tabindex="-1" aria-live="polite"></h2>
              <button type="button" class="source" id="step-source" hidden></button>
            </div>
            <p class="muted" id="step-message" hidden></p>
            <div class="step-problem" id="step-problem" hidden>
              <p id="step-error" role="status"></p>
              <button type="button" class="primary" id="supply-return" hidden>Give sample return</button>
            </div>
            <details id="comparison" hidden>
              <summary id="comparison-title">Changes since the last run</summary>
              <button type="button" class="source" id="changed-branch" hidden></button>
              <div id="result-changes"></div>
            </details>
            <div id="changes" hidden></div>
            <section id="values" class="code-panel" aria-labelledby="value-label" hidden>
              <div class="code-toolbar">
                <h3 id="value-label">Values</h3>
                <select id="value-select" aria-label="Value to show"></select>
                <button type="button" class="quiet" id="copy-value" aria-label="Copy JSON" aria-live="polite">${icon("copy")}<span id="copy-label">Copy JSON</span></button>
              </div>
              <pre id="value" tabindex="0" aria-label="JSON at this step"></pre>
            </section>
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
  // Raw inputs are editable only while this panel is open. History receives the masked trace.
  private readonly drafts = new Map<string, { form: SampleForm; input: SampleInput }>();
  private compareWith?: Playback;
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

  showSampleRun(id: string, input: SampleInput, final: boolean): void {
    this.compareWith = this.current?.id === this.formRun ? this.current : undefined;
    if (this.form) this.drafts.set(id, { form: this.form, input });
    this.formRun = id;
    this.showTrace(final ? "final" : "first");
  }

  sampleError(message: string, id: string): void {
    if (this.form?.id !== id) return;
    void this.panel?.webview.postMessage({ type: "sample-error", message });
  }

  async openSourceBeside(document: vscode.TextDocument, line: number): Promise<void> {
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
      this.drafts.clear();
      this.form = this.formRun = this.compareWith = undefined;
      this.inputOpen = false;
    });
    const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
    webview.html = inspectorHtml(resource("inspector.js"), resource("inspector.css"),
      webview.cspSource, randomBytes(16).toString("hex"), resource("activity.svg"));
  }

  refresh(force = false): void {
    if (!this.ready || !this.panel) return;
    const { history, state, error, mode } = this.live.view;
    const saved: PanelHistory = { state, error, paused: this.actions.paused(), terminal: mode === "terminal", runs: history.map(row => ({
      id: row.id, label: runLabel(row), status: runStatus(row), date: row.receivedAt, kind: row.kind ?? "request",
    })) };
    const data = this.store.inspection();
    if (this.drafts.size) {
      const savedIds = new Set(history.map(row => row.id));
      for (const id of this.drafts.keys()) {
        if (id !== data?.run.id && !savedIds.has(id)) this.drafts.delete(id);
      }
    }
    const sameTrace = data === this.lastData && this.lastScope === this.includePackages;
    if (!force && sameTrace) {
      void this.panel.webview.postMessage({ type: "history", saved });
      return;
    }
    if (!sameTrace) {
      this.current = data && buildPlayback(data.run, data.trace, this.includePackages);
      if (this.current && this.compareWith && data?.run.id === this.formRun) {
        this.current.previous = compareSamples(this.compareWith, this.current);
      }
      this.compareWith = undefined;
      this.lastData = data;
      this.lastScope = this.includePackages;
    }
    const replay = this.inputOpen ? undefined : this.exampleView ?? this.current;
    const draft = !this.exampleView && data && this.drafts.get(data.run.id);
    void this.panel.webview.postMessage({
      type: "snapshot", saved, replay, revision: ++this.revision, includePackages: this.includePackages,
      form: this.inputOpen ? this.form : draft ? draft.form : undefined,
      draft: this.inputOpen && this.formRun === data?.run.id && draft ? { run: this.formRun, input: draft.input } : undefined,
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
      case "find-route":
        await vscode.commands.executeCommand("inlinetrace.findRoute");
        return;
      case "demo":
        await vscode.commands.executeCommand("inlinetrace.tryDemo");
        return;
      case "guide":
        await vscode.commands.executeCommand("inlinetrace.openGuide");
        return;
      case "resume-tracing":
        if (this.actions.paused()) await vscode.commands.executeCommand("inlinetrace.toggle");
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
      case "edit-input": {
        const id = this.store.run?.id;
        const draft = id && this.drafts.get(id);
        if (draft) {
          this.formRun = id;
          this.form = draft.form;
          this.inputOpen = true;
          this.actions.highlightSample();
          this.refresh(true);
        }
        return;
      }
      case "play-sample": {
        const form = this.form;
        const input = typeof message.input === "string" ? message.input : "";
        const returns = typeof message.returns === "string" ? message.returns : "{}";
        const argument = typeof message.argument === "string" ? message.argument : undefined;
        if (!form || form.id !== message.id || !this.inputOpen) return;
        if ((!form.route && !input.trim()) || input.length > 64_000 || returns.length > 64_000 ||
            (argument && !form.parameters.some(item => item.name === argument && !item.variadic))) {
          this.sampleError("Check the JSON and the selected argument.", form.id);
          return;
        }
        let route: SampleInput["route"];
        if (form.route) {
          const { method, url, headers } = message;
          if (typeof method !== "string" || !form.route.methods.includes(method) ||
              typeof url !== "string" || !url.trim() || url.length > 8192 ||
              typeof headers !== "string" || headers.length > 64_000 || argument) {
            this.sampleError("Check the method, URL and headers.", form.id);
            return;
          }
          route = { method, url, headers };
        }
        const setValues = typeof message.setJson === "string" && message.setJson.trim()
          ? { line: Number(message.setLine) || 0, json: message.setJson } : undefined;
        if (setValues && (!Number.isSafeInteger(setValues.line) || setValues.json.length > 64_000)) {
          this.sampleError("Enter a valid line number and JSON for the variables to set.", form.id);
          return;
        }
        await this.actions.play(form, { input, returns: returns.trim() || "{}", argument, setValues, route },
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
    if (message.type === "cancel-edit" && this.inputOpen && data && data.run.id === this.formRun) {
      this.inputOpen = false;
      this.refresh(true);
    } else if (message.type === "scope" && data && typeof message.value === "boolean") {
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
