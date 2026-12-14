import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { exampleUrl, FlaskRoute, pickRoute, RouteChoice } from "./flaskRoutes";
import type { SampleReader } from "./sampleReader";
import type { JsonValue, SampleIssue, TraceSnapshot } from "./traceStore";

export interface SampleForm {
  id: string;
  name: string;
  file: string;
  line: number;
  endLine: number;
  parameters: { name: string; required: boolean; variadic: boolean }[];
  example: Record<string, JsonValue>;
  route?: { path: string; methods: string[]; method: string; url: string; example?: JsonValue };
  watch?: string;
  watchLine?: number;
  demo?: { input: JsonValue; returns: JsonValue };
}

export interface SampleInput {
  input: string;
  argument?: string;
  route?: { method: string; url: string; headers: string };
  returns: string;
  setValues?: { line: number; json: string };
}

interface Description extends Omit<SampleForm, "id"> {
  routes: FlaskRoute[];
  view?: boolean;
  bodyExample?: JsonValue;
}

export class SampleCommand implements vscode.Disposable {
  private active?: AbortController;
  private readonly routeLists = new Map<string, FlaskRoute[]>();
  private readonly indexedAt = new WeakMap<SampleForm, number>();
  private routeWatch?: vscode.Disposable;
  private revision = 0;

  constructor(private readonly context: vscode.ExtensionContext, private readonly reader: SampleReader,
    private readonly tracingSignal: () => AbortSignal) {}

  private roots(file: vscode.Uri, demo: boolean): string[] {
    if (demo) return [this.context.asAbsolutePath("demo")];
    const root = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath ?? path.dirname(file.fsPath);
    return [...new Set([root, ...(vscode.workspace.workspaceFolders ?? [])
      .filter(folder => folder.uri.scheme === "file").map(folder => folder.uri.fsPath)])];
  }

  invalidateRoutes(): void {
    this.routeLists.clear();
    this.revision++;
  }

  private watchRoutes(): void {
    if (this.routeWatch) return;
    const watcher = vscode.workspace.createFileSystemWatcher("**/*.py");
    const invalidate = () => this.invalidateRoutes();
    this.routeWatch = vscode.Disposable.from(watcher, watcher.onDidChange(invalidate), watcher.onDidCreate(invalidate),
      watcher.onDidDelete(invalidate), vscode.workspace.onDidChangeWorkspaceFolders(invalidate),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        if (document.languageId === "python" && contentChanges.length) invalidate();
      }));
  }

  private async routesIn(folder: vscode.WorkspaceFolder, signal: AbortSignal): Promise<FlaskRoute[]> {
    this.watchRoutes();
    const root = folder.uri.fsPath;
    const cached = this.routeLists.get(root);
    if (cached) return cached;
    const revision = this.revision;
    const token = new vscode.CancellationTokenSource();
    const cancel = () => token.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const ignore = "**/{.git,.venv,venv,env,site-packages,dist-packages,node_modules,.npm-cache,__pycache__,.tox}/**";
      const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "**/*.py"), ignore, undefined, token.token);
      if (signal.aborted) return [];
      const paths = new Set(files.map(file => file.fsPath));
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.isDirty && doc.languageId === "python" && doc.uri.scheme === "file" &&
            vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath === root) paths.add(doc.uri.fsPath);
      }
      if (!paths.size) return [];
      const result = await this.request<{ routes: FlaskRoute[] }>(folder.uri, [root],
        { action: "routes", files: [...paths] }, signal);
      if (!signal.aborted && revision === this.revision) this.routeLists.set(root, result.routes);
      return result.routes;
    } finally {
      signal.removeEventListener("abort", cancel);
      token.dispose();
    }
  }

  async findRoute(): Promise<SampleForm | undefined> {
    const activity = this.tracingSignal();
    const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === "file");
    if (!folders?.length) throw new Error("Open your Flask project folder to find its routes.");
    const choice = await pickRoute(async cancelled => {
      const signal = AbortSignal.any([activity, cancelled]);
      const routes: FlaskRoute[] = [];
      for (const folder of folders) {
        if (signal.aborted) return [];
        routes.push(...await this.routesIn(folder, signal));
      }
      return routes.sort((a, b) => a.path.localeCompare(b.path));
    });
    if (choice && !activity.aborted) return this.select(vscode.Uri.file(choice.file), choice.line, undefined, choice);
  }

  async pick(editor?: vscode.TextEditor): Promise<SampleForm | undefined> {
    const activity = this.tracingSignal();
    const file = editor?.document.languageId === "python" && editor.document.uri.scheme === "file"
      ? editor.document.uri : (await vscode.window.showOpenDialog({
        title: "Open a Python file", filters: { Python: ["py"] }, canSelectMany: false,
      }))?.[0];
    if (!file || activity.aborted) return;
    const root = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath ?? path.dirname(file.fsPath);
    this.cancel();
    const active = this.active = new AbortController();
    let selected;
    try {
      const listing = await this.request<{ functions?: { name: string; line: number }[]; issue?: SampleIssue }>(
        file, [root], { action: "functions", line: 1 }, active.signal);
      if (active.signal.aborted) return;
      if (!listing.functions?.length) throw new Error(listing.issue?.message ?? "There are no supported functions in this file.");
      selected = await vscode.window.showQuickPick(listing.functions.map(item => ({
        label: item.name, description: "Line " + item.line, line: item.line,
      })), { title: "Pick a function to try" });
      if (active.signal.aborted) return;
    } finally {
      if (this.active === active) this.active = undefined;
    }
    if (!selected || activity.aborted) return;
    if (!editor || editor.document.uri.fsPath !== file.fsPath) await vscode.window.showTextDocument(file);
    if (!activity.aborted) return this.select(file, selected.line, undefined, "function");
  }

  async select(uri?: vscode.Uri, line?: number, version?: number,
    mode?: "demo" | "function" | RouteChoice): Promise<SampleForm | undefined> {
    this.cancel();
    const active = this.active = new AbortController();
    const editor = vscode.window.activeTextEditor;
    const file = uri ?? editor?.document.uri;
    if (!file || file.scheme !== "file") throw new Error("Open a Python file, or try the demo.");
    try {
      const document = await vscode.workspace.openTextDocument(file);
      if (document.languageId !== "python") throw new Error("Open a Python file, or try the demo.");
      if (version !== undefined && document.version !== version) throw new Error("The file changed. Click Try with JSON again.");
      const onEditor = document === editor?.document;
      const targetLine = line ?? ((onEditor ? editor.selection.active.line : 0) + 1);
      const selected = line === undefined && onEditor && !editor.selection.isEmpty
        ? document.getText(editor.selection).trim() : undefined;
      const demo = mode === "demo";
      const roots = this.roots(file, demo);
      const response = await this.request<{ target?: Description; issue?: SampleIssue }>(
        file, roots, { action: "describe", line: targetLine }, active.signal);
      if (active.signal.aborted) return;
      if (!response.target) throw new Error(response.issue?.message ?? "Couldn't find the Python function.");
      const { routes: local, view, bodyExample, ...target } = response.target;
      const form: SampleForm = { ...target, id: randomUUID() };
      if (mode !== "function") {
        // A blueprint can be mounted under a different prefix, or more than once.
        const folder = !mode && (local.length || view) ? vscode.workspace.getWorkspaceFolder(file) : undefined;
        const matches = folder ? (await this.routesIn(folder, active.signal)).filter(candidate =>
          candidate.line === target.line && !path.relative(candidate.file, target.file)) : [];
        if (active.signal.aborted) return;
        const routes = matches.length ? matches : local;
        let route: RouteChoice | undefined = typeof mode === "object" ? mode : routes[0];
        if (routes.length > 1 && typeof mode !== "object") {
          const picked = await vscode.window.showQuickPick(routes.map(item => ({
            label: item.methods.join(", ") + " " + item.path, route: item,
          })), { title: "Choose a route to try" });
          if (!picked) return;
          route = picked.route;
        }
        if (route) {
          if (route.name !== target.name) throw new Error("The handler changed. Find the route again.");
          if (matches.length || typeof mode === "object") this.indexedAt.set(form, this.revision);
          form.route = { path: route.path, methods: route.methods, method: route.method ?? route.methods[0],
            url: route.url ?? exampleUrl(route.path), example: bodyExample };
        }
      }
      if (selected && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(selected)) {
        form.watch = selected;
        if (targetLine > form.line && targetLine <= form.endLine) form.watchLine = targetLine;
      }
      if (demo) {
        form.demo = JSON.parse(await readFile(this.context.asAbsolutePath("demo/sample.json"), "utf8")) as SampleForm["demo"];
      }
      if (active.signal.aborted) return;
      return form;
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  async play(form: SampleForm, input: SampleInput): Promise<{ trace: TraceSnapshot; roots: string[] } | undefined> {
    this.cancel();
    const active = this.active = new AbortController();
    const file = vscode.Uri.file(form.file);
    const roots = this.roots(file, !!form.demo);
    try {
      let line = form.line;
      const folder = this.indexedAt.has(form) ? vscode.workspace.getWorkspaceFolder(file) : undefined;
      const method = input.route?.method;
      if (folder && method && (this.indexedAt.get(form) !== this.revision || !this.routeLists.has(folder.uri.fsPath))) {
        const routes = await this.routesIn(folder, active.signal);
        if (active.signal.aborted) return;
        const current = routes.filter(item => item.name === form.name && !path.relative(item.file, form.file) &&
          item.path === form.route?.path && item.methods.includes(method));
        const match = current.length === 1 ? current[0] : current.find(item => item.line === form.line);
        if (!match) {
          throw new Error("The route changed. Choose Change route to pick it again.");
        }
        line = match.line;
      }
      const trace = await this.request<TraceSnapshot>(file, roots, {
        ...input, line, name: form.name,
        route: input.route && form.route ? { ...input.route, path: form.route.path } : undefined,
      }, active.signal);
      if (!active.signal.aborted) return { trace, roots };
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  private async request<T>(uri: vscode.Uri, roots: string[], options: object, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new Error("Sample cancelled.");
    const overlays: Record<string, string> = Object.create(null);
    let size = 0;
    for (const document of vscode.workspace.textDocuments) {
      if (!document.isDirty || document.languageId !== "python" || document.uri.scheme !== "file") continue;
      const file = document.uri.fsPath;
      if (!roots.some((root) => {
        const relative = path.relative(root, file);
        return relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
      })) continue;
      const source = document.getText();
      size += source.length;
      if (size > 8_000_000) throw new Error("Save some of your open Python files, then try again.");
      overlays[file] = source;
    }
    return this.reader.read<T>(uri, roots, { ...options, overlays }, signal);
  }

  cancel(): void { this.active?.abort(); }
  dispose(): void {
    this.cancel();
    this.routeWatch?.dispose();
    this.routeLists.clear();
  }
}
