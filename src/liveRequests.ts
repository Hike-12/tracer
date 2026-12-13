import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { resolvePython } from "./pythonEnvironment";
import { serverCommand } from "./serverCommand";
import type { TraceRun, TraceSnapshot } from "./traceStore";

interface SavedRun {
  id: string;
  durationMs: number;
  receivedAt: number;
}

interface RequestSummary extends SavedRun {
  kind?: "request";
  method: string;
  path: string;
  status: number;
}

export type RunSummary = RequestSummary | (SavedRun & { kind: "sample" | "file" | "test"; label: string;
  outcome: TraceSnapshot["outcome"]; status?: number });

export function runLabel(row: RunSummary): string {
  return "label" in row ? row.label : row.method + " " + row.path;
}

export function runStatus(row: RunSummary): string {
  if (!("label" in row)) return row.status ? String(row.status) : "No response";
  if (row.status) return "HTTP " + row.status;
  return row.outcome === "completed" ? "Done" : row.outcome === "timeout" ? "Timed out" : "Stopped";
}

export interface LiveRequestView {
  state: "stopped" | "starting" | "on" | "off";
  mode?: "task" | "terminal";
  history: ReadonlyArray<RunSummary>;
  error?: string;
}

export interface RunRecord {
  run: TraceRun;
  trace: TraceSnapshot;
}

type Server = { mode: "task"; execution: vscode.TaskExecution } | { mode: "terminal"; terminal: vscode.Terminal };

interface Session {
  directory: string;
  root: string;
  server: Server;
  timer: NodeJS.Timeout;
  includeLibraries: boolean;
  enabled: boolean;
}

const historyLimit = 100;
const captureName = /^[a-f0-9]{32}\.json$/;
const historyName = /^\d{13}-[a-f0-9]{32}\.trace$/;

export class LiveRequests implements vscode.Disposable {
  private readonly folder?: string;
  private readonly listeners: vscode.Disposable;
  private readonly initialized: Promise<void>;
  private history: RunSummary[] = [];
  private session?: Session;
  private busy = false;
  private polling = false;
  private error?: string;
  private historyError?: string;
  private startingTask?: { id: string; ended: boolean; error?: string };
  private readonly pending = new Set<Session>();
  private queue: Promise<unknown> = Promise.resolve();
  private captureUpdate = Promise.resolve();

  constructor(private readonly context: vscode.ExtensionContext, private readonly changed: (record?: RunRecord) => void,
    private enabled = true) {
    const storage = context.storageUri ?? context.globalStorageUri;
    this.folder = storage && path.join(storage.fsPath, "requests");
    this.initialized = this.load();
    this.listeners = vscode.Disposable.from(
      vscode.tasks.onDidEndTaskProcess(({ execution, exitCode }) => {
        this.taskEnded(execution, exitCode && exitCode !== 130 ?
          "Server stopped. Open the InlineTrace task terminal to see the output." : undefined);
      }),
      vscode.tasks.onDidEndTask(({ execution }) => this.taskEnded(execution)),
      vscode.window.onDidCloseTerminal((terminal) => {
        const server = this.session?.server;
        if (server?.mode === "terminal" && server.terminal === terminal) this.endSession();
      }),
    );
  }

  get view(): LiveRequestView {
    return { history: this.history, error: this.error ?? this.historyError, mode: this.session?.server.mode, state: !this.session
      ? this.busy ? "starting" : "stopped" : this.session.enabled && this.enabled ? "on" : "off" };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private filename(row: RunSummary): string {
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
          const separator = buffer.subarray(0, bytesRead).indexOf(10);
          if (separator < 0 || separator + 1 === bytesRead) continue;
          const row = JSON.parse(buffer.toString("utf8", 0, separator)) as RunSummary;
          if (`${row.receivedAt}-${row.id}.trace` === name && Number.isFinite(row.durationMs) &&
              ("label" in row ? typeof row.label === "string" && ["sample", "file", "test"].includes(row.kind) :
                typeof row.path === "string" && typeof row.method === "string" && Number.isFinite(row.status))) this.history.push(row);
        } catch {
          // Skip incomplete headers after an interrupted session.
        } finally {
          await file.close();
        }
      }
      this.changed();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.error = "Couldn't load saved runs.";
        this.changed();
      }
    }
  }

  private async collect(session: Session): Promise<void> {
    await this.initialized;
    for (const name of (await readdir(session.directory)).filter((entry) => captureName.test(entry))) {
      const staged = path.join(session.directory, name);
      let transferred = false;
      try {
        const serialized = await readFile(staged, "utf8");
        let capture: { id: string; receivedAt: number; snapshot: TraceSnapshot } | undefined;
        try {
          if (serialized.length <= 16 * 1024 * 1024) capture = JSON.parse(serialized) ?? undefined;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (!capture) {
          transferred = true;
          continue;
        }
        const { id, receivedAt, snapshot } = capture;
        const request = snapshot?.result;
        if (name !== `${id}.json` || !Number.isSafeInteger(receivedAt) || String(receivedAt).length !== 13 ||
            request?.kind !== "request" || typeof request.path !== "string" || typeof request.method !== "string" ||
            this.history.some((item) => item.id === id)) {
          transferred = true;
          continue;
        }
        const row: RequestSummary = { id, receivedAt, method: request.method, path: request.path.slice(0, 500),
          status: request.status, durationMs: request.durationMs };
        const record: RunRecord = {
          run: { id, file: request.file, line: request.line, label: `${request.method} ${request.path}`,
            roots: [session.root], includeLibraries: session.includeLibraries, recordedAt: receivedAt },
          trace: snapshot,
        };
        await this.persist(row, record);
        transferred = true;
        this.changed(record);
      } finally {
        if (transferred) await rm(staged, { force: true });
      }
    }
    await this.trim();
  }

  private async persist(row: RunSummary, record: RunRecord): Promise<void> {
    const file = this.filename(row);
    const temp = file + ".tmp";
    await mkdir(this.folder!, { recursive: true });
    try {
      await writeFile(temp, `${JSON.stringify(row)}\n${JSON.stringify(record)}\n`, { mode: 0o600 });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
    this.history.unshift(row);
    this.history.sort((a, b) => b.receivedAt - a.receivedAt);
  }

  private async trim(): Promise<void> {
    const oldRuns = this.history.slice(historyLimit);
    for (const old of oldRuns) {
      await rm(this.filename(old), { force: true });
      this.history = this.history.filter((row) => row.id !== old.id);
    }
    if (oldRuns.length) this.changed();
  }

  async save(record: RunRecord): Promise<void> {
    if (!this.folder) return;
    await this.initialized;
    return this.enqueue(async () => {
      const request = record.trace.result?.kind === "request" ? record.trace.result : undefined;
      const common = { id: record.run.id, receivedAt: Date.now(), durationMs: record.trace.durationMs ?? 0 };
      const row: RunSummary = request ? { ...common, method: request.method, path: request.path.slice(0, 500), status: request.status }
        : { ...common, kind: record.trace.sample ? "sample" : record.trace.result?.kind === "test" ? "test" : "file",
          outcome: record.trace.outcome, status: record.trace.sample?.route?.status, label: record.run.label.slice(0, 300) };
      await this.persist(row, record);
      this.changed();
      await this.trim();
    });
  }

  async read(id: string): Promise<RunRecord | undefined> {
    await this.initialized;
    return this.enqueue(async () => {
      const row = this.history.find((item) => item.id === id);
      if (!row) return;
      try {
        const data = await readFile(this.filename(row), "utf8");
        const record = JSON.parse(data.slice(data.indexOf("\n") + 1)) as RunRecord;
        if (record?.run?.id !== row.id || !record.trace?.files) throw new SyntaxError("Invalid request record");
        record.run.recordedAt ??= row.receivedAt;
        return record;
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.history = this.history.filter((item) => item.id !== row.id);
        this.historyError = "A saved run couldn't be opened and was removed from the list.";
        this.changed();
        return;
      }
    });
  }

  async remove(id?: string): Promise<void> {
    await this.initialized;
    return this.enqueue(async () => {
      const rows = id ? this.history.filter((item) => item.id === id) : this.history;
      try {
        for (const row of rows) {
          await rm(this.filename(row), { force: true });
          this.history = this.history.filter((item) => item.id !== row.id);
        }
      } finally {
        this.changed();
      }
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
    await this.transition(async () => {
      const session = this.session;
      if (!session) {
        await this.start();
        return;
      }
      session.enabled = !session.enabled;
      try {
        await this.updateCapture(session);
      } catch (error) {
        session.enabled = !session.enabled;
        throw error;
      }
    });
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (this.session) await this.updateCapture(this.session);
  }

  private updateCapture(session: Session): Promise<void> {
    const update = this.captureUpdate.then(async () => {
      if (this.session !== session) return;
      const marker = path.join(session.directory, "capture");
      if (this.enabled && session.enabled) await writeFile(marker, randomUUID(), { mode: 0o600 });
      else await rm(marker, { force: true });
    });
    this.captureUpdate = update.catch(() => undefined);
    return update;
  }

  async openTerminal(): Promise<void> {
    const server = this.session?.server;
    if (server?.mode === "terminal") {
      server.terminal.show();
      return;
    }
    if (server) {
      void vscode.window.showInformationMessage("Stop the InlineTrace server task before opening a tracing terminal.");
      return;
    }
    await this.transition(async () => {
      const folder = await this.chooseFolder();
      if (!folder) return;
      const session = await this.launch(folder, (env) => ({ mode: "terminal",
        terminal: vscode.window.createTerminal({ name: "InlineTrace", cwd: folder.uri, env }) }));
      if (session?.server.mode === "terminal") session.server.terminal.show();
    });
  }

  private async transition(action: () => Promise<void>): Promise<void> {
    if (!this.enabled) {
      void vscode.window.showInformationMessage("Turn InlineTrace on to record requests.");
      return;
    }
    if (this.busy) return;
    if (!this.folder || !vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage("Open a trusted project folder to record local requests.");
      return;
    }
    this.busy = true;
    this.error = undefined;
    this.changed();
    try {
      await action();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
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
    const launch = input && serverCommand(input);
    if (!launch) return;
    const explicit = launch.executable;
    const python = explicit ? { executable: /[\\/]/.test(explicit) ? path.resolve(folder.uri.fsPath, explicit) : explicit }
      : await resolvePython(folder.uri, folder.uri.fsPath);
    const startup = { id: randomUUID(), ended: false, error: undefined as string | undefined };
    this.startingTask = startup;
    try {
      await this.launch(folder, async (env) => {
        const task = new vscode.Task(
          { type: "inlinetrace", session: startup.id }, folder, "Local Python server", "InlineTrace",
          new vscode.ProcessExecution(python.executable, [...(python.args ?? []), ...launch.args], {
            cwd: folder.uri.fsPath, env,
          }), [],
        );
        task.presentationOptions = { reveal: vscode.TaskRevealKind.Never, focus: false,
          panel: vscode.TaskPanelKind.Dedicated };
        return { mode: "task", execution: await vscode.tasks.executeTask(task) };
      });
      if (startup.ended) this.endSession(startup.error);
      await this.context.workspaceState.update(key, input);
    } finally {
      this.startingTask = undefined;
    }
  }

  private async launch(folder: vscode.WorkspaceFolder,
    start: (env: Record<string, string>) => Server | Promise<Server>): Promise<Session | undefined> {
    const directory = await mkdtemp(path.join(os.tmpdir(), "inlinetrace-server-"));
    let session: Session;
    try {
      const includeLibraries = vscode.workspace.getConfiguration("inlinetrace", folder.uri).get("includeLibraries", false);
      const options = { directory, roots: [folder.uri.fsPath], includeLibraries };
      await copyFile(this.context.asAbsolutePath("runners/live_site.py"), path.join(directory, "sitecustomize.py"));
      await writeFile(path.join(directory, "capture"), randomUUID(), { mode: 0o600 });
      if (!this.enabled) {
        await rm(directory, { recursive: true, force: true });
        return;
      }
      const server = await start({
        PYTHONPATH: [directory, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
        PYTHONDONTWRITEBYTECODE: "1",
        INLINETRACE_RUNNERS: this.context.asAbsolutePath("runners"),
        INLINETRACE_LIVE: JSON.stringify(options),
      });
      session = {
        directory, root: folder.uri.fsPath, server, includeLibraries, enabled: true,
        timer: setInterval(() => this.poll(session), 250),
      };
      this.session = session;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    if (!this.enabled) await this.updateCapture(session);
    return session;
  }

  private prompt(value?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
      title: "Local Python server command", value,
      prompt: "Enter your usual command. InlineTrace uses the selected Python environment unless you specify an executable.",
      placeHolder: "python start_market_dashboard.py", ignoreFocusOut: true,
      validateInput: (input) => serverCommand(input) ? undefined :
        "Enter a Python script, Python module, or server command. For shell commands, use Open Tracing Terminal.",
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
    void this.enqueue(async () => {
      await this.collect(session);
      for (const previous of this.pending) await this.drain(previous);
      this.setHistoryError(undefined);
    }).catch(() => this.setHistoryError("Local history is temporarily unavailable. InlineTrace will retry saving requests."))
      .finally(() => { this.polling = false; });
  }

  private async close(session: Session): Promise<void> {
    clearInterval(session.timer);
    this.pending.add(session);
    await this.enqueue(() => this.drain(session)).catch(() => {
      this.setHistoryError("Some requests are pending. InlineTrace will try saving them again when capture restarts.");
    });
  }

  private async drain(session: Session): Promise<void> {
    if (!this.pending.has(session)) return;
    await this.collect(session);
    await rm(session.directory, { recursive: true, force: true });
    this.pending.delete(session);
  }

  private setHistoryError(error: string | undefined): void {
    if (this.historyError === error) return;
    this.historyError = error;
    this.changed();
  }

  private taskEnded(execution: vscode.TaskExecution, error?: string): void {
    const server = this.session?.server;
    if (server?.mode === "task" && server.execution.task.definition.session === execution.task.definition.session) {
      this.endSession(error);
    } else if (this.startingTask && this.startingTask.id === execution.task.definition.session) {
      this.startingTask.ended = true;
      this.startingTask.error ??= error;
    }
  }

  private endSession(error?: string): void {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    this.error = error;
    void this.close(session).catch(() => undefined);
    this.changed();
  }

  dispose(): void {
    this.listeners.dispose();
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    if (session.server.mode === "task") session.server.execution.terminate();
    else session.server.terminal.dispose();
    void this.close(session).catch(() => undefined);
  }
}
