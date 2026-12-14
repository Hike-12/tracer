import path from "node:path";
import * as vscode from "vscode";
import type { SampleReader } from "./sampleReader";

interface Definition {
  name: string;
  line: number;
  definitionLine: number;
}

export interface RequestTarget extends Definition {
  kind: "request";
  framework: "auto" | "asgi" | "django";
  path: string;
  methods: string[];
  parameterHints?: string[];
}

export type TraceTarget = RequestTarget | (Definition & { kind: "test" });
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Scalar = string | number | boolean;
export interface RequestPayload {
  method: string;
  path: string;
  pathParams: Record<string, Scalar>;
  query: string;
  headers: Record<string, string>;
  body?: Json;
}

const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE/i;
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "TRACE"];

export function registerCodeLens(reader: SampleReader, onDidChangeCodeLenses: vscode.Event<void>,
  tracingSignal: () => AbortSignal): vscode.Disposable {
  interface Lenses {
    targets: TraceTarget[];
    functions: { line: number; definitionLine: number; flask?: boolean }[];
  }
  const cache = new WeakMap<vscode.TextDocument, {
    version: number; lenses: Promise<Lenses>; rendered?: vscode.CodeLens[]; abort: AbortController; activity: AbortSignal;
  }>();

  async function parse(document: vscode.TextDocument, signal: AbortSignal): Promise<Lenses> {
    const source = document.getText();
    if (source.length > 4_000_000) {
      return { targets: [], functions: [] };
    }
    const root = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? path.dirname(document.uri.fsPath);
    return reader.read<Lenses>(document.uri, [root], {
      action: "lenses", line: 1, overlays: { [document.uri.fsPath]: source },
    }, signal);
  }

  const clearCache = onDidChangeCodeLenses(() => {
    for (const document of vscode.workspace.textDocuments) {
      cache.get(document)?.abort.abort();
      cache.delete(document);
    }
  });
  const provider = vscode.languages.registerCodeLensProvider({ language: "python", scheme: "file" }, {
    onDidChangeCodeLenses,
    async provideCodeLenses(document, token) {
      const activity = tracingSignal();
      if (activity.aborted || !vscode.workspace.isTrusted || token.isCancellationRequested) {
        return [];
      }
      const version = document.version;
      let entry = cache.get(document);
      if (entry?.version !== version || (!entry.rendered && entry.activity.aborted)) {
        entry?.abort.abort();
        const abort = new AbortController();
        entry = { version, lenses: parse(document, AbortSignal.any([activity, abort.signal])), abort, activity };
        cache.set(document, entry);
      }
      try {
        const { targets, functions } = await entry.lenses;
        if (entry.abort.signal.aborted || activity.aborted || token.isCancellationRequested || document.version !== version) {
          return [];
        }
        if (entry.rendered) return entry.rendered;
        const lenses = functions.filter((definition) => definition.line > 0 && definition.line <= document.lineCount)
          .map((definition) => new vscode.CodeLens(document.lineAt(definition.line - 1).range, {
            title: definition.flask ? "Try route with JSON" : "Try with JSON",
            tooltip: "Follow sample data locally without starting your app or touching its database.",
            command: "inlinetrace.tryJson",
            arguments: [document.uri, definition.definitionLine, version],
          }));
        for (const target of targets.filter((target) => target.line > 0 && target.line <= document.lineCount)) {
          const range = document.lineAt(target.line - 1).range;
          lenses.push(new vscode.CodeLens(range, {
            title: target.kind === "request" ? "Run real request…" : "Trace Test",
            tooltip: target.kind === "request" ? "Run the app's code, including any database reads and writes." : undefined,
            command: "inlinetrace.tracePythonTarget",
            arguments: [document.uri, version, target],
          }));
        }
        entry.rendered = lenses;
        return lenses;
      } catch {
        if (cache.get(document) === entry) {
          cache.delete(document);
        }
        return [];
      }
    },
  });
  return vscode.Disposable.from(clearCache, provider);
}

function withoutSecrets(value: Json): Json {
  if (Array.isArray(value)) {
    return value.map(withoutSecrets);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_NAME.test(key))
      .map(([key, item]) => [key, withoutSecrets(item)]));
  }
  return value;
}

function remember(payload: RequestPayload, target: RequestTarget): RequestPayload {
  const query = new URLSearchParams(payload.query);
  for (const key of Array.from(query.keys())) {
    if (SECRET_NAME.test(key)) {
      query.delete(key);
    }
  }
  return {
    ...payload,
    path: SECRET_NAME.test(target.path) ? "" : payload.path,
    pathParams: withoutSecrets(payload.pathParams) as RequestPayload["pathParams"],
    headers: withoutSecrets(payload.headers) as RequestPayload["headers"],
    query: query.toString(),
    body: payload.body === undefined ? undefined : withoutSecrets(payload.body),
  };
}

function parseJson(text: string): Json {
  return JSON.parse(text) as Json;
}

function objectError(text: string, valid: (value: Json) => boolean, message: string): string | undefined {
  try {
    const value = parseJson(text || "{}");
    if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.values(value).every(valid)) {
      return message;
    }
    return undefined;
  } catch {
    return "Enter a valid JSON object.";
  }
}

function routeParameters(template: string): string[] {
  return [...new Set(Array.from(template.matchAll(/\{(\w+)(?::\w+)?\}|<(?:(?:\w+):)?(\w+)>/g),
    (match) => match[1] ?? match[2]))];
}

export async function promptRequest(
  state: vscode.Memento, file: vscode.Uri, target: RequestTarget,
): Promise<RequestPayload | undefined> {
  const key = `inlinetrace.request.${JSON.stringify([file.toString(), target.name, target.path, target.methods])}`;
  const request = state.get<RequestPayload>(key) ?? {
    method: target.methods[0] ?? "GET", path: "", pathParams: {}, headers: {}, query: "",
  };
  const payload = { ...request };
  const required = routeParameters(target.path);
  const hints = required.length ? required : target.parameterHints ?? [];
  const missing = (parameters: RequestPayload["pathParams"]) =>
    required.filter((name) => !Object.hasOwn(parameters, name) || parameters[name] === "");
  type Action = "send" | "method" | "path" | "pathParams" | "query" | "headers" | "body";
  for (;;) {
    const unknown = payload.path ? [] : missing(payload.pathParams);
    const choices: (vscode.QuickPickItem & { action: Action })[] = [
      { label: "Send request", action: "send", description: `${payload.method} ${payload.path || target.path || "registered route"}`,
        detail: "Runs your app. It can read or write the database." },
      { label: "Method", action: "method", description: payload.method },
      { label: "Path override", action: "path", description: payload.path || "Use registered route" },
      { label: "Path parameters", action: "pathParams", description: unknown.length ? `Required: ${unknown.join(", ")}`
        : Object.keys(payload.pathParams).join(", ") || hints.join(", ") },
      { label: "Query string", action: "query", description: payload.query ? "Set" : undefined },
      { label: "Headers", action: "headers", description: Object.keys(payload.headers).join(", ") },
      { label: "JSON body", action: "body", description: payload.body !== undefined ? "Set" : undefined },
    ];
    if (unknown.length) {
      choices.unshift(...choices.splice(3, 1));
    }
    const choice = await vscode.window.showQuickPick(choices, {
      title: `Real request · ${target.name}`,
      placeHolder: unknown.length ? `Set ${unknown.join(", ")} or enter a path override` : "Send the request or edit its inputs",
    });
    if (!choice) {
      return undefined;
    }
    const action = choice.action === "send" && unknown.length ? "pathParams" : choice.action;
    if (action === "send") {
      await state.update(key, remember(payload, target));
      return payload;
    }
    if (action === "method") {
      const selected = await vscode.window.showQuickPick([...new Set([...target.methods, ...methods])], { title: "HTTP method" });
      if (selected) {
        payload.method = selected;
      }
      continue;
    }
    const value = payload[action];
    const initial = action === "path" || action === "query" ? value as string
      : value === undefined ? "" : JSON.stringify(value);
    const input = await vscode.window.showInputBox({
      title: action === "pathParams" ? "Path parameters" : choice.label,
      value: initial,
      placeHolder: action === "pathParams" ? JSON.stringify({ [hints[0] ?? "item_id"]: 42 }) : action === "query" ? "limit=10&sort=name"
        : action === "headers" ? '{"X-Request-ID":"local-trace"}' : undefined,
      validateInput(text) {
        switch (action) {
          case "path":
            return !text || /^\/(?!\/)[^?#\\\s]*$/.test(text) ? undefined : "Enter a local path without a query string or fragment.";
          case "headers":
            return objectError(text, (item) => typeof item === "string" && !/[\r\n]/.test(item), "Enter header names and string values.")
              ?? (Object.keys(parseJson(text || "{}") as object).some((key) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key))
                ? "Use valid HTTP header names." : undefined);
          case "pathParams":
            return objectError(text,
              (item) => typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)),
              "Enter path parameters as strings, numbers, or booleans.");
          case "body":
            if (text.trim()) {
              try {
                parseJson(text);
              } catch {
                return "Enter valid JSON or leave the body empty.";
              }
            }
        }
        return undefined;
      },
    });
    if (input === undefined) {
      continue;
    }
    switch (action) {
      case "path": payload.path = input; break;
      case "query": payload.query = input.replace(/^\?/, ""); break;
      case "headers": payload.headers = parseJson(input || "{}") as RequestPayload["headers"]; break;
      case "pathParams": payload.pathParams = parseJson(input || "{}") as RequestPayload["pathParams"]; break;
      case "body": payload.body = input.trim() ? parseJson(input) : undefined; break;
    }
  }
}
