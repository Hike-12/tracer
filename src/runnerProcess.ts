import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { TraceSnapshot } from "./traceStore";

export interface RunnerCommand {
  executable: string;
  args: string[];
}

export function runTrace(
  command: RunnerCommand,
  file: string,
  root: string,
  workspaceRoots: string[],
  timeoutMs: number,
  includeLibraries: boolean,
  signal: AbortSignal,
  onSnapshot: (snapshot: TraceSnapshot) => void,
  input?: string,
): Promise<TraceSnapshot["outcome"] | "cancelled"> {
  if (signal.aborted) {
    return Promise.resolve("cancelled");
  }
  const prefix = `inlinetrace-${randomUUID()} `;
  const child = spawn(command.executable, [
    ...command.args, file, JSON.stringify(workspaceRoots), String(timeoutMs), includeLibraries ? "1" : "0",
  ], {
    cwd: root,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      ...process.env,
      INLINETRACE_PREFIX: prefix,
      PYTHONIOENCODING: "utf-8",
      PYTHONDONTWRITEBYTECODE: "1",
      NODE_DISABLE_COMPILE_CACHE: "1",
    },
  });
  child.stdin.on("error", () => {
    // An interpreter can exit before it reads the request.
  });
  child.stdin.end(input, "utf8");

  return new Promise((resolve, reject) => {
    const reader = createInterface({ input: child.stdout });
    let outcome: TraceSnapshot["outcome"] | undefined;
    let settled = false;

    function cleanup(): boolean {
      if (settled) {
        return false;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      reader.close();
      child.stdout.destroy();
      return true;
    }

    function finish(result: TraceSnapshot["outcome"] | "cancelled"): void {
      if (cleanup()) {
        resolve(result);
      }
    }

    function cancel(): void {
      child.kill("SIGKILL");
      finish("cancelled");
    }

    // Let the runner flush its own deadline snapshot before the hard stop.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish("timeout");
    }, timeoutMs + 350);
    signal.addEventListener("abort", cancel, { once: true });
    reader.on("line", (line) => {
      if (!line.startsWith(prefix)) {
        return;
      }
      let snapshot: TraceSnapshot;
      try {
        snapshot = JSON.parse(line.slice(prefix.length)) as TraceSnapshot;
      } catch {
        return;
      }
      outcome = snapshot.outcome;
      onSnapshot(snapshot);
    });
    child.on("error", (error) => {
      if (cleanup()) {
        reject(error);
      }
    });
    child.on("close", (code) => {
      if (code === 124) {
        finish("timeout");
      } else if (!outcome && cleanup()) {
        reject(new Error("The runner exited before returning trace data. Check the configured interpreter."));
      } else {
        finish(outcome === "running" ? (code === 0 ? "completed" : "error") : outcome ?? "error");
      }
    });
  });
}
