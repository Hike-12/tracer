import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type * as vscode from "vscode";
import { resolvePython } from "./pythonEnvironment";

const idleMs = 120_000;
const maxReply = 20 * 1024 * 1024;

// One isolated, sequential process for the editor and sample runner. Only parsed source
// is reused between requests. Replacing the interpreter or closing the window drops it.
export class SampleReader implements vscode.Disposable {
  private process?: ChildProcessWithoutNullStreams;
  private command?: string;
  private queue: Promise<void> = Promise.resolve();
  private idle?: NodeJS.Timeout;
  private disposed = false;

  constructor(private readonly script: string) {}

  read<T>(uri: vscode.Uri, roots: string[], options: object, signal?: AbortSignal): Promise<T> {
    const task = this.queue.then(async () => {
      if (this.disposed || signal?.aborted) throw new Error("Sample cancelled.");
      const python = await resolvePython(uri, roots[0]);
      if (this.disposed || signal?.aborted) throw new Error("Sample cancelled.");
      clearTimeout(this.idle);
      const command = JSON.stringify([python.executable, python.args, roots[0]]);
      if (!this.process || this.command !== command) {
        this.stop();
        const child = spawn(python.executable, [
          ...(python.args ?? []), "-I", "-S", "-B", "-u", "-X", "utf8", this.script, "--worker",
        ], { cwd: roots[0], windowsHide: true });
        child.stdout.setEncoding("utf8");
        child.stderr.resume();
        child.stdin.on("error", () => { if (this.process === child) this.stop(); });
        // A failed spawn can arrive after cancellation removed the exchange listeners.
        child.on("error", () => { if (this.process === child) this.process = undefined; });
        child.once("close", () => { if (this.process === child) this.process = undefined; });
        this.process = child;
        this.command = command;
      }
      try {
        const message = JSON.stringify({ ...options, file: uri.fsPath, roots });
        const timeout = "action" in options && options.action === "routes" ? 30_000 : 8_000;
        return await this.exchange<T>(this.process, message, timeout, signal);
      } finally {
        if (!this.disposed) this.idle = setTimeout(() => this.stop(), idleMs);
      }
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  private exchange<T>(child: ChildProcessWithoutNullStreams, message: string, timeout: number,
    signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let reply = "";
      const timer = setTimeout(() => fail("Reading the Python files took too long. Try a smaller input or folder."), timeout);
      const cancelled = () => fail("Sample cancelled.");
      const closed = () => fail("Python started but the sample reader stopped before it could reply.");
      const failed = () => fail("Couldn't start the Python interpreter. Choose Python 3.8 or newer in VS Code or set inlinetrace.pythonPath.");
      const cleanup = () => {
        clearTimeout(timer);
        child.off("error", failed);
        child.off("close", closed);
        child.stdout.off("data", read);
        signal?.removeEventListener("abort", cancelled);
      };
      const fail = (explanation: string) => {
        cleanup();
        this.stop();
        reject(new Error(explanation));
      };
      const read = (chunk: string) => {
        reply += chunk;
        if (reply.length > maxReply) return fail("This sample is too large to display. Try a smaller input.");
        if (!chunk.endsWith("\n")) return;
        try {
          const result = JSON.parse(reply);
          if (result.readerError) return fail(result.readerError);
          cleanup();
          resolve(result as T);
        } catch {
          fail("Couldn't read the sample result. Try a smaller input.");
        }
      };
      child.once("error", failed);
      child.once("close", closed);
      child.stdout.on("data", read);
      signal?.addEventListener("abort", cancelled, { once: true });
      child.stdin.write(message + "\n");
    });
  }

  private stop(): void {
    const child = this.process;
    this.process = undefined;
    child?.stdin.destroy();
    child?.kill();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.idle);
    this.stop();
  }
}
