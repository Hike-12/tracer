const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");

const runners = path.resolve(__dirname, "../runners");
const python = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");

async function availablePort() {
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function until(check, explanation) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error(explanation);
}

async function launch(t, group, command) {
  const root = path.join(__dirname, "fixtures", group);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "inlinetrace-test-"));
  const port = await availablePort();
  const marker = path.join(directory, "capture");
  await fs.writeFile(marker, "initial");
  await fs.copyFile(path.join(runners, "live_site.py"), path.join(directory, "sitecustomize.py"));
  const server = spawn(python, ["-B", "-u", ...command(port)], {
    cwd: root,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1",
      PYTHONPATH: [directory, root, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
      INLINETRACE_RUNNERS: runners,
      INLINETRACE_LIVE: JSON.stringify({ directory, roots: [root], includeLibraries: false }) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { logs += chunk.toString(); });
  const closed = once(server, "close");
  t.after(async () => {
    if (server.exitCode === null) server.kill();
    await closed;
    await fs.rm(directory, { recursive: true, force: true });
  });
  await until(async () => new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.end(); resolve(true); });
    socket.once("error", () => resolve(false));
  }), `${group} did not start`).catch((error) => { throw new Error(`${error.message}\n${logs}`); });
  const traces = async () => Promise.all((await fs.readdir(directory)).filter((name) => name.endsWith(".json"))
    .map(async (name) => JSON.parse(await fs.readFile(path.join(directory, name), "utf8")).snapshot));
  return {
    request: (route, options) => fetch(`http://127.0.0.1:${port}${route}`, options),
    traces,
    wait: (count) => until(async () => {
      const snapshots = await traces();
      return snapshots.length === count && snapshots;
    }, `Expected ${count} recorded requests`).catch((error) => { throw new Error(`${error.message}\n${logs}`); }),
    toggle: (enabled) => enabled ? fs.writeFile(marker, "resumed") : fs.rm(marker),
  };
}

function order(trace, names) {
  const calls = trace.steps.filter(({ kind }) => kind === "call").map(({ func }) => func);
  let index = -1;
  for (const name of names) {
    const next = calls.indexOf(name, index + 1);
    assert(next > index, JSON.stringify(calls));
    index = next;
  }
}

test("WSGI streams keep their own request when a server alternates between them", () => {
  const source = `import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from live_trace import active_request, wrap_wsgi
def app(_, environ, start):
    start("200 OK", [("Content-Type", "text/plain")])
    for i in range(2):
        assert active_request.get().path == environ["PATH_INFO"]
        yield environ["PATH_INFO"].encode()
with tempfile.TemporaryDirectory() as directory:
    Path(directory, "capture").write_text("test")
    wrapped = wrap_wsgi(app, {"directory": directory, "roots": [directory], "includeLibraries": False})
    streams = [wrapped(None, {"REQUEST_METHOD": "GET", "PATH_INFO": path}, lambda *args: None) for path in ("/a", "/b")]
    for _ in range(2):
        for stream in streams:
            next(stream)
            assert active_request.get() is None
    for stream in streams:
        list(stream)
    results = [json.loads(file.read_text())["snapshot"]["result"] for file in Path(directory).glob("*.json")]
    assert sorted((r["path"],r["bodyPreview"]) for r in results) == [("/a","/a/a"),("/b","/b/b")]`;
  const result = spawnSync(python, ["-B", "-c", source, runners], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("FastAPI live capture handles overlapping HTTP requests, worker threads, and pause", async (t) => {
  const server = await launch(t, "fastapi", (port) => ["-m", "uvicorn", "main:app", "--port", String(port)]);
  const responses = await Promise.all([20, 31].map((id) => server.request(`/api/items/overlap/${id}`)));
  assert.deepEqual(await Promise.all(responses.map((response) => response.json())), [{ item: 42 }, { item: 64 }]);
  const records = await server.wait(2);
  for (const record of records) {
    const id = record.result.path.split("/").at(-1);
    order(record, ["overlap", "get_item", "fetch"]);
    const entered = record.steps.find((step) => step.kind === "call" && step.func === "overlap");
    assert.equal(entered.values.item_id.summary, id);
    assert.equal(record.steps.filter((step) => step.kind === "call" && step.func === "overlap").length, 1);
    assert.equal(record.queryCount, 1);
  }
  await server.toggle(false);
  assert.equal((await server.request("/api/items/overlap/22")).status, 200);
  assert.equal((await server.traces()).length, 2);
  await server.toggle(true);
  const response = await server.request("/api/items/20?limit=1", { method: "POST",
    headers: { Authorization: "Bearer live-secret-value", "Content-Type": "application/json" },
    body: JSON.stringify({ tag: "fixture", token: "request-secret-value" }) });
  assert.equal(response.status, 201);
  const post = (await server.wait(3)).find((snapshot) => snapshot.result.method === "POST");
  assert.doesNotMatch(JSON.stringify(post), /(?:live|request)-secret-value/);
  assert.deepEqual(post.requestSample, { tag: "fixture", token: "***" });
  assert.equal(JSON.parse(post.result.bodyPreview).authorization, "***");
  assert.equal((await server.request("/api/items/failure")).status, 500);
  const failure = (await server.wait(4)).find((snapshot) => snapshot.result.status === 500);
  assert.equal(failure.failure.type, "ValueError");
  assert(failure.failure.file.endsWith("repo.py"));
  assert(failure.steps.some((step) => step.exception?.includes("Cannot load order 42")));
});

test("A Python launcher script can call uvicorn.run without declaring its framework", async (t) => {
  const server = await launch(t, "fastapi", (port) => ["start_market_dashboard.py", String(port)]);
  const response = await server.request("/api/items/overlap/20");
  assert.equal(response.status, 200);
  const [trace] = await server.wait(1);
  order(trace, ["overlap", "get_item", "fetch"]);
  assert.deepEqual(JSON.parse(trace.result.bodyPreview), { item: 42 });
});

test("Flask live capture records a real blueprint PATCH across files", async (t) => {
  const server = await launch(t, "flask", (port) =>
    ["-m", "flask", "--app", "app:create_app()", "run", "--port", String(port)]);
  const response = await server.request("/v1/widgets/19?tag=live", { method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Fixture": "live" }, body: '{"bonus":3}' });
  assert.equal(response.status, 200);
  const [trace] = await server.wait(1);
  order(trace, ["update", "get_value", "lookup"]);
  assert.deepEqual(JSON.parse(trace.result.bodyPreview), await response.json());
  assert(trace.steps.some((step) => step.kind === "return" && step.func === "lookup"));
  assert.equal((await server.request("/missing-route")).status, 404);
  const missing = (await server.wait(2)).find(record => record.result.status === 404);
  assert.deepEqual(missing.steps, []);
  assert.equal(missing.result.line, 0);
});

test("Flask masks a secret from the request JSON even after the app aliases and echoes it", async (t) => {
  const server = await launch(t, "flask", (port) =>
    ["-m", "flask", "--app", "app:create_app()", "run", "--port", String(port)]);
  const secret = "example-test-credential";
  const response = await server.request("/v1/alias", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: secret }),
  });
  assert.equal(await response.text(), `The app returned ${secret}`);
  const [trace] = await server.wait(1);
  assert.equal(JSON.stringify(trace).includes(secret), false, "the local trace kept the request credential");
  assert.equal(trace.result.bodyPreview, "The app returned ***");
});

test("Django runserver records the view, service, SQL, and repository", async (t) => {
  const server = await launch(t, "django", (port) =>
    ["manage.py", "runserver", `127.0.0.1:${port}`, "--noreload"]);
  const response = await server.request("/api/widgets/21/?limit=21");
  assert.equal(response.status, 200);
  const [trace] = await server.wait(1);
  assert.deepEqual(JSON.parse(trace.result.bodyPreview), { total: 42 });
  order(trace, ["widget", "calculate", "fetch"]);
  assert(trace.sql.some((query) => query.statement === "SELECT %s + %s" && query.driver === "Django"));
  assert.equal(trace.steps.find((step) => step.line === 7 && step.values?.total).values.total.summary, "42");
});
