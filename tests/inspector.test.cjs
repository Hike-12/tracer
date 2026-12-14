const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { loadInspector } = require("./loadInspector.cjs");

const root = path.resolve(__dirname, "..");

const app = path.join(root, "src", "app.py");
const repo = path.join(root, "src", "repo.py");
const packageFile = path.join(root, ".venv", "site-packages", "lib.py");
const run = { id: "fixture", file: app, line: 8, label: "POST /orders", roots: [root], includeLibraries: true };
const hiddenValue = { summary: "should-not-export", preview: "should-not-export" };
const call = { id: 2, callerFile: app, callerLine: 8, callerFunc: "submit", callerDefinitionLine: 4,
  calleeFile: repo, calleeLine: 3, funcName: "fetch", argsSummary: { AUTH_TOKEN: hiddenValue },
  returnSummary: { summary: "end;\nparticipant injected <script>", preview: "end" }, durationMs: 2.25 };
const library = { ...call, id: 3, callerFile: repo, calleeFile: packageFile, funcName: "execute" };
const fixture = {
  outcome: "error", durationMs: 38, queryCount: 1, queryDurationMs: 3,
  files: {
    [app]: { lines: { 8: { count: 1, elapsedMs: 10, values: { AUTH_TOKEN: hiddenValue }, first: [], last: [] } }, calls: [call] },
    [repo]: { lines: {}, calls: [library, call] },
    [packageFile]: { lines: {}, calls: [library] },
  },
  sql: [{ id: 1, file: repo, line: 4, driver: "SQLite", elapsedMs: 3, statement: "SELECT ?", hopId: 2 }],
  failure: { file: repo, line: 4, type: "KeyError", message: "order", stack: [
    { file: app, line: 8, func: "submit" }, { file: repo, line: 4, func: "fetch" },
  ], locals: { SECRET: hiddenValue } },
};

test("The sample panel uses bundled assets and blocks network connections and form submissions", () => {
  const { inspectorHtml } = loadInspector();
  const html = inspectorHtml("media/inspector.js", "media/inspector.css", "vscode-resource:", "test-nonce", "media/activity.svg");
  assert.match(html, /default-src 'none'/);
  assert.match(html, /script-src 'nonce-test-nonce'/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.match(html, /base-uri 'none'/);
  assert.deepEqual([...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(match => match[1]).sort(),
    ["media/activity.svg", "media/inspector.css", "media/inspector.js"]);
  assert.match(html, /<script nonce="test-nonce" src="media\/inspector\.js"><\/script>/);
});

test("Format indents pasted JSON without rewriting IDs, duplicate keys, escapes or numbers", () => {
  const { formatInput } = loadInspector();
  const input = ' {"id":9007199254740993,"id":1.20e+03, "data":["\\u2764 \\"{},:\\"","😀",{},[]]} ';
  const expected = [
    "{",
    '  "id": 9007199254740993,',
    '  "id": 1.20e+03,',
    '  "data": [',
    '    "\\u2764 \\"{},:\\"",',
    '    "😀",',
    '    {},',
    '    []',
    "  ]",
    "}",
  ].join("\n");
  assert.equal(formatInput(input, expected.length), expected);
  assert.equal(formatInput(expected, 64_000), expected);
  assert.equal(formatInput(input, expected.length - 1), undefined);
  assert.equal(formatInput("[".repeat(1_000) + "]".repeat(1_000), 64_000), undefined);
  assert.throws(() => formatInput('{"id":}', 64_000), SyntaxError);
});

test("JSON highlights distinguish nested fields, array items and keys containing dots or brackets", () => {
  const { findChanges } = loadInspector();
  const before = { cart: { lines: [{ qty: 3 }], "lines[0]": null, "a.b": 7 }, other: 5 };
  const after = { cart: { lines: [{ qty: 4 }], "lines[0]": 0, a: { b: 7 } }, other: 6 };
  assert.deepEqual(findChanges(before, after, "cart"), [
    { kind: "changed", path: "cart.lines[0].qty", before: 3, value: 4 },
    { kind: "changed", path: 'cart["lines[0]"]', before: null, value: 0 },
    { kind: "removed", path: 'cart["a.b"]', before: 7 },
    { kind: "added", path: "cart.a", value: { b: 7 } },
  ]);
  assert.deepEqual(findChanges({}, JSON.parse('{"__proto__":true,"constructor":null}')), [
    { kind: "added", path: "__proto__", value: true },
    { kind: "added", path: "constructor", value: null },
  ]);
  assert.equal(findChanges({ list: [] }, { list: Array(1_000).fill(2) }).length, 13);
});

test("The real request prompt warns about database access before sending and can be cancelled", async () => {
  let warning;
  const { promptRequest } = loadInspector({ window: {
    showQuickPick: async choices => {
      warning = choices.find(item => item.action === "send").detail;
      return undefined;
    },
  } });
  const request = await promptRequest({ get: () => undefined }, app, {
    name: "submit", path: "/orders", methods: ["POST"],
  });
  assert.match(warning, /read or write the database/);
  assert.equal(request, undefined);
});

test("Route search matches a Postman URL by method and prefers literal and typed routes", () => {
  const { routeSearch, exampleUrl } = loadInspector();
  const view = { file: app, name: "lookup", line: 75, methods: ["GET", "POST"] };
  const find = routeSearch([
    { ...view, path: "/items/<path:name>" },
    { ...view, path: "/items/<item>" },
    { ...view, path: "/items/<int:id>", name: "by_id" },
    { ...view, path: "/items/<uuid:ref>" },
    { ...view, path: "/items/new", methods: ["POST"] },
    { ...view, path: "/v1.1/item+sale" },
  ], file => path.basename(file));
  const exact = find("POST https://internship.invalid/items/new?state=a+b#tab")[0];
  assert.equal(exact.route.path, "/items/new");
  assert.equal(exact.route.url, "/items/new?state=a+b");
  assert.equal(exact.route.method, "POST");
  const byId = find("GET {{api}}/items/%34%32?tag=a&tag=b");
  assert.equal(byId[0].route.name, "by_id");
  assert.equal(byId[0].route.url, "/items/%34%32?tag=a&tag=b");
  assert(!byId.some(item => item.route.path.includes("uuid")));
  assert.equal(find("/items/abc/def")[0].route.path, "/items/<path:name>");
  assert.equal(find("post by_id")[0].route.name, "by_id");
  assert.equal(find("app.py:75").length, 6);
  assert.equal(find("/v1x1/item+sale").length, 0);
  assert.equal(find("DELETE /items/1").length, 0);
  assert.equal(exampleUrl("/a/<int:id>/<string:label>/<float:cost>"), "/a/1/example/1.0");
});

test("Changing the same sample compares the response and identifies the first differing condition", () => {
  const { compareSamples } = loadInspector();
  const source = { func: "order", line: 22, file: app };
  const step = { ...source, kind: "line", callId: 1, branch: true };
  const previous = { source, kind: "sample", status: 201, input: { privateData: true }, output: { total: 45 },
    steps: [step, { ...step, line: 23 }, { ...step, line: 24 }] };
  const next = { ...previous, status: 422, output: null, steps: [step, { ...step, line: 23, branch: false }] };
  assert.deepEqual(compareSamples(previous, next), { output: { total: 45 }, status: 201, firstBranch: 1 });
  assert.equal(compareSamples(previous, { ...next, source: { ...source, file: repo } }), undefined);
  assert.equal(compareSamples(previous, { ...next, output: undefined }), undefined);
  assert.equal(compareSamples(previous, { ...next, kind: "request" }), undefined);
});

test("The local reader recovers after a failed launch and cancellation and serializes overlapping samples", { timeout: 30000 }, async t => {
  let executable = path.join(root, "missing-python");
  const { SampleReader } = loadInspector({
    workspace: { getConfiguration: () => ({ get: () => "" }) },
    extensions: { getExtension: () => ({
      activate: async () => ({ getEnvironment: async () => ({ execInfo: { run: { executable } } }) }),
    }) },
  });
  const folder = path.join(root, "demo");
  const uri = { fsPath: path.join(folder, "shop", "routes.py") };
  const reader = new SampleReader(path.join(root, "runners", "sample_trace.py"));
  t.after(() => reader.dispose());
  const read = (line, signal) => reader.read(uri, [folder], { action: "describe", line }, signal);
  await assert.rejects(read(11), /interpreter/);
  executable = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const controller = new AbortController();
  const cancelled = read(11, controller.signal);
  setImmediate(() => controller.abort());
  await assert.rejects(cancelled, /cancelled/);
  const [post, get] = await Promise.all([read(11), read(19)]);
  assert.equal(post.target.name, "quote");
  assert.equal(get.target.name, "review");
  reader.dispose();
  await assert.rejects(read(11), /cancelled/);
});

test("An explicit Python path bypasses VS Code discovery and a failed choice never runs a different interpreter", async t => {
  const folder = path.join(root, "demo");
  const uri = { fsPath: path.join(folder, "shop", "routes.py") };
  let setting = '"${workspaceFolder}/missing env/python"';
  let lookups = 0;
  const { SampleReader } = loadInspector({
    workspace: { getConfiguration: section => ({
      get: name => section === "inlinetrace" && name === "pythonPath" ? setting : undefined,
    }) },
    extensions: { getExtension() { lookups++; } },
  });
  const reader = new SampleReader(path.join(root, "runners", "sample_trace.py"));
  t.after(() => reader.dispose());
  const read = () => reader.read(uri, [folder], { action: "describe", line: 11 });
  await assert.rejects(read(), /3\.8.*inlinetrace\.pythonPath/);
  setting = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  assert.equal((await read()).target.name, "quote");
  assert.equal(lookups, 0);
});

test("Launcher preserves a quoted interpreter path and rejects shell syntax outside quotes", () => {
  const { serverCommand } = loadInspector();
  const python = path.join(root, "a project", process.platform === "win32" ? "python.exe" : "python3");
  assert.deepEqual(serverCommand(`"${python}" -X utf8 "start dashboard.py" "a&b"`),
    { executable: python, args: ["-X", "utf8", "start dashboard.py", "a&b"] });
  assert.deepEqual(serverCommand("py -3.12 -u start.py"), { executable: "py", args: ["-3.12", "-u", "start.py"] });
  assert.deepEqual(serverCommand("python -m uvicorn main:app"), { executable: undefined, args: ["-m", "uvicorn", "main:app"] });
  assert.equal(serverCommand("python start.py >out.log"), undefined);
  assert.equal(serverCommand("python -S start.py"), undefined);
});

test("Edited source loses its inline trace while the historical timeline and response stay intact", async (t) => {
  const { sourceChanged, TraceStore } = loadInspector();
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "inlinetrace-source-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "app.py");
  const recordedAt = Date.now();
  await fs.writeFile(file, "\n\n");
  await fs.utimes(file, new Date(recordedAt + 1000), new Date(recordedAt + 1000));
  assert.equal(await sourceChanged(file, recordedAt), true);
  const store = new TraceStore();
  store.begin({ ...run, file, recordedAt });
  store.replace({ outcome: "completed", files: { [file]: { lines: {}, calls: [] } },
    result: { kind: "request", file, line: 1, status: 200, durationMs: 10, method: "GET", path: "/orders", queryCount: 0, bodyPreview: "{}" },
    steps: [{ kind: "line", file, line: 1, callId: 1 }] }, new Set());
  assert(store.get(file));
  assert.equal(store.hideSource(file), true);
  assert.equal(store.get(file), undefined);
  assert.equal(store.inspection().trace.steps.length, 1);
  assert.equal(store.result.status, 200);
});

test("A temporary write failure keeps a request staged and restores it after capture restarts", async (t) => {
  const { setTimeout: wait } = require("node:timers/promises");
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "inlinetrace-history-"));
  const history = path.join(folder, "requests");
  const terminals = [];
  let close;
  const listener = () => ({ dispose() {} });
  const vscode = {
    Disposable: { from: listener },
    tasks: { onDidEndTaskProcess: listener, onDidEndTask: listener },
    window: {
      createTerminal({ env }) {
        const terminal = { directory: JSON.parse(env.INLINETRACE_LIVE).directory, show() {}, dispose() {} };
        terminals.push(terminal);
        return terminal;
      },
      onDidCloseTerminal(callback) { close = callback; return listener(); },
    },
    workspace: {
      isTrusted: true, workspaceFolders: [{ uri: { fsPath: root, scheme: "file" } }],
      getConfiguration: () => ({ get: () => false }),
    },
  };
  const live = new (loadInspector(vscode).LiveRequests)({
    storageUri: { fsPath: folder }, asAbsolutePath: (name) => path.join(root, name),
  }, () => {});
  t.after(async () => {
    live.dispose();
    for (const terminal of terminals) {
      for (let attempt = 0; attempt < 10; attempt++) {
        if (!await fs.stat(terminal.directory).catch(() => null)) break;
        await wait(50);
      }
      await fs.rm(terminal.directory, { recursive: true, force: true });
    }
    await fs.rm(folder, { recursive: true, force: true });
  });
  async function until(check) {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (check()) return;
      await wait(75);
    }
    assert.fail("history did not reach the expected state");
  }
  const id = "a".repeat(32);
  await live.read(id);
  await fs.writeFile(history, "a file blocking the history folder");
  await live.openTerminal();
  const marker = path.join(terminals[0].directory, "capture");
  const firstCapture = await fs.readFile(marker, "utf8");
  await live.setEnabled(false);
  assert.equal(live.view.state, "off");
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
  await live.setEnabled(true);
  assert.equal(live.view.state, "on");
  assert.notEqual(await fs.readFile(marker, "utf8"), firstCapture);
  await live.toggle();
  await live.setEnabled(false);
  await live.setEnabled(true);
  assert.equal(live.view.state, "off");
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
  await live.toggle();
  assert.equal(terminals.length, 1);
  const staged = path.join(terminals[0].directory, `${id}.json`);
  await fs.writeFile(staged, JSON.stringify({ id, receivedAt: Date.now(),
    snapshot: { outcome: "completed", files: {}, result: { kind: "request", file: app, line: 1,
      method: "GET", path: "/orders", status: 200, durationMs: 2, queryCount: 0, bodyPreview: "{}" } } }));
  await until(() => live.view.error?.includes("temporarily unavailable"));
  close(terminals[0]);
  await until(() => live.view.error?.includes("pending"));
  assert(await fs.stat(staged));
  await fs.unlink(history);
  await live.openTerminal();
  await until(() => live.view.history.length === 1 && !live.view.error);
  assert.equal((await live.read(id)).trace.result.path, "/orders");
});

test("JSON samples and old requests share saved history across extension restarts", async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "inlinetrace-run-history-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const listener = () => ({ dispose() {} });
  const { LiveRequests } = loadInspector({
    Disposable: { from: listener }, window: { onDidCloseTerminal: listener },
    tasks: { onDidEndTaskProcess: listener, onDidEndTask: listener },
  });
  const context = { storageUri: { fsPath: folder } };
  const start = () => new LiveRequests(context, () => {});
  const previous = start();
  const requestId = "a".repeat(32);
  await previous.save({ run: { ...run, id: requestId }, trace: { ...fixture, result: {
    kind: "request", file: app, line: 1, method: "POST", path: "/orders", status: 201,
    durationMs: 5, queryCount: 0, bodyPreview: '{"id":1}',
  } } });
  const id = "b".repeat(32);
  await previous.save({ run: { ...run, id, label: "make_order" }, trace: { outcome: "completed", files: {},
    sample: { target: { file: app, line: 8 }, input: { token: "***" }, output: null, sources: {} },
  } });
  previous.dispose();
  const reopened = start();
  t.after(() => reopened.dispose());
  assert.equal((await reopened.read(id)).trace.sample.output, null);
  assert.equal((await reopened.read(requestId)).trace.result.path, "/orders");
  assert.equal(reopened.view.history.find(row => row.id === id).kind, "sample");
  await reopened.remove(id);
  assert.equal(await reopened.read(id), undefined);
  assert.equal(reopened.view.history.length, 1);
});

test("Ghost previews fit the configured budget and preserve Unicode in split groups", () => {
  const { ghostLimit, summarizeGhost, truncateGhost } = loadInspector();
  assert.equal(ghostLimit(60, 1), 60);
  assert.equal(ghostLimit(60, 2), 40);
  assert.equal(ghostLimit(5, 2), 5);
  const line = { count: 10, elapsedMs: 3, values: { total: { summary: "a".repeat(100) } } };
  const preview = summarizeGhost(line, 40);
  assert(preview.length <= 40);
  assert.match(preview, /^total = .*…$/);
  const payload = { summary: "dict(2)", preview: '{\n  "sku": "ABC",\n  "quantity": 3\n}' };
  assert.equal(summarizeGhost({ count: 55, values: { payload } }, 80), 'payload = {"sku": "ABC", "quantity": 3}');
  assert.equal(truncateGhost("a👩‍💻bc", 3), "a👩‍💻…");
});

test("Inspector deduplicates call copies, filters packages, and maps the real source lines", () => {
  const { createInspection } = loadInspector();
  const workspace = createInspection(run, fixture, false);
  const complete = createInspection(run, fixture, true);
  assert.deepEqual(workspace.hops.map(({ id }) => id), [2]);
  assert.deepEqual(complete.hops.map(({ id }) => id), [2, 3]);
  assert.equal(workspace.participants[0].line, 4);
  assert.equal(workspace.participants[1].line, 3);
  assert.equal(workspace.hops[0].callerLine, 8);
  assert.equal(workspace.sql[0].hopId, 2);
  assert.match(workspace.mermaid, /flowchart TD\n.*\n.*\n\s*start --> s0/);
  assert.doesNotMatch(workspace.mermaid, /\n\s*participant injected|<script>|should-not-export/);
});

test("Data Story keeps the runtime payload, nested mutations, and selected frame values distinct", () => {
  const { createInspection, observedShape } = loadInspector();
  const value = (input) => ({ preview: JSON.stringify(input), summary: "fixture" });
  const snapshot = { ...fixture, requestSample: { quantity: 1 }, steps: [
    { kind: "call", file: app, line: 4, func: "submit", callId: 1, values: { data: value({ quantity: 1 }) } },
    { kind: "line", file: app, line: 5, func: "submit", callId: 1, values: { data: value({ quantity: 2, valid: true }) } },
    { kind: "call", file: repo, line: 4, func: "fetch", callId: 2, values: { data: value({ quantity: 99 }) } },
    { kind: "line", file: app, line: 8, func: "submit", callId: 1, values: {} },
  ] };
  const { story } = createInspection(run, snapshot, false);
  assert.deepEqual(story.entry.sample, { quantity: 1 });
  assert.deepEqual(story.steps[1].changes, [
    { kind: "changed", path: "data.quantity", before: 1, value: 2 },
    { kind: "added", path: "data.valid", value: true },
  ]);
  assert.deepEqual(observedShape(snapshot, { file: app, line: 8, variable: "data" }), { quantity: 2, valid: true });
  assert.equal(observedShape(snapshot, { file: app, line: 44, variable: "data" }), undefined);
});

test("Same-named functions in one file keep distinct participant jump targets", () => {
  const { createInspection } = loadInspector();
  const other = { ...call, id: 4, calleeLine: 19 };
  const scoped = { ...fixture, files: { [repo]: { lines: {}, calls: [call, other] } } };
  const model = createInspection(run, scoped, false);
  const targets = model.hops.map((hop) => model.participants.find((item) => item.id === hop.to));
  assert.deepEqual(targets.map((target) => target.line), [3, 19]);
  assert.notEqual(targets[0].id, targets[1].id);
});

test("Data Story shows nested work before the caller assignment and preserves exact JSON input and output", () => {
  const { createInspection } = loadInspector();
  const captured = (preview) => ({ preview, summary: preview });
  const line = (file, number, callId, order, values) => ({ kind: "line", file, line: number, callId, order, values });
  const trace = { ...fixture, requestSample: null, steps: [
    { kind: "call", file: app, line: 4, callId: 1, func: "submit", order: 1, values: { id: captured("9") } },
    line(app, 8, 1, 3, { total: captured("9") }), line(repo, 3, 2, 2, { amount: captured("4") }),
  ], result: { kind: "request", file: app, line: 4, path: "/", method: "GET", status: 200,
    durationMs: 1, queryCount: 0, contentType: "text/plain", bodyPreview: "123" } };
  const story = createInspection(run, trace, false).story;
  assert.equal(story.entry.sample, null);
  assert.deepEqual(story.steps.map(step => step.line), [4, 3, 8]);
  assert.equal(story.target.observed, "123");
  trace.result.contentType = "application/json";
  trace.result.bodyPreview = '{"id":9007199254740993}';
  assert.deepEqual(createInspection(run, trace, false).story.target.observed, { id: "9007199254740993" });
  delete trace.result;
  delete trace.failure;
  delete trace.steps;
  assert.equal(createInspection(run, trace, false).story.target.observed, undefined);
});

test("Editing either end of a call removes its stale jump across later snapshots", () => {
  const { TraceStore, normalizedFilePath } = loadInspector();
  const store = new TraceStore();
  store.begin(run);
  store.replace(fixture, new Set());
  const before = store.inspection();
  assert.equal(store.inspection(), before);
  assert(store.delete(app));
  assert.notEqual(store.inspection(), before);
  assert(!store.get(repo).calls.some(hop => hop.callerFile === app));
  store.replace(fixture, new Set([normalizedFilePath(app)]));
  assert(!store.get(repo).calls.some(hop => hop.callerFile === app));
});

test("Playback preserves source positions, terminal null, and the order of line completions", () => {
  const { buildPlayback } = loadInspector();
  const target = { file: repo, line: 6 };
  const trace = {
    outcome: "completed", files: {},
    steps: [
      { kind: "call", file: app, line: 4, callId: 1, order: 1 },
      { kind: "line", file: app, line: 8, callId: 1, order: 4, values: { result: { summary: "None", preview: "None" } } },
      { kind: "call", file: repo, line: 5, callId: 2, order: 2 },
      { kind: "return", file: repo, line: 6, callId: 2, order: 3, output: null },
    ],
    sample: { target, input: { qty: 2 }, output: null, sources: {} },
  };
  const playback = buildPlayback(run, trace, false);
  assert.equal(playback.kind, "sample");
  assert.equal(playback.output, null);
  assert.deepEqual(playback.steps.map(step => step.line), [4, 5, 6, 8]);
  assert.equal(playback.steps[2].output, null);
  assert.deepEqual(playback.end, target);
});

test("Cancelling an edit restores the same playback without running code or changing the saved input", () => {
  const messages = [];
  let receive;
  const panel = { onDidDispose() {}, reveal() {}, webview: {
    asWebviewUri: file => file, onDidReceiveMessage: fn => { receive = fn; return { dispose() {} }; },
    postMessage: msg => messages.push(msg),
  } };
  const { InspectorPanel, TraceStore } = loadInspector({
    window: { createWebviewPanel: () => panel }, ViewColumn: { Beside: 2 }, Uri: { joinPath: path.join },
  });
  const store = new TraceStore();
  const inspector = new InspectorPanel(root, store, { view: { history: [] } }, {
    highlightSample() {}, paused: () => false, play: () => assert.fail("Cancel ran a sample"),
  });
  const form = { id: "test", name: "quote", parameters: [], file: app, line: 8 };
  const input = { input: '{"qty": 2}', returns: "{}" };
  inspector.showInput(form);
  receive({ type: "ready" });
  store.begin(run);
  store.replace({ outcome: "completed", files: {}, sample: {
    input: { qty: 2 }, output: 14, sources: {}, steps: [], notes: [],
  } }, new Set());
  inspector.showSampleRun(run.id, input, true);
  const result = messages.at(-1);
  assert.equal(result.position, "final");
  receive({ type: "edit-input" });
  const edit = messages.at(-1);
  assert.deepEqual(edit.draft, { run: run.id, input });
  receive({ type: "cancel-edit", revision: result.revision });
  assert.equal(messages.at(-1), edit);
  receive({ type: "cancel-edit", revision: edit.revision });
  const restored = messages.at(-1);
  assert.equal(restored.inputOpen, false);
  assert.equal(restored.replay, result.replay);
  assert.equal(restored.position, undefined);
  assert.equal(restored.draft, undefined);
  receive({ type: "edit-input" });
  assert.deepEqual(messages.at(-1).draft, { run: run.id, input });
});

test("A sample survives a history refresh and clears when a file on its path changes", () => {
  const messages = [];
  let receive;
  const panel = { onDidDispose() {}, reveal() {}, webview: {
    asWebviewUri: file => file, onDidReceiveMessage: fn => { receive = fn; return { dispose() {} }; },
    postMessage: msg => messages.push(msg),
  } };
  const { InspectorPanel, TraceStore } = loadInspector({
    window: { createWebviewPanel: () => panel }, ViewColumn: { Beside: 2 }, Uri: { joinPath: path.join },
  });
  const inspector = new InspectorPanel(root, new TraceStore(), { view: { history: [] } }, { paused: () => false });
  const story = { entry: { file: app, line: 1 }, target: { file: repo, line: 4 }, steps: [], notes: [] };
  inspector.showDataStory(story);
  receive({ type: "ready" });
  assert.equal(messages.at(-1).replay.kind, "example");
  assert.equal(messages.at(-1).replay.end, story.target);
  inspector.refresh();
  assert.equal(messages.at(-1).type, "history");
  inspector.clearSample(packageFile);
  assert.equal(messages.length, 2);
  inspector.clearSample(app);
  assert.equal(messages.at(-2).type, "snapshot");
  assert.equal(messages.at(-2).replay, undefined);
  assert.equal(messages.at(-1).type, "notice");
});

test("Markdown includes scoped flow, SQL, line details, and source-mapped crash frames", () => {
  const { formatTraceLog } = loadInspector();
  const markdown = formatTraceLog(run, fixture, false);
  assert.match(markdown, /POST \/orders/);
  assert.match(markdown, /flowchart TD/);
  assert.match(markdown, /SELECT \?/);
  assert.match(markdown, /Line 8/);
  assert.match(markdown, /KeyError: order/);
  assert.match(markdown, /repo\.py:4 in fetch/);
  assert.match(markdown, /AUTH_TOKEN = \*\*\*/);
  assert.doesNotMatch(markdown, /should-not-export|site-packages/);
});

test("An explicit save writes only the selected Downloads file and refuses workspace and symlink paths", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "inlinetrace-export-"));
  try {
    const downloads = path.join(temp, "Downloads");
    const workspace = path.join(downloads, "project");
    const simulatedRun = { ...run, roots: [workspace] };
    const outside = path.join(temp, "elsewhere");
    await Promise.all([fs.mkdir(workspace, { recursive: true }), fs.mkdir(outside)]);
    const jump = path.join(downloads, "escape");
    await fs.symlink(outside, jump, process.platform === "win32" ? "junction" : "dir");
    const file = path.join(downloads, "chosen-trace.md");
    let choice = "Save to Downloads";
    let destination = file;
    let copied;
    const failures = [];
    const { exportTraceLogs, saveTraceFile } = loadInspector({
      Uri: { file: (fsPath) => ({ scheme: "file", fsPath }) },
      env: { clipboard: { writeText: async (text) => { copied = text; } } },
      window: {
        showQuickPick: async () => choice,
        showSaveDialog: async ({ defaultUri }) => {
          assert.equal(path.dirname(defaultUri.fsPath), downloads);
          assert.match(path.basename(defaultUri.fsPath), /^inlinetrace-\d{8}-\d{6}\.md$/);
          return destination && { scheme: "file", fsPath: destination };
        },
        showInformationMessage: () => undefined,
        showErrorMessage: (text) => failures.push(text),
      },
    }, temp);
    await exportTraceLogs(simulatedRun, fixture);
    assert.match(await fs.readFile(file, "utf8"), /# InlineTrace log/);
    assert.deepEqual(failures, []);
    await assert.rejects(saveTraceFile(downloads, file, [], "overwrite"), { code: "EEXIST" });
    await assert.rejects(saveTraceFile(downloads, path.join(workspace, "trace.md"), [workspace], "data"), /outside the open workspace/);
    await assert.rejects(saveTraceFile(downloads, path.join(jump, "trace.md"), [], "data"), /inside Downloads/);
    destination = undefined;
    await exportTraceLogs(simulatedRun, fixture);
    choice = "Copy to Clipboard";
    await exportTraceLogs(simulatedRun, fixture);
    assert.match(copied, /Crash state/);
    assert.deepEqual((await fs.readdir(downloads)).sort(), ["chosen-trace.md", "escape", "project"]);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
