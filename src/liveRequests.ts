import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { resolvePython } from "./pythonEnvironment";
import type { TraceRun, TraceSnapshot } from "./traceStore";

export interface RequestSummary {
  id: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  receivedAt: number;
}

export interface LiveRequestView {
  state: "stopped" | "starting" | "on" | "off";
  history: ReadonlyArray<RequestSummary>;
  error?: string;
}

export interface RequestRecord {
  run: TraceRun;
  trace: TraceSnapshot;
}

interface Session {
  directory: string;
  root: string;
  execution: vscode.TaskExecution;
  timer: NodeJS.Timeout;
  includeLibraries: boolean;
  enabled: boolean;
}

const historyLimit = 100;
const captureName = /^[a-f0-9]{32}\.json$/;
const historyName = /^\d{13}-[a-f0-9]{32}\.trace$/;

export function serverCommand(input: string): { framework: string; args: string[] } | undefined {
  const tokens = /(?:[^\s"']|"[^"]*"|'[^']*')+/g;
  const parts = input.trim().match(tokens) ?? [];
  if (!parts.length || input.replace(tokens, "").trim()) return;
  const words = parts.map((part) => part.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
  if (words.some((word) => /^(?:[|&<>;]+)$/.test(word))) return;
  if (/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(words[0]))) words.shift();
  const args = words[0] === "-m" ? words.slice(1) : words;
  if (args[0] === "uvicorn" || args[0] === "flask") return { framework: args[0], args: ["-m", ...args] };
  if (args[0] === "django" && args[1] === "runserver") return { framework: "django", args: ["-m", ...args] };
  if (args[0]?.endsWith(".py")) return { framework: args[1] === "runserver" ? "django" : "flask", args };
  return undefined;
}

export class LiveRequests implements vscode.Disposable {
  private readonly folder?: string;
  private readonly endTask: vscode.Disposable;
  private readonly initialized: Promise<void>;
  private history: RequestSummary[] = [];
  private session?: Session;
  private busy = false;
  private polling = false;
  private error?: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly context: vscode.ExtensionContext, private readonly changed: (record?: RequestRecord) => void) {
    this.folder = context.storageUri && path.join(context.storageUri.fsPath, "requests");
    this.initialized = this.load();
    this.endTask = vscode.tasks.onDidEndTaskProcess((event) => {
      const session = this.session;
      if (session && session.execution === event.execution) {
        this.session = undefined;
        if (event.exitCode) this.error = "Server stopped. Check the InlineTrace server terminal for details.";
        void this.close(session).catch(() => undefined);
        this.changed();
      }
    });
  }

  get view(): LiveRequestView {
    return { history: this.history, error: this.error, state: !this.session
      ? this.busy ? "starting" : "stopped" : this.session.enabled ? "on" : "off" };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private filename(row: RequestSummary): string {
    return path.join(this.folder!, `${row.receivedAt}-${row.id}.trace`);
  }

  private async load(): Promise<void> {
    if (!this.folder) return;
    try {
      const entries = (await readdir(this.folder)).filter((entry) => historyName.test(entry)).sort().reverse();
      for (const name of entries.slice(0, historyLimit)) {
        const file = await open(path.join(this.folder, name), "r");
        try {
          const buffer = Buffer.alloc(8192);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          const row = JSON.parse(buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0]) as RequestSummary;
          if (`${row.receivedAt}-${row.id}.trace` === name) this.history.push(row);
        } catch {
          // Skip incomplete headers after an interrupted session.
        } finally {
          await file.close();
        }
      }
      this.changed();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.error = "Local request history could not be loaded.";
        this.changed();
      }
    }
  }

  private async collect(session: Session): Promise<void> {
    await this.initialized;
    for (const name of (await readdir(session.directory)).filter((entry) => captureName.test(entry))) {
      const staged = path.join(session.directory, name);
      try {
        const serialized = await readFile(staged, "utf8");
        if (serialized.length > 16 * 1024 * 1024) continue;
        const { id, receivedAt, snapshot } = JSON.parse(serialized) as {
          id: string; receivedAt: number; snapshot: TraceSnapshot;
        };
        const request = snapshot?.result;
        if (name !== `${id}.json` || !Number.isSafeInteger(receivedAt) || String(receivedAt).length !== 13 ||
            request?.kind !== "request" || typeof request.path !== "string" || typeof request.method !== "string") continue;
        const row: RequestSummary = { id, receivedAt, method: request.method, path: request.path.slice(0, 500),
          status: request.status, durationMs: request.durationMs };
        const record: RequestRecord = {
          run: { id, file: request.file, line: request.line, label: `${request.method} ${request.path}`,
            roots: [session.root], includeLibraries: session.includeLibraries },
          trace: snapshot,
        };
        await mkdir(this.folder!, { recursive: true });
        await writeFile(this.filename(row), `${JSON.stringify(row)}\n${JSON.stringify(record)}`, { mode: 0o600 });
        this.history.unshift(row);
        this.history.sort((a, b) => b.receivedAt - a.receivedAt);
        for (const old of this.history.splice(historyLimit)) await rm(this.filename(old), { force: true });
        this.changed(record);
      } finally {
        await rm(staged, { force: true });
      }
    }
  }

  async read(id: string): Promise<RequestRecord | undefined> {
    await this.initialized;
    return this.enqueue(async () => {
      const row = this.history.find((item) => item.id === id);
      if (!row) return;
      const data = await readFile(this.filename(row), "utf8");
      return JSON.parse(data.slice(data.indexOf("\n") + 1)) as RequestRecord;
    });
  }

  async remove(id?: string): Promise<void> {
    await this.initialized;
    return this.enqueue(async () => {
      const rows = id ? this.history.filter((item) => item.id === id) : this.history;
      for (const row of rows) await rm(this.filename(row), { force: true });
      this.history = id ? this.history.filter((item) => item.id !== id) : [];
      this.changed();
    });
  }

  private async chooseFolder(): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file") ?? [];
    if (folders.length === 1) return folders[0];
    if (folders.length > 1) {
      const selected = await vscode.window.showQuickPick(folders.map((folder) => ({
        label: folder.name, description: folder.uri.fsPath, folder,
      })), { title: "Choose the folder for your Python server" });
      return selected?.folder;
    }
    return undefined;
  }

  async toggle(): Promise<void> {
    if (this.busy) return;
    if (!this.folder || !vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage("Open a trusted project folder to record local requests.");
      return;
    }
    this.busy = true;
    this.error = undefined;
    this.changed();
    try {
      const session = this.session;
      if (session) {
        const marker = path.join(session.directory, "capture");
        if (session.enabled) await rm(marker, { force: true });
        else await writeFile(marker, randomUUID(), { mode: 0o600 });
        session.enabled = !session.enabled;
      } else {
        await this.start();
      }
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  private async start(): Promise<void> {
    const folder = await this.chooseFolder();
    if (!folder) return;
    const key = `serverCommand:${folder.uri.toString()}`;
    const input = this.context.workspaceState.get<string>(key) ?? await this.prompt();
    const command = input && serverCommand(input);
    if (!command) return;
    const directory = await mkdtemp(path.join(os.tmpdir(), "inlinetrace-server-"));
    let launched = false;
    try {
      const includeLibraries = vscode.workspace.getConfiguration("inlinetrace", folder.uri).get("includeLibraries", false);
      const options = { directory, roots: [folder.uri.fsPath], includeLibraries, framework: command.framework };
      const bootstrap = [
        "import json, os, sys",
        "sys.path.insert(0, os.environ['INLINETRACE_RUNNERS'])",
        "try:",
        "    from live_trace import install",
        "    install(json.loads(os.environ['INLINETRACE_LIVE']))",
        "except Exception as error:",
        "    raise SystemExit(f'InlineTrace could not start the capture hook: {error}') from error",
        "finally:",
        "    sys.path.remove(os.environ['INLINETRACE_RUNNERS'])",
        "",
      ].join("\n");
      await writeFile(path.join(directory, "sitecustomize.py"), bootstrap, { mode: 0o600 });
      await writeFile(path.join(directory, "capture"), randomUUID(), { mode: 0o600 });
      const python = await resolvePython(folder.uri, folder.uri.fsPath);
      const task = new vscode.Task(
        { type: "inlinetrace", session: randomUUID() }, folder, "Local Python server", "InlineTrace",
        new vscode.ProcessExecution(python.executable, [...(python.args ?? []), "-B", ...command.args], {
          cwd: folder.uri.fsPath,
          env: {
            PYTHONPATH: [directory, folder.uri.fsPath, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
            PYTHONDONTWRITEBYTECODE: "1",
            INLINETRACE_RUNNERS: this.context.asAbsolutePath("runners"),
            INLINETRACE_LIVE: JSON.stringify(options),
          },
        }), [],
      );
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Never, focus: false,
        panel: vscode.TaskPanelKind.Dedicated };
      const execution = await vscode.tasks.executeTask(task);
      const session: Session = {
        directory, root: folder.uri.fsPath, execution, includeLibraries, enabled: true,
        timer: setInterval(() => this.poll(session), 250),
      };
      this.session = session;
      launched = true;
      await this.context.workspaceState.update(key, input);
    } finally {
      if (!launched) await rm(directory, { recursive: true, force: true });
    }
  }

  private prompt(value?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
      title: "Local Python server command", value,
      prompt: "Enter the command you normally run. InlineTrace uses the selected Python environment.",
      placeHolder: "uvicorn main:app --reload", ignoreFocusOut: true,
      validateInput: (input) => serverCommand(input) ? undefined : "Use a Uvicorn, Flask, or Django runserver command.",
    });
  }

  async changeCommand(): Promise<void> {
    const folder = await this.chooseFolder();
    if (!folder) return;
    const key = `serverCommand:${folder.uri.toString()}`;
    const input = await this.prompt(this.context.workspaceState.get(key));
    if (input) await this.context.workspaceState.update(key, input);
  }

  private poll(session: Session): void {
    if (this.polling) return;
    this.polling = true;
    void this.enqueue(() => this.collect(session)).catch(() => {
      this.error = "A request could not be saved to local history.";
      this.changed();
    }).finally(() => { this.polling = false; });
  }

  private async close(session: Session): Promise<void> {
    clearInterval(session.timer);
    await this.enqueue(async () => {
      try {
        await this.collect(session);
      } finally {
        await rm(session.directory, { recursive: true, force: true });
      }
    });
  }

  dispose(): void {
    this.endTask.dispose();
    if (this.session) {
      const session = this.session;
      this.session = undefined;
      session.execution.terminate();
      void this.close(session).catch(() => undefined);
    }
  }
}
