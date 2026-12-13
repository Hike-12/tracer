import * as vscode from "vscode";

export interface FlaskRoute {
  file: string;
  line: number;
  name: string;
  path: string;
  methods: string[];
}

export interface RouteChoice extends FlaskRoute {
  url?: string;
  method?: string;
}

interface RouteItem extends vscode.QuickPickItem {
  route: RouteChoice;
}

export function exampleUrl(rule: string): string {
  return rule.replace(/<(?:(\w+):)?\w+>/gu, (_, type: string | undefined) => {
    if (type === "int") return "1";
    if (type === "float") return "1.0";
    if (type === "uuid") return "00000000-0000-4000-8000-000000000001";
    return "example";
  });
}

function routePattern(rule: string): { pattern: RegExp; weight: number } {
  const escape = (text: string) => text.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  let result = "^";
  let end = 0;
  let weight = 0;
  for (const token of rule.matchAll(/<(?:(\w+):)?\w+>/gu)) {
    result += escape(rule.slice(end, token.index));
    const type = token[1];
    if (type === "int") result += "\\d+";
    else if (type === "float") result += "\\d+\\.\\d+";
    else if (type === "uuid") result += "[\\da-fA-F]{8}(?:-[\\da-fA-F]{4}){3}-[\\da-fA-F]{12}";
    else result += type === "path" ? "[^/].*?" : "[^/]+";
    weight += type === "path" ? 100 : type === "int" || type === "float" || type === "uuid" ? 1 : 10;
    end = token.index + token[0].length;
  }
  return { pattern: new RegExp(result + escape(rule.slice(end)) + "$"), weight };
}

// Strip the host before passing a pasted URL to the form. This is only a local lookup.
function parseSearch(input: string): { method?: string; url?: string; path?: string; text: string } {
  const method = /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|TRACE)\s+/i.exec(input.trim());
  const text = input.trim().slice(method?.[0].length ?? 0)
    .replace(/^(?:https?:\/\/[^/]+|\{\{[^}]+\}\})/i, "").split("#")[0];
  const url = text.startsWith("/") ? text : undefined;
  let path = url?.split("?")[0];
  if (path) {
    try { path = decodeURIComponent(path); } catch { /* Still typing an escaped character. */ }
  }
  return { method: method?.[1].toUpperCase(), url, path, text: (path ?? text).toLowerCase() };
}

export function routeSearch(routes: FlaskRoute[], describe: (file: string) => string) {
  const entries = routes.map(route => {
    const label = route.methods.join(", ") + " " + route.path;
    const description = route.name + " · " + describe(route.file) + ":" + route.line;
    return { route, label, description, search: (label + " " + description).toLowerCase(), ...routePattern(route.path) };
  });
  const specificFirst = [...entries].sort((a, b) => a.weight - b.weight);
  return (input: string): RouteItem[] => {
    const { method, url, path, text } = parseSearch(input);
    const found: RouteItem[] = [];
    const partial: RouteItem[] = [];
    for (const entry of path ? specificFirst : entries) {
      const { route, label, description } = entry;
      if (method && !route.methods.includes(method)) continue;
      if (path && entry.pattern.test(path)) {
        const pasted = path === route.path && path.includes("<") ? undefined : url;
        found.push({ label, description, alwaysShow: true, route: { ...route, method, url: pasted } });
      } else if (entry.search.includes(text)) {
        partial.push({ label, description, alwaysShow: true, route: { ...route, method } });
      }
    }
    return found.length ? found : partial;
  };
}

export async function pickRoute(load: (signal: AbortSignal) => Promise<FlaskRoute[]>): Promise<RouteChoice | undefined> {
  const picker = vscode.window.createQuickPick<RouteItem>();
  const controller = new AbortController();
  picker.title = "Find a Flask route";
  picker.placeholder = "Paste a URL or type a path or function name";
  picker.busy = true;
  picker.show();
  try {
    return await new Promise<RouteChoice | undefined>((resolve, reject) => {
      picker.onDidHide(() => { controller.abort(); resolve(undefined); });
      picker.onDidAccept(() => {
        const selected = picker.activeItems[0];
        if (selected && !picker.busy) resolve(selected.route);
      });
      void load(controller.signal).then(routes => {
        if (controller.signal.aborted) return;
        if (!routes.length) {
          reject(new Error("No Flask routes found. Open the handler and click Try with JSON above the function."));
          return;
        }
        const search = routeSearch(routes, file => vscode.workspace.asRelativePath(file));
        picker.onDidChangeValue(value => { picker.items = search(value); });
        picker.items = search(picker.value);
        picker.busy = false;
      }).catch(reject);
    });
  } finally {
    controller.abort();
    picker.dispose();
  }
}
