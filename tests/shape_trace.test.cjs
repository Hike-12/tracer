const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const python = process.env.INLINETRACE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const script = path.join(root, "runners", "shape_trace.py");

function run(args, input) {
  const result = spawnSync(python, args, { cwd: root, input, encoding: "utf8", timeout: 12000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function shape(t, files, target, marker, extra = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "inline-shape-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const line = files[target].split("\n").findIndex((content) => content.includes(marker)) + 1;
  assert(line > 0);
  return run(["-I", "-S", "-B", script], JSON.stringify({
    file: path.join(cwd, target), line, roots: [cwd],
    variable: extra.variable,
    overlays: extra.overlay ? { [path.join(cwd, target)]: extra.overlay } : {},
  }));
}

test("Flask follows imported helpers, infers request reads, and records field-level changes", (t) => {
  const story = shape(t, {
    "app.py": [
      "from flask import Flask, request", "from service import massage as prepare",
      "raise RuntimeError('Tracing must not execute this module')", "app = Flask(__name__)",
      "@app.route('/checkout', methods=['POST'])", "def checkout():",
      "    payload = dict(request.get_json())", "    return prepare(payload)",
    ].join("\n"),
    "service.py": [
      "from repo import finalize", "def massage(body):",
      "    body['count'] = int(body['quantity'])",
      "    body['tier'] = body.get('tier', 'standard')",
      "    body['tier'] = 'priority'", "    body.pop('draft', False)", "    return finalize(body)",
    ].join("\n"),
    "repo.py": ["def finalize(payload):", "    payload['ready'] = True", "    return payload"].join("\n"),
  }, "repo.py", "return payload", { variable: "payload" });
  assert.equal(story.entry.label, "POST /checkout");
  assert.deepEqual(story.entry.sample, { quantity: 1, tier: "standard", draft: false });
  assert.deepEqual(story.target.sample, { quantity: 1, count: 1, tier: "priority", ready: true });
  assert(story.steps.some((step) => step.title === "Call finalize" && step.file.endsWith("service.py")));
  const changes = story.steps.flatMap((step) => step.changes.map((change) => [step.line, change.kind, change.path]));
  assert(changes.some(([line, kind, name]) => line === 3 && kind === "added" && name === "body.count"));
  assert(changes.some(([line, kind, name]) => line === 5 && kind === "changed" && name === "body.tier"));
  assert(changes.some(([line, kind, name]) => line === 6 && kind === "removed" && name === "body.draft"));
});

test("FastAPI uses nested Pydantic, TypedDict, and dataclass schemas with unsaved source", (t) => {
  const disk = "def calculate(data):\n    data['status'] = 'disk'\n    return data\n";
  const story = shape(t, {
    "main.py": "from fastapi import FastAPI\nfrom routes import router\napp = FastAPI()\napp.include_router(router, prefix='/v2')\n",
    "routes.py": [
      "from fastapi import APIRouter", "from models import Order", "import service as operations",
      "router = APIRouter(prefix='/orders')", "@router.post('/submit')",
      "async def submit(order: Order):", "    return await operations.calculate(order.model_dump())",
    ].join("\n"),
    "models.py": [
      "from typing import TypedDict", "from dataclasses import dataclass", "from pydantic import BaseModel",
      "class Address(TypedDict):", "    city: str", "@dataclass", "class LineItem:", "    quantity: int",
      "class Order(BaseModel):", "    address: Address", "    items: list[LineItem]", "    api_token: str",
    ].join("\n"),
    "service.py": disk,
  }, "service.py", "return data", {
    variable: "data", overlay: disk.replace("disk", "buffer") + "\nbroken = (\n",
  });
  assert.equal(story.entry.label, "POST /v2/orders/submit");
  assert.deepEqual(story.entry.sample, { address: { city: "example" }, items: [{ quantity: 1 }], api_token: "***" });
  assert.deepEqual(story.target.sample, { ...story.entry.sample, status: "buffer" });
  assert(story.notes.some((note) => /incomplete Python/.test(note)));
});

test("Django resolves a named view and statically reads SQLAlchemy columns", (t) => {
  const story = shape(t, {
    "shop/urls.py": "from django.urls import path\nfrom . import views\nurlpatterns = [path('items/', views.item)]\n",
    "shop/views.py": [
      "import json", "from .models import Item", "def item(request):", "    data = json.loads(request.body)",
      "    quantity = int(data['quantity'])", "    item_row = Item()", "    return item_row",
    ].join("\n"),
    "shop/models.py": [
      "from sqlalchemy import Integer, String", "from sqlalchemy.orm import Mapped, mapped_column", "class Item:",
      "    sku: Mapped[str] = mapped_column(String(32))", "    quantity = mapped_column(Integer)",
    ].join("\n"),
  }, "shop/views.py", "return item_row");
  assert.equal(story.entry.label, "Django /items/");
  assert.deepEqual(story.entry.sample, { quantity: 1 });
  assert.deepEqual(story.target.sample, { sku: "example", quantity: 1 });
});

const serialize = String.raw`
import json
import sys
from dataclasses import dataclass

sys.path.insert(0, "runners")
from py_trace import Trace
from live_trace import RequestTrace

class Payload:
    def __init__(self):
        self.data = {"count": 2}
    def __repr__(self):
        raise AssertionError("repr must not run")
    def __getattribute__(self, key):
        raise AssertionError("instance lookup must not run")
    @property
    def expensive(self):
        raise AssertionError("property must not run")

@dataclass
class Order:
    __slots__ = ("quantity", "token")
    quantity: int
    token: str

def sample(value):
    file_result = Trace([], False, "", None, __file__ if "__file__" in globals() else "fixture").value("item", value)
    live_result = RequestTrace({"roots": [], "includeLibraries": False}, "", "GET", "/", [], "").value("item", value)
    assert file_result == live_result
    return json.loads(file_result["preview"])

result = {"object": sample(Payload()), "dataclass": sample(Order(3, "private"))}
result["exception"] = Trace([], False, "", None, "fixture").exception_message(ValueError(Payload()), 500)
if "pydantic" in sys.argv:
    try:
        from pydantic import BaseModel, model_serializer
    except ImportError:
        print(json.dumps({"skipped": True}))
        raise SystemExit
    class Body(BaseModel):
        quantity: int
        secret: str
        @model_serializer
        def side_effect(self):
            raise AssertionError("Pydantic user serializers must not run")
    result["pydantic"] = sample(Body(quantity=7, secret="private"))
if "sqlalchemy" in sys.argv:
    try:
        from sqlalchemy import create_engine, text
    except ImportError:
        print(json.dumps({"skipped": True}))
        raise SystemExit
    with create_engine("sqlite://").connect() as connection:
        row = connection.execute(text("select 2 as count, 'credential' as token")).one()
        result["row"] = sample(row)
print(json.dumps(result))
`;

test("A target after a branch or loop includes later assignments and skips empty loops", (t) => {
  const file = [
    "@app.post('/cart')", "def cart():", "    data = {'total': 1}", "    if data['total']:",
    "        data['checked'] = True", "    for item in []:", "        data['wrong'] = True",
    "    while False:", "        data['wrong'] = True", "    total = 9", "    data['total'] = total", "    return data",
  ].join("\n");
  const story = shape(t, { "app.py": file }, "app.py", "return data");
  assert.deepEqual(story.target.sample, { total: 9, checked: true });
  assert(story.steps.some(step => step.line === 10 && step.changes.some(c => c.path === "total" && c.value === 9)));
  const skipped = shape(t, { "app.py": file }, "app.py", "data['wrong']");
  assert(skipped.notes.some(note => note.includes("not reached")));
  assert.equal(Object.hasOwn(skipped.target, "sample"), false);
  const never = shape(t, { "app.py": "def check():\n    if False:\n        return 99\n    return 1" }, "app.py", "return 99");
  assert(never.notes.some(note => note.includes("not reached")));
});

test("Python string previews preserve their value when read as JSON", () => {
  const code = `import sys, json
sys.path.insert(0, "runners")
from py_trace import Trace
trace = Trace([], False, "", None, "fixture")
print(json.dumps([json.loads(trace.value("item", s)["preview"]) for s in ("False", "null", "1", "it's ready")]))`;
  assert.deepEqual(run(["-B", "-c", code]), ["False", "null", "1", "it's ready"]);
});

test("File and live Python traces read dataclass slots and custom fields without invoking user code", () => {
  const result = run(["-B", "-c", serialize]);
  assert.deepEqual(result.object, { data: { count: 2 } });
  assert.deepEqual(result.dataclass, { quantity: 3, token: "***" });
  assert.match(result.exception, /'count': 2/);
});

test("Pydantic schemas serialize without calling user model serializers", (t) => {
  const result = run(["-B", "-c", serialize, "pydantic"]);
  if (result.skipped) return t.skip("Pydantic 2 is supplied by the API test environment");
  assert.deepEqual(result.pydantic, { quantity: 7, secret: "***" });
});

test("SQLAlchemy Row previews use the loaded row type and redact named columns", (t) => {
  const result = run(["-B", "-c", serialize, "sqlalchemy"]);
  if (result.skipped) return t.skip("SQLAlchemy is an optional dependency");
  assert.deepEqual(result.row, { count: 2, token: "***" });
});
