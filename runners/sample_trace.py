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
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from sample_eval import Evaluate, PythonError, Parameter, signature
from sample_source import Reference, StopSample, Workspace, expression_name


SECRET = re.compile(r"key|secret|token|password|auth|cookie", re.I)
MAX_STEPS = 1800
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
        if type(value) is dict or type(value) in (list, tuple, set):
            visited = set() if seen is None else seen
            if id(value) in visited:
                return
            visited.add(id(value))
            if type(value) is dict:
                for key, entry in value.items():
                    self.remember(entry, hidden or type(key) is str and bool(SECRET.search(key)), depth + 1, visited)
            else:
                for entry in value:
                    self.remember(entry, hidden, depth + 1, visited)
        elif hidden and type(value) is str and 3 <= len(value) <= 4096:
            self.secrets.add(value)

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

    def record(self, frame, kind, line, *, note=None, result=ABSENT, caller=None, error=None):
        for name, value in frame.values.items():
            if not isinstance(value, Reference):
                self.remember(value, bool(SECRET.search(name)))
        if result is not ABSENT:
            self.remember(result)
        if len(self.steps) >= MAX_STEPS or self.bytes >= MAX_TRACE:
            self.truncated = True
            return
        current = {name: "***" if SECRET.search(name) else self.capture(value)
                   for name, value in frame.values.items() if not isinstance(value, Reference)}
        previous = self.frames.get(frame.id, {})
        changed = {name: value for name, value in current.items() if name not in previous or
                   json.dumps(value, ensure_ascii=False) != json.dumps(previous[name], ensure_ascii=False)}
        removed = list(previous.keys() - current.keys())
        step = {**frame.place(line), "kind": kind, "callId": frame.id, "values": changed}
        if removed:
            step["removed"] = sorted(removed)
        if result is not ABSENT:
            step["output"] = self.capture(result)
        if note:
            step["note"] = note
        if error is not None:
            step["exception"] = f"{type(error).__name__}: {str(error)[:500]}"
        self.steps.append(step)
        self.bytes += len(json.dumps(step, ensure_ascii=True))
        if kind == "call" and caller is not None:
            self.calls[frame.id] = (caller, step)
        if kind == "return":
            self.frames.pop(frame.id, None)
        else:
            self.frames[frame.id] = current

    @staticmethod
    def describe(value):
        summary = json.dumps(value, ensure_ascii=False, separators=(", ", ": "))
        return {"summary": summary if len(summary) <= 200 else summary[:199] + "…",
                "preview": json.dumps(value, ensure_ascii=False, indent=2)}

    def snapshot(self, workspace, metadata, duration):
        files = {}
        steps = []
        clean = self.scrub if self.secrets else lambda value: value
        for event in self.steps:
            file, line = event["file"], event["line"]
            # Paths and names are used to jump back to the code.
            values = {name: self.describe(clean(value)) for name, value in event["values"].items()}
            event = {**event, "values": values}
            for field in ("output", "note", "exception"):
                if field in event:
                    event[field] = clean(event[field])
            if event["kind"] == "return" and event["callId"] in self.calls:
                caller, start = self.calls[event["callId"]]
                hop = {"id": event["callId"], "callerFile": caller["file"], "callerLine": caller["line"],
                       "callerFunc": caller["func"], "calleeFile": file, "calleeLine": start["line"],
                       "funcName": event["func"], "argsSummary": {key: self.describe(clean(value))
                                                                  for key, value in start["values"].items()},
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


def starter_fields(node, sample):
    parents = {child: parent for parent in ast.walk(node) for child in ast.iter_child_nodes(parent)}
    for access, parent in parents.items():
        keys = []
        base = access
        while isinstance(base, ast.Subscript) and isinstance(base.ctx, ast.Load) and isinstance(base.slice, ast.Constant):
            if type(base.slice.value) is not str:
                break
            keys.insert(0, base.slice.value)
            base = base.value
        if not keys or not isinstance(base, ast.Name) or base.id not in sample:
            continue
        value = None
        if isinstance(parent, ast.BinOp):
            other = parent.right if parent.left is access else parent.left
            if isinstance(other, ast.Constant):
                value = {int: 1, float: 1.0, str: "example"}.get(type(other.value))
        elif isinstance(parent, ast.Call) and access in parent.args:
            value = {"int": 1, "float": 1.0, "str": "example", "bool": True, "len": []}.get(expression_name(parent.func))
        elif isinstance(parent, (ast.For, ast.comprehension)) and parent.iter is access:
            value = []
        if sample[base.id] is None:
            sample[base.id] = {}
        obj = sample[base.id]
        for key in keys[:-1]:
            if type(obj) is not dict:
                break
            if obj.get(key) is None:
                obj[key] = {}
            obj = obj[key]
        key = keys[-1]
        if type(obj) is dict and obj.get(key) is None:
            obj[key] = "***" if SECRET.search(key) else value


def describe_target(source, name, node):
    positional = node.args.posonlyargs + node.args.args
    all_args = [*positional, *node.args.kwonlyargs]
    defaults = dict(zip([item.arg for item in positional[len(positional) - len(node.args.defaults):]], node.args.defaults))
    defaults.update((item.arg, value) for item, value in zip(node.args.kwonlyargs, node.args.kw_defaults) if value is not None)
    sample = {arg.arg: starter(defaults.get(arg.arg), arg) for arg in all_args}
    starter_fields(node, sample)
    if node.args.vararg:
        sample[node.args.vararg.arg] = []
    if node.args.kwarg:
        sample[node.args.kwarg.arg] = {}
    parameters = signature(node.args, lambda _: Parameter.empty)
    return {"file": str(source.file), "line": node.lineno, "endLine": node.end_lineno, "name": name,
            "parameters": [{"name": param.name, "variadic": param.kind in (Parameter.VAR_POSITIONAL, Parameter.VAR_KEYWORD),
                            "required": param.name not in defaults and param.kind not in (Parameter.VAR_POSITIONAL, Parameter.VAR_KEYWORD)}
                           for param in parameters.parameters.values()],
            "example": Recorder().capture(sample)}


def try_sample(options):
    started = perf_counter()
    workspace = Workspace(options["roots"], options.get("overlays", {}))
    recorder = Recorder()
    place = {"file": options["file"], "line": options["line"]}
    metadata = {"target": place}
    try:
        source = workspace.entry(place["file"])
        if options.get("action") == "functions":
            return {"functions": [{"name": name, "line": node.lineno} for name, node in source.functions]}
        requested = options.get("name")
        if requested:
            matching = [(name, node) for name, node in source.functions if name == requested]
            chosen = matching[0] if len(matching) == 1 else next(
                ((name, node) for name, node in matching if node.lineno == place["line"]), None)
            if chosen is None:
                raise StopSample("This function changed. Pick it again with Try with JSON.", kind="input")
            name, node = chosen
        else:
            name, node = source.at(place["line"])
        metadata["target"] = place = {"file": str(source.file), "line": node.lineno, "func": name}
        if options.get("action") == "describe":
            return {"target": describe_target(source, name, node)}
        value = parse_json(options.get("input"), "Input")
        replacements = parse_json(options.get("returns", "{}"), "Sample returns")
        if type(replacements) is not dict or any(not key.strip() or len(key) > 160 for key in replacements):
            raise StopSample("Use a JSON object with a call name and sample return for each call.", kind="input")
        argument = options.get("argument")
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
        metadata["input"] = "***" if argument and SECRET.search(argument) else recorder.capture(value)
        if argument:
            metadata["argument"] = argument
        evaluator = Evaluate(workspace, recorder.record, replacements, values)
        result = evaluator.entry(source, name, node, value, argument)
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
    if options.get("action") in {"describe", "functions"}:
        return {"issue": metadata["issue"]}
    return recorder.snapshot(workspace, metadata, (perf_counter() - started) * 1000)


if __name__ == "__main__":
    options = json.load(sys.stdin)
    print(json.dumps(try_sample(options), ensure_ascii=True, allow_nan=False, separators=(",", ":")))
