import { existsSync, readFileSync, statSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types } from "node:util";
import ts from "typescript";
import type { CallHop, FileTrace, LineTrace, TraceSnapshot, ValueTrace } from "../src/traceStore";

type Bindings = [name: string, read: () => unknown][];
type Values = Record<string, ValueTrace>;
interface Frame {
  file: string;
  definition: number;
  name: string;
  start: number;
  args: Values;
  caller?: Location;
  line?: { number: number; at: number; bindings: Bindings; before: Values };
  returned?: ValueTrace;
  failed?: boolean;
}
interface Location {
  file: string;
  line: number;
}

const secretName = /KEY|SECRET|TOKEN|PASSWORD|AUTH/i;
const secretText = /\b([\w-]*(?:key|secret|token|password|auth)[\w-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const supported = /\.[cm]?[jt]s$/i;
const truncate = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function traceRuntime(prefix: string, timeoutMs: number, projectFile: (file: string) => boolean) {
  const files: Record<string, FileTrace> = Object.create(null);
  const modules = new Set<Frame>();
  const secrets = new Set<string>();
  const started = performance.now();
  let lastPublish = started;
  let totalLines = 0;
  let outcome: TraceSnapshot["outcome"] = "running";

  function fileTrace(name: string): FileTrace {
    return files[name] ??= { lines: {}, calls: [] };
  }

  function row(file: string, line: number): LineTrace | undefined {
    const lines = fileTrace(file).lines;
    if (!lines[line] && totalLines < 2000) {
      totalLines++;
      lines[line] = { count: 0, elapsedMs: 0, values: {}, first: [], last: [] };
    }
    return lines[line];
  }

  function publish(): void {
    lastPublish = performance.now();
    const data = Buffer.from(`\n${prefix}${JSON.stringify({ files, outcome })}\n`);
    try {
      for (let position = 0; position < data.length;) {
        position += writeSync(1, data, position, data.length - position);
      }
    } catch {
      // The parent may have closed the pipe when clearing the trace.
    }
  }

  function redact(value: string): string {
    for (const secret of secrets) {
      value = value.replaceAll(secret, "***");
    }
    return value.replace(secretText, "$1***");
  }

  function remember(value: unknown): void {
    if (typeof value === "string" && value.length >= 3 && value.length <= 512 && secrets.size < 128) {
      secrets.add(value);
    }
  }

  function compact(value: unknown, depth: number): unknown {
    if (typeof value === "string") {
      return truncate(redact(value), 240);
    }
    if (typeof value === "bigint") {
      return `${truncate(String(value), 64)}n`;
    }
    if (typeof value === "symbol") {
      return "<symbol>";
    }
    if (typeof value === "function") {
      return "<function>";
    }
    if (typeof value !== "object" || value === null) {
      return value;
    }
    if (types.isProxy(value)) {
      return "<Proxy>";
    }
    if (Array.isArray(value)) {
      if (depth >= 3) {
        return `Array(${value.length})`;
      }
      const items = Array.from({ length: Math.min(value.length, 8) }, (_, index) => {
        const item = Object.getOwnPropertyDescriptor(value, index);
        return item && "value" in item ? compact(item.value, depth + 1) : "<empty>";
      });
      if (value.length > 8) {
        items.push(`… ${value.length - 8} more`);
      }
      return items;
    }
    const keys = Object.keys(value);
    if (depth >= 3) {
      return `Object(${keys.length})`;
    }
    const result: Record<string, unknown> = Object.create(null);
    const properties = keys.slice(0, 8).map((key) => [key, Object.getOwnPropertyDescriptor(value, key)] as const);
    for (const [key, descriptor] of properties) {
      if (secretName.test(key)) {
        remember(descriptor?.value);
      }
    }
    for (const [key, descriptor] of properties) {
      if (secretName.test(key)) {
        result[key] = "***";
      } else {
        result[key] = descriptor && "value" in descriptor ? compact(descriptor.value, depth + 1) : "<getter>";
      }
    }
    if (keys.length > 8) {
      result["…"] = `${keys.length - 8} more`;
    }
    return result;
  }

  function describe(name: string, value: unknown): ValueTrace {
    if (secretName.test(name)) {
      remember(value);
      return { summary: "***", preview: "***" };
    }
    const safe = compact(value, 0);
    const preview = JSON.stringify(safe, null, 2) ?? "undefined";
    const object = safe !== null && typeof safe === "object";
    const summary = Array.isArray(safe) ? `Array(${(value as unknown[]).length})`
      : object && value !== null && typeof value === "object" ? `Object(${Object.keys(value).length})`
      : preview;
    return { summary: truncate(summary, 80), preview: truncate(preview, 1200) };
  }

  function values(bindings: Bindings): Values {
    const available: [string, unknown][] = [];
    for (const [name, read] of bindings) {
      try {
        const value = read();
        if (secretName.test(name)) {
          remember(value);
        }
        available.push([name, value]);
      } catch {
        // A lexical binding can still be in its temporal dead zone.
      }
    }
    return Object.fromEntries(available.map(([name, value]) => [name, describe(name, value)]));
  }

  function stackLocations(error: Error): Location[] {
    const locations: Location[] = [];
    for (const entry of (error.stack ?? "").split("\n").slice(1)) {
      const match = entry.match(/(?:\(|at |async )((?:file:\/\/\/|[A-Za-z]:[\\/]|\/).*?):(\d+):\d+\)?$/);
      if (!match) {
        continue;
      }
      const file = match[1].startsWith("file:") ? fileURLToPath(match[1]) : match[1];
      if (projectFile(file)) {
        locations.push({ file, line: Number(match[2]) });
      }
    }
    return locations;
  }

  function finishLine(frame: Frame, now: number): void {
    const line = frame.line;
    if (!line) {
      return;
    }
    frame.line = undefined;
    const target = row(frame.file, line.number);
    if (!target) {
      return;
    }
    const updated = Object.entries(values(line.bindings)).filter(([name, value]) =>
      !Object.hasOwn(line.before, name) || line.before[name].preview !== value.preview);
    target.values = Object.fromEntries(updated.slice(0, 12));
    target.count++;
    target.elapsedMs += now - line.at;
    const sample = {
      iteration: target.count,
      values: Object.fromEntries(updated.slice(0, 4).map(([name, value]) =>
        [name, { summary: value.summary, preview: value.summary }])),
    };
    if (target.first.length < 5) {
      target.first.push(sample);
    }
    target.last.push(sample);
    if (target.last.length > 5) {
      target.last.shift();
    }
  }

  function recordException(file: string, line: number, thrown: unknown): void {
    const target = row(file, line);
    if (target) {
      const error = types.isNativeError(thrown) ? thrown : undefined;
      const message = error?.message ?? describe("", thrown).summary;
      target.exception = { type: error?.name ?? "Thrown value", message: truncate(redact(message), 500), line };
    }
  }

  function enter(file: string, definition: number, name: string, bindings: Bindings): Frame {
    const frame: Frame = { file, definition, name, start: performance.now(), args: values(bindings) };
    if (name === "<module>") {
      modules.add(frame);
    } else {
      frame.caller = stackLocations(new Error())[1];
    }
    return frame;
  }

  function end(frame: Frame): void {
    const now = performance.now();
    finishLine(frame, now);
    modules.delete(frame);
    const { file, definition, name, caller, args, failed, returned, start } = frame;
    if (name === "<module>") {
      return;
    }
    const hop: CallHop = {
      callerFile: caller?.file ?? file, callerLine: caller?.line ?? definition,
      calleeFile: file, calleeLine: definition, funcName: name,
      argsSummary: args, returnSummary: failed ? undefined : returned ?? describe("", undefined),
      durationMs: now - start,
    };
    for (const target of new Set([file, hop.callerFile])) {
      const calls = fileTrace(target).calls;
      calls.push(hop);
      if (calls.length > 300) {
        calls.shift();
      }
    }
  }

  function expire(): void {
    outcome = "timeout";
    process.exit(124);
  }

  const timer = setTimeout(expire, timeoutMs).unref();
  process.on("uncaughtExceptionMonitor", (error) => {
    outcome = "error";
    for (const { file, line } of stackLocations(error)) {
      recordException(file, line, error);
    }
  });
  process.on("exit", (code) => {
    clearTimeout(timer);
    for (const frame of modules) {
      end(frame);
    }
    if (outcome === "running") {
      outcome = code === 0 ? "completed" : "error";
    }
    publish();
  });
  return {
    enter,
    end,
    hit(frame: Frame, number: number, bindings: Bindings) {
      const now = performance.now();
      finishLine(frame, now);
      if (now - started >= timeoutMs) {
        expire();
      }
      if (now - lastPublish >= 150) {
        publish();
      }
      frame.line = { number, at: performance.now(), bindings, before: values(bindings) };
    },
    returned(frame: Frame, value: unknown) {
      frame.returned = describe("", value);
      return value;
    },
    thrown(frame: Frame, line: number, value: unknown) {
      recordException(frame.file, line, value);
      return value;
    },
    failed(frame: Frame, value: unknown) {
      frame.failed = true;
      recordException(frame.file, frame.line?.number ?? frame.definition, value);
    },
  };
}

function bindingNames(name: ts.BindingName): string[] {
  return ts.isIdentifier(name) ? [name.text]
    : name.elements.flatMap((element) => ts.isOmittedExpression(element) ? [] : bindingNames(element.name));
}

function declaredNames(statements: readonly ts.Statement[]): string[] {
  return statements.flatMap((statement) => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.flatMap((declaration) => bindingNames(declaration.name)) : []);
}

function instrument(file: string, globalKey: string): ts.TransformerFactory<ts.SourceFile> {
  return (context) => (source) => {
    const f = context.factory;
    const runtime = f.createUniqueName("__inlineTrace");
    const moduleFrame = f.createUniqueName("__moduleTrace");
    const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const hook = (name: string, args: ts.Expression[]) => f.createCallExpression(f.createPropertyAccessExpression(runtime, name), undefined, args);
    const statement = (name: string, args: ts.Expression[]) => f.createExpressionStatement(hook(name, args));
    const declare = (id: ts.Identifier, value: ts.Expression) => f.createVariableStatement(undefined,
      f.createVariableDeclarationList([f.createVariableDeclaration(id, undefined, undefined, value)], ts.NodeFlags.Const));
    const bindings = (names: string[]) => f.createArrayLiteralExpression([...new Set(names)].slice(0, 48).map((name) =>
      f.createArrayLiteralExpression([f.createStringLiteral(name),
        f.createArrowFunction(undefined, undefined, [], undefined, undefined, f.createIdentifier(name))])));
    const enter = (frame: ts.Identifier, node: ts.Node, name: string, args: string[]) => declare(frame,
      hook("enter", [f.createStringLiteral(file), f.createNumericLiteral(line(node)), f.createStringLiteral(name), bindings(args)]));
    const hit = (frame: ts.Identifier, node: ts.Node, names: string[]) =>
      statement("hit", [frame, f.createNumericLiteral(line(node)), bindings(names)]);

    function parts(nodes: readonly ts.Statement[]) {
      let offset = 0;
      while (offset < nodes.length) {
        const node = nodes[offset];
        if (!ts.isExpressionStatement(node) || !ts.isStringLiteral(node.expression)) {
          break;
        }
        offset++;
      }
      return { directives: nodes.slice(0, offset), body: nodes.slice(offset) };
    }

    function statements(nodes: readonly ts.Statement[], names: string[], frame: ts.Identifier): ts.Statement[] {
      return nodes.flatMap((node) => {
        const updated = visit(node, names, frame) as ts.Statement;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isFunctionDeclaration(node) ||
            ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isBlock(node)) {
          return [updated];
        }
        return [hit(frame, node, names), updated];
      });
    }

    function scope(body: ts.Statement, names: string[], frame: ts.Identifier, probe?: ts.Node): ts.Block {
      const nodes = ts.isBlock(body) ? body.statements : [body];
      const scopedNames = [...declaredNames(nodes), ...names];
      const hooked = statements(nodes, scopedNames, frame);
      if (probe) {
        hooked.unshift(hit(frame, probe, scopedNames));
      }
      return ts.isBlock(body) ? f.updateBlock(body, hooked) : f.createBlock(hooked, true);
    }

    function visit(node: ts.Node, names: string[], frame: ts.Identifier): ts.Node {
      if (ts.isFunctionLike(node) && "body" in node && node.body) {
        // Directive prologues stay outside the try block so function strictness is preserved.
        const body = node.body;
        const localFrame = f.createUniqueName("__callTrace");
        const caught = f.createUniqueName("__traceError");
        const args = node.parameters.flatMap((parameter) => bindingNames(parameter.name));
        const name = node.name?.getText(source)
          ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : "<anonymous>");
        const original = ts.isBlock(body) ? parts(body.statements) : { directives: [], body: [] };
        const localNames = [...declaredNames(original.body), ...args, ...names];
        const traced = ts.isBlock(body)
          ? statements(original.body, localNames, localFrame)
          : [hit(localFrame, body, localNames), f.createReturnStatement(hook("returned", [localFrame, visit(body, localNames, localFrame) as ts.Expression]))];
        const replacement = f.createBlock([
          ...original.directives,
          enter(localFrame, node, name, args),
          f.createTryStatement(f.createBlock(traced, true),
            f.createCatchClause(caught, f.createBlock([
              statement("failed", [localFrame, caught]), f.createThrowStatement(caught),
            ], true)),
            f.createBlock([statement("end", [localFrame])], true)),
        ], true);
        return ts.visitEachChild(node, (child) => child === body ? replacement : child, context);
      }
      if (ts.isBlock(node)) {
        return scope(node, names, frame);
      }
      if (ts.isCatchClause(node)) {
        const variables = node.variableDeclaration ? bindingNames(node.variableDeclaration.name) : [];
        return f.updateCatchClause(node, node.variableDeclaration, scope(node.block, [...variables, ...names], frame));
      }
      if (ts.isReturnStatement(node)) {
        const value = node.expression ? visit(node.expression, names, frame) as ts.Expression : f.createVoidZero();
        return f.updateReturnStatement(node, hook("returned", [frame, value]));
      }
      if (ts.isThrowStatement(node)) {
        return f.updateThrowStatement(node, hook("thrown", [
          frame, f.createNumericLiteral(line(node)), visit(node.expression, names, frame) as ts.Expression,
        ]));
      }
      if (ts.isIfStatement(node)) {
        const { thenStatement, elseStatement } = node;
        return f.updateIfStatement(node, visit(node.expression, names, frame) as ts.Expression,
          scope(thenStatement, names, frame), elseStatement && scope(elseStatement, names, frame));
      }
      if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
        const initializer = "initializer" in node ? node.initializer : undefined;
        const variables = initializer && ts.isVariableDeclarationList(initializer)
          ? initializer.declarations.flatMap((declaration) => bindingNames(declaration.name)) : [];
        return ts.visitEachChild(node, (child) => child === node.statement
          ? scope(node.statement, [...variables, ...names], frame, node) : visit(child, names, frame), context);
      }
      if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
        const scoped = [...declaredNames(node.statements), ...names];
        const traced = statements(node.statements, scoped, frame);
        return ts.isCaseClause(node)
          ? f.updateCaseClause(node, visit(node.expression, names, frame) as ts.Expression, traced)
          : f.updateDefaultClause(node, traced);
      }
      return ts.visitEachChild(node, (child) => visit(child, names, frame), context);
    }

    const original = parts(source.statements);
    const prelude = declare(runtime, f.createElementAccessExpression(f.createIdentifier("globalThis"), f.createStringLiteral(globalKey)));
    return f.updateSourceFile(source, [
      ...original.directives,
      prelude,
      enter(moduleFrame, source, "<module>", []),
      ...statements(original.body, declaredNames(original.body), moduleFrame),
      statement("end", [moduleFrame]),
    ]);
  };
}

function packageType(file: string): string | undefined {
  let dir = path.dirname(file);
  for (;;) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      const data = JSON.parse(readFileSync(manifest, "utf8")) as { type?: string };
      return data.type;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function run(): void {
  const [entry, rootsJson, timeout] = process.argv.slice(1);
  const roots: string[] = JSON.parse(rootsJson);
  const prefix = process.env.INLINETRACE_PREFIX ?? "inlinetrace ";
  delete process.env.INLINETRACE_PREFIX;
  process.argv.splice(2);
  const globalKey = `__inlineTrace_${process.pid}_${Math.random().toString(36).slice(2)}`;
  const projectFile = (file: string) => supported.test(file) &&
    !file.split(path.sep).some((part) => part === "node_modules" || part === ".git") &&
    (path.relative(entry, file) === "" || roots.some((root) => isInside(root, file)));
  Object.defineProperty(globalThis, globalKey, { value: traceRuntime(prefix, Number(timeout), projectFile) });

  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") ||
            !context.parentURL?.startsWith("file:") || !projectFile(fileURLToPath(context.parentURL)) ||
            !(specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file:"))) {
          throw error;
        }
        const request = new URL(specifier, context.parentURL);
        const original = fileURLToPath(request);
        const candidates = /\.m?js$/i.test(original) ? [original.replace(/\.([m]?)js$/i, ".$1ts")]
          : /\.cjs$/i.test(original) ? [original.replace(/\.cjs$/i, ".cts")]
          : [`${original}.ts`, `${original}.js`, path.join(original, "index.ts"), path.join(original, "index.js")];
        const candidate = candidates.find((file) => projectFile(file) && statSync(file, { throwIfNoEntry: false })?.isFile());
        if (!candidate) {
          throw error;
        }
        request.pathname = pathToFileURL(candidate).pathname;
        return nextResolve(request.href, context);
      }
    },
    load(url, context, nextLoad) {
      if (!url.startsWith("file:")) {
        return nextLoad(url, context);
      }
      const file = fileURLToPath(url);
      if (!projectFile(file)) {
        return nextLoad(url, context);
      }
      const source = readFileSync(file, "utf8");
      const hint = context.format;
      const explicit = hint?.startsWith("module") || /\.m[jt]s$/i.test(file) ? "module"
        : hint?.startsWith("commonjs") || /\.c[jt]s$/i.test(file) ? "commonjs" : packageType(file);
      const esm = explicit === "module" || (explicit !== "commonjs" &&
        ts.isExternalModule(ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true)));
      const compiled = ts.transpileModule(source, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: esm ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS,
          inlineSourceMap: true,
          inlineSources: true,
        },
        reportDiagnostics: true,
        transformers: { before: [instrument(file, globalKey)] },
      });
      const error = compiled.diagnostics?.find((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
      if (error) {
        throw new SyntaxError(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
      }
      return { format: esm ? "module" : "commonjs", source: compiled.outputText, shortCircuit: true };
    },
  });
}

run();
