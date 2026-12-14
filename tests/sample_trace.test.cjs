const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createInterface } = require("node:readline");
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

function routes(root, files) {
  return sample(root, files[0], { action: "routes", files: files.map(file => path.join(root, file)) });
}

function sampleWorker(t, root) {
  const child = spawn(python, ["-I", "-S", "-B", "-u", "-X", "utf8", runner, "--worker"], {
    cwd: project, windowsHide: true,
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.on("data", text => { errors += text; });
  t.after(() => child.stdin.end());
  return async options => {
    child.stdin.write(JSON.stringify({ roots: [root], ...options }) + "\n");
    const reply = await replies.next();
    assert.equal(reply.done, false, errors);
    const data = JSON.parse(reply.value);
    assert.equal(data.readerError, undefined);
    return data;
  };
}

test("Repeated trials cross 20 files past line 10000, with fresh inputs, unsaved changes and saved edits", { timeout: 30000 }, async t => {
  const files = {
    "orders.py": Array.from({ length: 2000 }, (_, i) =>
      "def rule_" + i + "(n):\n    amount = n + 1\n    tax = amount * 2\n    return tax\n\n").join("") +
      "from flask import Blueprint, request\nfrom step1 import apply\napi = Blueprint('api', __name__, url_prefix='/v1')\n" +
      "@api.post('/orders/<int:id>')\ndef order(id):\n    data = request.get_json()\n    return {'id': id, 'amount': apply(data['qty'])}, 201\n",
  };
  for (let i = 1; i < 19; i++) {
    files["step" + i + ".py"] = "from step" + (i + 1) + " import apply as next_step\ndef apply(value):\n    return next_step(value + 1)\n";
  }
  files["step19.py"] = "def apply(value, log=[]):\n    log.append(value)\n    return sum(log) + 1\n";
  const root = projectFiles(t, files);
  const file = path.join(root, "orders.py");
  const helper = path.join(root, "step19.py");
  const started = performance.now();
  const read = sampleWorker(t, root);
  const discover = () => read({ action: "routes", files: Object.keys(files).map(name => path.join(root, name)) });
  const [{ path: rule, line }] = (await discover()).routes;
  const cold = performance.now() - started;
  assert.equal(rule, "/v1/orders/<int:id>");
  assert.equal(line, 10005);
  const lenses = await read({ action: "lenses", file, line: 1 });
  assert.equal(lenses.functions.at(-1).flask, true);
  const { target } = await read({ action: "describe", file, line });
  assert.deepEqual(target.bodyExample, { qty: 1 });
  const run = async (qty, amount, overlays) => {
    const trace = await read({ file, line, input: JSON.stringify({ qty }), overlays,
      route: { path: rule, method: "POST", url: "/v1/orders/42" } });
    assert.equal(trace.sample.issue, undefined);
    assert.equal(trace.sample.route.status, 201);
    assert.equal(Object.keys(trace.files).length, 20);
    assert.deepEqual(trace.sample.output, { id: 42, amount });
    return trace.sample.sources[helper];
  };
  const original = await run(3, 22);
  if (process.env.INLINETRACE_BENCHMARK === "1") {
    t.diagnostic("New worker and route discovery in 20 files: " + cold.toFixed(2) + " ms");
    async function measure(label, action) {
      const times = [];
      for (let index = 0; index < 51; index++) {
        const start = performance.now();
        await action(index);
        if (index) times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      const median = (times[24] + times[25]) / 2;
      t.diagnostic(label + ", 50 repeats: median " + median.toFixed(2) + " ms, p95 " + times[47].toFixed(2) + " ms");
    }
    await measure("Reopen the handler", async () => {
      assert.equal((await read({ action: "describe", file, line })).target.line, line);
    });
    await measure("One small function in the 10000-line file", async index => {
      const result = await read({ file, line: 9996, name: "rule_1999", input: String(index), argument: "n" });
      assert.equal(result.sample.output, (index + 1) * 2);
    });
    await measure("Route through 20 files with different inputs", index => run(index, index + 19));
  }
  const changed = await run(4, 30, { [helper]: files["step19.py"].replace("+ 1", "+ 8") });
  assert.notEqual(changed, original);
  assert.equal(await run(5, 24), original);
  fs.writeFileSync(helper, files["step19.py"].replace("+ 1", "+ 8"));
  assert.equal(await run(6, 32), changed);
  assert.equal((await discover()).routes.length, 1);
  fs.writeFileSync(helper, files["step19.py"] +
    "\nfrom flask import Blueprint\napi = Blueprint('more', __name__)\n@api.get('/new')\ndef added(): return {}\n");
  assert.equal((await discover()).routes.some(route => route.path === "/new"), true);
});

test("A pasted Flask URL binds nested blueprints, query values, headers and JSON without importing the app", t => {
  const files = {
    "create.py": [
      "from flask import Blueprint, Flask",
      "from shop.views import orders as api",
      "def create_app():",
      "    open('started', 'w')",
      "    app = Flask(__name__)",
      "    parent = Blueprint('v2', __name__)",
      "    parent.register_blueprint(api)",
      "    app.register_blueprint(parent, url_prefix='/api/v2')",
      "    return app",
    ].join("\n"),
    "shop/views.py": [
      "from flask import Blueprint, request as req, jsonify",
      "from .cost import price",
      "open('imported', 'w')",
      "orders = Blueprint('store', __name__, url_prefix='/shops/<int:shop>')",
      "@orders.route('/orders/<order>', methods=['POST', 'PATCH'])",
      "def update(shop, order):",
      "    body = req.get_json(silent=True) or {}",
      "    qty = body.get('qty', 1)",
      "    cost = price(body['item']['cents'], qty)",
      "    alias = req.headers.get('authorization')",
      "    return jsonify(order=order, shop=shop, total=cost, method=req.method, city=req.headers['X-CITY'],",
      "                   tags=req.args.getlist('tag'), offset=req.args.get('offset', 0, type=int),",
      "                   alias=alias, version=req.args.get('v', 7, int)), 202",
    ].join("\n"),
    "shop/cost.py": "def price(cents, qty):\n    return int(cents) * qty\n",
    "bad.py": "from flask import Blueprint\nbad syntax!\n",
    "other.py": "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/other')\ndef other(): return 1\n",
  };
  const root = projectFiles(t, files);
  const found = routes(root, Object.keys(files));
  assert.equal(found.skipped, 1);
  const rule = "/api/v2/shops/<int:shop>/orders/<order>";
  assert.deepEqual(found.routes, [{ file: path.join(root, "shop/views.py"), path: rule,
    name: "update", line: 6, methods: ["POST", "PATCH"] }]);
  const target = sample(root, "shop/views.py", { line: 6, action: "describe" }).target;
  assert.equal(target.bodyExample.qty, 1);
  assert(Object.hasOwn(target.bodyExample.item, "cents"));
  const params = { line: 6, input: '{"qty":2,"item":{"cents":15}}', route: {
    path: rule, method: "PATCH", url: "{{base_url}}/api/v2/shops/27/orders/B%204?tag=a&tag=b&offset=3&v=bad&token=hidden-query",
    headers: '{"X-City":"Pune","Authorization":"Bearer sample-private"}',
  } };
  const trace = sample(root, "shop/views.py", params);
  assert.equal(trace.sample.issue, undefined);
  assert.deepEqual(trace.sample.route, { method: "PATCH", path: rule, status: 202 });
  assert.deepEqual(trace.sample.input, { path: { shop: 27, order: "B 4" },
    query: { tag: ["a", "b"], offset: "3", v: "bad", token: "***" }, body: JSON.parse(params.input) });
  assert.deepEqual(trace.sample.output, { order: "B 4", shop: 27, total: 30, method: "PATCH",
    city: "Pune", tags: ["a", "b"], offset: 3, alias: "***", version: 7 });
  assert.doesNotMatch(JSON.stringify(trace), /sample-private|hidden-query|base_url/);
  assert.equal(fs.existsSync(path.join(root, "imported")), false);
  assert.equal(fs.existsSync(path.join(root, "started")), false);
  const bad = sample(root, "shop/views.py", { ...params, route: { ...params.route, url: "/api/v2/shops/text/orders/1" } });
  assert.equal(bad.sample.issue.kind, "input");
  assert.equal(bad.steps.length, 0);
});

test("Use example follows a forwarded body across services and respects unsaved field changes", async t => {
  const root = projectFiles(t, {
    "views.py": "from flask import Flask, request\nfrom service import price\napp = Flask(__name__)\n@app.post('/quote')\ndef quote():\n    return price(request.get_json())\n",
    "service.py": "from pricing import total\ndef price(cart):\n    return {'amount': total(data=cart)}\n",
    "pricing.py": "def total(data):\n    return sum(row['qty'] * row['price'] for row in data['items'])\n",
  });
  const read = sampleWorker(t, root);
  const options = { file: path.join(root, "views.py"), line: 5, action: "describe" };
  const example = (await read(options)).target.bodyExample;
  assert.deepEqual(example, { items: [{ qty: 1, price: 1 }] });
  const trace = await read({ file: options.file, line: 5, input: JSON.stringify(example),
    route: { path: "/quote", method: "POST", url: "/quote" } });
  assert.deepEqual(trace.sample.output, { amount: 1 });
  const overlays = { [path.join(root, "pricing.py")]: "def total(data): return data['amount'] * 2\n" };
  assert.deepEqual((await read({ ...options, overlays })).target.bodyExample, { amount: 1 });
  assert.deepEqual((await read(options)).target.bodyExample, example);
});

test("A route can read, edit, delete and slice nested JSON with the same example on Python 3.8 and newer", async t => {
  const root = projectFiles(t, {
    "cart.py": [
      "from flask import request",
      "@app.post('/cart')",
      "def cart():",
      "    items = request.json['items']",
      "    count = items[0]['qty']",
      "    items[0]['qty'] += 1",
      "    del items[0]['name']",
      "    return {'count': count, 'first': items[0], 'rest': items[1:]}",
    ].join("\n"),
  });
  const read = sampleWorker(t, root);
  const options = { file: path.join(root, "cart.py"), line: 3 };
  const { target } = await read({ ...options, action: "describe" });
  assert.equal(target.bodyExample.items[0].qty, 1);
  const trace = await read({ ...options, route: { method: "POST", path: "/cart", url: "/cart" },
    input: JSON.stringify({ items: [{ name: "Tea", qty: 2 }, { qty: 4 }] }) });
  assert.deepEqual(trace.sample.output, { count: 2, first: { qty: 3 }, rest: [{ qty: 4 }] });
  assert.deepEqual(trace.sample.input.body.items[0], { name: "Tea", qty: 2 });
});

test("The reader accepts all configured roots and rejects a shared path prefix outside them", async t => {
  const root = projectFiles(t, {
    "app/main.py": "def run(): return 1",
    "app-copy/main.py": "def run(): return 2",
    "services/main.py": "def run(): return 3",
  });
  const read = sampleWorker(t, root);
  const roots = [path.join(root, "app"), path.join(root, "services")];
  const describe = dir => read({ roots, action: "describe", file: path.join(root, dir, "main.py"), line: 1 });
  assert.equal((await describe("services")).target.name, "run");
  assert.equal((await describe("app-copy")).issue.kind, "input");
  assert.equal((await describe("app")).target.name, "run");
});

test("A sample return can supply nested row fields and local edits without opening the database", t => {
  const root = projectFiles(t, {
    "api.py": [
      "from flask import Flask, request, jsonify",
      "from repo import fetch",
      "app = Flask(__name__)",
      "@app.post('/price/<int:id>')",
      "def price(id):",
      "    order = fetch(id)",
      "    if order is None: return {'error': 'missing'}, 404",
      "    order.total += request.json['extra']",
      "    alias = request.headers['Authorization'].split()[1]",
      "    return jsonify(name=order.customer.name, total=order.get('total'), copy=alias)",
    ].join("\n"),
    "repo.py": "def fetch(id):\n    with open('private-database', 'w') as db:\n        return db.read()\n",
  });
  const params = { line: 5, input: '{"extra":7}', route: {
    method: "POST", path: "/price/<int:id>", url: "/price/8", headers: '{"Authorization":"Bearer local-credential"}',
  } };
  const stopped = sample(root, "api.py", params);
  assert.equal(stopped.sample.issue.call, "repo.fetch");
  const missing = sample(root, "api.py", { ...params, returns: '{"repo.fetch":null}' });
  assert.equal(missing.sample.route.status, 404);
  const result = sample(root, "api.py", { ...params,
    returns: '{"repo.fetch":{"customer":{"name":"Asha"},"total":28,"password":"sensitive-text"}}' });
  assert.deepEqual(result.sample.output, { name: "Asha", total: 35, copy: "***" });
  assert.doesNotMatch(JSON.stringify(result), /local-credential|sensitive-text/);
  assert.equal(result.steps.find(step => step.note === "Used sample return for repo.fetch").output.total, 28);
  assert.equal(JSON.parse(result.steps.find(step => step.line === 8).values.order.preview).total, 35);
  assert(!fs.existsSync(path.join(root, "private-database")));
});

test("A multiline call after non-ASCII text keeps its name when supplying a sample return", t => {
  const root = projectFiles(t, {
    "api.py": [
      "from database import Order",
      "def price(ids):",
      "    return {'city': '東京', 'amount': Order.query.filter_by(",
      "        id=ids[0]).first().amount}",
    ].join("\n"),
  });
  const params = { line: 2, input: "[42]", argument: "ids" };
  const lookup = sample(root, "api.py", params).sample.issue.call;
  assert.equal(lookup.replace(/\s+/g, ""), "Order.query.filter_by(id=ids[0]).first");
  const returns = JSON.stringify({ [lookup]: { amount: 65 } });
  assert.deepEqual(sample(root, "api.py", { ...params, returns }).sample.output, { city: "東京", amount: 65 });
});

test("A chained database lookup can be replaced and a Flask response keeps its JSON and assigned status", t => {
  const root = projectFiles(t, {
    "api.py": [
      "from http import HTTPStatus as Status",
      "from flask import Flask, jsonify, request",
      "from database import Order",
      "app = Flask(__name__)",
      "@app.patch('/orders/<int:id>')",
      "def update(id):",
      "    row = Order.query.filter_by(id=id).first()",
      "    if row is None: return jsonify(error='missing'), Status.NOT_FOUND.value",
      "    row.total += request.json['extra']",
      "    data = {'total': row.total}",
      "    response = jsonify(data)",
      "    response.status_code = Status.ACCEPTED",
      "    data.clear()",
      "    response.get_json().clear()",
      "    response.json.clear()",
      "    return response",
    ].join("\n"),
    "database.py": "open('started', 'w')\nclass Order: pass\n",
  });
  const params = { line: 6, input: '{"extra":7}', route: {
    method: "PATCH", path: "/orders/<int:id>", url: "/orders/8",
  } };
  const lookup = sample(root, "api.py", params).sample.issue.call;
  assert.equal(lookup, "Order.query.filter_by(id=id).first");
  const run = row => sample(root, "api.py", { ...params, returns: JSON.stringify({ [lookup]: row }) }).sample;
  const accepted = run({ total: 28 });
  assert.equal(accepted.issue, undefined);
  assert.equal(accepted.route.status, 202);
  assert.deepEqual(accepted.output, { total: 35 });
  const missing = run(null);
  assert.equal(missing.route.status, 404);
  assert.deepEqual(missing.output, { error: "missing" });
  assert(!fs.existsSync(path.join(root, "started")));
});

test("A registered function and a locally imported view in a factory both work without starting Flask", t => {
  const files = {
    "server.py": [
      "import flask as f",
      "from views import detail as get_item",
      "def create_app():",
      "    from flask import request as incoming",
      "    app = f.Flask(__name__)",
      "    app.add_url_rule('/items/<int:id>', view_func=get_item)",
      "    @app.post('/echo')",
      "    def echo():",
      "        original = incoming.json['count']",
      "        incoming.json['count'] += 1",
      "        return {'before': original, 'after': incoming.json['count'], 'raw': incoming.get_json(cache=False)['count']}",
    ].join("\n"),
    "views.py": [
      "import flask as f",
      "def detail(id):",
      "    if f.request.is_json: return {'error': 'unexpected body'}, 400",
      "    return f.make_response(f.jsonify(id=id, path=f.request.path, args=f.request.args.to_dict(flat=False)), 200)",
    ].join("\n"),
  };
  const root = projectFiles(t, files);
  const listing = routes(root, Object.keys(files)).routes;
  const detail = listing.find(route => route.name === "detail");
  assert.equal(detail.file, path.join(root, "views.py"));
  const response = sample(root, "views.py", { line: detail.line, input: "", route: {
    method: "GET", path: detail.path, url: "https://example.invalid/items/17?key1=secret&a=1&a=2",
  } });
  assert.deepEqual(response.sample.output, { id: 17, path: "/items/17", args: { key1: "***", a: ["1", "2"] } });
  const echo = listing.find(route => route.name === "echo");
  const posted = sample(root, "server.py", { line: echo.line, input: '{"count":3}',
    route: { method: "POST", path: echo.path, url: "/echo" } });
  assert.deepEqual(posted.sample.input, { body: { count: 3 } });
  assert.deepEqual(posted.sample.output, { before: 3, after: 4, raw: 3 });
});

test("Flask MethodView and resource routes use the right HTTP method without invoking constructors", t => {
  const files = {
    "app.py": [
      "from flask import Flask",
      "from flask_restful import Api",
      "from views import Orders, Health",
      "app = Flask(__name__)",
      "app.add_url_rule('/orders/<int:id>', view_func=Orders.as_view('orders'))",
      "api = Api(app, prefix='/v2')",
      "api.add_resource(Health, '/health')",
    ].join("\n"),
    "views.py": [
      "from flask import request",
      "from flask.views import MethodView",
      "from flask_restful import Resource",
      "class Orders(MethodView):",
      "    def __init__(self): open('constructed', 'w')",
      "    def get(self, id): return {'id': id}",
      "    def post(self, id):",
      "        total = self.total(request.json)",
      "        return {'id': id, 'total': total}, 201",
      "    def total(self, body): return body['quantity'] * 50",
      "class Health(Resource):",
      "    def get(self): return {'ok': True}",
    ].join("\n"),
  };
  const root = projectFiles(t, files);
  const listing = routes(root, Object.keys(files)).routes;
  assert.deepEqual(listing.map(route => [route.path, route.methods, route.name]), [
    ["/orders/<int:id>", ["GET"], "Orders.get"], ["/orders/<int:id>", ["POST"], "Orders.post"],
    ["/v2/health", ["GET"], "Health.get"],
  ]);
  const { name, line, path: rule } = listing[1];
  const { target } = sample(root, "views.py", { action: "describe", line });
  assert.deepEqual(target.parameters.map(parameter => parameter.name), ["id"]);
  const trace = sample(root, "views.py", { line, name, input: '{"quantity":3}',
    route: { path: rule, url: "/orders/4", method: "POST" } });
  assert.deepEqual(trace.sample.output, { id: 4, total: 150 });
  assert.equal(trace.sample.route.status, 201);
  assert(trace.steps.some(step => step.func === "Orders.total" && step.kind === "return"));
  assert.equal(fs.existsSync(path.join(root, "constructed")), false);
});

test("The route demo records the HTTP result and the branch taken, including a rejected cart", () => {
  const play = input => sample(demo, "shop/routes.py", { name: "quote", input: JSON.stringify(input),
    returns: JSON.stringify(scenario.returns), route: { path: "/quotes", url: "/quotes", method: "POST" } });
  const trace = play(scenario.input);
  assert.equal(trace.sample.route.status, 201);
  assert.equal(trace.sample.output.totals.total_cents, 6728);
  assert.equal(Object.keys(trace.files).length, 8);
  assert(trace.steps.some(step => typeof step.branch === "boolean" && step.file.endsWith("delivery.py")));
  const rejected = play({ ...scenario.input, items: [] });
  assert.equal(rejected.sample.route.status, 422);
  assert.equal(typeof rejected.sample.output.error, "string");
});

test("Changes through aliases in a helper and deletions appear on the caller's next step", t => {
  const root = projectFiles(t, {
    "app.py": "from util import change\ndef run(data):\n    shared = data['items']\n    change(shared)\n    del shared\n    return data\n",
    "util.py": "def change(items):\n    items[0] = True\n    items.append(3)\n    del items[1]\n",
  });
  const trace = sample(root, "app.py", { line: 2, argument: "data", input: '{"items":[1,2]}' });
  const caller = trace.steps.find(step => step.func === "run" && step.line === 4);
  assert.deepEqual(JSON.parse(caller.values.data.preview), { items: [true, 3] });
  assert.deepEqual(JSON.parse(caller.values.shared.preview), [true, 3]);
  assert.deepEqual(trace.steps.find(step => step.kind === "line" && step.func === "run" && step.line === 5).removed, ["shared"]);
  assert.deepEqual(trace.sample.input, { items: [1, 2] });
});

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
