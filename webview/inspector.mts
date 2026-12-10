import type mermaidApi from "mermaid";
import type { DataStory, StoryChange } from "../src/dataStory.js";
import type { InspectorModel } from "../src/inspectionModel.js";
import type { LiveRequestView } from "../src/liveRequests.js";
import type { TraceFailure, ValueTrace } from "../src/traceStore.js";
import "./inspector.css";

declare function acquireVsCodeApi(): { postMessage(message: Record<string, unknown>): void };
const vscode = acquireVsCodeApi();
declare const InlineTraceDiagram: { default: typeof mermaidApi };
const entryScript = document.currentScript as HTMLScriptElement;
let diagramLibrary: Promise<typeof mermaidApi> | undefined;

function loadDiagram(): Promise<typeof mermaidApi> {
  return diagramLibrary ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.nonce = entryScript.nonce;
    script.src = entryScript.dataset.diagram!;
    script.onload = () => resolve(InlineTraceDiagram.default);
    script.onerror = () => {
      diagramLibrary = undefined;
      script.remove();
      reject(new Error("Could not load the diagram."));
    };
    document.head.append(script);
  });
}
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(id);
const viewport = element("viewport");
const diagram = element("diagram");
const feedback = element("feedback");
const details = element("details");
const empty = element("empty");
const tabs = ["hop", "timeline", "sql", "exception", "response"] as const;
type Tab = typeof tabs[number];

let model: InspectorModel | undefined;
let lineStory: DataStory | undefined;
let historyCount = 0;
let view: "story" | "flow" = "story";
let renderedStory: DataStory | null | undefined = null;
let scope = false;
let revision = 0;
let diagramRevision = 0;
let active: Tab = "hop";
let selected: number | undefined;
let zoom = 1;
let renderVersion = 0;
let renderedSource = "";
let pendingSource = "";
let fitNext = true;

function send(type: string, extra = {}) {
  vscode.postMessage({ type, revision, ...extra });
}

function jump(source: string, index: number, side?: string, version = revision): void {
  send("jump", { source, index, side, revision: version });
}

function notice(message = ""): void {
  feedback.textContent = message;
  feedback.hidden = !message;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K, text?: string, className?: string,
): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function sourceButton(label: string, action: () => void): HTMLButtonElement {
  const item = node("button", label, "source");
  item.addEventListener("click", action);
  return item;
}

function section(title: string): HTMLElement {
  const part = node("section", undefined, "drawer-section");
  part.append(node("h3", title));
  details.append(part);
  return part;
}

function pathName(file: string): string {
  return file.replaceAll("\\", "/").split("/").slice(-2).join("/");
}

function values(item: HTMLElement, captured: Record<string, ValueTrace> | undefined): void {
  const entries = Object.entries(captured ?? {});
  item.append(entries.length ? node("pre", entries.map(([name, value]) => `${name} = ${value.preview}`).join("\n"))
    : node("p", "No values recorded.", "caption"));
}

function formatChange(change: StoryChange): string {
  const label = change.kind === "added" ? "+ added" : change.kind === "removed" ? "- removed" : "~ changed";
  const value = change.value === undefined ? "" : JSON.stringify(change.value);
  const before = change.before === undefined ? "" : JSON.stringify(change.before);
  return [label, change.path, [before, value].filter(Boolean).join(" → ")].filter(Boolean).join("  ");
}

function drawStory(): void {
  const story = lineStory ?? model?.story;
  if (story === renderedStory) return;
  renderedStory = story;
  const content = element("story");
  content.replaceChildren();
  if (!story) {
    content.append(node("p", "Capture a request or choose Show Data Shape Here in a Python editor.", "empty"));
    return;
  }
  function part(title: string): HTMLElement {
    const result = node("section", undefined, "story-section");
    result.append(node("h2", title));
    content.append(result);
    return result;
  }
  const entry = part("Entry");
  if (story.entry) {
    entry.append(story.entry.line > 0 ? sourceButton(`${story.entry.label} · ${pathName(story.entry.file)}:${story.entry.line}`,
      () => jump("story-entry", 0)) : node("p", story.entry.label));
  }
  if (story.entry?.sample !== undefined && (!lineStory || story.entry.sample !== null)) {
    entry.append(node("h3", lineStory ? "Sample input JSON" : "Recorded input", "caption"),
      node("pre", JSON.stringify(story.entry.sample, null, 2), "story-json"));
  } else {
    entry.append(node("p", lineStory ? "The code doesn't show a JSON input." : "No input recorded.", "caption"));
  }
  const sequence = part("Step-by-step changes");
  if (story.steps.length) {
    const list = node("ol", undefined, "story-steps");
    for (const [index, step] of story.steps.entries()) {
      const item = node("li", undefined, "story-step");
      item.append(sourceButton(`${step.title} · ${pathName(step.file)}:${step.line}`, () => jump("story-step", index)));
      for (const change of step.changes) {
        const diff = node("code", formatChange(change), "story-diff");
        diff.dataset.kind = change.kind;
        item.append(diff);
      }
      list.append(item);
    }
    sequence.append(list);
  } else {
    sequence.append(node("p", "No changes to show.", "caption"));
  }
  const target = part(lineStory ? "Target line" : story.target.variable ?? "Result");
  if (story.target.line > 0 && (lineStory || story.target.observed !== undefined)) {
    target.append(sourceButton(`${pathName(story.target.file)}:${story.target.line}${lineStory && story.target.variable ? " · " + story.target.variable : ""}`,
      () => jump("story-target", 0)));
  }
  if (lineStory) {
    if (story.target.sample === undefined) target.append(node("p", "No sample for this line.", "caption"));
    else target.append(node("h3", "Sample JSON", "caption"),
      node("pre", JSON.stringify(story.target.sample, null, 2), "story-json"));
  }
  if (story.target.observed !== undefined) {
    target.append(node("h3", "Recorded value", "caption"),
      node("pre", JSON.stringify(story.target.observed, null, 2), "story-json"));
  } else if (!lineStory) {
    target.append(node("p", "No final value was recorded.", "caption"));
  }
  for (const note of story.notes) content.append(node("p", note, "story-note"));
}

function selectView(selectedView: typeof view, focus = false): void {
  view = selectedView;
  for (const name of ["story", "flow"] as const) {
    const selected = name === view;
    const tab = button(name + "-view");
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    element(name).hidden = !selected;
    if (selected && focus) tab.focus();
  }
  element("trace-scope").hidden = view !== "flow";
  button("copy").hidden = view !== "flow";
  updateHeader();
  document.querySelector<HTMLElement>(".layout")!.dataset.view = view;
  if (view === "flow") {
    updateDiagram();
    drawDetails();
  } else drawStory();
}

function updateHeader(): void {
  const showingSample = view === "story" && !!lineStory;
  element("target").textContent = showingSample ? `${pathName(lineStory!.target.file)}:${lineStory!.target.line}` :
    model?.target ?? "No trace yet";
  document.querySelector<HTMLElement>(".metrics")!.hidden = showingSample || !model;
  button("export").hidden = showingSample || !model;
  document.querySelector<HTMLElement>(".history")!.hidden = showingSample && !historyCount;
}

function showException(failure?: TraceFailure, selectedHop = false): void {
  if (!failure) {
    details.append(node("p", model?.error ?? "No error recorded.", "empty"));
    return;
  }
  const part = section(failure.type);
  part.append(node("p", failure.message));
  if (selectedHop) {
    part.append(node("pre", failure.stack.map((frame) => `${frame.file}:${frame.line} ${frame.func ?? ""}`).join("\n")));
  } else {
    for (const [index, frame] of failure.stack.entries()) {
      const label = `${pathName(frame.file)}:${frame.line}${frame.func ? ` · ${frame.func}` : ""}`;
      if (frame.file.startsWith("node:") || frame.file.startsWith("<")) {
        part.append(node("p", label, "caption"));
      } else {
        part.append(sourceButton(label, () => jump("exception", index)));
      }
    }
  }
  values(section("Values at the error"), failure.locals);
}

function drawDetails(): void {
  details.replaceChildren();
  const hop = model?.hops.find((item) => (item.id ?? item.index) === selected);
  button("all-hops").hidden = selected === undefined || (active !== "hop" && active !== "sql");
  button("all-hops").textContent = active === "sql" ? "All queries" : "All calls";
  if (active === "response" && model?.response) {
    const response = section(model.status);
    if (model.response.contentType) {
      response.append(node("p", model.response.contentType, "caption"));
    }
    if (model.response.preview) {
      const body = node("pre", model.response.preview);
      body.tabIndex = 0;
      body.setAttribute("aria-label", "Response body");
      response.append(body);
    } else {
      response.append(node("p", "Empty response body.", "caption"));
    }
  } else if (active === "timeline") {
    const steps = model?.steps ?? [];
    if (!steps.length) details.append(node("p", "No workspace code ran for this request.", "empty"));
    if (model?.stepsTruncated) details.append(node("p", "Only the first part of this request was recorded.", "empty"));
    const rows = document.createDocumentFragment();
    for (const [index, step] of steps.entries()) {
      const entry = node("details", undefined, "timeline-step");
      const summary = node("summary");
      const title = step.kind === "line" ? "Line" : step.kind === "call" ? `Enter ${step.func}` : `Return from ${step.func}`;
      summary.append(node("span", title), node("span", `${pathName(step.file)}:${step.line}`, "caption"));
      const content = node("div", undefined, "timeline-content");
      entry.addEventListener("toggle", () => {
        if (!entry.open || content.childElementCount) return;
        content.append(sourceButton("Open line", () => jump("step", index)));
        if (step.exception) content.append(node("p", step.exception, "trace-error"));
        if (Object.keys(step.values ?? {}).length) values(content, step.values);
        else if (!step.removed?.length) content.append(node("p", step.kind === "line" ? "No values changed." : "No values recorded.", "caption"));
        if (step.removed?.length) content.append(node("p", "Removed: " + step.removed.join(", ")));
      });
      entry.append(summary, content);
      rows.append(entry);
    }
    details.append(rows);
  } else if (active === "exception") {
    showException(model?.failure);
  } else if (active === "sql") {
    const queries = (model?.sql ?? []).map((query, index) => ({ query, index }))
      .filter(({ query }) => !hop || query.hopId === hop.id);
    if (!queries.length) {
      details.append(node("p", hop ? "This call made no recorded queries." : "No queries recorded.", "empty"));
    }
    for (const { query, index } of queries) {
      const item = section(`${query.driver} · ${query.elapsedMs.toFixed(2)} ms`);
      if (query.connectionSetup) {
        item.append(node("p", "Connection setup", "caption"));
      }
      item.append(sourceButton(`${pathName(query.file)}:${query.line}`, () => jump("sql", index)));
      item.append(node("pre", query.statement || "Statement unavailable."));
    }
  } else if (hop) {
    const item = section(hop.funcName);
    item.append(node("p", `${hop.durationMs.toFixed(2)} ms`, "caption"));
    item.append(
      sourceButton(`Called from · ${pathName(hop.callerFile)}:${hop.callerLine}`, () => jump("hop", hop.index, "caller")),
      sourceButton(`Function · ${pathName(hop.calleeFile)}:${hop.calleeLine}`, () => jump("hop", hop.index)),
    );
    values(section("Arguments"), hop.argsSummary);
    values(section("Values at exit"), hop.locals);
    if (hop.returnSummary) section("Return value").append(node("pre", hop.returnSummary.preview));
    const queryCount = model?.sql.filter((query) => query.hopId === hop.id).length ?? 0;
    if (queryCount) section("SQL").append(sourceButton(`${queryCount} ${queryCount === 1 ? "query" : "queries"} in this call`, () => selectTab("sql")));
    if (hop.failure) showException(hop.failure, true);
  } else if (model?.hops.length) {
    for (const item of model.hops) {
      const row = node("button", undefined, "drawer-row");
      row.append(
        node("span", `${item.funcName}\n${pathName(item.calleeFile)}:${item.calleeLine}`, "row-label"),
        node("span", `${item.durationMs.toFixed(2)} ms`, "row-time"),
      );
      row.addEventListener("click", () => selectHop(item.id ?? item.index));
      details.append(row);
    }
  } else {
    details.append(node("p", "No calls between files.", "empty"));
  }
}

function selectTab(tab: Tab, focus = false): void {
  active = tab;
  for (const name of tabs) {
    const item = button(`${name}-tab`);
    item.tabIndex = name === tab ? 0 : -1;
    item.setAttribute("aria-selected", String(name === tab));
  }
  details.setAttribute("aria-labelledby", `${tab}-tab`);
  if (focus) button(`${tab}-tab`).focus();
  if (view === "flow") drawDetails();
}

function selectHop(id: number): void {
  selected = id;
  diagram.querySelectorAll(".messageText").forEach((item, index) => {
    const hop = model?.hops[index];
    item.classList.toggle("selected", !!hop && (hop.id ?? hop.index) === selected);
  });
  selectTab("hop");
}

function bindSvg(displayed: InspectorModel): void {
  function interactive(item: SVGElement, label: string, action: () => void, keyboard = true): void {
    item.addEventListener("click", action);
    if (!keyboard) return;
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.setAttribute("aria-label", label);
    item.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        action();
      }
    });
  }
  for (const [index, actor] of displayed.participants.entries()) {
    const group = diagram.querySelector<SVGElement>(`[data-et="participant"][data-id="${actor.id}"]`);
    if (group) interactive(group, `Open ${actor.label} at line ${actor.line}`, () => jump("participant", index, undefined, diagramRevision));
  }
  const arrows = diagram.querySelectorAll<SVGElement>('[data-et="message"]');
  const labels = diagram.querySelectorAll<SVGElement>(".messageText");
  for (const [index, hop] of displayed.hops.entries()) {
    const arrow = arrows[index];
    if (arrow?.dataset.from !== hop.from || arrow.dataset.to !== hop.to) continue;
    const open = () => {
      selectHop(hop.id ?? hop.index);
      jump("hop", index, undefined, diagramRevision);
    };
    const hit = arrow.cloneNode(false) as SVGElement;
    for (const attribute of ["data-et", "data-id", "marker-end", "marker-start", "style"]) hit.removeAttribute(attribute);
    hit.setAttribute("class", "arrow-area");
    arrow.before(hit);
    interactive(hit, hop.label, open, false);
    interactive(arrow, hop.label, open, false);
    if (labels[index]) interactive(labels[index], `Open ${hop.label}`, open);
  }
}

async function render(source: string, displayed: InspectorModel): Promise<void> {
  const version = ++renderVersion;
  pendingSource = source;
  try {
    const mermaid = await loadDiagram();
    if (version !== renderVersion) return;
    const styles = getComputedStyle(document.body);
    const theme = (name: string) => styles.getPropertyValue(`--vscode-${name}`).trim();
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", theme: "base", maxTextSize: 2_000_000,
      suppressErrorRendering: true,
      fontFamily: theme("editor-font-family"),
      themeVariables: {
        background: theme("editor-background"), primaryColor: theme("editor-background"),
        actorBkg: theme("editor-background"), actorTextColor: theme("editor-foreground"),
        actorBorder: theme("panel-border") === "transparent" ? theme("descriptionForeground") : theme("panel-border"),
        actorLineColor: theme("descriptionForeground"), signalColor: theme("textLink-foreground"),
        signalTextColor: theme("editor-foreground"), lineColor: theme("textLink-foreground"),
      },
      sequence: { useMaxWidth: false, mirrorActors: false, wrap: false, messageMargin: 36,
        actorMargin: 80, width: 154, height: 34, showSequenceNumbers: false },
    });
    const { svg } = await mermaid.render(`inlinetrace-sequence-${version}`, source);
    if (version !== renderVersion) return;
    diagram.innerHTML = svg;
    renderedSource = source;
    diagramRevision = revision;
    diagram.hidden = false;
    empty.hidden = true;
    bindSvg(displayed);
    if (fitNext) {
      fitNext = false;
      fitDiagram(.6);
    }
    if (selected !== undefined) selectHop(selected);
  } catch {
    if (version === renderVersion) {
      diagram.hidden = true;
      empty.hidden = false;
      empty.textContent = "The diagram couldn't load. Use Copy Mermaid to see the calls.";
    }
  } finally {
    if (version === renderVersion) pendingSource = "";
  }
}

function updateZoom(factor: number, reset = false, anchor?: { x: number; y: number }): void {
  const previous = zoom;
  zoom = Math.max(.35, Math.min(2.5, factor));
  diagram.style.zoom = String(zoom);
  const rect = viewport.getBoundingClientRect();
  const x = anchor ? anchor.x - rect.left : rect.width / 2;
  const y = anchor ? anchor.y - rect.top : rect.height / 2;
  viewport.scrollTo(reset ? 0 : (viewport.scrollLeft + x) * zoom / previous - x,
    reset ? 0 : (viewport.scrollTop + y) * zoom / previous - y);
  button("zoom-reset").textContent = `${Math.round(zoom * 100)}%`;
}

function fitDiagram(minimum = .35): void {
  const intrinsicWidth = diagram.getBoundingClientRect().width / zoom;
  if (intrinsicWidth > 0) {
    updateZoom(Math.max(minimum, Math.min(1, viewport.clientWidth / intrinsicWidth)), true);
  }
}

function updateDiagram(): void {
  if (!model?.hops.length) {
    ++renderVersion;
    renderedSource = pendingSource = "";
    diagram.replaceChildren();
    diagram.hidden = true;
    empty.hidden = false;
    empty.textContent = !model ? "Run a file, request, or test to see its calls here."
      : model.outcome === "running" ? "Waiting for cross-file calls…" : "No cross-file calls in this view.";
  } else if (model.mermaid === renderedSource) {
    diagramRevision = revision;
  } else if (model.mermaid !== pendingSource) {
    void render(model.mermaid, model);
  }
}

function snapshot(incoming?: InspectorModel, preferredTab?: Tab | "story", incomingStory?: DataStory): void {
  const newRun = model?.runId !== incoming?.runId;
  if (newRun) {
    ++renderVersion;
    selected = undefined;
    renderedSource = "";
    pendingSource = "";
    fitNext = true;
    updateZoom(1, true);
  }
  model = incoming;
  lineStory = incomingStory;
  button("response-tab").hidden = !model?.response;
  button("timeline-tab").hidden = !model?.steps;
  updateHeader();
  element("status").textContent = model?.status ?? "Not run";
  element("status").dataset.outcome = model?.outcome ?? "";
  element("duration").textContent = model?.durationMs === undefined ? "-" : `${model.durationMs.toFixed(1)} ms`;
  element("database").textContent = model ? `${model.queryCount} ${model.queryCount === 1 ? "query" : "queries"} · ${model.queryDurationMs.toFixed(1)} ms` : "-";
  element("hop-count").textContent = model ? String(model.hops.length) : "";
  element("sql-count").textContent = model ? String(model.sql.length) : "";
  button("copy").disabled = !model?.hops.length;
  button("export").disabled = !model;
  button("workspace").setAttribute("aria-pressed", String(!scope));
  button("packages").setAttribute("aria-pressed", String(scope));
  notice(scope && model && !model.packageCapture ? "Enable inlinetrace.includeLibraries and run again to see package calls." : model?.error);
  if (preferredTab === "response" && model?.response) {
    selectView("flow");
    selectTab("response", true);
  } else if (preferredTab === "story" || newRun) {
    selectView("story");
    selectTab("hop");
  } else if ((active === "response" && !model?.response) || (active === "timeline" && !model?.steps)) {
    selectTab("hop");
  } else if (view === "flow") {
    drawDetails();
  }
  if (view === "story") drawStory();
  else updateDiagram();
}

let visibleHistory = "";

function requestHistory(live?: LiveRequestView): void {
  if (!live) return;
  const { history, state } = live;
  historyCount = history.length;
  document.querySelector<HTMLElement>(".history")!.hidden = view === "story" && !!lineStory && !historyCount;
  const labels = {
    stopped: ["Capture off", "Start capture"],
    starting: ["Starting capture", "Starting"],
    on: ["Recording local requests", "Pause capture"],
    off: ["Capture paused", "Resume capture"],
  };
  element("live-state").textContent = live.error ?? labels[state][0];
  button("live-toggle").textContent = labels[state][1];
  button("live-toggle").disabled = state === "starting";
  button("clear-history").disabled = !history.length;
  element("request-count").textContent = history.length ? String(history.length) : "";
  const key = JSON.stringify([history.map(({ id }) => id), model?.runId, state]);
  if (visibleHistory === key) return;
  visibleHistory = key;
  const list = element("request-list");
  list.replaceChildren();
  if (!history.length) {
    list.append(node("p", state === "on" ? "Send a request from Postman." :
      "Start capture to record requests from your local server.", "empty"));
  }
  for (const row of history) {
    const entry = node("div", undefined, "request-entry");
    const open = node("button", undefined, "request-open");
    open.setAttribute("aria-pressed", String(model?.runId === row.id));
    open.append(node("span", `${row.method} ${row.path}`, "request-target"));
    const info = node("span", undefined, "request-meta");
    const status = node("span", row.status ? String(row.status) : "No response");
    if (row.status >= 400) status.className = "trace-error";
    info.append(status, node("span", `${row.durationMs.toFixed(1)} ms`),
      node("time", new Date(row.receivedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })));
    open.append(info);
    open.onclick = () => send("select-request", { id: row.id });
    const remove = node("button", "×", "request-remove");
    remove.setAttribute("aria-label", `Delete ${row.method} ${row.path}`);
    remove.title = "Delete request";
    remove.onclick = () => send("delete-request", { id: row.id });
    entry.append(open, remove);
    list.append(entry);
  }
}

button("live-toggle").onclick = () => send("toggle-live");
button("clear-history").onclick = () => send("clear-history");
button("workspace").onclick = () => send("scope", { includePackages: false });
button("packages").onclick = () => send("scope", { includePackages: true });
button("copy").onclick = () => send("copy");
for (const name of ["story", "flow"] as const) {
  const tab = button(name + "-view");
  tab.onclick = () => selectView(name);
  tab.onkeydown = (event) => {
    if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      selectView(event.key === "Home" ? "story" : event.key === "End" ? "flow" : name === "story" ? "flow" : "story", true);
    }
  };
}
button("export").onclick = () => send("export");
button("zoom-fit").onclick = () => fitDiagram();
button("zoom-in").onclick = () => updateZoom(zoom * 1.2);
button("zoom-out").onclick = () => updateZoom(zoom / 1.2);
button("zoom-reset").onclick = () => updateZoom(1, true);
button("all-hops").onclick = () => {
  selected = undefined;
  diagram.querySelector(".messageText.selected")?.classList.remove("selected");
  drawDetails();
};
for (const tab of tabs) {
  const item = button(`${tab}-tab`);
  item.onclick = () => selectTab(tab);
  item.onkeydown = (event) => {
    const visible = tabs.filter((name) => !button(`${name}-tab`).hidden);
    const index = visible.indexOf(tab);
    const next = event.key === "ArrowRight" ? (index + 1) % visible.length
      : event.key === "ArrowLeft" ? (index + visible.length - 1) % visible.length
      : event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1 : undefined;
    if (next !== undefined) {
      event.preventDefault();
      selectTab(visible[next], true);
    }
  };
}
viewport.addEventListener("wheel", (event) => {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  updateZoom(zoom * Math.exp(-event.deltaY * .004), false, { x: event.clientX, y: event.clientY });
}, { passive: false });
let drag: { id: number; x: number; y: number; left: number; top: number } | undefined;
viewport.addEventListener("pointerdown", (event) => {
  const interactive = (event.target as Element | null)?.closest('[role="button"], [data-et="message"], .arrow-area');
  if (event.button !== 0 || event.pointerType !== "mouse" || interactive) return;
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
  viewport.setPointerCapture(event.pointerId);
  viewport.classList.add("dragging");
});
viewport.addEventListener("pointermove", (event) => {
  if (drag?.id !== event.pointerId) return;
  viewport.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY);
});
viewport.addEventListener("lostpointercapture", () => {
  drag = undefined;
  viewport.classList.remove("dragging");
});
window.addEventListener("message", (event) => {
  if (event.data?.type === "snapshot") {
    revision = event.data.revision;
    scope = event.data.includePackages;
    snapshot(event.data.model, event.data.preferredTab, event.data.lineStory);
    requestHistory(event.data.live);
  } else if (event.data?.type === "history") {
    requestHistory(event.data.live);
  } else if (event.data?.type === "notice") {
    notice(event.data.message);
  }
});
new MutationObserver(() => {
  renderedSource = "";
  if (view === "flow" && model?.hops.length) void render(model.mermaid, model);
}).observe(document.body, { attributes: true, attributeFilter: ["class"] });
drawDetails();
send("ready");
