const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const { after, test } = require("node:test");

const project = path.resolve(__dirname, "..");
const fixtures = path.join(__dirname, "fixtures");
const prefix = "inlinetrace-test ";

function snapshot(dir) {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const name = path.join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshot(name) : createHash("sha256").update(readFileSync(name)).digest("hex")];
  }));
}

const originalFixtures = snapshot(fixtures);
after(() => assert.deepEqual(snapshot(fixtures), originalFixtures, "runners must leave fixture files and directories untouched"));

test("TypeScript hides cookie values and distinguishes special numbers and undefined from null", () => {
  const trace = run("js", "values.ts");
  assert.equal(trace.outcome, "completed");
  assert.deepEqual(JSON.parse(trace.entry.lines[1].values.payload.preview),
    { cookie: "***", amounts: ["NaN", "Infinity", "<undefined>"] });
  assert.equal(trace.entry.lines[2].values.echoed.preview, '"***"');
  assert.doesNotMatch(JSON.stringify(trace.snapshots), /fixture-cookie-value/);
});

function run(language, name, timeout = 5000) {
  const root = path.join(fixtures, language);
  const file = path.join(root, name);
  const python = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const executable = language === "python" ? python : process.execPath;
  const args = language === "python"
    ? ["-B", "-u", path.join(project, "runners", "py_trace.py")]
    : ["--enable-source-maps", "--require", path.join(project, "dist", "js_trace.cjs")];
  const result = spawnSync(executable, [...args, file, JSON.stringify([root]), String(timeout), "0"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, INLINETRACE_PREFIX: prefix },
    timeout: timeout + 2000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(result.error);
  const snapshots = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)));
  assert(snapshots.length, `expected trace output: ${result.stderr}`);
  const trace = snapshots.at(-1);
  const traces = (name) => trace.files[path.join(root, name)];
  return { ...trace, entry: traces(name), traces, status: result.status, snapshots };
}

test("Python loop counts executions and keeps the first and last five samples", () => {
  const { entry, outcome } = run("python", "loop.py");
  assert.equal(outcome, "completed");
  const loop = entry.lines[3];
  assert.equal(loop.count, 50);
  assert.equal(loop.values.total.summary, "1225");
  assert.deepEqual(loop.first.map((sample) => sample.iteration), [1, 2, 3, 4, 5]);
  assert.deepEqual(loop.last.map((sample) => sample.iteration), [46, 47, 48, 49, 50]);
  assert(loop.elapsedMs > 0);
});

test("Python traces calls and return values across workspace files", () => {
  const { entry, traces } = run("python", "main.py");
  assert.equal(entry.lines[3].values.answer.summary, "42");
  const helper = traces("helper.py");
  assert.equal(helper.lines[2].values.result.summary, "42");
  const hop = helper.calls.find((call) => call.funcName === "double");
  assert(hop.callerFile.endsWith("main.py"));
  assert.equal(hop.callerLine, 3);
  assert.equal(hop.calleeLine, 1);
  assert.equal(hop.argsSummary.value.summary, "21");
  assert.equal(hop.returnSummary.summary, "42");
  assert(hop.durationMs > 0);
  assert.deepEqual(entry.calls.find((call) => call.funcName === "double"), hop);
});

test("Python redacts variable names, dictionary keys, and known secrets in errors", () => {
  const { files, entry, outcome, snapshots } = run("python", "secrets.py");
  assert.equal(outcome, "error");
  assert.equal(entry.lines[1].values.API_KEY.summary, "***");
  assert.match(entry.lines[2].values.options.preview, /"password": "\*\*\*"/);
  assert.match(entry.lines[3].exception.message, /\*\*\*/);
  assert.doesNotMatch(JSON.stringify({ files, snapshots }), /sandbox-(key|password)-value/);
});

test("Python preserves snapshots and the exact source line of an uncaught exception", () => {
  const { entry, outcome, status, failure } = run("python", "crash.py");
  assert.equal(status, 1);
  assert.equal(outcome, "error");
  assert.equal(entry.lines[2].values.value.summary, "42");
  assert.deepEqual(entry.lines[3].exception, {
    type: "RuntimeError", message: "intentional exception", line: 3,
  });
  assert.equal(failure.line, 3);
  assert(failure.stack.some((frame) => frame.file.endsWith("crash.py") && frame.line === 3));
  assert.equal(failure.locals.value.summary, "42");
});

test("Python keeps interleaved coroutine arguments and return values together", () => {
  const { entry, outcome } = run("python", "async_calls.py");
  assert.equal(outcome, "completed");
  const workers = entry.calls.filter((call) => call.funcName === "worker");
  assert.deepEqual(workers.map((call) => [call.argsSummary.value.summary, call.returnSummary.summary]), [
    ["10", "20"], ["20", "40"],
  ]);
});

test("Python captures SQLite timing and redacts statement literals", () => {
  const { entry, outcome, sql, queryCount } = run("python", "sql.py");
  assert.equal(outcome, "completed");
  for (const line of [5, 6]) {
    assert.equal(entry.lines[line].db.count, 1);
    assert(entry.lines[line].db.elapsedMs >= 0);
  }
  assert.equal(queryCount, 2);
  assert.deepEqual(sql.map((query) => [query.line, query.statement]), [[5, "SELECT ?, ?"], [6, "SELECT ?"]]);
  assert.doesNotMatch(JSON.stringify(sql), /fixture-private-sql-value/);
});

test("TypeScript traces imports, typed locals, and redacted nested values from memory", () => {
  const { entry, traces, outcome, snapshots } = run("js", "main.ts");
  assert.equal(outcome, "completed");
  assert.equal(entry.lines[4].values.answer.summary, "42");
  assert.equal(traces("helper.ts").lines[2].values.result.summary, "42");
  const call = traces("helper.ts").calls.find((item) => item.funcName === "double");
  assert.equal(call.returnSummary.summary, "42");
  assert(call.callerFile.endsWith("main.ts"));
  assert.equal(call.callerLine, 4);
  assert.match(entry.lines[5].values.credentials.preview, /"authToken": "\*\*\*"/);
  assert.doesNotMatch(JSON.stringify(snapshots), /sandbox-js-token/);
});

test("JavaScript preserves module identity and traces CommonJS imports", () => {
  const { entry, traces, outcome } = run("js", "common.cjs");
  assert.equal(outcome, "completed");
  assert.equal(entry.lines[3].values.result.summary, "42");
  assert.equal(traces("answer.cjs").lines[1].values.answer.summary, "41");
});

test("JavaScript maps runtime errors and stack frames back to the original line", () => {
  const { entry, outcome, failure } = run("js", "crash.js");
  assert.equal(outcome, "error");
  assert.equal(entry.lines[1].values.value.summary, "42");
  assert.equal(entry.lines[2].exception.type, "SyntaxError");
  assert.equal(failure.line, 2);
  assert(failure.stack.some((frame) => frame.file.endsWith("crash.js") && frame.line === 2));
});

test("both runners stop tight loops and preserve partial traces", () => {
  for (const [language, file] of [["python", "timeout.py"], ["js", "timeout.ts"]]) {
    const { entry, outcome, status } = run(language, file, 400);
    assert.equal(status, 124);
    assert.equal(outcome, "timeout");
    assert(entry.lines[3].count > 1);
  }
});
