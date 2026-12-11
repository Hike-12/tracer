import type { StoryChange } from "../src/dataStory.js";
import type { PanelHistory } from "../src/inspectorPanel.js";
import type { Playback, PlaybackStep } from "../src/playback.js";
import type { SampleForm } from "../src/sampleCommand.js";
import type { JsonValue, SourceLocation, ValueTrace } from "../src/traceStore.js";
import { decoded } from "../src/traceValues.js";
import "./inspector.css";

declare function acquireVsCodeApi(): { postMessage(message: Record<string, unknown>): void };
const vscode = acquireVsCodeApi();
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(id);
const edit = (id: string) => element<HTMLTextAreaElement>(id);
const details = (id: string) => element<HTMLDetailsElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const check = (id: string) => element<HTMLInputElement>(id);
const inputStep = -1;
const outputStep = -2;
const allValues = "@all";
const returnValue = "@return";
const pageSize = 40;

let revision = 0;
let replay: Playback | undefined;
let form: SampleForm | undefined;
let live: PanelHistory | undefined;
let current: number | undefined;
let showingInput = false;
let busy = false;
let watch = "";
let valueText = "";
let sequence: number[] = [];
let pathLimit = pageSize;
let lastPath = new Map<number, HTMLButtonElement>();
let historyKey = "";
let preparedFormId: string | undefined;

function send(type: string, data: Record<string, unknown> = {}): void {
  vscode.postMessage({ type, revision, ...data });
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function visibleText(id: string, text?: string): void {
  const item = element(id);
  item.textContent = text ?? "";
  item.hidden = !text;
}

function pathName(file: string, roots: string[] = replay?.roots ?? []): string {
  const absolute = file.replaceAll("\\", "/");
  for (const root of roots) {
    const prefix = root.replaceAll("\\", "/").replace(/\/$/, "") + "/";
    if (absolute.toLowerCase().startsWith(prefix.toLowerCase())) return absolute.slice(prefix.length);
  }
  return absolute.split("/").slice(-2).join("/");
}

function locationText(location: SourceLocation): string {
  return pathName(location.file) + ":" + location.line;
}

function openSource(place: string, index?: number, focus = true): void {
  send("jump", { place, index, focus });
}

function source(id: string, location: SourceLocation | undefined, place: string, index?: number): void {
  const item = button(id);
  item.hidden = !location?.line;
  item.textContent = location ? locationText(location) : "";
  item.title = location ? "Open " + location.file + ":" + location.line : "";
  item.onclick = () => openSource(place, index);
}

function formBusy(value: boolean): void {
  busy = value;
  button("play").disabled = busy;
  button("play").textContent = busy ? "Reading code…" : "Play sample";
  element("input-form").setAttribute("aria-busy", String(busy));
}

function inputHint(): void {
  if (!form) return;
  const argument = select("argument").value;
  const required = form.parameters.filter(param => param.required).map(param => param.name);
  element("input-hint").textContent = argument ? "Paste the JSON value for " + argument + "."
    : required.length ? "Use one JSON field for each argument. Required: " + required.join(", ") + "."
    : "Use {} for no arguments.";
}

function fillExample(): void {
  if (!form) return;
  const arg = select("argument").value;
  const demo = form.demo;
  const value = demo && arg === form.parameters[0]?.name ? demo.input : arg ? form.example[arg] : form.example;
  edit("input-json").value = JSON.stringify(value ?? null, null, 2);
  if (demo) edit("sample-returns").value = JSON.stringify(demo.returns, null, 2);
  updateExtraCount();
  const editor = edit("input-json");
  editor.focus();
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
}

function updateExtraCount(): void {
  const hasExtra = !!(edit("sample-returns").value.trim() || edit("set-values").value.trim());
  element("extra-count").textContent = hasExtra ? "· set" : "";
}

function prepareForm(next: SampleForm): void {
  element("input-title").textContent = next.name;
  source("input-source", next, "form");
  const available = next.parameters.filter(param => !param.variadic);
  select("argument").replaceChildren(
    new Option("Named arguments", ""),
    ...available.map(param => new Option(param.name, param.name)),
  );
  const solo = next.parameters.length === 1 && available.length === 1;
  select("argument").value = solo ? available[0].name : "";
  element("argument-row").hidden = !available.length;
  edit("input-json").value = "";
  if (!next.parameters.length) edit("input-json").value = "{}";
  edit("sample-returns").value = "";
  edit("set-values").value = "";
  check("set-line").value = next.watchLine ? String(next.watchLine) : "";
  check("set-line").min = String(next.line + 1);
  check("set-line").max = String(next.endLine);
  details("extras").open = false;
  edit("set-values").placeholder = next.watchLine && next.watch
    ? JSON.stringify({ [next.watch]: null }) : '{"discount": 10}';
  visibleText("form-error");
  visibleText("returns-hint", "Use a call's name and the JSON it should return.");
  formBusy(false);
  inputHint();
  if (next.demo) fillExample();
  else updateExtraCount();
}

function checkJson(text: string, label: string, object = false): string | undefined {
  try {
    const data: unknown = JSON.parse(text);
    if (object && (data === null || typeof data !== "object" || Array.isArray(data))) return label + " needs a JSON object.";
  } catch {
    return "Check the JSON under " + label + ".";
  }
  return undefined;
}

function submit(event: SubmitEvent): void {
  event.preventDefault();
  if (!form || busy) return;
  const input = edit("input-json").value.trim();
  const argument = select("argument").value || undefined;
  const returns = edit("sample-returns").value.trim() || "{}";
  const setJson = edit("set-values").value.trim();
  const setLine = check("set-line").valueAsNumber;
  const inputError = checkJson(input, "Input JSON", !argument);
  const returnsError = checkJson(returns, "Sample returns", true);
  const setError = setJson ? checkJson(setJson, "Set variables", true) ||
    (!Number.isSafeInteger(setLine) ? "Enter the line number for the variables to set." : undefined) : undefined;
  const error = inputError || returnsError || setError;
  visibleText("form-error", error);
  if (error) {
    if (inputError) edit("input-json").focus();
    else {
      details("extras").open = true;
      if (returnsError) edit("sample-returns").focus();
      else if (!Number.isSafeInteger(setLine)) check("set-line").focus();
      else edit("set-values").focus();
    }
    return;
  }
  formBusy(true);
  send("play-sample", { id: form.id, input, argument, returns, setJson, setLine });
}

function resultTitle(): string {
  if (replay?.issue || replay?.failure) return "Stopped here";
  if (replay?.kind === "request") return "Response";
  return "Result";
}

function stepLocation(index: number): SourceLocation | undefined {
  if (index === inputStep) return replay?.source;
  if (index === outputStep) return replay?.issue ?? replay?.failure ?? replay?.end;
  return replay?.steps[index];
}

function stepTitle(index: number): string {
  if (index === inputStep) return replay?.kind === "example" ? "Example input" : "Input";
  if (index === outputStep) return resultTitle();
  return replay?.steps[index].title ?? "";
}

function drawPath(): void {
  const list = element("steps");
  lastPath = new Map();
  const content = document.createDocumentFragment();
  const at = current === undefined ? -1 : sequence.indexOf(current);
  const shown = new Set(sequence.slice(0, pathLimit).map((_, index) => index));
  if (at >= pathLimit) {
    for (let index = Math.max(pathLimit, at - 4); index <= Math.min(sequence.length - 1, at + 4); index++) shown.add(index);
  }
  if (sequence.at(-1) === outputStep) shown.add(sequence.length - 1);
  let last = -1;
  for (const index of shown) {
    if (index > last + 1) content.append(node("li", "…", "path-gap"));
    last = index;
    const step = sequence[index];
    const row = node("li");
    const action = node("button", undefined, "step-link");
    action.type = "button";
    const location = stepLocation(step);
    action.title = stepTitle(step) + (location?.line ? " · " + locationText(location) : "");
    const marker = node("span", step === inputStep ? "↓" : step === outputStep ? "•" : String(index + (sequence[0] === inputStep ? 0 : 1)), "step-number");
    marker.setAttribute("aria-hidden", "true");
    const label = node("span", undefined, "step-link-label");
    label.append(node("span", stepTitle(step), "step-link-title"));
    if (location?.line) label.append(node("small", location.file.split(/[\\/]/).at(-1) + ":" + location.line));
    action.append(marker, label);
    action.onclick = () => choose(step, true);
    if (step === current) action.setAttribute("aria-current", "step");
    row.append(action);
    content.append(row);
    lastPath.set(step, action);
  }
  list.replaceChildren(content);
  button("show-more-steps").hidden = shown.size >= sequence.length;
}

function computeSequence(position?: "first" | "final"): void {
  if (!replay) return;
  sequence = replay.steps.flatMap((step, index) => check("all-lines").checked || step.kind !== "line" ||
    step.exception || Object.keys(step.values ?? {}).length || step.removed?.length || step.changes?.length ||
    (step.note && Object.hasOwn(step, "output")) ? [index] : []);
  if (replay.input !== undefined) sequence.unshift(inputStep);
  if (replay.state !== "running") sequence.push(outputStep);
  if (position === "final") current = sequence.at(-1);
  else if (position === "first" || current === undefined) current = sequence[0];
  else if (!sequence.includes(current)) current = sequence.find(item => item > current!) ?? sequence.at(-1);
  drawPath();
  drawStep();
}

function choose(step: number | undefined, follow = false): void {
  if (!replay || step === undefined || step === current || !sequence.includes(step)) return;
  const old = current;
  current = step;
  if (old !== undefined) lastPath.get(old)?.removeAttribute("aria-current");
  if (!lastPath.has(step)) drawPath();
  const active = lastPath.get(step);
  active?.setAttribute("aria-current", "step");
  drawStep();
  if (follow) {
    if (active && matchMedia("(min-width: 460px)").matches) {
      active.scrollIntoView({ block: "nearest" });
      document.querySelector<HTMLElement>(".step")!.scrollTop = 0;
    } else element("step-title").scrollIntoView({ block: "nearest" });
  }
  if (follow && stepLocation(step)?.line) openSource(step === inputStep ? "input" : step === outputStep ? "output" : "step",
    step >= 0 ? step : undefined, false);
}

let lastValues: { frame: number; next: number; raw: Record<string, ValueTrace> } | undefined;

function recordedValues(index: number): { before: Record<string, JsonValue>; values: Record<string, JsonValue> } {
  const steps = replay!.steps;
  const frame = steps[index].callId;
  if (!lastValues || lastValues.frame !== frame || lastValues.next > index) {
    lastValues = { frame, next: 0, raw: Object.create(null) };
  }
  const raw = lastValues.raw;
  for (let previous = lastValues.next; previous < index; previous++) {
    const step = steps[previous];
    if (step.callId !== frame) continue;
    Object.assign(raw, step.values);
    for (const name of step.removed ?? []) delete raw[name];
  }
  const before = decoded(raw);
  Object.assign(raw, steps[index].values);
  for (const name of steps[index].removed ?? []) delete raw[name];
  lastValues.next = index + 1;
  return { before, values: decoded(raw) };
}

function findChanges(before: Record<string, JsonValue>, after: Record<string, JsonValue>, focused?: string): StoryChange[] {
  const changes: StoryChange[] = [];
  function compare(old: JsonValue | undefined, value: JsonValue | undefined, key: string): void {
    if (changes.length >= 12 || old === value) return;
    if (old === undefined) changes.push({ kind: "added", path: key, value });
    else if (value === undefined) changes.push({ kind: "removed", path: key, before: old });
    else if (old && value && typeof old === "object" && typeof value === "object" && Array.isArray(old) === Array.isArray(value)) {
      const left = old as Record<string, JsonValue>;
      const right = value as Record<string, JsonValue>;
      for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
        compare(Object.hasOwn(left, name) ? left[name] : undefined, Object.hasOwn(right, name) ? right[name] : undefined,
          Array.isArray(old) ? key + "[" + name + "]" : key + "." + name);
      }
    } else changes.push({ kind: "changed", path: key, before: old, value });
  }
  for (const key of focused ? [focused] : new Set([...Object.keys(before), ...Object.keys(after)])) {
    compare(Object.hasOwn(before, key) ? before[key] : undefined, Object.hasOwn(after, key) ? after[key] : undefined, key);
  }
  return changes;
}

function drawChanges(changes: StoryChange[], showCollections = false): void {
  const preview = (value: JsonValue) => {
    const raw = JSON.stringify(value);
    return raw.length > 90 ? raw.slice(0, 89) + "…" : raw;
  };
  const area = element("changes");
  area.hidden = !changes.length;
  if (!changes.length) return;
  const list = node("ul");
  for (const change of changes.slice(0, 12)) {
    const row = node("li");
    const label = change.kind === "added" ? "Added" : change.kind === "removed" ? "Removed" : "Changed";
    row.append(node("span", label, change.kind), node("code", change.path));
    const values = [change.before, change.value].filter((value): value is JsonValue => value !== undefined &&
      (showCollections || value === null || typeof value !== "object")).map(preview);
    if (values.length) row.append(node("code", values.join(" → "), "diff-value"));
    list.append(row);
  }
  area.replaceChildren(node("h3", "What changed"), list);
}

function json(pre: HTMLElement, value: JsonValue): string {
  const text = JSON.stringify(value, null, 2);
  const tokens = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const content = document.createDocumentFragment();
  let position = 0;
  // Large values stay plain so copying and scrolling are still immediate.
  if (text.length <= 10_000) {
    for (const match of text.matchAll(tokens)) {
      content.append(text.slice(position, match.index), node("span", match[0], match[2] ? "json-key" :
        match[1] ? "json-string" : "json-literal"));
      position = match.index + match[0].length;
    }
  }
  content.append(text.slice(position));
  pre.replaceChildren(content);
  return text;
}

function drawValue(value?: JsonValue, text?: string): void {
  element("values").hidden = value === undefined && text === undefined;
  button("copy-value").textContent = text === undefined ? "Copy JSON" : "Copy";
  if (text !== undefined) {
    element("value").textContent = text || "(empty)";
    valueText = text;
  } else valueText = value === undefined ? "" : json(element("value"), value);
}

function drawJsonFields(value: JsonValue | undefined): void {
  drawValue(value);
  if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) return;
  const picker = select("value-select");
  picker.replaceChildren(new Option("All JSON", allValues), ...Object.keys(value).map(name => new Option(name, "." + name)));
  picker.value = allValues;
  picker.hidden = false;
  picker.onchange = () => drawValue(picker.value === allValues ? value : value[picker.value.slice(1)]);
}

function drawLine(step: PlaybackStep, index: number): void {
  if (step.changes) {
    drawChanges(step.changes, true);
    if (!step.changes.length) visibleText("step-message", "No field changes at this step.");
    return;
  }
  const { before, values } = recordedValues(index);
  const names = Object.keys(values);
  const changed = Object.keys(step.values ?? {});
  const picker = select("value-select");
  const output = step.output ?? (Object.hasOwn(step, "output") ? null : undefined);
  const returned = step.kind === "return" && output === undefined ? values.return : output;
  const choice = watch && Object.hasOwn(values, watch) ? watch
    : returned !== undefined ? returnValue : changed.length === 1 && Object.hasOwn(values, changed[0]) ? changed[0] : allValues;
  picker.replaceChildren(new Option("All values", allValues),
    ...(returned !== undefined ? [new Option(step.kind === "return" ? "Return value" : "Sample return", returnValue)] : []),
    ...names.filter(name => step.kind !== "return" || name !== "return").map(name => new Option(name, name)));
  picker.hidden = picker.options.length < 2;
  picker.value = choice;
  function show(choice: string): void {
    element("value-label").textContent = choice === returnValue ? "Value returned" : "Values here";
    const selected = choice === allValues ? names.length ? values : undefined : choice === returnValue ? returned : values[choice];
    drawValue(selected);
    const focused = choice.startsWith("@") ? undefined : choice;
    drawChanges(findChanges(before, values, focused));
  }
  picker.onchange = () => {
    watch = picker.value.startsWith("@") ? "" : picker.value;
    show(picker.value);
  };
  show(choice);
  if (watch && !Object.hasOwn(values, watch) && step.kind === "line") {
    visibleText("step-message", watch + " has no value in this function at this step.");
  } else if (!step.note && !step.exception && !changed.length && !step.removed?.length && step.kind === "line") {
    visibleText("step-message", "No values changed on this line.");
  }
  visibleText("step-error", step.exception);
}

function allowNav(id: string, allowed: boolean): void {
  button(id).setAttribute("aria-disabled", String(!allowed));
}

function drawStep(): void {
  const index = current;
  const at = index === undefined ? -1 : sequence.indexOf(index);
  allowNav("back", at > 0);
  allowNav("next", at >= 0 && at < sequence.length - 1);
  allowNav("final", sequence.includes(outputStep) && index !== outputStep);
  element("position").textContent = at >= 0 ? (at + 1) + " / " + sequence.length : "";
  select("value-select").hidden = true;
  details("recorded-value").hidden = true;
  button("supply-return").hidden = true;
  element("value-label").textContent = "Values here";
  visibleText("step-message");
  visibleText("step-error");
  drawChanges([]);
  drawValue();
  if (index === undefined || !replay) {
    element("step-title").textContent = "Waiting for values";
    source("step-source", undefined, "step");
    return;
  }
  element("step-title").textContent = stepTitle(index);
  source("step-source", stepLocation(index), index === inputStep ? "input" : index === outputStep ? "output" : "step", index);
  if (index === inputStep) {
    element("value-label").textContent = replay.inputName ? "Passed into " + replay.inputName : "Input JSON";
    drawJsonFields(replay.input);
    return;
  }
  if (index === outputStep) {
    element("value-label").textContent = replay.kind === "example" ? "Sample JSON" : "Output";
    const issue = replay.issue?.message ?? (replay.failure && replay.failure.type + ": " + replay.failure.message);
    visibleText("step-error", issue);
    button("supply-return").hidden = !replay.issue?.call || !form;
    if (replay.outputText !== undefined) drawValue(undefined, replay.outputText);
    else drawJsonFields(replay.output);
    if (replay.observed !== undefined) {
      details("recorded-value").hidden = false;
      json(element("observed"), replay.observed);
    }
    if (replay.output === undefined && replay.outputText === undefined && !issue) {
      visibleText("step-message", replay.kind === "example" ? "No example for this line." :
        replay.kind === "request" ? "There was no response body." : "This run has no recorded return value.");
    }
    return;
  }
  drawLine(replay.steps[index], index);
}

function drawTechnical(): void {
  const area = element("technical-content");
  area.replaceChildren();
  details("technical").hidden = !replay?.queries && !replay?.failure;
  if (!replay) return;
  if (replay.failure) {
    area.append(node("h3", replay.failure.type), node("p", replay.failure.message));
    for (const [index, frame] of replay.failure.stack.entries()) {
      if (frame.file.startsWith("<") || frame.file.startsWith("node:")) continue;
      const jump = node("button", locationText(frame), "source");
      jump.onclick = () => openSource("failure", index);
      area.append(jump);
    }
  }
  if (replay.queries) {
    area.append(node("h3", replay.queries + (replay.queries === 1 ? " query" : " queries")));
    for (const [index, query] of (replay.sql ?? []).entries()) {
      const jump = node("button", locationText(query), "source");
      jump.onclick = () => openSource("sql", index);
      area.append(jump, node("pre", query.statement ?? "No statement recorded."));
    }
  }
}

function drawRun(includePackages: boolean, position?: "first" | "final"): void {
  if (!replay) return;
  const kinds = { sample: "JSON sample", request: "Request", test: "Test", file: "File run", example: "Code example" };
  element("run-kind").textContent = kinds[replay.kind];
  const status = replay.status ? "HTTP " + replay.status : replay.state === "running" ? "Running" :
    replay.state === "timeout" ? "Timed out" : replay.state === "error" ? "Stopped" : "";
  visibleText("run-status", status);
  element("run-status").className = replay.state === "error" ? "error" : "muted";
  element("run-title").textContent = replay.title;
  button("edit-input").hidden = !form;
  details("more-menu").hidden = replay.kind === "example";
  button("copy-diagram").hidden = !replay.steps.length;
  element("scope-label").hidden = !replay.packageCapture;
  check("scope").checked = includePackages;
  element("all-lines-label").hidden = !replay.steps.length || replay.kind === "example" || !!replay.byFile;
  element("run-notes").replaceChildren(...replay.notes.map(note => node("li", note)));
  drawTechnical();
  computeSequence(position);
}

function history(saved?: PanelHistory): void {
  if (!saved) return;
  live = saved;
  const name = { stopped: "Record requests", starting: "Starting…", on: "Recording requests", off: "Recording paused" };
  const action = { stopped: "Start recording", starting: "Starting…", on: "Pause recording", off: "Resume recording" };
  const help = { stopped: "Use your usual local server command, then send a request.",
    starting: "Waiting for the server command.", on: "Send a request and open it under Runs.", off: "The server can keep running." };
  element("record-label").textContent = name[saved.state];
  element("server-status").textContent = saved.error ?? help[saved.state];
  button("record").textContent = action[saved.state];
  button("record").disabled = saved.state === "starting";
  button("terminal").hidden = !saved.terminal && saved.state !== "stopped";
  button("terminal").textContent = saved.terminal ? "Show tracing terminal" : "Open tracing terminal";
  button("server-command").hidden = saved.state !== "stopped";
  element("runs-empty").hidden = !!saved.runs.length;
  button("clear-runs").hidden = !saved.runs.length;
  const key = JSON.stringify([replay?.id, saved.runs.map(run => run.id)]);
  if (historyKey === key) return;
  historyKey = key;
  const list = element("run-list");
  list.replaceChildren(...saved.runs.map(run => {
    const row = node("li", undefined, "run-row");
    const open = node("button", undefined, "run-select");
    if (run.id === replay?.id) open.setAttribute("aria-current", "true");
    open.title = run.label;
    open.append(node("span", run.label), node("small",
      [run.kind === "sample" ? "JSON sample" : run.kind === "test" ? "Test" : run.kind === "request" ? "Request" : "File",
        new Date(run.date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }), run.status].join(" · ")));
    open.onclick = () => {
      details("runs-menu").open = false;
      send("open-run", { id: run.id });
    };
    const remove = node("button", "×", "run-delete");
    remove.setAttribute("aria-label", "Delete run " + run.label);
    remove.onclick = () => send("delete-run", { id: run.id });
    row.append(open, remove);
    return row;
  }));
}

const menus = Array.from(document.querySelectorAll<HTMLDetailsElement>(".menu"));
for (const menu of menus) menu.addEventListener("toggle", () => {
  if (menu.open) for (const other of menus) if (menu !== other) other.open = false;
});
document.addEventListener("pointerdown", event => {
  for (const menu of menus) if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  for (const menu of menus) if (menu.open) {
    menu.open = false;
    menu.querySelector("summary")?.focus();
  }
});

const actions = { "try-function": "pick-function", "choose-function": "pick-function", "try-demo": "demo", guide: "guide",
  "clear-runs": "clear-runs", record: "toggle-live", terminal: "terminal", "server-command": "server-command",
  "edit-input": "edit-input", export: "export", "copy-diagram": "copy-diagram" };
for (const [id, message] of Object.entries(actions)) button(id).onclick = () => send(message);
element<HTMLFormElement>("input-form").onsubmit = submit;
edit("input-json").onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    element<HTMLFormElement>("input-form").requestSubmit();
  }
};
select("argument").onchange = inputHint;
button("use-example").onclick = fillExample;
edit("sample-returns").oninput = updateExtraCount;
edit("set-values").oninput = updateExtraCount;
button("copy-value").onclick = () => send("copy-value", { text: valueText });
check("scope").onchange = () => send("scope", { value: check("scope").checked });
check("all-lines").onchange = () => computeSequence();
button("back").onclick = () => choose(sequence[sequence.indexOf(current!) - 1], true);
button("next").onclick = () => { if (current !== undefined) choose(sequence[sequence.indexOf(current) + 1], true); };
button("final").onclick = () => choose(outputStep, true);
button("show-more-steps").onclick = () => { pathLimit += pageSize; drawPath(); };
let replacement: string | undefined;
button("supply-return").onclick = () => {
  replacement = replay?.issue?.call;
  if (replacement) send("edit-input");
};

window.addEventListener("message", ({ data }) => {
  if (data?.type === "history") {
    history(data.saved);
    return;
  }
  if (data?.type === "notice") {
    visibleText("notice", data.message);
    return;
  }
  if (data?.type === "sample-error") {
    formBusy(false);
    visibleText("form-error", data.message);
    return;
  }
  if (data?.type !== "snapshot") return;
  revision = data.revision;
  const oldInput = showingInput;
  showingInput = data.inputOpen;
  form = data.form;
  const newRun = replay?.id !== data.replay?.id;
  lastValues = undefined;
  replay = data.replay;
  element("home").hidden = showingInput || !!replay;
  element("input").hidden = !showingInput;
  element("replay").hidden = showingInput || !replay;
  visibleText("notice");
  if (showingInput && form) {
    if (preparedFormId !== form.id) {
      preparedFormId = form.id;
      prepareForm(form);
    }
    if (!oldInput) {
      formBusy(false);
      visibleText("form-error");
      edit("input-json").focus();
    }
    if (replacement) {
      details("extras").open = true;
      visibleText("returns-hint", 'Add "' + replacement + '" and the JSON it should return.');
      const editor = edit("sample-returns");
      const text = editor.value.trim();
      const key = JSON.stringify(replacement);
      if (!text || text === "{}") editor.value = "{\n  " + key + ": null\n}";
      else if (!checkJson(text, "Sample returns", true) &&
          !Object.hasOwn(JSON.parse(text) as object, replacement)) {
        const rest = text.slice(0, -1).trimEnd();
        editor.value = rest + (rest === "{" ? "" : ",") + "\n  " + key + ": null\n}";
      }
      const offset = editor.value.lastIndexOf(key + ": null");
      editor.focus();
      if (offset >= 0) editor.setSelectionRange(offset + key.length + 2, offset + key.length + 6);
      updateExtraCount();
      replacement = undefined;
    }
  } else {
    formBusy(false);
    if (newRun) {
      current = undefined;
      watch = form?.watch ?? "";
      pathLimit = pageSize;
      check("all-lines").checked = false;
    }
    if (replay) drawRun(data.includePackages, data.position);
  }
  history(data.saved ?? live);
});
send("ready");
