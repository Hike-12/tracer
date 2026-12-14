import path from "node:path";
import * as vscode from "vscode";

interface PythonCommand {
  executable: string;
  args?: string[];
}

interface EnvironmentsApi {
  getEnvironment(uri: vscode.Uri): Promise<{ execInfo: { run: PythonCommand; activatedRun?: PythonCommand } } | undefined>;
}

interface PythonApi {
  environments: {
    getActiveEnvironmentPath(uri: vscode.Uri): { path: string };
    resolveEnvironment(environment: { path: string }): Promise<{ executable: { uri?: vscode.Uri } } | undefined>;
  };
}

async function selectedInterpreter(uri: vscode.Uri): Promise<PythonCommand | undefined> {
  const environments = vscode.extensions.getExtension<EnvironmentsApi>("ms-python.vscode-python-envs");
  try {
    const api = await environments?.activate();
    const environment = await api?.getEnvironment(uri);
    const info = environment?.execInfo;
    if (info?.activatedRun?.executable) return info.activatedRun;
    if (info?.run?.executable) return info.run;
  } catch {
    // Older environments can still be resolved by the Python extension.
  }
  try {
    const python = await vscode.extensions.getExtension<PythonApi>("ms-python.python")?.activate();
    const active = python?.environments.getActiveEnvironmentPath(uri);
    const resolved = active && await python?.environments.resolveEnvironment(active);
    const executable = resolved?.executable.uri?.fsPath;
    return executable ? { executable } : undefined;
  } catch {
    return undefined;
  }
}

function expandPath(value: string | undefined, root: string): string | undefined {
  return value?.trim().replace(/^"(.+)"$/, "$1").replaceAll("${workspaceFolder}", root)
    .replaceAll("${userHome}", process.env.USERPROFILE ?? process.env.HOME ?? "");
}

export async function resolvePython(uri: vscode.Uri, root: string): Promise<PythonCommand> {
  const override = expandPath(vscode.workspace.getConfiguration("inlinetrace", uri).get<string>("pythonPath"), root);
  if (override) {
    // An explicit choice must never silently run the app in a different environment.
    return { executable: /[\\/]/.test(override) ? path.resolve(root, override) : override };
  }

  const selected = await selectedInterpreter(uri);
  if (selected) {
    return selected;
  }

  const platformPath = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python3"];
  const configuredPath = expandPath(vscode.workspace.getConfiguration("python", uri).get<string>("defaultInterpreterPath"), root);
  const environments = [
    configuredPath ? path.resolve(root, configuredPath) : undefined,
    path.join(root, ".venv"),
    process.env.VIRTUAL_ENV,
    process.env.CONDA_PREFIX,
  ];
  for (const candidate of environments) {
    if (!candidate) {
      continue;
    }
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(candidate));
      const executable = stat.type & vscode.FileType.Directory
        ? path.join(candidate, ...(candidate === process.env.CONDA_PREFIX && process.platform === "win32" ? ["python.exe"] : platformPath))
        : candidate;
      if ((await vscode.workspace.fs.stat(vscode.Uri.file(executable))).type & vscode.FileType.File) {
        return { executable };
      }
    } catch {
      // Continue with the next available interpreter.
    }
  }
  return { executable: configuredPath && !/[\\/]/.test(configuredPath) ? configuredPath : process.platform === "win32" ? "python" : "python3" };
}
