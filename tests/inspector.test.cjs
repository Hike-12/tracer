const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Script } = require("node:vm");

const root = path.resolve(__dirname, "..");

function loadInspector(vscode = {}, home) {
  const source = buildSync({
    stdin: { contents: 'export * from "./src/exportLogs"; export * from "./src/inspectionModel"; export * from "./src/ghostText";', resolveDir: root },
    write: false, bundle: true, platform: "node", external: ["vscode"],
  }).outputFiles[0].text;
  const module = { exports: {} };
  new Script(`(function(require, module, exports) { ${source}\n})`).runInThisContext()((name) => {
    if (name === "vscode") return vscode;
    if (name === "node:os" && home) return { ...os, homedir: () => home };
    return require(name);
  }, module, module.exports);
  return module.exports;
}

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

test("Ghost previews fit the configured budget and preserve Unicode in split groups", () => {
  const { ghostLimit, summarizeGhost, truncateGhost } = loadInspector();
  assert.equal(ghostLimit(60, 1), 60);
  assert.equal(ghostLimit(60, 2), 40);
  assert.equal(ghostLimit(5, 2), 5);
  const line = { count: 10, elapsedMs: 3, values: { total: { summary: "a".repeat(100) } } };
  const preview = summarizeGhost(line, 40);
  assert(preview.length <= 40);
  assert.match(preview, /^\[x10\] total = /);
  assert.match(preview, /… · 3\.00 ms$/);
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
  assert.match(workspace.mermaid, /p0->>p1:/);
  assert.doesNotMatch(workspace.mermaid, /\n\s*participant injected|<script>|should-not-export/);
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

test("Markdown includes scoped flow, SQL, line details, and source-mapped crash frames", () => {
  const { formatTraceLog } = loadInspector();
  const markdown = formatTraceLog(run, fixture, false);
  assert.match(markdown, /POST \/orders/);
  assert.match(markdown, /sequenceDiagram/);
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
    await exportTraceLogs(run, fixture);
    assert.match(await fs.readFile(file, "utf8"), /# InlineTrace log/);
    assert.deepEqual(failures, []);
    await assert.rejects(saveTraceFile(downloads, file, [], "overwrite"), { code: "EEXIST" });
    await assert.rejects(saveTraceFile(downloads, path.join(workspace, "trace.md"), [workspace], "data"), /outside the open workspace/);
    await assert.rejects(saveTraceFile(downloads, path.join(jump, "trace.md"), [], "data"), /inside Downloads/);
    destination = undefined;
    await exportTraceLogs(run, fixture);
    choice = "Copy to Clipboard";
    await exportTraceLogs(run, fixture);
    assert.match(copied, /Crash state/);
    assert.deepEqual((await fs.readdir(downloads)).sort(), ["chosen-trace.md", "escape", "project"]);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
