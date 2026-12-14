"""Try JSON in a Python function without running its application."""

import ast
import json
import math
import re
import sys
from itertools import islice
from pathlib import Path
from time import perf_counter

if __name__ == "__main__":
    if sys.version_info < (3, 8):
        version = f"{sys.version_info.major}.{sys.version_info.minor}"
        message = f"Python {version} is selected. Choose Python 3.8 or newer in VS Code or set inlinetrace.pythonPath."
        print(json.dumps({"readerError": message}))
        sys.exit(1)
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from flask_routes import find_routes, resolve_routes
from python_targets import discover_tree, subscript_key
from sample_eval import Evaluate, PythonError, Parameter, SampleRecord, signature
from sample_flask import Fields, Request, Response
from sample_source import FUNCTION, Reference, SourceCache, StopSample, Workspace, expression_name, first_line, imports


SECRET = re.compile(r"key|secret|token|password|auth|cookie", re.I)
MAX_STEPS = 8192
MAX_INPUT = 64_000
MAX_TRACE = 2_000_000
ABSENT = object()


class Recorder:
    def __init__(self):
        self.steps = []
        self.frames = {}
        self.calls = {}
        self.secrets = set()
        self.limited = False
        self.bytes = 0
        self.truncated = False

    def remember(self, value, hidden=False, depth=0, seen=None):
        if depth > 24 or len(self.secrets) >= 128:
            return
        if isinstance(value, Fields):
            value = value.multiple
        elif isinstance(value, Response):
            value = value.body
        if isinstance(value, dict) or type(value) in (list, tuple, set):
            visited = set() if seen is None else seen
            if id(value) in visited:
                return
            visited.add(id(value))
            if isinstance(value, dict):
                for key, entry in value.items():
                    self.remember(entry, hidden or type(key) is str and bool(SECRET.search(key)), depth + 1, visited)
            else:
                for entry in value:
                    self.remember(entry, hidden, depth + 1, visited)
        elif hidden and type(value) is str and 3 <= len(value) <= 4096:
            self.secrets.add(value)
            scheme, _, token = value.partition(" ")
            if scheme.lower() in ("bearer", "basic") and len(token.strip()) >= 3:
                self.secrets.add(token.strip())

    def text(self, text):
        for value in sorted(self.secrets, key=len, reverse=True):
            text = text.replace(value, "***")
        return text

    def capture(self, value, *, depth=0, budget=None):
        if budget is None:
            budget = [1500, 32_000]
        budget[0] -= 1
        if depth > 24 or budget[0] < 0 or budget[1] < 0:
            self.limited = True
            return "<preview limit>"
        if isinstance(value, Response):
            value = value.body
        if isinstance(value, (Fields, SampleRecord)):
            value = dict(value)
        elif isinstance(value, Request):
            value = value.inputs()
        elif isinstance(value, bytes):
            value = value.decode("utf-8", errors="replace")
        elif isinstance(value, Exception):
            value = str(value)
        kind = type(value)
        if kind is dict or kind in (list, tuple, set):
            if len(value) > 150 or len(value) > budget[0]:
                self.limited = True
            count = max(0, min(150, budget[0]))
            if kind is dict:
                result = {}
                for key, entry in islice(value.items(), count):
                    if budget[0] <= 0 or budget[1] <= 0:
                        self.limited = True
                        break
                    name = str(key) if type(key) in (int, float, bool, type(None)) else key if type(key) is str else str(key)
                    budget[1] -= len(name)
                    result[name] = "***" if type(key) is str and SECRET.search(key) else self.capture(
                        entry, depth=depth + 1, budget=budget)
                return result
            result = []
            for entry in islice(value, count):
                if budget[0] <= 0 or budget[1] <= 0:
                    self.limited = True
                    break
                result.append(self.capture(entry, depth=depth + 1, budget=budget))
            return result
        if kind is str:
            limit = min(12_000, budget[1])
            if len(value) > limit:
                self.limited = True
                value = value[:limit] + "…"
            budget[1] -= len(value)
            return value
        if kind is float and not math.isfinite(value) or kind is int and value.bit_length() > 53:
            return str(value)
        if kind in (type(None), bool, int, float):
            return value
        self.limited = True
        return f"<{kind.__name__}>"

    def scrub(self, value):
        if type(value) is str:
            return self.text(value)
        if type(value) is dict:
            return {self.text(name): self.scrub(item) for name, item in value.items()}
        if type(value) is list:
            return [self.scrub(item) for item in value]
        return value

    def record(self, frame, kind, line, names, *, note=None, result=ABSENT, caller=None, error=None, branch=None):
        current = self.frames.setdefault(frame.id, {})
        changed = {}
        removed = []
        if len(self.steps) >= MAX_STEPS or self.bytes >= MAX_TRACE:
            self.truncated = True
        for name in names:
            value = frame.values.get(name, ABSENT)
            if value is ABSENT or isinstance(value, Reference):
                if name in current:
                    removed.append(name)
                    del current[name]
                continue
            hidden = bool(SECRET.search(name))
            self.remember(value, hidden)
            if self.truncated:
                continue
            preview = "***" if hidden else self.capture(value)
            if name not in current or not same_preview(preview, current[name]):
                changed[name] = current[name] = preview
        if result is not ABSENT:
            self.remember(result)
        if self.truncated:
            return
        step = {**frame.place(line), "kind": kind, "callId": frame.id, "values": changed}
        if removed:
            step["removed"] = sorted(removed)
        if result is not ABSENT:
            step["output"] = self.capture(result)
        if note:
            step["note"] = note
        if branch is not None:
            step["branch"] = branch
        if error is not None:
            step["exception"] = f"{type(error).__name__}: {str(error)[:500]}"
        self.steps.append(step)
        self.bytes += len(json.dumps(step, ensure_ascii=True))
        if kind == "call" and caller is not None:
            self.calls[frame.id] = caller
        if kind == "return":
            self.frames.pop(frame.id, None)

    @staticmethod
    def describe(value):
        summary = json.dumps(value, ensure_ascii=False, separators=(", ", ": "))
        return {"summary": summary if len(summary) <= 200 else summary[:199] + "…",
                "preview": json.dumps(value, ensure_ascii=False, indent=2) if isinstance(value, (dict, list)) else summary}

    def snapshot(self, workspace, metadata, duration):
        files = {}
        steps = []
        starts = {}
        clean = self.scrub if self.secrets else lambda value: value
        for event in self.steps:
            file, line = event["file"], event["line"]
            # Paths and names are used to jump back to the code.
            values = {name: self.describe(clean(value)) for name, value in event["values"].items()}
            event = {**event, "values": values}
            for field in ("output", "note", "exception"):
                if field in event:
                    event[field] = clean(event[field])
            if event["kind"] == "call":
                starts[event["callId"]] = event
            if event["kind"] == "return" and event["callId"] in self.calls:
                caller = self.calls[event["callId"]]
                start = starts.pop(event["callId"])
                hop = {"id": event["callId"], "callerFile": caller["file"], "callerLine": caller["line"],
                       "callerFunc": caller["func"], "calleeFile": file, "calleeLine": start["line"],
                       "funcName": event["func"], "argsSummary": start["values"],
                       "returnSummary": self.describe(event["output"]), "durationMs": 0}
                for touched in {file, caller["file"]}:
                    files.setdefault(touched, {"lines": {}, "calls": []})["calls"].append(hop)
            lines = files.setdefault(file, {"lines": {}, "calls": []})["lines"]
            row = lines.setdefault(line, {"count": 0, "elapsedMs": 0, "first": [], "last": [], "values": {}})
            row["count"] += 1
            if values or event["kind"] == "return":
                row["values"] = values if event["kind"] != "return" else {"return": self.describe(event["output"])}
            steps.append(event)
        sample = {**metadata, "sources": {str(file): source.digest for file, source in workspace.sources.items()}}
        for key in ("input", "output"):
            if key in sample:
                sample[key] = clean(sample[key])
        if "issue" in sample:
            sample["issue"] = {**sample["issue"], "message": self.text(sample["issue"]["message"])}
        if self.limited:
            sample["previewLimited"] = True
        return {"outcome": "error" if "issue" in metadata else "completed", "files": files, "steps": steps,
                "stepsTruncated": self.truncated, "durationMs": duration, "sample": sample}


def same_preview(value, previous):
    if type(value) is not type(previous) or value != previous:
        return False
    # Python treats True and 1 as equal, and ignores the order of dictionary keys.
    if isinstance(value, (list, dict, float)):
        return json.dumps(value, ensure_ascii=False) == json.dumps(previous, ensure_ascii=False)
    return True


def parse_json(raw, label):
    if type(raw) is not str or len(raw) > MAX_INPUT:
        raise StopSample(f"{label} exceeds 64,000 characters.", kind="input")

    def constant(text):
        raise ValueError(f"{text} isn't valid JSON")

    try:
        return json.loads(raw, parse_constant=constant)
    except json.JSONDecodeError as error:
        raise StopSample(f"{label} has invalid JSON on line {error.lineno}, column {error.colno}.", kind="input") from None
    except (RecursionError, ValueError):
        raise StopSample(f"{label} contains a value the sample can't read.", kind="input") from None


def starter(node, argument):
    if node is not None:
        try:
            return ast.literal_eval(node)
        except (TypeError, ValueError, SyntaxError):
            pass
    annotation = argument.annotation
    type_name = expression_name(annotation.value if isinstance(annotation, ast.Subscript) else annotation).split(".")[-1]
    return {"list": [], "List": [], "Sequence": [], "dict": {}, "Dict": {}, "Mapping": {},
            "bool": True, "int": 1, "float": 1.0, "str": "example"}.get(type_name)


def starter_value(access, parent):
    if isinstance(access, ast.Call) and len(access.args) == 2:
        default = access.args[1]
        if isinstance(default, ast.Constant) and type(default.value) in (int, float, bool, str):
            return default.value
        if isinstance(default, ast.List):
            return []
    if isinstance(parent, ast.BinOp):
        other = parent.right if parent.left is access else parent.left
        if isinstance(other, ast.Constant):
            return {int: 1, float: 1.0, str: "example"}.get(type(other.value))
    if isinstance(parent, ast.Call) and access in parent.args:
        converter = expression_name(parent.func)
        if converter in ("int", "float", "str", "bool", "len"):
            return {"int": 1, "float": 1.0, "str": "example", "bool": True, "len": []}[converter]
    if isinstance(parent, (ast.For, ast.comprehension)) and parent.iter is access:
        return []
    if isinstance(parent, ast.Attribute) and parent.attr in ("strip", "upper", "lower", "split", "replace"):
        return "example"
    return None


def field_example(key):
    if isinstance(key, str):
        if key.lower().split("_")[-1] in ("qty", "quantity", "count", "amount", "total", "price", "cents", "limit", "page"):
            return 1
        if key.lower() in ("name", "title", "sku", "city", "region", "code", "text"):
            return "example"
    return None


def starter_fields(workspace, source, node, sample, body_name=None, depth=0):
    """Build a small example from literal accesses, even when the view aliases its body."""
    body = object()
    aliases = {name: (name,) for name in sample}
    if body_name:
        aliases[body_name] = (body,)
    references = {name: value.name for name, value in source.scope(node).items() if isinstance(value, Reference)}
    parents = {child: parent for parent in ast.walk(node) for child in ast.iter_child_nodes(parent)}

    def input_path(expr):
        if isinstance(expr, ast.Name):
            return aliases.get(expr.id)
        if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.Or):
            return input_path(expr.values[0])
        if isinstance(expr, ast.Subscript) and isinstance(expr.ctx, ast.Load):
            index = subscript_key(expr)
            if not isinstance(index, ast.Constant):
                return None
            base, key = expr.value, index.value
            if type(key) is int:
                key = 0
            elif type(key) is not str:
                return None
        elif isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute) and expr.func.attr == "get" and (
                expr.args and isinstance(expr.args[0], ast.Constant) and type(expr.args[0].value) is str):
            base, key = expr.func.value, expr.args[0].value
        else:
            name = expression_name(expr.func if isinstance(expr, ast.Call) else expr)
            root, _, suffix = name.partition(".")
            attribute = "get_json" if isinstance(expr, ast.Call) else "json"
            if references.get(root, "") + "." + suffix == "flask.request." + attribute:
                return (body,)
            return None
        prefix = input_path(base)
        return (*prefix, key) if prefix and len(prefix) <= 16 else None

    for statement in parents:
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            references.update({name: ref.name for name, ref in imports(statement, source.package).items()})
        elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
            path = input_path(statement.value)
            if path:
                for target in statement.targets if isinstance(statement, ast.Assign) else [statement.target]:
                    if isinstance(target, ast.Name):
                        aliases[target.id] = path
        elif isinstance(statement, (ast.For, ast.comprehension)) and isinstance(statement.target, ast.Name):
            path = input_path(statement.iter)
            if path:
                aliases[statement.target.id] = (*path, 0)

    hints = []
    for access, parent in parents.items():
        if not isinstance(access, (ast.Subscript, ast.Call, ast.Attribute)):
            continue
        path = input_path(access)
        if not path or (len(path) == 1 and path[0] is not body):
            continue
        obj = sample
        for index, key in enumerate(path):
            if not isinstance(obj, list if key == 0 else dict):
                break
            if isinstance(obj, list) and not obj:
                obj.append(None)
            if isinstance(obj, dict):
                obj.setdefault(key, None)
            if isinstance(key, str) and SECRET.search(key):
                obj[key] = "***"
                break
            if obj[key] is None:
                if index + 1 < len(path):
                    obj[key] = [] if path[index + 1] == 0 else {}
                else:
                    obj[key] = starter_value(access, parent)
                    if obj[key] is None and isinstance(key, str):
                        hints.append((obj, key))
            obj = obj[key]
    # Fill common scalar hints last, once nested structures are known.
    for obj, key in hints:
        if obj[key] is None:
            obj[key] = field_example(key)
    needs_body = body_name or body in sample
    example = sample.pop(body, None)
    if example is not None or not needs_body or depth >= 3:
        return example

    # A thin view often just forwards the whole request to a local service.
    # Inspect one direct call per level and leave dynamic calls to the user.
    for call in parents:
        if not isinstance(call, ast.Call):
            continue
        position = next((i for i, item in enumerate(call.args) if input_path(item) == (body,)), None)
        keyword = next((item.arg for item in call.keywords if input_path(item.value) == (body,)), None)
        if position is None and not keyword:
            continue
        name = expression_name(call.func)
        owner, helper = source, source.scope(node).get(name)
        root, _, suffix = name.partition(".")
        if root in references:
            qualified = ".".join(filter(None, [references[root], suffix]))
            if qualified.startswith("flask."):
                continue
            try:
                found = workspace.member(qualified, source.file)
            except (SyntaxError, OSError, UnicodeError, LookupError, StopSample, RecursionError):
                return None
            if not found:
                continue
            owner, _, helper = found
        if isinstance(helper, FUNCTION) and helper is not node:
            args = helper.args.posonlyargs + helper.args.args
            if position is not None and position < len(args):
                keyword = args[position].arg
            if keyword:
                return starter_fields(workspace, owner, helper, {}, keyword, depth + 1)
    return None


def describe_target(workspace, source, name, node):
    positional = node.args.posonlyargs + node.args.args
    all_args = [*positional, *node.args.kwonlyargs]
    defaults = dict(zip([item.arg for item in positional[len(positional) - len(node.args.defaults):]], node.args.defaults))
    defaults.update((item.arg, value) for item, value in zip(node.args.kwonlyargs, node.args.kw_defaults) if value is not None)
    sample = {arg.arg: starter(defaults.get(arg.arg), arg) for arg in all_args}
    body = starter_fields(workspace, source, node, sample)
    if node.args.vararg:
        sample[node.args.vararg.arg] = []
    if node.args.kwarg:
        sample[node.args.kwarg.arg] = {}
    parameters = signature(node.args, lambda _: Parameter.empty)
    receiver = next(iter(parameters.parameters), None) if source.view_methods.get(name) is node else None
    sample.pop(receiver, None)
    routes = [route for route in resolve_routes([source]) if route["line"] == node.lineno]
    return {"file": str(source.file), "line": node.lineno, "endLine": node.end_lineno, "name": name, "routes": routes,
            "view": name in source.view_methods,
            "parameters": [{"name": param.name, "variadic": param.kind in (Parameter.VAR_POSITIONAL, Parameter.VAR_KEYWORD),
                            "required": param.name not in defaults and param.kind not in (Parameter.VAR_POSITIONAL, Parameter.VAR_KEYWORD)}
                           for param in parameters.parameters.values() if param.name != receiver],
            "example": Recorder().capture(sample), **({"bodyExample": Recorder().capture(body)} if body is not None else {})}


def try_sample(options, cache=None):
    started = perf_counter()
    action = options.get("action")
    workspace = Workspace(options["roots"], options.get("overlays", {}), cache, discovering=action == "routes")
    if action == "routes":
        return find_routes(workspace, options["files"])
    recorder = Recorder()
    place = {"file": options["file"], "line": options["line"]}
    metadata = {"target": place}
    try:
        source = workspace.entry(place["file"])
        if action == "lenses":
            if source.lenses is None:
                targets = discover_tree(source.tree, workspace.overlays.get(source.file))
                handlers = {route["line"] for route in resolve_routes([source])}
                source.lenses = {
                    "targets": targets,
                    "functions": [{"line": first_line(node), "definitionLine": node.lineno,
                                   "flask": node.lineno in handlers} for _, node in source.functions],
                }
            return source.lenses
        if action == "functions":
            return {"functions": [{"name": name, "line": node.lineno} for name, node in source.functions]}
        requested = options.get("name")
        if requested:
            matching = source.definitions.get(requested, ())
            node = matching[0] if len(matching) == 1 else next(
                (node for node in matching if node.lineno == place["line"]), None)
            if node is None:
                raise StopSample("This function changed. Pick it again with Try with JSON.", kind="input")
            name = requested
        else:
            name, node = source.at(place["line"])
        metadata["target"] = place = {"file": str(source.file), "line": node.lineno, "func": name}
        if action == "describe":
            if source.description is not None and source.description["line"] == node.lineno:
                return {"target": source.description}
            description = describe_target(workspace, source, name, node)
            # Examples derived from another module must follow that file's unsaved edits.
            if not workspace.lookups:
                source.description = description
            return {"target": description}
        route = options.get("route")
        raw = options.get("input")
        value = None if route and raw == "" else parse_json(raw, "Input")
        replacements = parse_json(options.get("returns", "{}"), "Sample returns")
        if type(replacements) is not dict or any(not key.strip() or len(key) > 160 for key in replacements):
            raise StopSample("Use a JSON object with a call name and sample return for each call.", kind="input")
        argument = options.get("argument")
        request = None
        if route:
            headers = parse_json(route.get("headers") or "{}", "Headers")
            request = Request(route, value, raw, headers)
            recorder.remember(request.headers)
            recorder.remember(request.args)
            recorder.remember(request.view_args)
            metadata["route"] = {"method": request.method, "path": route["path"]}
        values = options.get("setValues")
        if values:
            if not node.lineno < values.get("line", 0) <= node.end_lineno:
                raise StopSample("Choose a line inside this function for the values you want to set.", kind="input")
            values = {"line": values["line"], "values": parse_json(values.get("json"), "Set values")}
            if type(values["values"]) is not dict or any(not key.isidentifier() for key in values["values"]):
                raise StopSample("Use a JSON object with variable names under Set values.", kind="input")
        recorder.remember(value, bool(argument and SECRET.search(argument)))
        recorder.remember(replacements)
        if values:
            recorder.remember(values["values"])
        metadata["input"] = "***" if argument and SECRET.search(argument) else recorder.capture(
            request.inputs() if request else value)
        if argument:
            metadata["argument"] = argument
        evaluator = Evaluate(workspace, recorder.record, replacements, values, request)
        result = evaluator.entry(source, name, node, request.view_args if request else value, argument)
        if request:
            response = Response.make(result)
            metadata["route"]["status"] = response.status
            result = response.body
        if values and not evaluator.start_values_used:
            raise StopSample("The sample never reached the line where you set values.", kind="input")
        metadata["output"] = recorder.capture(result)
        metadata["target"] = evaluator.last_place or place
    except StopSample as error:
        metadata["issue"] = {**(error.place or place), "kind": error.kind, "message": str(error)}
        if error.replacement or error.call:
            metadata["issue"]["call"] = error.replacement or error.call
    except PythonError as error:
        metadata["issue"] = {**error.places[-1], "kind": "error",
                             "message": f"{type(error.original).__name__}: {str(error.original)[:500]}"}
        metadata["stack"] = error.places
    except SyntaxError as error:
        metadata["issue"] = {"file": error.filename or place["file"], "line": error.lineno or place["line"],
                             "kind": "input", "message": "Fix the Python syntax on this line, then try again."}
    except (OSError, UnicodeError, LookupError):
        metadata["issue"] = {**place, "kind": "input", "message": "Couldn't read the Python source for this sample."}
    except (RecursionError, MemoryError):
        metadata["issue"] = {**place, "kind": "limit", "message": "The input is too large or nested too deeply."}
    if action == "lenses":
        return {"functions": [], "targets": []}
    if action in {"describe", "functions"}:
        return {"issue": metadata["issue"]}
    return recorder.snapshot(workspace, metadata, (perf_counter() - started) * 1000)


def serve():
    cache = SourceCache()
    for line in sys.stdin:
        try:
            result = try_sample(json.loads(line), cache)
            print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(",", ":")), flush=True)
        except (UnicodeError, ValueError, TypeError, KeyError, RecursionError, MemoryError):
            print('{"readerError":"Could not read this sample. Check the input and Python source."}', flush=True)
        finally:
            result = line = None


if __name__ == "__main__":
    if "--worker" in sys.argv:
        serve()
    else:
        print(json.dumps(try_sample(json.load(sys.stdin)), ensure_ascii=True, allow_nan=False, separators=(",", ":")))
