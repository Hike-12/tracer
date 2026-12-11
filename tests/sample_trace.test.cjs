const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const project = path.resolve(__dirname, "..");
const demo = path.join(project, "demo");
const python = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const runner = path.join(project, "runners", "sample_trace.py");
const scenario = JSON.parse(fs.readFileSync(path.join(demo, "sample.json"), "utf8"));

function sample(root, file, payload, env = {}) {
  const result = spawnSync(python, ["-I", "-S", "-B", "-X", "utf8", runner], {
    cwd: root, input: JSON.stringify({ roots: [root], file: path.join(root, file), line: 1, ...payload }),
    encoding: "utf8", timeout: 8000, maxBuffer: 12 * 1024 * 1024, env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function projectFiles(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "inlinetrace-sample-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

test("The packaged demo follows supplied JSON through seven files and never creates a database", (t) => {
  const root = projectFiles(t, {});
  const db = path.join(root, "not-created.sqlite3");
  const env = { INLINETRACE_DEMO_DB: db };
  const trace = sample(demo, "shop/pipeline.py", { name: "build_quote", argument: "cart",
    input: JSON.stringify(scenario.input), returns: JSON.stringify(scenario.returns) }, env);
  assert.equal(trace.outcome, "completed");
  assert.equal(trace.sample.output.totals.total_cents, 6728);
  assert.deepEqual(trace.sample.input, scenario.input);
  const touched = new Set(trace.steps.map(step => path.basename(step.file)));
  assert.deepEqual([...touched].sort(), ["cart.py", "delivery.py", "discounts.py", "pipeline.py", "presentation.py", "pricing.py", "totals.py"]);
  const price = trace.steps.findIndex(step => step.kind === "return" && step.func === "price_items");
  const caller = trace.steps.findIndex(step => step.func === "build_quote" && step.values?.priced);
  assert(price >= 0 && price < caller);
  assert.equal(JSON.parse(trace.steps[caller].values.priced.preview)[0].line_cents, 2500);
  assert(trace.steps.some(step => step.note === "Used sample return for save_quote"));
  assert.equal(fs.existsSync(db), false);

  const changed = structuredClone(scenario.input);
  changed.items[0].qty = 3;
  const updated = sample(demo, "shop/pipeline.py", { name: "build_quote", argument: "cart",
    input: JSON.stringify(changed), returns: JSON.stringify(scenario.returns) }, env);
  assert.equal(updated.sample.output.totals.total_cents, 7806);
  assert.equal(updated.sample.output.totals.delivery_cents, 0);
  assert.equal(fs.existsSync(db), false);
});

test("It stops before a database call, preserves earlier values, and names the function to replace", (t) => {
  const root = projectFiles(t, {
    "app.py": "from repo import update\nraise RuntimeError('This module was imported')\ndef price(data):\n    total = data['amount'] * 2\n    written = update(total)\n    return {'total': total, 'written': written}\n",
    "repo.py": "import sqlite3\nopen('imported.txt', 'w').close()\ndef update(total):\n    with sqlite3.connect('purchases.db') as conn:\n        conn.execute('CREATE TABLE purchases(total INT)')\n        return True\n",
  });
  const params = { line: 3, input: '{"amount": 4}', argument: "data" };
  const trace = sample(root, "app.py", params);
  assert.equal(trace.outcome, "error");
  assert.equal(trace.sample.issue.call, "repo.update");
  assert.equal(trace.sample.issue.line, 4);
  assert.equal(path.basename(trace.sample.issue.file), "repo.py");
  assert.equal(Object.hasOwn(trace.sample, "output"), false);
  assert.equal(trace.steps.find(step => step.values?.total && step.kind === "line").values.total.preview, "8");
  const resumed = sample(root, "app.py", { ...params, returns: '{"repo.update": null}' });
  assert.deepEqual(resumed.sample.output, { total: 8, written: null });
  assert.deepEqual(fs.readdirSync(root).sort(), ["app.py", "repo.py"]);
});

test("It uses current unsaved source, evaluates nested helpers, and sets a variable at the specified line", (t) => {
  const root = projectFiles(t, {
    "app.py": "from helper import score as calculate\ndef run(data):\n    limit = 2\n    score = calculate(data, factor=limit)\n    return {'data': data, 'score': score}\n",
    "helper.py": "def score(data, *, factor=7):\n    data['new'] = [factor * item for item in data['items'] if item > 0]\n    data.pop('draft', None)\n    return sum(data['new'])\n",
  });
  const helper = path.join(root, "helper.py");
  const overlay = fs.readFileSync(helper, "utf8").replace("factor * item", "factor * item + 1");
  const params = { line: 2, argument: "data", input: '{"items":[0,2,3],"draft":true}',
    overlays: { [helper]: overlay }, setValues: { line: 4, json: '{"limit":10}' } };
  const trace = sample(root, "app.py", params);
  assert.deepEqual(trace.sample.output, { data: { items: [0, 2, 3], new: [21, 31] }, score: 52 });
  assert(trace.steps.some(step => step.note === "Used your values" && step.line === 4));
  assert.equal(fs.readFileSync(helper, "utf8").includes("item + 1"), false);
  const missing = sample(root, "app.py", { ...params, setValues: { line: 5, json: '{"limit":10}' } });
  assert.deepEqual(missing.sample.output.data.new, [5, 7]);
});

test("Types and real errors stay distinct, and secrets are masked in every saved step", (t) => {
  const root = projectFiles(t, {
    "example.py": "def examine(payload):\n    alias = payload['token']\n    payload['copy'] = alias\n    result = [True, 'True', False, None, payload['id']]\n    return result\n\ndef error(payload):\n    value = payload['value']\n    return value / 0\n",
  });
  const trace = sample(root, "example.py", { argument: "payload", input: '{"token":"keep-private","id":9007199254740993}' });
  assert.deepEqual(trace.sample.output, [true, "True", false, null, "9007199254740993"]);
  assert.doesNotMatch(JSON.stringify(trace), /keep-private/);
  const broken = sample(root, "example.py", { name: "error", argument: "payload", input: '{"value":12}' });
  assert.equal(broken.sample.issue.kind, "error");
  assert.equal(broken.sample.issue.line, 9);
  assert.match(broken.sample.issue.message, /division by zero/);
  assert.equal(broken.steps.find(step => step.values?.value).values.value.preview, "12");
});

test("A static method, async call, and generator follow ordinary Python call order", (t) => {
  const root = projectFiles(t, {
    "app.py": "from rules import Number\nasync def run(items, /, *, limit=3):\n    data = (item for item in items if item > 0)\n    result = await double(sum(data))\n    return Number.clamp(result, limit)\n\nasync def double(value):\n    return value * 2\n",
    "rules.py": "class Number:\n    @staticmethod\n    def clamp(value, maximum):\n        return min(value, maximum)\n",
  });
  const trace = sample(root, "app.py", { line: 2, input: '{"items":[1,0,3],"limit":5}' });
  assert.equal(trace.sample.output, 5);
  assert.deepEqual(trace.steps.filter(step => step.kind === "call").map(step => step.func), ["run", "double", "Number.clamp"]);
  const invalid = sample(root, "app.py", { line: 2, input: '{"items":' });
  assert.equal(invalid.sample.issue.kind, "input");
  assert.match(invalid.sample.issue.message, /line 1/);
});

test("Use example includes nested input fields and infers common numeric operations", (t) => {
  const root = projectFiles(t, {
    "app.py": "def price(order):\n    return order['item']['qty'] * 3\n",
  });
  const described = sample(root, "app.py", { action: "describe" });
  assert.deepEqual(described.target.example, { order: { item: { qty: 1 } } });
  const result = sample(root, "app.py", { input: JSON.stringify(described.target.example) });
  assert.equal(result.sample.output, 3);
});

test("Try with JSON finds a route past line 6000 in a file over 1 MB and follows its helper", t => {
  const padding = "# " + "documented field ".repeat(12) + "\n";
  const source = padding.repeat(6000) + [
    "from helper import total", "@app.post('/quote')", "def quote(data):", "    return total(data['qty'])", "",
  ].join("\n");
  const root = projectFiles(t, { "app.py": source, "helper.py": "def total(qty):\n    return {'total': qty * 3}\n" });
  const lenses = spawnSync(python, ["-I", "-S", "-B", "-X", "utf8", path.join(project, "runners/python_targets.py")], {
    input: source, encoding: "utf8", timeout: 4000,
  });
  assert.ifError(lenses.error);
  const actions = JSON.parse(lenses.stdout);
  assert.equal(actions.targets[0].path, "/quote");
  assert.equal(actions.functions[0].definitionLine, 6003);
  const trace = sample(root, "app.py", { line: 6004, input: '{"qty":7}', argument: "data" });
  assert.deepEqual(trace.sample.output, { total: 21 });
  const hop = trace.files[path.join(root, "helper.py")].calls[0];
  assert.deepEqual([hop.callerLine, hop.calleeLine], [6004, 1]);
  assert.deepEqual(fs.readdirSync(root).sort(), ["app.py", "helper.py"]);
});

test("A function executing 6000 updates records the last change and final JSON", t => {
  const root = projectFiles(t, { "large.py": "def count(value):\n" + "    value += 1\n".repeat(6000) + "    return {'total': value}\n" });
  const trace = sample(root, "large.py", { argument: "value", input: "7" });
  assert.deepEqual(trace.sample.output, { total: 6007 });
  assert.equal(trace.stepsTruncated, false);
  assert.equal(trace.files[path.join(root, "large.py")].lines[6001].values.value.preview, "6007");
  assert.equal(trace.steps.at(-1).line, 6002);
});
