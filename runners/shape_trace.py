"""Infer example JSON along a Python request path using only workspace syntax."""

import ast
import argparse
import copy
import json
import math
import os
import re
import sys
import tokenize
from collections import defaultdict, deque
from dataclasses import dataclass, field
from itertools import chain, islice
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from python_targets import subscript_key


FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
HTTP = {"get", "post", "put", "patch", "delete", "options", "head", "route", "api_route"}
IGNORE = {"venv", "node_modules", "__pycache__", "site-packages", "dist", "build"}
SECRET = re.compile("key|secret|token|password|auth|cookie", re.I)
UNKNOWN = object()
MAX_FILES = 3500
MAX_SOURCE = 32_000_000


def qualified(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = qualified(node.value)
        return base + "." + node.attr if base else ""
    return ""


def literal(node, default=None):
    return node.value if isinstance(node, ast.Constant) else default


def keyword(call, name):
    return next((item.value for item in call.keywords if item.arg == name), None)


def text(node):
    value = literal(node)
    return value if type(value) is str else ""


def block_nodes(statements):
    stack = list(reversed(statements))
    while stack:
        node = stack.pop()
        yield node
        if not isinstance(node, (*FUNCTION, ast.ClassDef, ast.Lambda)):
            stack.extend(reversed(list(ast.iter_child_nodes(node))))


def display(value, depth=0):
    if value is UNKNOWN or depth > 8:
        return None
    if isinstance(value, dict):
        return {str(key): "***" if SECRET.search(str(key)) else display(item, depth + 1)
                for key, item in islice(value.items(), 48)}
    if isinstance(value, list):
        return [display(item, depth + 1) for item in value[:8]]
    if type(value) is str:
        return value[:500]
    if type(value) is float:
        return value if math.isfinite(value) else None
    if type(value) is int:
        return value if value.bit_length() < 100 else None
    return value if type(value) is bool or value is None else None


def diffs(before, after, path=""):
    if isinstance(before, dict) and isinstance(after, dict):
        result = []
        for key in dict.fromkeys([*before, *after]):
            name = (path + "." if path else "") + key
            if key not in before:
                result.append({"kind": "added", "path": name, "value": after[key]})
            elif key not in after:
                result.append({"kind": "removed", "path": name, "before": before[key]})
            else:
                result.extend(diffs(before[key], after[key], name))
        return result
    if type(before) is not type(after) or before != after:
        return [{"kind": "changed", "path": path or "value", "before": before, "value": after}]
    return []


@dataclass(eq=False)
class Function:
    module: object
    node: object
    owner: str = ""
    imports: dict = field(default_factory=dict)
    calls: list = field(default_factory=list)

    def location(self, line=None):
        return {"file": str(self.module.file), "line": line or self.node.lineno, "func": self.node.name}


class Module:
    def __init__(self, file, name, tree):
        self.file = file
        self.name = name
        self.tree = tree
        self.imports = self.bindings(tree.body)
        self.functions = {}
        self.calls = [node for node in block_nodes(tree.body) if isinstance(node, ast.Call)]
        self.classes = {node.name: node for node in tree.body if isinstance(node, ast.ClassDef)}
        for node in tree.body:
            if isinstance(node, FUNCTION):
                self.add_function(node)
            if isinstance(node, ast.ClassDef):
                for method in node.body:
                    if isinstance(method, FUNCTION):
                        self.add_function(method, node.name)

    def add_function(self, node, owner=""):
        calls = []
        imports = self.bindings(block_nodes(node.body), calls)
        self.functions[(owner + "." if owner else "") + node.name] = Function(self, node, owner, imports, calls)

    def bindings(self, nodes, calls=None):
        result = {}
        for node in nodes:
            if calls is not None and isinstance(node, ast.Call):
                calls.append(node)
            elif isinstance(node, ast.Import):
                for name in node.names:
                    result[name.asname or name.name.split(".")[0]] = name.name if name.asname else name.name.split(".")[0]
            elif isinstance(node, ast.ImportFrom):
                parent = self.name if self.file.name == "__init__.py" else self.name.rpartition(".")[0]
                parts = parent.split(".") if parent else []
                prefix = ".".join(parts[:len(parts) - node.level + 1]) if node.level else ""
                base = ".".join(part for part in (prefix, node.module) if part)
                for name in node.names:
                    result[name.asname or name.name] = ".".join(part for part in (base, name.name) if part)
        return result


class Project:
    def __init__(self, roots, target, overlays):
        self.modules = {}
        self.prefixes = {}
        self.notes = set()
        self.target = None
        total = 0
        seen = set()
        for file in self.files(roots, target):
            if file in seen:
                continue
            seen.add(file)
            if len(seen) > MAX_FILES or total > MAX_SOURCE:
                self.notes.add("Workspace indexing reached its size limit.")
                break
            try:
                source = overlays.get(str(file))
                if source is None:
                    if file.stat().st_size > 4_000_000:
                        continue
                    with tokenize.open(file) as stream:
                        source = stream.read()
                total += len(source)
                if len(source) > 4_000_000:
                    continue
                tree = self.parse(source, file)
            except (OSError, UnicodeError, SyntaxError, LookupError):
                continue
            relative = next((file.relative_to(root) for root in roots if root in file.parents), Path(file.name))
            names = list(relative.with_suffix("").parts)
            if names[-1] == "__init__":
                names.pop()
            aliases = [".".join(names)]
            if len(names) > 1 and names[0] == "src":
                aliases.insert(0, ".".join(names[1:]))
            module = Module(file, aliases[0], tree)
            for name in aliases:
                self.modules.setdefault(name, module)
            if file == target:
                self.target = module

    def files(self, roots, target):
        yield target
        for root in roots:
            for directory, folders, files in os.walk(root):
                folders[:] = sorted(folder for folder in folders if not folder.startswith(".") and folder not in IGNORE)
                for file in sorted(files):
                    candidate = Path(directory, file)
                    if file.endswith(".py") and not candidate.is_symlink():
                        yield candidate

    def parse(self, source, file):
        try:
            return ast.parse(source, filename=str(file))
        except SyntaxError:
            lines = source.splitlines()
            # Preserve line numbers while skipping an unfinished statement in an editor buffer.
            for _ in range(12):
                try:
                    tree = ast.parse("\n".join(lines), filename=str(file))
                    self.notes.add("An incomplete Python statement was skipped.")
                    return tree
                except SyntaxError as error:
                    if not error.lineno or error.lineno > len(lines):
                        break
                    index = error.lineno - 1
                    indent = lines[index][:len(lines[index]) - len(lines[index].lstrip())]
                    replacement = indent + "pass"
                    if lines[index] == replacement:
                        break
                    lines[index] = replacement
            raise

    def resolve(self, module, node, kind, function=None):
        name = qualified(node) if not isinstance(node, str) else node
        if not name:
            return None
        if function and function.owner and name.startswith(("self.", "cls.")):
            return getattr(module, kind).get(function.owner + "." + name.split(".", 1)[1])
        first, dot, rest = name.partition(".")
        alias = (function.imports if function else {}).get(first, module.imports.get(first))
        if not alias:
            local = getattr(module, kind).get(name)
            if local is not None:
                return local if kind == "functions" else (module, local)
        name = alias + dot + rest if alias else name
        parts = name.split(".")
        for split in range(len(parts) - 1, 0, -1):
            owner = self.modules.get(".".join(parts[:split]))
            member = ".".join(parts[split:])
            if owner and member in getattr(owner, kind):
                found = getattr(owner, kind)[member]
                return found if kind == "functions" else (owner, found)
        return None

    def route_path(self, function, decorator):
        base = qualified(decorator.func.value) if isinstance(decorator.func, ast.Attribute) else ""
        path = text(decorator.args[0] if decorator.args else keyword(decorator, "path")) or text(keyword(decorator, "rule"))
        prefix = ""
        for node in function.module.tree.body:
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and any(qualified(item) == base for item in node.targets):
                if qualified(node.value.func).split(".")[-1] in {"APIRouter", "Blueprint"}:
                    prefix = text(keyword(node.value, "prefix")) or text(keyword(node.value, "url_prefix"))
        extra = self.prefixes.get(function.module.name + "." + base, "")
        return extra.rstrip("/") + prefix.rstrip("/") + path

    def route(self, function):
        for decorator in function.node.decorator_list:
            if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute):
                continue
            method = decorator.func.attr
            if method in HTTP:
                methods = keyword(decorator, "methods")
                label = "/".join(text(value).upper() for value in methods.elts if text(value)) if isinstance(methods, (ast.List, ast.Tuple)) else ""
                return (label or ("GET" if method in {"route", "api_route"} else method.upper())) + " " + (
                    self.route_path(function, decorator) or "(route path unknown)")
        return None

    def entry(self, target):
        callers = defaultdict(list)
        routes = {}
        for module in dict.fromkeys(self.modules.values()):
            for call in chain(module.calls, *(function.calls for function in module.functions.values())):
                if not call.args or qualified(call.func).split(".")[-1] not in {"include_router", "register_blueprint"}:
                    continue
                symbol = qualified(call.args[0])
                root, dot, attr = symbol.partition(".")
                imported = module.imports.get(root)
                resolved = imported + dot + attr if imported else module.name + "." + symbol
                self.prefixes.setdefault(resolved, text(keyword(call, "prefix")) or text(keyword(call, "url_prefix")))
        for module in dict.fromkeys(self.modules.values()):
            for function in module.functions.values():
                label = self.route(function)
                if label:
                    routes[function] = label
                for node in function.calls:
                    callee = self.resolve(module, node.func, "functions", function)
                    if callee:
                        callers[callee].append((function, node))
            for node in module.calls:
                if qualified(node.func).split(".")[-1] in {"path", "re_path"} and len(node.args) >= 2:
                    view = self.resolve(module, node.args[1], "functions")
                    if view and isinstance(node.args[0], ast.Constant):
                        routes.setdefault(view, "Django /" + text(node.args[0]).lstrip("/"))
        queue = deque([(target, {})])
        seen = set()
        matches = []
        django_hint = None
        while queue:
            current, edges = queue.popleft()
            if current in seen:
                continue
            seen.add(current)
            if current in routes:
                matches.append((current, routes[current], edges))
                continue
            parameters = current.node.args.posonlyargs + current.node.args.args
            if not django_hint and current.module.file.stem == "views" and any(arg.arg == "request" for arg in parameters):
                django_hint = (current, "Django view " + current.node.name, edges)
            for caller, call in callers[current]:
                if len(edges) < 16:
                    queue.append((caller, {**edges, caller: call}))
        if len(matches) > 1:
            self.notes.add("Several routes can reach this line. Showing one path.")
        return matches[0] if matches else django_hint or (target, None, {})

    def annotation(self, module, node, depth=0):
        if node is None or depth > 5:
            return UNKNOWN
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            try:
                return self.annotation(module, ast.parse(node.value, mode="eval").body, depth + 1)
            except SyntaxError:
                return UNKNOWN
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            left = self.annotation(module, node.left, depth + 1)
            return left if left is not UNKNOWN else self.annotation(module, node.right, depth + 1)
        if isinstance(node, ast.Subscript):
            name = qualified(node.value).split(".")[-1]
            index = subscript_key(node)
            arguments = index.elts if isinstance(index, ast.Tuple) else [index]
            if name in {"Optional", "Annotated", "Required", "NotRequired", "Mapped", "Union"}:
                return self.annotation(module, arguments[0], depth + 1)
            if name in {"list", "List", "Sequence", "set", "Set", "tuple", "Tuple"}:
                return [self.annotation(module, arguments[0], depth + 1)]
            if name in {"dict", "Dict", "Mapping"}:
                return {}
            if name == "Literal":
                return literal(arguments[0], UNKNOWN)
        name = qualified(node).split(".")[-1]
        scalars = {"str": "example", "String": "example", "Text": "example", "Unicode": "example",
                   "int": 1, "Integer": 1, "BigInteger": 1, "SmallInteger": 1,
                   "float": 1.0, "Float": 1.0, "Numeric": 1.0, "Decimal": 1.0,
                   "bool": True, "Boolean": True, "dict": {}, "list": [],
                   "JSON": {}, "JSONB": {}, "date": "2000-01-01", "Date": "2000-01-01",
                   "datetime": "2000-01-01T00:00:00", "DateTime": "2000-01-01T00:00:00"}
        if name in scalars:
            return scalars[name]
        if isinstance(node, ast.Call):
            return self.annotation(module, node.func, depth + 1)
        found = self.resolve(module, node, "classes")
        if not found:
            return UNKNOWN
        owner, model = found
        result = {}
        for base in model.bases:
            fields = self.annotation(owner, base, depth + 1)
            if isinstance(fields, dict):
                result.update(fields)
        for item in model.body:
            if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name) and not item.target.id.startswith("_"):
                if isinstance(item.annotation, ast.Subscript) and qualified(item.annotation.value).endswith("ClassVar"):
                    continue
                result[item.target.id] = self.annotation(owner, item.annotation, depth + 1)
            if isinstance(item, ast.Assign) and isinstance(item.value, ast.Call) and qualified(item.value.func).split(".")[-1] in {"Column", "mapped_column"}:
                column = next((arg for arg in item.value.args if not isinstance(arg, ast.Constant)), keyword(item.value, "type_"))
                for target in item.targets:
                    if isinstance(target, ast.Name) and not target.id.startswith("_"):
                        result[target.id] = self.annotation(owner, column, depth + 1)
        return result


class Payload(dict):
    def __init__(self, seed, parent_seed=None):
        super().__init__(seed)
        self.seed = seed if parent_seed is None else parent_seed
        self.removed = set()

    def read(self, key, default=UNKNOWN, nested=False):
        if key not in self and key not in self.removed:
            sample = default if default is not UNKNOWN else None
            if nested and sample is None:
                sample = {}
            if isinstance(sample, dict):
                sample = Payload(sample.copy(), sample)
                self.seed[key] = sample.seed
            else:
                self.seed[key] = sample
            self[key] = sample
        item = self.get(key, default)
        if nested and type(item) is dict:
            item = self[key] = Payload(item.copy(), self.seed.get(key, {}))
        return item

    def copy(self):
        result = Payload(dict(self), self.seed)
        result.removed.update(self.removed)
        return result


class Reached(Exception):
    def __init__(self, values, returned=UNKNOWN):
        self.values = values
        self.returned = returned


class Returned(Exception):
    def __init__(self, value):
        self.value = value


class Simulator:
    def __init__(self, project, target, line, edges, seed, report):
        self.project = project
        self.target = target
        self.line = line
        self.edges = edges
        self.input_seed = seed
        self.body = Payload(seed)
        self.used_body = False
        self.entry_bindings = {}
        self.steps = []
        self.report = report
        self.depth = 0
        self.operations = 0

    def record(self, function, line, title, changes=()):
        if not self.report:
            return
        if len(self.steps) >= 180:
            self.project.notes.add("The displayed story reached its step limit.")
            return
        self.steps.append({**function.location(line), "title": title, "changes": list(changes)[:48]})

    def parameters(self, function):
        arguments = function.node.args
        positional = arguments.posonlyargs + arguments.args
        flags = dict(zip([item.arg for item in positional[-len(arguments.defaults):]], arguments.defaults)) if arguments.defaults else {}
        flags.update((item.arg, value) for item, value in zip(arguments.kwonlyargs, arguments.kw_defaults) if value is not None)
        return positional, arguments.kwonlyargs, flags

    def run(self, entry):
        positional, named, defaults = self.parameters(entry)
        values = {}
        for parameter in [*positional, *named]:
            name = parameter.arg
            default = defaults.get(name)
            provider = qualified(default.func).split(".")[-1] if isinstance(default, ast.Call) else ""
            value = self.project.annotation(entry.module, parameter.annotation)
            if isinstance(default, ast.Constant):
                value = default.value
            is_body = (isinstance(value, (dict, list)) or provider in {"Body", "Form"}) and provider not in {"Depends", "Security", "Query", "Header", "Cookie", "Path"}
            if is_body:
                if isinstance(value, dict) and not value:
                    value = self.body
                    self.used_body = True
                example = self.body if value is self.body else "***" if SECRET.search(name) else display(value)
                self.entry_bindings[name] = (example, provider == "Body" and literal(keyword(default, "embed")) is True)
            values[name] = "***" if SECRET.search(name) else value
        try:
            self.function(entry, values)
        except Reached as found:
            return found
        return None

    def entry_json(self):
        if self.entry_bindings:
            fields = {name: display(self.input_seed if value is self.body else value)
                      for name, (value, _) in self.entry_bindings.items()}
            if len(fields) == 1 and not next(iter(self.entry_bindings.values()))[1]:
                return next(iter(fields.values()))
            return display(fields)
        return display(self.input_seed) if self.used_body else None

    def function(self, function, values):
        if self.depth >= 16:
            self.project.notes.add("The static call depth limit was reached.")
            return UNKNOWN
        self.depth += 1
        try:
            if self.report and function is self.target and self.line < function.node.body[0].lineno:
                raise Reached(values)
            self.block(function, function.node.body, values)
            return UNKNOWN
        except Returned as returned:
            return returned.value
        finally:
            self.depth -= 1

    def call(self, function, values, node):
        module = function.module
        name = qualified(node.func).split(".")[-1]
        if name in {"get_json", "json"} and isinstance(node.func, ast.Attribute) and self.request_object(function, node.func.value):
            self.used_body = True
            return self.body
        if name == "loads" and node.args and any(qualified(part).split(".")[-1] == "body" for part in ast.walk(node.args[0])):
            self.used_body = True
            return self.body
        sample_type = {"int": (int, 1), "float": (float, 1.0), "str": (str, "example"), "bool": (bool, True)}
        if name in sample_type and isinstance(node.func, ast.Name) and node.args:
            convert, default = sample_type[name]
            item = self.value(function, values, node.args[0], default)
            try:
                return convert(item) if item is not UNKNOWN and item is not None else default
            except (TypeError, ValueError, OverflowError):
                return default
        args = [self.value(function, values, arg) for arg in node.args]
        named = {item.arg: self.value(function, values, item.value) for item in node.keywords if item.arg is not None}
        if name in {"dict", "asdict"} and (isinstance(node.func, ast.Name) or name == "asdict"):
            result = args[0].copy() if args and isinstance(args[0], dict) else {}
            for item in node.keywords:
                if item.arg is None:
                    expanded = self.value(function, values, item.value)
                    if isinstance(expanded, dict):
                        result.update(expanded)
            result.update(named)
            return result
        if isinstance(node.func, ast.Attribute):
            obj = self.value(function, values, node.func.value)
            if isinstance(obj, dict):
                if name in {"get", "pop", "setdefault"} and args and type(args[0]) is str:
                    key, default = args[0], args[1] if len(args) > 1 else UNKNOWN
                    if name == "setdefault":
                        return obj.setdefault(key, default)
                    item = obj.read(key, default) if isinstance(obj, Payload) else obj.get(key, default)
                    if name == "pop":
                        obj.pop(key, None)
                        if isinstance(obj, Payload):
                            obj.removed.add(key)
                    return item
                if name in {"copy", "model_dump", "dict"}:
                    return obj.copy()
                if name == "update":
                    if args and isinstance(args[0], dict):
                        obj.update(args[0])
                    obj.update(named)
                    return None
            if isinstance(obj, list) and args:
                if name == "append" and len(obj) < 8:
                    obj.append(args[0])
                if name == "extend" and isinstance(args[0], list):
                    obj.extend(args[0][:max(0, 8 - len(obj))])
        target = self.project.resolve(module, node.func, "functions", function)
        if target:
            self.record(function, node.lineno, "Call " + target.node.name)
            self.record(target, target.node.lineno, "Enter " + target.node.name)
            positional, named_only, defaults = self.parameters(target)
            if target.owner and isinstance(node.func, ast.Attribute) and qualified(node.func.value) in {"self", "cls"}:
                args.insert(0, values.get(qualified(node.func.value), UNKNOWN))
            bindings = {}
            for index, parameter in enumerate([*positional, *named_only]):
                key = parameter.arg
                if index < len(positional) and index < len(args):
                    value = args[index]
                else:
                    value = named.get(key, literal(defaults.get(key), UNKNOWN))
                bindings[key] = self.project.annotation(target.module, parameter.annotation) if value is UNKNOWN else value
            result = self.function(target, bindings)
            return self.project.annotation(target.module, target.node.returns) if result is UNKNOWN else result
        annotated = self.project.annotation(module, node.func)
        if isinstance(annotated, dict):
            for name, item in zip(annotated, args):
                annotated[name] = item
            annotated.update(named)
            return annotated
        return UNKNOWN

    def request_object(self, function, node):
        name = qualified(node)
        resolved = function.imports.get(name, function.module.imports.get(name, name))
        return resolved.split(".")[-1] in {"request", "req", "r"}

    def value(self, function, values, node, default=UNKNOWN, nested=False):
        if isinstance(node, (ast.Await, ast.Starred)):
            return self.value(function, values, node.value, default, nested)
        if isinstance(node, ast.Constant):
            return literal(node, default)
        if isinstance(node, ast.Name):
            return values.get(node.id, default)
        if isinstance(node, ast.Call):
            return self.call(function, values, node)
        if isinstance(node, ast.Dict):
            result = {}
            for key, item in zip(node.keys, node.values):
                value = self.value(function, values, item)
                if key is None and isinstance(value, dict):
                    result.update(value)
                elif type(literal(key)) is str:
                    result[literal(key)] = "***" if SECRET.search(literal(key)) else value
            return result
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            return [self.value(function, values, item) for item in node.elts[:8]]
        if isinstance(node, ast.Subscript):
            obj = self.value(function, values, node.value, nested=True)
            key = self.value(function, values, subscript_key(node))
            if isinstance(obj, dict) and type(key) is str:
                return obj.read(key, default, nested) if isinstance(obj, Payload) else obj.get(key, default)
            if isinstance(obj, list) and type(key) is int and -len(obj) <= key < len(obj):
                return obj[key]
        if isinstance(node, ast.Attribute):
            if node.attr in {"json", "data"} and self.request_object(function, node.value):
                self.used_body = True
                return self.body
            obj = self.value(function, values, node.value)
            if isinstance(obj, dict):
                return obj.get(node.attr, default)
        if isinstance(node, ast.BinOp):
            left, right = self.value(function, values, node.left), self.value(function, values, node.right)
            return self.combine(node.op, left, right)
        if isinstance(node, ast.Compare) and len(node.ops) == 1:
            left, right = self.value(function, values, node.left), self.value(function, values, node.comparators[0])
            op = node.ops[0]
            if left is not UNKNOWN and right is not UNKNOWN:
                if isinstance(op, (ast.Eq, ast.Is)):
                    return left == right
                if isinstance(op, (ast.NotEq, ast.IsNot)):
                    return left != right
                if isinstance(op, (ast.In, ast.NotIn)) and type(left) is str and isinstance(right, (dict, str, list)):
                    return (left in right) != isinstance(op, ast.NotIn)
        if isinstance(node, ast.UnaryOp):
            item = self.value(function, values, node.operand)
            if isinstance(node.op, ast.Not) and item is not UNKNOWN:
                return not item
            if isinstance(node.op, ast.USub) and type(item) in (int, float):
                return -item
        if isinstance(node, ast.BoolOp):
            for item in node.values[:-1]:
                value = self.value(function, values, item)
                if isinstance(node.op, ast.Or) and value is not UNKNOWN and value:
                    return value
                if isinstance(node.op, ast.And) and value is not UNKNOWN and not value:
                    return value
            return self.value(function, values, node.values[-1])
        if isinstance(node, ast.IfExp):
            condition = self.value(function, values, node.test)
            return self.value(function, values, node.body if condition is UNKNOWN or condition else node.orelse)
        if isinstance(node, ast.JoinedStr):
            return "".join(str(display(self.value(function, values, item.value if isinstance(item, ast.FormattedValue) else item)))
                           for item in node.values)[:240]
        return default

    def combine(self, operation, left, right):
        if isinstance(operation, ast.BitOr) and isinstance(left, dict) and isinstance(right, dict):
            return {**left, **right}
        if isinstance(operation, ast.Add):
            if type(left) is str and type(right) is str:
                return (left + right)[:240]
            if isinstance(left, list) and isinstance(right, list):
                return (left + right)[:8]
        if type(left) in (int, float) and type(right) in (int, float) and max(abs(left), abs(right)) < 10**12:
            if isinstance(operation, ast.Add):
                return left + right
            if isinstance(operation, ast.Sub):
                return left - right
            if isinstance(operation, ast.Mult):
                return left * right
            if isinstance(operation, ast.Div) and right:
                return left / right
        return UNKNOWN

    def assign(self, function, values, target, value, remove=False):
        if isinstance(target, ast.Name):
            if remove:
                values.pop(target.id, None)
            else:
                values[target.id] = "***" if SECRET.search(target.id) else value
        elif isinstance(target, (ast.Subscript, ast.Attribute)):
            obj = self.value(function, values, target.value, nested=True)
            key = target.attr if isinstance(target, ast.Attribute) else self.value(function, values, subscript_key(target))
            if isinstance(obj, dict) and type(key) is str:
                if remove:
                    obj.pop(key, None)
                    if isinstance(obj, Payload):
                        obj.removed.add(key)
                else:
                    obj[key] = "***" if SECRET.search(key) else value
        elif isinstance(target, (ast.Tuple, ast.List)) and isinstance(value, list):
            for item, element in zip(target.elts, value):
                self.assign(function, values, item, element)

    def leads_to_target(self, function, body):
        wanted = self.edges.get(function)
        line = self.line if function is self.target else wanted.lineno if wanted is not None else 0
        return any(item.lineno <= line <= item.end_lineno for item in body)

    def block(self, function, nodes, values):
        for node in nodes:
            if self.report and function is self.target and node.lineno == self.line and hasattr(node, "body"):
                raise Reached(values)
            self.operations += 1
            if self.operations > 3500:
                self.project.notes.add("The static analysis reached its operation limit.")
                raise Returned(UNKNOWN)
            before = {name: display(value) for name, value in values.items()} if self.report else {}
            step_count = len(self.steps)
            returned = UNKNOWN
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                value = self.value(function, values, node.value)
                if isinstance(node, ast.AnnAssign) and value is UNKNOWN:
                    value = self.project.annotation(function.module, node.annotation)
                for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                    self.assign(function, values, target, value)
            elif isinstance(node, ast.AugAssign):
                value = self.combine(node.op, self.value(function, values, node.target), self.value(function, values, node.value))
                self.assign(function, values, node.target, value)
            elif isinstance(node, ast.Delete):
                for target in node.targets:
                    self.assign(function, values, target, UNKNOWN, remove=True)
            elif isinstance(node, (ast.Expr, ast.Return)):
                returned = self.value(function, values, node.value)
            elif isinstance(node, ast.If):
                condition = self.value(function, values, node.test)
                if condition is UNKNOWN:
                    body = node.orelse if self.leads_to_target(function, node.orelse) else node.body
                    self.project.notes.add("The condition is unknown. The sample shows one branch.")
                else:
                    body = node.body if condition else node.orelse
                self.block(function, body, values)
            elif isinstance(node, (ast.With, ast.AsyncWith)):
                self.block(function, node.body, values)
            elif isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
                if isinstance(node, ast.While):
                    runs = self.value(function, values, node.test)
                else:
                    sequence = self.value(function, values, node.iter)
                    runs = bool(sequence) if isinstance(sequence, (dict, list, str)) else UNKNOWN
                    if runs is not False:
                        self.assign(function, values, node.target, sequence[0] if isinstance(sequence, list) and sequence else UNKNOWN)
                if runs is UNKNOWN or runs:
                    self.project.notes.add("The sample shows one loop iteration.")
                    self.block(function, node.body, values)
                else:
                    self.block(function, node.orelse, values)
            elif isinstance(node, ast.Try):
                if any(self.leads_to_target(function, handler.body) for handler in node.handlers):
                    chosen = next(handler.body for handler in node.handlers if self.leads_to_target(function, handler.body))
                    self.block(function, chosen, values)
                else:
                    self.block(function, node.body, values)
                    self.block(function, node.orelse, values)
                self.block(function, node.finalbody, values)
            elif isinstance(node, ast.Raise):
                if self.report and function is self.target and node.lineno <= self.line <= node.end_lineno:
                    raise Reached(values)
                raise Returned(UNKNOWN)
            changes = diffs(before, {name: display(value) for name, value in values.items()}) if self.report else []
            if len(self.steps) != step_count and not isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign, ast.Delete)):
                changes = []
            if changes:
                self.record(function, node.lineno, "Update sample", changes)
            if isinstance(node, ast.Return):
                self.record(function, node.lineno, "Return from " + function.node.name)
            if self.report and function is self.target and (node.lineno == self.line or
                    not hasattr(node, "body") and node.lineno <= self.line <= node.end_lineno):
                raise Reached(values, returned if isinstance(node, ast.Return) else UNKNOWN)
            if isinstance(node, ast.Return):
                raise Returned(returned)


def analyze(args):
    file = Path(args["file"]).resolve()
    line = max(1, int(args["line"]))
    roots = [Path(root).resolve() for root in args.get("roots", [])]
    if not roots:
        roots = [file.parent]
    if not any(root in file.parents for root in roots):
        return {"target": {"file": str(file), "line": line}, "steps": [],
                "notes": ["The selected file is outside the workspace roots."]}
    overlays = {str(Path(name).resolve()): source for name, source in args.get("overlays", {}).items() if isinstance(source, str)}
    project = Project(roots, file, overlays)
    target_location = {"file": str(file), "line": line}
    if project.target is None:
        return {"target": target_location, "steps": [], "notes": ["Python syntax could not be read here."]}
    candidates = [function for function in project.target.functions.values()
                  if min([function.node.lineno, *(node.lineno for node in function.node.decorator_list)]) <= line <= function.node.end_lineno]
    if not candidates:
        return {"target": target_location, "steps": [], "notes": ["Choose a line inside a Python function."]}
    target = min(candidates, key=lambda function: function.node.end_lineno - function.node.lineno)
    entry, route, edges = project.entry(target)
    probe = Simulator(project, target, line, edges, {}, False)
    probe.run(entry)
    simulator = Simulator(project, target, line, edges, copy.deepcopy(probe.input_seed), True)
    reached = simulator.run(entry)
    if not route:
        project.notes.add("No route caller could be resolved. Showing the local function.")
    if reached is None:
        project.notes.add("The selected line was not reached by this sample path.")
    else:
        target_location.update(target.location(line))
        variable = args.get("variable")
        if not variable and reached.returned is not UNKNOWN:
            target_location.update(variable="return value", sample=display(reached.returned))
        else:
            if not variable:
                variable = next((name for name, item in reversed(list(reached.values.items()))
                                 if isinstance(item, (dict, list))), None)
            if variable:
                if variable not in reached.values:
                    project.notes.add("That variable was not available at the selected line.")
                target_location["variable"] = variable
                if reached.values.get(variable, UNKNOWN) is not UNKNOWN:
                    target_location["sample"] = display(reached.values[variable])
    return {"entry": {**entry.location(), "label": route or entry.node.name, "sample": simulator.entry_json()},
            "steps": simulator.steps, "target": target_location, "notes": sorted(project.notes)}


def main():
    if len(sys.argv) == 1:
        options = json.load(sys.stdin)
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("target", metavar="FILE:LINE")
        parser.add_argument("variable", nargs="?")
        parser.add_argument("--root", action="append", dest="roots")
        args = parser.parse_args()
        file, separator, line = args.target.rpartition(":")
        if not separator or not file or not line.isdecimal():
            parser.error("target must be FILE:LINE")
        target = Path(file).resolve()
        options = {"file": str(target), "line": int(line), "variable": args.variable,
                   "roots": args.roots or [str(Path.cwd() if Path.cwd() in target.parents else target.parent)]}
    print(json.dumps(analyze(options), ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    main()
