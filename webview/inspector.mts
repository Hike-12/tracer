import type { StoryChange } from "../src/dataStory.js";
import type { PanelHistory } from "../src/inspectorPanel.js";
import type { Playback, PlaybackStep } from "../src/playback.js";
import type { SampleForm, SampleInput } from "../src/sampleCommand.js";
import type { JsonValue, SourceLocation, ValueTrace } from "../src/traceStore.js";
import { decoded } from "../src/traceValues.js";
import { childPath, findChanges, formatInput, renderJson } from "./json.mjs";
import "./inspector.css";

type ThemeMode = "auto" | "dark" | "light";

declare function acquireVsCodeApi(): {
  postMessage(message: Record<string, unknown>): void;
  getState(): { theme?: ThemeMode } | undefined;
  setState(state: { theme: ThemeMode }): void;
};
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
const splitLayout = matchMedia("(min-width: 590px)");

let revision = 0;
let replay: Playback | undefined;
let form: SampleForm | undefined;
let live: PanelHistory | undefined;
let current: number | undefined;
let showingInput = false;
let busy = false;
let paused = false;
let watch: string | undefined;
let valueText = "";
let copyRequest = 0;
let sequence: number[] = [];
let pathSteps: number[] = [];
let pathStart = 0;
let lastPath = new Map<number, HTMLButtonElement>();
const stepSearch = check("step-search");
const stepList = element("step-list");
const stepToggle = button("step-toggle");
const searchTerms = new Map<number, string>();
const folded = new Set<string>();
let listOpen = splitLayout.matches;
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

function formBusy(value: boolean, showResult = false): void {
  busy = value;
  button("play").disabled = busy || paused;
  button("play-final").disabled = busy || paused;
  button("use-example").disabled = busy;
  button("cancel-edit").disabled = busy;
  button("format-input").disabled = busy || !edit("input-json").value.trim();
  button("play").textContent = busy && !showResult ? "Playing…" : "Play sample";
  button("play-final").textContent = busy && showResult ? "Running…" : "Run to result";
  element("input-form").setAttribute("aria-busy", String(busy));
}

function inputHint(): void {
  if (!form) return;
  if (form.route) {
    visibleText("input-hint");
    return;
  }
  const argument = select("argument").value;
  const required = form.parameters.filter(param => param.required).map(param => param.name);
  visibleText("input-hint", argument || !form.parameters.length ? undefined
    : required.length ? "Use the argument names as JSON keys. Include " + required.join(", ") + "."
    : "Use the argument names as JSON keys or enter {} to use the defaults.");
}

function fillExample(): void {
  if (!form) return;
  const arg = select("argument").value;
  const demo = form.demo;
  const value = demo ? demo.input : form.route ? form.route.example ?? {} : arg ? form.example[arg] : form.example;
  edit("input-json").value = JSON.stringify(value ?? null, null, 2);
  if (demo) edit("sample-returns").value = JSON.stringify(demo.returns, null, 2);
  visibleText("form-error");
  edit("input-json").removeAttribute("aria-invalid");
  button("format-input").disabled = false;
  updateExtraCount();
  const editor = edit("input-json");
  editor.focus();
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
}

function updateExtraCount(): void {
  const count = Number(!!edit("sample-returns").value.trim()) + Number(!!edit("set-values").value.trim()) +
    Number(!!edit("route-headers").value.trim());
  visibleText("extra-count", count ? count + " set" : undefined);
}

function prepareForm(next: SampleForm, draft?: SampleInput): void {
  const title = element("input-title");
  const route = next.route;
  title.textContent = route ? route.path : next.name;
  title.title = title.textContent;
  button("cancel-edit").hidden = !draft;
  element("input-kind").hidden = !!draft;
  element("input-kind").textContent = route ? "Local Flask sample" : "Try with JSON";
  button("choose-function").textContent = route ? "Change route" : "Change function";
  source("input-source", next, "form");
  if (route) button("input-source").textContent = next.name + " · " + locationText(next);
  element("route-fields").hidden = !route;
  edit("route-headers").hidden = element("headers-label").hidden = !route;
  select("route-method").replaceChildren(...(route?.methods ?? []).map(method => new Option(method, method)));
  select("route-method").value = draft?.route?.method ?? route?.method ?? "";
  check("route-url").value = draft?.route?.url ?? route?.url ?? "";
  edit("route-headers").value = draft?.route?.headers ?? "";
  edit("input-json").placeholder = route ? "Paste the JSON body from Postman. Leave blank for no body." : "Paste JSON or choose Use example.";
  button("use-example").hidden = !!route && !next.demo && route.example === undefined;
  const available = next.parameters.filter(param => !param.variadic);
  select("argument").replaceChildren(
    new Option("Named arguments", ""),
    ...available.map(param => new Option(param.name, param.name)),
  );
  const solo = next.parameters.length === 1 && available.length === 1;
  select("argument").value = draft ? draft.argument ?? "" : !route && solo ? available[0].name : "";
  element("argument-row").hidden = !!route || !available.length;
  edit("input-json").value = draft?.input ?? (!route && !next.parameters.length ? "{}" : "");
  edit("sample-returns").value = draft?.returns && draft.returns !== "{}" ? draft.returns : "";
  edit("set-values").value = draft?.setValues?.json ?? "";
  check("set-line").value = String(draft?.setValues?.line ?? next.watchLine ?? "");
  check("set-line").min = String(next.line + 1);
  check("set-line").max = String(next.endLine);
  details("extras").open = false;
  edit("set-values").placeholder = next.watchLine && next.watch
    ? JSON.stringify({ [next.watch]: null }) : '{"discount": 10}';
  visibleText("form-error");
  edit("input-json").removeAttribute("aria-invalid");
  visibleText("returns-hint", "Use a call's name and the JSON it should return.");
  formBusy(false);
  inputHint();
  if (next.demo && !draft) fillExample();
  else updateExtraCount();
}

function checkJson(text: string, label: string, object = false): string | undefined {
  if (!text.trim()) return "Enter JSON under " + label + ".";
  try {
    const data: unknown = JSON.parse(text);
    if (object && (data === null || typeof data !== "object" || Array.isArray(data))) return label + " needs a JSON object.";
  } catch (error) {
    // V8 includes the location in most parse errors. Never echo the payload.
    const location = error instanceof SyntaxError && /line (\d+) column (\d+)/i.exec(error.message);
    return "Check the JSON under " + label + (location ? " at line " + location[1] + ", column " + location[2] : "") + ".";
  }
  return undefined;
}

function formatEditor(): void {
  const editor = edit("input-json");
  const error = checkJson(editor.value, "Input JSON");
  if (error) {
    visibleText("form-error", error);
    editor.setAttribute("aria-invalid", "true");
    editor.focus();
    return;
  }
  const formatted = formatInput(editor.value, editor.maxLength);
  if (formatted === undefined) {
    visibleText("form-error", "Indenting this JSON would exceed the input limit. You can still run it as pasted.");
    return;
  }
  editor.value = formatted;
  editor.removeAttribute("aria-invalid");
  visibleText("form-error");
  editor.focus();
  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
}

function submit(event: SubmitEvent): void {
  event.preventDefault();
  if (!form || busy || paused) return;
  const input = edit("input-json").value.trim();
  const method = select("route-method").value;
  const url = check("route-url").value.trim();
  const headers = edit("route-headers").value.trim();
  const argument = select("argument").value || undefined;
  const returns = edit("sample-returns").value.trim() || "{}";
  const setJson = edit("set-values").value.trim();
  const setLine = check("set-line").valueAsNumber;
  const urlError = form.route && !url ? "Enter a URL or path." : undefined;
  const inputError = form.route && !input ? undefined : checkJson(edit("input-json").value, "Input JSON", !argument && !form.route);
  const headersError = headers ? checkJson(headers, "Headers", true) : undefined;
  const returnsError = checkJson(returns, "Sample returns", true);
  const setError = setJson ? checkJson(setJson, "Set variables", true) ||
    (!Number.isSafeInteger(setLine) ? "Enter the line number for the variables to set." : undefined) : undefined;
  const error = urlError || inputError || headersError || returnsError || setError;
  visibleText("form-error", error);
  edit("input-json").setAttribute("aria-invalid", String(!!inputError));
  if (error) {
    if (urlError) check("route-url").focus();
    else if (inputError) edit("input-json").focus();
    else {
      details("extras").open = true;
      if (headersError) edit("route-headers").focus();
      else if (returnsError) edit("sample-returns").focus();
      else if (!Number.isSafeInteger(setLine)) check("set-line").focus();
      else edit("set-values").focus();
    }
    return;
  }
  const showResult = event.submitter === button("play-final");
  formBusy(true, showResult);
  send("play-sample", { id: form.id, input, argument, returns, setJson, setLine, showResult, method, url, headers });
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

function matchesStep(index: number, query: string): boolean {
  const location = stepLocation(index);
  if (/^:?\d+$/.test(query)) return location?.line === Number(query.replace(":", ""));
  if (!searchTerms.has(index)) {
    const event = replay?.steps[index];
    searchTerms.set(index, [location && locationText(location), event?.func, stepTitle(index), event?.note,
      ...Object.keys(event?.values ?? {})].join(" ").toLowerCase());
  }
  return searchTerms.get(index)!.includes(query);
}

function drawPath(): void {
  const query = stepSearch.value.trim().toLowerCase();
  pathSteps = query ? sequence.filter(step => matchesStep(step, query)) : sequence;
  renderPath(query || current === undefined ? 0 : sequence.indexOf(current));
}

// Keep the visible steps contiguous, even when jumping to the end of a long run.
// Short traces fit in one list. Longer ones only render the rows around the target.
function renderPath(around: number): void {
  const list = element("steps");
  lastPath = new Map();
  const content = document.createDocumentFragment();
  const length = pathSteps.length;
  const size = length <= 2 * pageSize ? length : pageSize;
  pathStart = Math.max(0, Math.min(around - Math.floor(size / 2), length - size));
  for (let offset = pathStart; offset < pathStart + size; offset++) {
    const step = pathSteps[offset];
    const index = pathSteps === sequence ? offset : sequence.indexOf(step);
    const row = node("li");
    row.setAttribute("aria-posinset", String(offset + 1));
    row.setAttribute("aria-setsize", String(length));
    const action = node("button", undefined, "step-link");
    action.type = "button";
    const location = stepLocation(step);
    action.title = stepTitle(step) + (location?.line ? " · " + locationText(location) : "");
    const marker = node("span", step < 0 ? "" : String(index + (sequence[0] === inputStep ? 0 : 1)), "step-index");
    marker.setAttribute("aria-hidden", "true");
    const label = node("span", undefined, "step-link-label");
    label.append(node("span", stepTitle(step), "step-link-title"));
    if (location?.line) label.append(node("small", location.file.split(/[\\/]/).at(-1) + ":" + location.line));
    action.append(marker, label);
    action.onclick = () => choose(step, true);
    action.tabIndex = -1;
    if (step === current) action.setAttribute("aria-current", "step");
    row.append(action);
    content.append(row);
    lastPath.set(step, action);
  }
  const active = current === undefined ? undefined : lastPath.get(current);
  const stop = active ?? lastPath.values().next().value;
  if (stop) stop.tabIndex = 0;
  list.replaceChildren(content);
  element("no-matches").hidden = length > 0 || !stepSearch.value.trim();
  button("show-earlier-steps").hidden = pathStart === 0;
  button("show-more-steps").hidden = pathStart + size >= length;
}

function computeSequence(position?: "first" | "final"): void {
  if (!replay) return;
  const mode = select("step-filter").value;
  sequence = [];
  replay.steps.forEach((step, index) => {
    const always = step.kind !== "line" || step.exception || (step.note && Object.hasOwn(step, "output"));
    const changed = step.branch !== undefined || Object.keys(step.values ?? {}).length ||
      step.removed?.length || step.changes?.length;
    if (always || mode === "all" || (mode === "changes" && changed)) sequence.push(index);
  });
  if (replay.input !== undefined) sequence.unshift(inputStep);
  if (replay.state !== "running") sequence.push(outputStep);
  if (position === "final") current = sequence.at(-1);
  else if (position === "first" || current === undefined) current = sequence[0];
  else if (!sequence.includes(current)) current = sequence.find(item => item > current!) ?? sequence.at(-1);
  updateList();
  drawPath();
  drawStep();
  if (position) element("step").scrollTop = 0;
  scrollPath();
}

function updateList(): void {
  stepToggle.hidden = sequence.length < 2 && !replay?.steps.length;
  stepList.hidden = stepToggle.hidden || !listOpen;
  stepToggle.setAttribute("aria-expanded", String(!stepList.hidden));
  stepToggle.title = stepList.hidden ? "Show steps" : "Hide steps";
}

function scrollPath(): void {
  const active = current === undefined ? undefined : lastPath.get(current);
  if (!active || stepList.hidden) return;
  const scroller = element("path-scroll");
  const frame = scroller.getBoundingClientRect();
  const row = active.getBoundingClientRect();
  if (row.top < frame.top) scroller.scrollTop += row.top - frame.top;
  else if (row.bottom > frame.bottom) scroller.scrollTop += row.bottom - frame.bottom;
}

function makeStepTabStop(step: HTMLButtonElement): void {
  const previous = element("steps").querySelector<HTMLButtonElement>("[tabindex='0']");
  if (previous) previous.tabIndex = -1;
  step.tabIndex = 0;
}

function choose(step: number | undefined, fromList = false): void {
  if (!replay || step === undefined || (!fromList && step === current) || !sequence.includes(step)) return;
  const old = current;
  current = step;
  if (old !== undefined) lastPath.get(old)?.removeAttribute("aria-current");
  if (stepSearch.value || !lastPath.has(step)) {
    stepSearch.value = "";
    drawPath();
  }
  const active = lastPath.get(step);
  if (active) {
    active.setAttribute("aria-current", "step");
    makeStepTabStop(active);
  }
  drawStep();
  element("step").scrollTop = 0;
  if (!splitLayout.matches) {
    listOpen = false;
    updateList();
    if (fromList) element("step-title").focus({ preventScroll: true });
  } else {
    scrollPath();
  }
  followStep(step);
}

function followStep(step: number): void {
  if (stepLocation(step)?.line) openSource(step === inputStep ? "input" : step === outputStep ? "output" : "step",
    step >= 0 ? step : undefined, false);
}

let lastValues: { frame: number; next: number; raw: Record<string, ValueTrace>; values?: Record<string, JsonValue> } | undefined;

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
    lastValues.values = undefined;
    Object.assign(raw, step.values);
    for (const name of step.removed ?? []) delete raw[name];
  }
  const before = lastValues.values ?? decoded(raw);
  const delta = steps[index].values;
  const values = Object.assign(Object.create(null), before, decoded(delta));
  Object.assign(raw, delta);
  for (const name of steps[index].removed ?? []) {
    delete raw[name];
    delete values[name];
  }
  lastValues.next = index + 1;
  lastValues.values = values;
  return { before, values };
}

function drawChanges(changes: StoryChange[], showCollections = false, area = element("changes")): void {
  const preview = (value: JsonValue) => {
    const raw = JSON.stringify(value);
    return raw.length > 90 ? raw.slice(0, 89) + "…" : raw;
  };
  area.hidden = !changes.length;
  if (!changes.length) return;
  const list = node("ul");
  for (const change of changes.slice(0, 12)) {
    const row = node("li");
    const label = change.kind === "added" ? "Added" : change.kind === "removed" ? "Removed" : "Changed";
    const values = [change.before, change.value].filter((value): value is JsonValue => value !== undefined &&
      (showCollections || value === null || typeof value !== "object")).map(preview);
    if (change.kind !== "changed" || values.length !== 2) row.append(node("span", label, change.kind));
    const path = area.id === "result-changes" ? change.path.replace(/^result\./, "") : change.path;
    row.append(node("code", path, "diff-path"));
    if (values.length) {
      const value = node("code", undefined, "diff-value");
      if (values.length === 2) value.append(node("span", values[0], "before"), " → ");
      value.append(values.at(-1)!);
      row.append(value);
    }
    list.append(row);
  }
  if (area.id === "changes" && changes.length > 2) {
    const details = node("details");
    details.append(node("summary", changes.length > 12 ? "More than 12 changes" : changes.length + " changes"), list);
    area.replaceChildren(details);
  } else area.replaceChildren(list);
  if (changes.length > 12) area.append(node("p", "Showing the first 12 changes.", "muted"));
}

function drawComparison(run: Playback): StoryChange[] {
  const old = run.previous;
  if (!old || run.output === undefined) return [];
  const changes = findChanges({ result: old.output }, { result: run.output });
  if (old.status !== run.status) changes.unshift({ kind: "changed", path: "HTTP status",
    before: old.status, value: run.status });
  const index = old.firstBranch;
  const branch = button("changed-branch");
  branch.hidden = index === undefined;
  if (index !== undefined) {
    branch.textContent = "First different condition · " + locationText(run.steps[index]);
    branch.onclick = () => {
      if (!sequence.includes(index)) {
        select("step-filter").value = "changes";
        computeSequence();
      }
      choose(index, true);
    };
  }
  if (!changes.length && index === undefined) return [];
  const comparison = details("comparison");
  comparison.hidden = false;
  element("comparison-title").textContent = changes.length ? "Changes from the previous run" : "Same result, different path";
  drawChanges(changes, true, element("result-changes"));
  return changes;
}

function copyLabel(label: string): void {
  element("copy-label").textContent = label;
  button("copy-value").setAttribute("aria-label", label);
  button("copy-value").toggleAttribute("data-copied", label === "Copied");
}

function drawValue(value?: JsonValue, text?: string, path = "", changes?: StoryChange[]): void {
  copyRequest++;
  element("values").hidden = value === undefined && text === undefined;
  const copy = button("copy-value");
  copy.dataset.label = text === undefined ? "Copy JSON" : "Copy";
  copyLabel(copy.dataset.label);
  if (text !== undefined) {
    element("value").textContent = text || "(empty)";
    valueText = text;
  } else if (value === undefined) {
    element("value").replaceChildren();
    valueText = "";
  } else valueText = renderJson(element("value"), value, path, changes, folded);
  copy.disabled = valueText.length > 128_000;
  copy.title = copy.disabled ? "This value is too large to copy. Use Export trace under More." : copy.dataset.label;
}

function drawJsonFields(value: JsonValue | undefined, changes?: StoryChange[]): void {
  const root = current === outputStep ? "result" : "@input";
  drawValue(value, undefined, root, changes);
  if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) return;
  const picker = select("value-select");
  picker.replaceChildren(new Option("All JSON", allValues), ...Object.keys(value).map(name => new Option(name, "." + name)));
  picker.value = allValues;
  picker.hidden = false;
  picker.onchange = () => {
    const field = picker.value.slice(1);
    if (picker.value === allValues) drawValue(value, undefined, root, changes);
    else drawValue(value[field], undefined, childPath(root, field, false), changes);
  };
}

function drawLine(step: PlaybackStep, index: number): void {
  if (step.changes) {
    drawChanges(step.changes, true);
    if (!step.changes.length) visibleText("step-message", "No field changes at this step.");
    return;
  }
  const { before, values } = recordedValues(index);
  const names = Object.keys(values);
  if (index === 0 && replay?.route && !names.length && step.kind === "call") {
    element("value-label").textContent = "Request";
    drawJsonFields(replay.input);
    return;
  }
  const changed = Object.keys(step.values ?? {});
  const picker = select("value-select");
  const output = step.output ?? (Object.hasOwn(step, "output") ? null : undefined);
  const returned = step.kind === "return" && output === undefined ? values.return : output;
  const choice = watch && (watch === allValues || Object.hasOwn(values, watch)) ? watch
    : returned !== undefined ? returnValue : changed.length === 1 && Object.hasOwn(values, changed[0]) ? changed[0] : allValues;
  picker.replaceChildren(new Option("All values", allValues),
    ...(returned !== undefined ? [new Option(step.kind === "return" ? "Return value" : "Sample return", returnValue)] : []),
    ...names.filter(name => step.kind !== "return" || name !== "return").map(name => new Option(name, name)));
  picker.hidden = picker.options.length < 2;
  picker.value = choice;
  function show(choice: string): void {
    element("value-label").textContent = choice === returnValue ? step.kind === "return" ? "Returned" : "Sample return" : "Values";
    const selected = choice === allValues ? names.length ? values : undefined : choice === returnValue ? returned : values[choice];
    const focused = choice.startsWith("@") ? undefined : choice;
    const changes = step.kind === "call" || choice === returnValue ? [] : findChanges(before, values, focused);
    const newVariable = changes.length === 1 && changes[0].kind === "added" && changes[0].path === focused;
    drawValue(selected, undefined, focused, newVariable ? undefined : changes);
    drawChanges(newVariable ? [] : changes);
  }
  picker.onchange = () => {
    watch = picker.value === returnValue ? undefined : picker.value;
    visibleText("step-message");
    show(picker.value);
  };
  show(choice);
  if (step.exception) {
    showProblem(step.exception);
  } else if (watch && watch !== allValues && !Object.hasOwn(values, watch) && step.kind !== "return") {
    visibleText("step-message", watch + " is unavailable at this step.");
  } else if (!names.length && returned === undefined) {
    visibleText("step-message", "No local values on this step.");
  } else if (!step.note && !changed.length && !step.removed?.length && step.kind === "line") {
    visibleText("step-message", "No values changed on this line.");
  }
}

function showProblem(message?: string): void {
  element("step-problem").hidden = !message;
  element("step-error").textContent = message ?? "";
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
  const canRetry = index === outputStep && !replay?.issue?.call;
  button("edit-input").classList.toggle("primary", canRetry);
  button("edit-input").classList.toggle("secondary", !canRetry);
  const startsWithInput = Number(sequence[0] === inputStep);
  const endsWithResult = Number(sequence.at(-1) === outputStep);
  const count = sequence.length - startsWithInput - endsWithResult;
  visibleText("position", index !== undefined && index >= 0 ? (at + 1 - startsWithInput) + " / " + count
    : count > 0 ? String(count) : undefined);
  const progress = element<HTMLProgressElement>("progress");
  progress.max = Math.max(sequence.length, 1);
  progress.value = at + 1;
  progress.hidden = sequence.length < 2;
  select("value-select").hidden = true;
  details("recorded-value").hidden = true;
  details("comparison").hidden = true;
  visibleText("step-function");
  button("supply-return").hidden = true;
  element("value-label").textContent = "Values";
  visibleText("step-message");
  showProblem();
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
    const canSupply = !!replay.issue?.call && !!form;
    showProblem(issue || (canSupply ? "Add a sample return to keep going." : undefined));
    button("supply-return").hidden = !canSupply;
    if (replay.outputText !== undefined) drawValue(undefined, replay.outputText);
    else drawJsonFields(replay.output, drawComparison(replay));
    if (replay.observed !== undefined) {
      details("recorded-value").hidden = false;
      renderJson(element("observed"), replay.observed);
    }
    if (replay.output === undefined && replay.outputText === undefined && !issue) {
      visibleText("step-message", replay.kind === "example" ? "No example for this line." :
        replay.kind === "request" ? "There was no response body." : "This run has no recorded return value.");
    }
    return;
  }
  if (replay.steps[index].kind === "line") visibleText("step-function", replay.steps[index].func);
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
  element("run-kind").textContent = replay.route ? "Local Flask sample" : kinds[replay.kind];
  const files = new Set(replay.steps.map(step => step.file)).size;
  visibleText("file-count", files > 1 ? files + " files" : undefined);
  element("step-query").hidden = replay.steps.length <= pageSize;
  if (element("step-query").hidden) stepSearch.value = "";
  const status = replay.status ? "HTTP " + replay.status : replay.state === "running" ? "Running" :
    replay.state === "timeout" ? "Timed out" : replay.state === "error" ? "Stopped" : "";
  visibleText("run-status", status);
  element("run-status").className = replay.state === "error" || replay.state === "timeout" || (replay.status ?? 0) >= 400
    ? "error" : replay.status && replay.status < 300 ? "success" : "muted";
  const title = element("run-title");
  title.textContent = replay.title;
  title.title = replay.title;
  button("edit-input").hidden = !form;
  details("more-menu").hidden = replay.kind === "example";
  button("copy-diagram").hidden = !replay.steps.length;
  element("scope-label").hidden = !replay.packageCapture;
  check("scope").checked = includePackages;
  select("step-filter").hidden = !replay.steps.length || replay.kind === "example" || !!replay.byFile;
  select("step-filter").querySelector<HTMLOptionElement>('[value="calls"]')!.disabled =
    !replay.steps.some(step => step.kind === "call");
  element("run-notes").replaceChildren(...replay.notes.map(note => node("li", note)));
  drawTechnical();
  computeSequence(position);
}

function history(saved?: PanelHistory): void {
  if (!saved) return;
  live = saved;
  const nextPaused = saved.paused === true;
  if (paused !== nextPaused) {
    const resumeFocused = document.activeElement === button("resume-tracing");
    paused = nextPaused;
    element("paused").hidden = !paused;
    for (const id of ["find-route", "try-function", "try-demo", "new-route", "new-function", "choose-function"]) {
      button(id).disabled = paused;
    }
    formBusy(false);
    if (resumeFocused && !paused) {
      (showingInput ? edit("input-json") : replay ? element("step-title") : button("find-route")).focus();
    }
  }
  const name = { stopped: "Record requests", starting: "Starting…", on: "Recording requests", off: "Recording paused" };
  const short = { stopped: "Record", starting: "Starting…", on: "Recording", off: "Paused" };
  const action = { stopped: "Start recording", starting: "Starting…", on: "Pause recording", off: "Resume recording" };
  const help = { stopped: "This starts the real app. Requests can read and write to your database.",
    starting: "Waiting for the server command.", on: "Send a request and open it under Runs.", off: "The server can keep running." };
  const record = element("record-label");
  record.querySelector(".record-full")!.textContent = name[saved.state];
  record.querySelector(".record-short")!.textContent = short[saved.state];
  record.setAttribute("aria-label", name[saved.state]);
  record.dataset.recording = String(saved.state === "on");
  element("server-status").textContent = saved.error ?? help[saved.state];
  button("record").textContent = action[saved.state];
  button("record").disabled = paused || saved.state === "starting";
  button("terminal").hidden = !saved.terminal && saved.state !== "stopped";
  button("terminal").disabled = paused;
  button("terminal").textContent = saved.terminal ? "Show tracing terminal" : "Open tracing terminal";
  button("server-command").hidden = saved.state !== "stopped";
  element("runs-empty").hidden = !!saved.runs.length;
  button("clear-runs").hidden = !saved.runs.length;
  const runsCount = element("runs-count");
  runsCount.textContent = saved.runs.length ? String(saved.runs.length) : "";
  runsCount.hidden = !saved.runs.length;
  const key = JSON.stringify([replay?.id, saved.runs]);
  if (historyKey === key) return;
  historyKey = key;
  const list = element("run-list");
  const date = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
  });
  list.replaceChildren(...saved.runs.map(run => {
    const row = node("li", undefined, "run-row");
    const open = node("button", undefined, "run-select");
    if (run.id === replay?.id) open.setAttribute("aria-current", "true");
    open.title = run.label + "\n" + date.format(run.date);
    open.append(node("span", run.label), node("small",
      [run.kind === "sample" ? "JSON sample" : run.kind === "test" ? "Test" : run.kind === "request" ? "Request" : "File",
        run.status, date.format(run.date)].join(" · ")));
    open.onclick = () => {
      closeMenu(details("runs-menu"));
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
function closeMenu(menu: HTMLDetailsElement): void {
  menu.open = false;
  menu.querySelector("summary")?.focus();
}
for (const menu of menus) menu.addEventListener("toggle", () => {
  if (menu.open) for (const other of menus) if (menu !== other) other.open = false;
});
document.addEventListener("pointerdown", event => {
  for (const menu of menus) if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
});
document.addEventListener("keydown", event => {
  const menu = menus.find(item => item.open);
  if (event.key !== "Escape" || !menu) return;
  event.preventDefault();
  closeMenu(menu);
});

const actions = { "try-function": "pick-function", "new-function": "pick-function", "find-route": "find-route",
  "new-route": "find-route", "try-demo": "demo", guide: "guide",
  "clear-runs": "clear-runs", record: "toggle-live", terminal: "terminal", "server-command": "server-command",
  "edit-input": "edit-input", "cancel-edit": "cancel-edit", "resume-tracing": "resume-tracing",
  export: "export", "copy-diagram": "copy-diagram" };
for (const [id, message] of Object.entries(actions)) button(id).onclick = () => {
  const menu = button(id).closest<HTMLDetailsElement>(".menu");
  if (menu && id !== "record") closeMenu(menu);
  send(message);
};
const inputForm = element<HTMLFormElement>("input-form");
element("play-shortcut").textContent = (/Mac/i.test(navigator.platform) ? "⌘" : "Ctrl") + " + Enter to play";
button("choose-function").onclick = () => send(form?.route ? "find-route" : "pick-function");
inputForm.onsubmit = submit;
inputForm.onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && event.target instanceof HTMLTextAreaElement) {
    event.preventDefault();
    inputForm.requestSubmit(button("play"));
  }
};
edit("input-json").oninput = () => {
  button("format-input").disabled = busy || !edit("input-json").value.trim();
  if (edit("input-json").getAttribute("aria-invalid") === "true") {
    edit("input-json").removeAttribute("aria-invalid");
    visibleText("form-error");
  }
};
select("argument").onchange = inputHint;
button("use-example").onclick = fillExample;
button("format-input").onclick = formatEditor;
edit("sample-returns").oninput = updateExtraCount;
edit("route-headers").oninput = updateExtraCount;
edit("set-values").oninput = updateExtraCount;
button("copy-value").onclick = () => send("copy-value", { text: valueText, request: ++copyRequest });
check("scope").onchange = () => send("scope", { value: check("scope").checked });
select("step-filter").onchange = () => computeSequence();
stepSearch.oninput = () => {
  drawPath();
  element("path-scroll").scrollTop = 0;
};
stepSearch.onkeydown = event => {
  const first = lastPath.values().next().value;
  if (!first) return;
  if (event.key === "Enter") {
    event.preventDefault();
    first.click();
    if (splitLayout.matches) element("step-title").focus({ preventScroll: true });
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    first.focus();
  }
};
button("back").onclick = () => choose(sequence[sequence.indexOf(current!) - 1]);
button("next").onclick = () => { if (current !== undefined) choose(sequence[sequence.indexOf(current) + 1]); };
button("final").onclick = () => choose(outputStep);
function focusPath(index: number): void {
  if (index < 0 || index >= pathSteps.length) return;
  const step = pathSteps[index];
  if (!lastPath.has(step)) renderPath(index);
  const row = lastPath.get(step)!;
  makeStepTabStop(row);
  row.focus();
}
button("show-earlier-steps").onclick = () => focusPath(pathStart - 1);
button("show-more-steps").onclick = () => focusPath(pathStart + lastPath.size);
element("steps").onkeydown = event => {
  const offset = [...lastPath.values()].indexOf(event.target as HTMLButtonElement);
  if (offset < 0) return;
  const from = pathStart + offset;
  const to = event.key === "ArrowDown" ? from + 1
    : event.key === "ArrowUp" ? from - 1
    : event.key === "Home" ? 0
    : event.key === "End" ? pathSteps.length - 1 : undefined;
  if (to === undefined) return;
  event.preventDefault();
  focusPath(to);
};
stepToggle.onclick = () => {
  listOpen = !listOpen;
  updateList();
  scrollPath();
};
splitLayout.addEventListener("change", () => {
  listOpen = splitLayout.matches;
  updateList();
  scrollPath();
});
document.addEventListener("keydown", event => {
  if (!replay || showingInput || current === undefined || event.defaultPrevented || event.altKey ||
      event.ctrlKey || event.metaKey || event.shiftKey || menus.some(menu => menu.open)) return;
  if (event.target instanceof Element && event.target.closest("input, select, textarea, [contenteditable], pre")) return;
  if (!window.getSelection()?.isCollapsed) return;
  const next = event.key === "ArrowLeft" ? sequence[sequence.indexOf(current) - 1]
    : event.key === "ArrowRight" ? sequence[sequence.indexOf(current) + 1]
    : event.key === "Home" ? sequence[0] : event.key === "End" ? sequence.at(-1) : undefined;
  if (next === undefined) return;
  event.preventDefault();
  const fromRow = event.target instanceof Element && event.target.closest("#steps");
  choose(next);
  if (fromRow && !stepList.hidden) lastPath.get(next)?.focus({ preventScroll: true });
  else if (fromRow) element("step-title").focus({ preventScroll: true });
});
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
  if (data?.type === "value-copied") {
    if (data.request !== copyRequest) return;
    const copy = button("copy-value");
    copyLabel("Copied");
    window.setTimeout(() => { if (copyRequest === data.request) copyLabel(copy.dataset.label ?? "Copy JSON"); }, 1400);
    return;
  }
  if (data?.type !== "snapshot") return;
  revision = data.revision;
  const oldInput = showingInput;
  const played = oldInput && busy;
  showingInput = data.inputOpen;
  form = data.form;
  const newRun = replay?.id !== data.replay?.id;
  lastValues = undefined;
  searchTerms.clear();
  // Retain the selection, folds and scroll positions while a sample is being edited.
  if (!showingInput || replay?.id !== data.draft?.run) replay = data.replay;
  element("home").hidden = showingInput || !!replay;
  element("input").hidden = !showingInput;
  element("replay").hidden = showingInput || !replay;
  visibleText("notice");
  if (showingInput && form) {
    const key = data.draft?.run ?? form.id;
    if (!oldInput || preparedFormId !== key) {
      preparedFormId = key;
      prepareForm(form, data.draft?.input);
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
      watch = form?.watch;
      folded.clear();
      stepSearch.value = "";
      select("step-filter").value = "changes";
      details("comparison").open = false;
      listOpen = splitLayout.matches;
    }
    if (replay && oldInput && !newRun && !data.position && !played) {
      button("edit-input").focus({ preventScroll: true });
      if (current !== undefined) followStep(current);
    } else if (replay) {
      drawRun(data.includePackages, data.position);
      if (played) {
        const target = button("next").getAttribute("aria-disabled") === "false" ? button("next") : element("step-title");
        target.focus({ preventScroll: true });
      }
    }
  }
  history(data.saved ?? live);
});
const themeLabels = { auto: "Auto", dark: "Cookie", light: "Crème" };
const nextTheme = { auto: "dark", dark: "light", light: "auto" } as const;
let themeMode = vscode.getState()?.theme ?? "auto";
const themeToggle = button("theme-toggle");

function applyTheme(mode: ThemeMode): void {
  themeMode = mode;
  if (mode === "auto") delete document.body.dataset.theme;
  else document.body.dataset.theme = mode;
  const label = themeLabels[mode];
  element("theme-label").textContent = label;
  themeToggle.title = `Switch to ${themeLabels[nextTheme[mode]]}`;
  themeToggle.setAttribute("aria-label", `Theme: ${label}. ${themeToggle.title}.`);
}

applyTheme(themeMode);
themeToggle.onclick = () => {
  applyTheme(nextTheme[themeMode]);
  vscode.setState({ theme: themeMode });
};

send("ready");
