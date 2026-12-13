import type { StoryChange } from "../src/dataStory.js";
import type { JsonValue } from "../src/traceStore.js";

// Indent the original tokens. Parsing and serializing would round large IDs,
// discard duplicate keys and change the bytes of strings with escape sequences.
export function formatInput(source: string, limit: number): string | undefined {
  JSON.parse(source);
  let depth = 0;
  let previous = "";
  let result = "";
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/gu)) {
    const closes = token === "}" || token === "]";
    const opened = previous === "{" || previous === "[";
    if (closes) depth--;
    if ((closes && !opened) || (opened && !closes) || previous === ",") {
      if (result.length + depth * 2 >= limit) return;
      result += "\n" + "  ".repeat(depth);
    } else if (previous === ":") result += " ";
    result += token;
    if (result.length > limit) return;
    if (token === "{" || token === "[") depth++;
    previous = token;
  }
  return result;
}

export function childPath(path: string, key: string, array: boolean): string {
  if (array) return path + "[" + key + "]";
  if (!/^[a-zA-Z_]\w*$/.test(key)) return path + "[" + JSON.stringify(key) + "]";
  return path ? path + "." + key : key;
}

export function findChanges(before: Record<string, JsonValue>, after: Record<string, JsonValue>, focused?: string): StoryChange[] {
  const changes: StoryChange[] = [];
  function compare(old: JsonValue | undefined, value: JsonValue | undefined, key: string): void {
    if (changes.length > 12 || old === value) return;
    if (old === undefined) changes.push({ kind: "added", path: key, value });
    else if (value === undefined) changes.push({ kind: "removed", path: key, before: old });
    else if (old && value && typeof old === "object" && typeof value === "object" && Array.isArray(old) === Array.isArray(value)) {
      const left = old as Record<string, JsonValue>;
      const right = value as Record<string, JsonValue>;
      for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (changes.length > 12) break;
        compare(Object.hasOwn(left, name) ? left[name] : undefined, Object.hasOwn(right, name) ? right[name] : undefined,
          childPath(key, name, Array.isArray(old)));
      }
    } else changes.push({ kind: "changed", path: key, before: old, value });
  }
  for (const key of focused ? [focused] : new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (changes.length > 12) break;
    compare(Object.hasOwn(before, key) ? before[key] : undefined, Object.hasOwn(after, key) ? after[key] : undefined, key);
  }
  return changes;
}

// Keep the copy buffer independent of the visible rows. Build from the exact
// serialized lines so quotes, escaped newlines and commas stay selectable.
export function renderJson(pre: HTMLElement, value: JsonValue, root = "", changes: StoryChange[] = [],
  folded?: Set<string>): string {
  const text = JSON.stringify(value, null, 2);
  if (text.length > 128_000) {
    pre.textContent = text;
    return text;
  }
  const lines = text.split("\n");
  if (lines.length > 2400) {
    pre.textContent = text;
    return text;
  }
  const marks = new Map(changes.map(change => [change.path, change.kind]));
  let index = 0;
  function line(path?: string): HTMLSpanElement {
    const row = document.createElement("span");
    row.className = "json-row";
    const mark = path !== undefined && marks.get(path);
    if (mark) row.classList.add("json-" + mark);
    const raw = lines[index++];
    let position = 0;
    for (const match of raw.matchAll(/("(?:[^"\\]|\\.)*")(:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      const token = document.createElement("span");
      token.className = match[2] ? "json-key" : match[1] ? "json-string" : "json-literal";
      token.textContent = match[0];
      if (position < match.index) row.append(raw.slice(position, match.index));
      row.append(token);
      position = match.index + match[0].length;
    }
    if (position < raw.length) row.append(raw.slice(position));
    return row;
  }

  function visit(parent: ParentNode, item: JsonValue, path: string, name?: string): void {
    const row = line(path);
    parent.append(row);
    if (!item || typeof item !== "object") return;
    const array = Array.isArray(item);
    const entries = Object.entries(item);
    if (!entries.length) return;
    const group = document.createElement("span");
    group.className = "json-group";
    for (const [key, child] of entries) visit(group, child, childPath(path, key, array), array ? "item " + (Number(key) + 1) : key);
    const end = line();
    group.append(end);
    parent.append(group);
    if (name === undefined) return;
    const fold = document.createElement("button");
    fold.type = "button";
    fold.className = "fold";
    const summary = document.createElement("span");
    summary.className = "fold-summary";
    const count = entries.length;
    const containsChanges = !marks.has(path) && changes.some(change =>
      change.path.startsWith(path + ".") || change.path.startsWith(path + "["));
    summary.textContent = " " + count + (array ? count === 1 ? " item" : " items" : count === 1 ? " field" : " fields") +
      " " + end.textContent?.trim();
    function setOpen(open: boolean): void {
      fold.setAttribute("aria-expanded", String(open));
      fold.title = (open ? "Collapse " : "Expand ") + name;
      fold.setAttribute("aria-label", fold.title);
      group.hidden = !open;
      summary.hidden = open;
      if (containsChanges) row.classList.toggle("json-changed", !open);
    }
    fold.onclick = () => {
      if (group.hidden) folded?.delete(path);
      else folded?.add(path);
      setOpen(group.hidden);
    };
    setOpen(!folded?.has(path));
    row.prepend(fold);
    row.append(summary);
  }
  const content = document.createDocumentFragment();
  visit(content, value, root);
  pre.replaceChildren(content);
  return text;
}
