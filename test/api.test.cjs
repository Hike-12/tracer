const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const { after, test } = require("node:test");
const { Script } = require("node:vm");
const { transformSync } = require("esbuild");

const project = path.resolve(__dirname, "..");
const fixtures = path.join(__dirname, "fixtures");
const prefix = "inlinetrace-test ";
const python = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const runner = path.join(project, "runners", "api_trace.py");
const storeCode = transformSync(readFileSync(path.join(project, "src", "traceStore.ts"), "utf8"), { loader: "ts", format: "cjs" }).code;
const storeModule = { exports: {} };
new Script(`(function(module, require) { ${storeCode}\n})`).runInThisContext()(storeModule, require);
const { TraceStore } = storeModule.exports;

function files(dir) {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const absolute = path.join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? files(absolute) : readFileSync(absolute).toString("base64")];
  }));
}

const fixtureFiles = files(fixtures);
after(() => assert.deepEqual(files(fixtures), fixtureFiles));

function pythonRun(root, args, input) {
  const result = spawnSync(python, ["-B", "-u", runner, ...args], {
    cwd: root, input, encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, DJANGO_SETTINGS_MODULE: "", PYTHONIOENCODING: "utf-8", INLINETRACE_PREFIX: prefix },
  });
  assert.ifError(result.error);
  return result;
}

function discover(root, filename) {
  const result = pythonRun(root, ["--discover"], readFileSync(filename, "utf8"));
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function run(group, name, definition, request, settings = {}) {
  const root = path.join(fixtures, group);
  const filename = path.join(root, name);
  const target = discover(root, filename).find((item) => item.name === definition);
  assert(target, `Expected a CodeLens target for ${definition}`);
  const result = pythonRun(root, [filename, JSON.stringify([root]), "15000", "0"], JSON.stringify({ target, request, ...settings }));
  const snapshots = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)));
  const snapshot = snapshots.at(-1);
  assert(snapshot, result.stderr);
  assert.equal(snapshot.error, undefined, result.stderr);
  const store = new TraceStore();
  for (const update of snapshots) {
    store.replace(update, new Set());
  }
  const trace = (relative) => store.get(path.join(root, relative));
  return { snapshot, snapshots, store, trace, target, exitCode: result.status };
}

function hop(trace, caller, callee, functionName) {
  const call = trace(callee).calls.find((item) => item.funcName === functionName);
  assert(call, `Missing call to ${functionName}`);
  assert(call.callerFile.replaceAll(path.sep, "/").endsWith(caller), JSON.stringify(call));
  assert(call.calleeFile.replaceAll(path.sep, "/").endsWith(callee), JSON.stringify(call));
  assert(trace(caller).calls.includes(call) || trace(caller).calls.some((item) =>
    item.funcName === functionName && item.callerFile === call.callerFile && item.calleeFile === call.calleeFile));
}

test("FastAPI TestClient traces a mounted router, service, and SQLite repo", () => {
  const { store, trace, target, snapshot, snapshots } = run("fastapi", "routes.py", "lookup", {
    method: "POST", pathParams: { item_id: 20 }, query: "limit=1",
    headers: { Authorization: "Bearer fixture-credential" }, body: { tag: "test" },
  });
  assert.equal(target.line, 8);
  assert.equal(store.result.status, 201);
  assert.equal(store.result.path, "/api/items/20");
  assert.equal(store.result.queryCount, 1);
  assert.equal(snapshot.queryCount, 1);
  assert.deepEqual(snapshot.requestSample, { tag: "test" });
  assert.deepEqual(snapshot.steps.filter((step) => step.kind === "call")
    .map((step) => step.func).filter((name) => ["lookup", "get_item", "fetch"].includes(name)),
    ["lookup", "get_item", "fetch"]);
  assert.equal(snapshot.sql.length, 1);
  const repositoryReturn = snapshot.steps.find(step => step.kind === "return" && step.func === "fetch");
  const callerAssignment = snapshot.steps.find(step => step.kind === "line" && step.func === "lookup" && step.values?.item);
  assert(repositoryReturn.order < callerAssignment.order);
  assert.equal(snapshot.sql[0].hopId, trace("repo.py").calls.find((call) => call.funcName === "fetch").id);
  assert.equal(trace("main.py"), undefined);
  assert(store.result.durationMs > 0);
  assert.deepEqual(JSON.parse(store.result.bodyPreview), { item: 42, tag: "test", authorization: "***" });
  assert.doesNotMatch(JSON.stringify(snapshots), /fixture-credential/);
  hop(trace, "routes.py", "service.py", "get_item");
  hop(trace, "service.py", "repo.py", "fetch");
  assert.equal(trace("repo.py").lines[6].values.result.summary, "42");
});

test("A failed FastAPI request points to the original repository exception and captures its locals", () => {
  const { snapshot, store, trace } = run("fastapi", "routes.py", "broken_order", { method: "GET" });
  assert.equal(store.result.status, 500);
  assert.equal(snapshot.failure.type, "ValueError");
  assert.equal(snapshot.failure.message, "Cannot load order 42");
  assert(snapshot.failure.file.endsWith("repo.py"));
  assert.equal(snapshot.failure.line, 13);
  assert.equal(snapshot.failure.locals.attempted.summary, "42");
  assert.deepEqual(snapshot.failure.stack.map((frame) => frame.func), ["broken_order", "reject_order", "fail"]);
  assert.equal(trace("repo.py").calls.find((call) => call.funcName === "fail").returnSummary, undefined);
  assert.equal(snapshot.queryCount, 0);
});

test("Flask finds a blueprint app factory and accepts the selected route method", () => {
  const { store, trace, target } = run("flask", "views.py", "update", {
    method: "PATCH", pathParams: { widget_id: 19 }, query: "tag=a%26b",
    headers: { "X-Fixture": "fixture" }, body: { bonus: 2 },
  });
  assert.deepEqual(target.methods, ["PUT", "PATCH"]);
  assert.equal(store.result.status, 200);
  assert.equal(store.result.path, "/v1/widgets/19");
  assert.deepEqual(JSON.parse(store.result.bodyPreview), { score: 42, source: "fixture", tag: "a&b" });
  hop(trace, "views.py", "service.py", "get_value");
  hop(trace, "service.py", "repo.py", "lookup");
  assert.equal(trace("service.py").lines[7].exception, undefined);
});

test("An explicit Flask factory starts the app and resolves its blueprint", () => {
  const { store } = run("flask", "views.py", "update", {
    method: "PUT", pathParams: { widget_id: 6 }, query: "tag=manual",
    headers: { "X-Fixture": "configured" }, body: { bonus: 3 },
  }, { pythonApp: "app:create_app()" });
  assert.equal(store.result.status, 200);
  assert.equal(store.result.path, "/v1/widgets/6");
  assert.deepEqual(JSON.parse(store.result.bodyPreview), { score: 18, source: "configured", tag: "manual" });
});

test("Django infers settings from manage.py and resolves included URLs", () => {
  const { store, trace, snapshot, target } = run("django", "config/views.py", "widget", {
    method: "GET", pathParams: { item_id: 21 }, query: "limit=21",
  });
  assert.equal(store.result.status, 200);
  assert.equal(store.result.path, "/api/widgets/21/");
  assert.deepEqual(JSON.parse(store.result.bodyPreview), { total: 42 });
  assert.deepEqual(target.parameterHints, ["item_id"]);
  assert.equal(store.result.queryCount, snapshot.sql.length);
  const setup = snapshot.sql.filter((query) => query.connectionSetup);
  assert(setup.some((query) => /PRAGMA foreign_keys = ON/i.test(query.statement)));
  const [statement] = snapshot.sql.filter((query) => !query.connectionSetup);
  assert.equal(setup.length + 1, snapshot.sql.length);
  assert.equal(statement.line, 6);
  assert.equal(statement.driver, "Django");
  assert.equal(statement.statement, "SELECT %s + %s");
  assert.equal(trace("config/repo.py").lines[7].values.total.summary, "42");
  hop(trace, "config/views.py", "config/service.py", "calculate");
  hop(trace, "config/service.py", "config/repo.py", "fetch");
});

test("Starlette uses an explicit entrypoint and reports redirects as responses", () => {
  const { store, trace } = run("starlette", "main.py", "redirect_home", { method: "GET" }, { pythonApp: "main:web" });
  assert.equal(store.result.status, 307);
  assert.equal(store.result.path, "/mounted/home");
  assert.equal(trace("main.py").lines[7].values.status.summary, "307");
  const rejected = run("starlette", "main.py", "redirect_home", { method: "POST" }, { pythonApp: "main:web" });
  assert.equal(rejected.store.result.status, 405);
});

test("Pytest runs one async class method and captures its calls across files", () => {
  const { store, trace, exitCode } = run("pytest", "test_math.py", "TestMath.test_selected");
  assert.equal(exitCode, 0);
  assert.equal(store.result.passed, 1);
  assert.equal(store.result.failed, 0);
  assert.equal(trace("test_math.py").lines[7].values.answer.summary, "42");
  assert(!trace("test_math.py").lines[11]);
  hop(trace, "test_math.py", "service.py", "calculate");
  hop(trace, "service.py", "repo.py", "fetch");
});

test("A pytest failure preserves earlier values and records the assertion", () => {
  const { store, trace, exitCode } = run("pytest", "test_math.py", "test_failure");
  assert.equal(exitCode, 1);
  assert.equal(store.result.failed, 1);
  assert.equal(trace("test_math.py").lines[15].values.value.summary, "42");
  assert.equal(trace("test_math.py").lines[16].exception.type, "AssertionError");
});
