import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { resolvePython } from "./pythonEnvironment";
import type { JsonValue, SampleIssue, TraceSnapshot } from "./traceStore";

export interface SampleForm {
  id: string;
  name: string;
  file: string;
  line: number;
  endLine: number;
  parameters: { name: string; required: boolean; variadic: boolean }[];
  example: Record<string, JsonValue>;
  watch?: string;
  watchLine?: number;
  demo?: { input: JsonValue; returns: JsonValue };
}

export interface SampleInput {
  input: string;
  argument?: string;
  returns: string;
  setValues?: { line: number; json: string };
}

interface Selection {
  form: SampleForm;
  uri: vscode.Uri;
  roots: string[];
}

export class SampleCommand implements vscode.Disposable {
  private active?: AbortController;
  private selected?: Selection;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async pick(editor?: vscode.TextEditor): Promise<SampleForm | undefined> {
    const file = editor?.document.languageId === "python" && editor.document.uri.scheme === "file"
      ? editor.document.uri : (await vscode.window.showOpenDialog({
        title: "Open a Python file", filters: { Python: ["py"] }, canSelectMany: false,
      }))?.[0];
    if (!file) return;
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
    if (!selected) return;
    if (!editor || editor.document.uri.fsPath !== file.fsPath) await vscode.window.showTextDocument(file);
    return this.select(file, selected.line);
  }

  async select(uri?: vscode.Uri, line?: number, version?: number, demo = false): Promise<SampleForm | undefined> {
    this.cancel();
    const active = this.active = new AbortController();
    const editor = vscode.window.activeTextEditor;
    const file = uri ?? editor?.document.uri;
    if (!file || file.scheme !== "file") throw new Error("Open a Python file, or try the demo.");
    const document = await vscode.workspace.openTextDocument(file);
    if (document.languageId !== "python") throw new Error("Open a Python file, or try the demo.");
    if (version !== undefined && document.version !== version) throw new Error("The file changed. Click Try with JSON again.");
    const onEditor = document === editor?.document;
    const targetLine = line ?? ((onEditor ? editor.selection.active.line : 0) + 1);
    const selected = line === undefined && onEditor && !editor.selection.isEmpty
      ? document.getText(editor.selection).trim() : undefined;
    const root = demo ? this.context.asAbsolutePath("demo")
      : vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath ?? path.dirname(file.fsPath);
    const roots = demo ? [root] : [...new Set([root, ...(vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath)])];
    try {
      const response = await this.request<{ target?: Omit<SampleForm, "id">; issue?: SampleIssue }>(
        file, roots, { action: "describe", line: targetLine }, active.signal);
      if (active.signal.aborted) return;
      if (!response.target) throw new Error(response.issue?.message ?? "Couldn't find the Python function.");
      const form = { ...response.target, id: randomUUID() };
      if (selected && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(selected)) {
        form.watch = selected;
        if (targetLine > form.line && targetLine <= form.endLine) form.watchLine = targetLine;
      }
      if (demo) {
        form.demo = JSON.parse(await readFile(this.context.asAbsolutePath("demo/sample.json"), "utf8")) as SampleForm["demo"];
      }
      if (active.signal.aborted) return;
      this.selected = { form, uri: file, roots };
      return form;
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  async play(id: string, input: SampleInput): Promise<{ trace: TraceSnapshot; form: SampleForm; roots: string[] } | undefined> {
    const target = this.selected;
    if (!target || target.form.id !== id) return;
    this.cancel();
    const active = this.active = new AbortController();
    try {
      const trace = await this.request<TraceSnapshot>(target.uri, target.roots, {
        ...input, line: target.form.line, name: target.form.name,
      }, active.signal);
      if (!active.signal.aborted) return { trace, form: target.form, roots: target.roots };
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  private async request<T>(uri: vscode.Uri, roots: string[], options: object, signal: AbortSignal): Promise<T> {
    const python = await resolvePython(uri, roots[0]);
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
    return new Promise<T>((resolve, reject) => {
      const child = execFile(python.executable, [...(python.args ?? []), "-I", "-S", "-B", "-X", "utf8",
        this.context.asAbsolutePath("runners/sample_trace.py")], {
        cwd: roots[0], encoding: "utf8", timeout: 8000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, signal,
      }, (error, stdout) => {
        if (error) {
          if (signal.aborted) {
            reject(new Error("Sample cancelled."));
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          reject(new Error(code === "ENOENT" ? "Choose an installed Python interpreter, then try again."
            : error.killed ? "The sample took too long. Try a smaller input."
            : "Couldn't read the sample. Check the selected Python interpreter."));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch {
          reject(new Error("Couldn't read the sample result. Try a smaller input."));
        }
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(JSON.stringify({ ...options, file: uri.fsPath, roots, overlays }), "utf8");
    });
  }

  cancel(): void { this.active?.abort(); }
  dispose(): void { this.cancel(); }
}
