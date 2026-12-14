"""Read supported Python operations on data only. Never execute workspace code."""

import ast
import inspect
import json
import math
import operator
import re
from collections import ChainMap
from itertools import islice

from python_targets import subscript_key
from sample_flask import Fields, Request, Response, http_status
from sample_source import FUNCTION, Reference, StopSample, expression_name, imports


MAX_ITEMS = 1500
MAX_TEXT = 64_000
MAX_OPERATIONS = 65_536
MISSING = object()
Parameter = inspect.Parameter
BUILTINS = {function.__name__: function for function in (
    abs, all, any, bool, dict, enumerate, float, int, len, list, max, min, range, reversed,
    round, set, sorted, str, sum, tuple, zip,
)}
MODULE_CALLS = {
    "json.loads": json.loads,
    "json.dumps": json.dumps,
    "math.ceil": math.ceil,
    "math.floor": math.floor,
    "math.isclose": math.isclose,
    "math.sqrt": math.sqrt,
    "math.trunc": math.trunc,
}
METHODS = {
    dict: {"clear", "copy", "get", "items", "keys", "pop", "popitem", "setdefault", "update", "values"},
    list: {"append", "clear", "copy", "count", "extend", "index", "insert", "pop", "remove", "reverse", "sort"},
    set: {"add", "clear", "copy", "difference", "discard", "intersection", "remove", "union", "update"},
    tuple: {"count", "index"},
    str: {"capitalize", "casefold", "count", "endswith", "find", "index", "isalnum", "isalpha", "isdecimal",
          "isdigit", "islower", "isspace", "isupper", "join", "lower", "lstrip", "partition", "removeprefix",
          "removesuffix", "replace", "rfind", "rpartition", "rsplit", "rstrip", "split", "splitlines", "startswith",
          "strip", "swapcase", "title", "upper"},
}
MUTATORS = {"add", "append", "clear", "discard", "extend", "insert", "pop", "popitem", "remove",
            "reverse", "setdefault", "sort", "update"}
ERRORS = {error.__name__: error for error in (
    Exception, ArithmeticError, AssertionError, AttributeError, IndexError, KeyError, LookupError,
    NameError, OverflowError, RuntimeError, TypeError, UnboundLocalError, ValueError, ZeroDivisionError,
)}
BINARY = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow,
    ast.BitAnd: operator.and_, ast.BitOr: operator.or_, ast.BitXor: operator.xor,
    ast.LShift: operator.lshift, ast.RShift: operator.rshift,
}
IN_PLACE = {
    ast.Add: operator.iadd, ast.Mult: operator.imul, ast.BitAnd: operator.iand,
    ast.BitOr: operator.ior, ast.BitXor: operator.ixor, ast.Sub: operator.isub,
}
UNARY = {ast.Not: operator.not_, ast.UAdd: operator.pos, ast.USub: operator.neg, ast.Invert: operator.invert}
COMPARE = {
    ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt, ast.LtE: operator.le,
    ast.Gt: operator.gt, ast.GtE: operator.ge, ast.Is: operator.is_, ast.IsNot: operator.is_not,
    ast.In: lambda item, container: item in container, ast.NotIn: lambda item, container: item not in container,
}


class Returned(Exception):
    def __init__(self, value, line):
        self.value = value
        self.line = line


class BreakLoop(Exception):
    pass


class ContinueLoop(Exception):
    pass


class PythonError(Exception):
    def __init__(self, original, places):
        self.original = original
        self.places = places


def signature(parameters, default):
    args = parameters.posonlyargs + parameters.args
    defaults = [None] * (len(args) - len(parameters.defaults)) + parameters.defaults
    result = [Parameter(arg.arg, Parameter.POSITIONAL_ONLY if index < len(parameters.posonlyargs)
                        else Parameter.POSITIONAL_OR_KEYWORD, default=default(defaults[index]))
              for index, arg in enumerate(args)]
    if parameters.vararg:
        result.append(Parameter(parameters.vararg.arg, Parameter.VAR_POSITIONAL))
    result.extend(Parameter(arg.arg, Parameter.KEYWORD_ONLY, default=default(fallback))
                  for arg, fallback in zip(parameters.kwonlyargs, parameters.kw_defaults))
    if parameters.kwarg:
        result.append(Parameter(parameters.kwarg.arg, Parameter.VAR_KEYWORD))
    return inspect.Signature(result)


def assignment_names(body):
    names = set()
    stack = list(body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            continue
        if isinstance(node, (*FUNCTION, ast.ClassDef)):
            names.add(node.name)
            continue
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update(alias.asname or alias.name.split(".")[0] for alias in node.names)
        if isinstance(node, ast.ExceptHandler) and node.name:
            names.add(node.name)
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            names.add(node.id)
        stack.extend(ast.iter_child_nodes(node))
    return names


class ViewInstance(Reference):
    """A receiver for direct method calls. No application object is constructed."""


class SampleRecord(dict):
    """Fields from a supplied return can stand in for a row, including nested rows."""

    def __init__(self, value, call):
        self.call = call
        super().__init__((key, sample_return(item, call)) for key, item in value.items())


def sample_return(value, call):
    if type(value) is dict:
        return SampleRecord(value, call)
    if type(value) is list:
        return [sample_return(item, call) for item in value]
    return value


class LocalValues(dict):
    """Track assignments separately from changes through aliases in other frames."""

    def __init__(self, values):
        super().__init__()
        self.dirty = {}
        self.mutable = {}
        self.mutation = 0
        self.update(values)

    def __setitem__(self, name, value):
        super().__setitem__(name, value)
        self.dirty[name] = None
        if isinstance(value, (dict, list, tuple, set, Request, Response)):
            self.mutable[name] = None
        else:
            self.mutable.pop(name, None)

    def __delitem__(self, name):
        super().__delitem__(name)
        self.dirty[name] = None
        self.mutable.pop(name, None)

    def update(self, values):
        for name, value in values.items():
            self[name] = value

    def changed_names(self, mutation):
        changed, self.dirty = self.dirty, {}
        if self.mutation != mutation:
            self.mutation = mutation
            changed.update(self.mutable)
        return changed


class Frame:
    def __init__(self, source, name, node, identity, values, local_names):
        self.source = source
        self.members = source.scope(node)
        self.name = name
        self.node = node
        self.id = identity
        self.values = LocalValues(values)
        self.local_names = local_names
        self.line = node.lineno
        self.error = None

    def place(self, line=None):
        return {"file": str(self.source.file), "line": line or self.line, "func": self.name}


class Evaluate:
    def __init__(self, workspace, record, replacements, values_at_line, request=None):
        self.workspace = workspace
        self.emit = record
        self.mutation = 0
        self.replacements = replacements
        self.values_at_line = values_at_line
        self.request = request
        self.stack = []
        self.signatures = {}
        self.constants = {}
        self.operations = 0
        self.identity = 0
        self.start_values_used = False
        self.last_place = None

    def record(self, frame, kind, line, **details):
        self.emit(frame, kind, line, frame.values.changed_names(self.mutation), **details)

    def tick(self):
        self.operations += 1
        if self.operations > MAX_OPERATIONS:
            raise StopSample("This sample ran for too many steps. Try a smaller input.", kind="limit")

    def guarded(self, value):
        kind = type(value)
        if kind is str and len(value) > MAX_TEXT:
            raise StopSample("This sample made a text value that is too large.", kind="limit")
        if kind in (list, tuple, set, dict, SampleRecord, range) and len(value) > MAX_ITEMS:
            raise StopSample("This sample made a collection that is too large. Try fewer items.", kind="limit")
        if kind is int and value.bit_length() > 4096:
            raise StopSample("This sample made an integer that is too large.", kind="limit")
        return value

    def constant(self, source, name, node):
        key = source.file, node
        if key not in self.constants:
            try:
                self.constants[key] = self.guarded(ast.literal_eval(node))
            except (ValueError, SyntaxError, TypeError):
                raise StopSample(f"Give {name} a sample value. It comes from code outside this function.") from None
        return self.constants[key]

    def imported(self, reference, source, trail=()):
        if reference in trail or len(trail) >= 16:
            raise StopSample(f"Couldn't follow the import for {reference.name}.")
        found = self.workspace.member(reference.name, source.file)
        if found:
            owner, name, value = found
            if isinstance(value, Reference):
                return self.imported(value, owner, (*trail, reference))
            return owner, name, value
        return None

    def read_name(self, frame, name, values):
        if name in values:
            value = values[name]
            if isinstance(value, Reference):
                return self.import_value(value, frame)
            return value
        if name in frame.local_names:
            raise UnboundLocalError(f"{name} has no value yet")
        member = frame.members.get(name, MISSING)
        if isinstance(member, Reference):
            return self.import_value(member, frame)
        if member is not MISSING:
            return self.constant(frame.source, name, member)
        raise StopSample(f"Give {name} a sample value. No value is available here.")

    def import_value(self, ref, frame):
        if ref.name.startswith("http.HTTPStatus."):
            return http_status(ref.name)
        if self.request:
            if ref.name == "flask.request":
                return self.request
            if ref.name.startswith("flask.request."):
                return self.request.attribute(ref.name[len("flask.request."):])
        found = self.imported(ref, frame.source)
        if found and found[2] is not None:
            return self.constant(*found)
        raise StopSample(f"Give {ref.name} a sample value. The sample can't read this import.")

    def parameters(self, source, node):
        key = source.file, node.lineno
        if key not in self.signatures:
            def default(expression):
                if expression is None:
                    return Parameter.empty
                if isinstance(expression, ast.Name) and expression.id in source.scope(node):
                    return self.constant(source, expression.id, source.scope(node)[expression.id])
                try:
                    return self.guarded(ast.literal_eval(expression))
                except (ValueError, TypeError, SyntaxError):
                    # Leave this default unresolved unless the call actually needs it.
                    return expression

            if node not in source.local_names:
                source.local_names[node] = assignment_names(node.body)
            self.signatures[key] = (signature(node.args, default), source.local_names[node])
        return self.signatures[key]

    def entry(self, source, name, node, value, argument):
        if argument:
            return self.entry(source, name, node, {argument: value}, None)
        if type(value) is not dict:
            raise StopSample("Enter a JSON object with one field for each argument.", kind="input")
        named = value.copy()
        parameters, _ = self.parameters(source, node)
        if source.view_methods.get(name) is node:
            receiver = next(iter(parameters.parameters), None)
            if receiver is None or receiver in named:
                raise StopSample("Check the first argument of this view method.", kind="input")
            named[receiver] = ViewInstance(name.rsplit(".", 1)[0])
        positional = []
        tail = []
        variadic = next((item for item in parameters.parameters.values() if item.kind == Parameter.VAR_POSITIONAL), None)
        if variadic and variadic.name in named:
            tail = named.pop(variadic.name)
            if type(tail) is not list:
                raise StopSample(f"Use a JSON array for {variadic.name}.", kind="input")
        for parameter in parameters.parameters.values():
            kind = parameter.kind
            if kind == Parameter.POSITIONAL_ONLY or (kind == Parameter.POSITIONAL_OR_KEYWORD and tail):
                if parameter.name in named:
                    positional.append(named.pop(parameter.name))
                elif parameter.default is not Parameter.empty:
                    positional.append(parameter.default)
                else:
                    raise StopSample(f"Provide a value for {parameter.name}.", kind="input")
            if kind == Parameter.VAR_KEYWORD and parameter.name in named:
                extra = named.pop(parameter.name)
                if type(extra) is not dict or any(key in named for key in extra):
                    raise StopSample(f"Use a JSON object with unique argument names for {parameter.name}.", kind="input")
                named.update(extra)
        return self.invoke(source, name, node, [*positional, *tail], named, None)

    def invoke(self, source, name, node, args, kwargs, caller, qualified=None):
        if len(self.stack) >= 48:
            raise StopSample("The sample reached too many nested calls.", kind="limit")
        parameters, local = self.parameters(source, node)
        try:
            bound = parameters.bind(*args, **kwargs)
        except TypeError as error:
            if caller is None:
                raise StopSample(f"Check the function arguments: {error}.", kind="input") from None
            raise
        bound.apply_defaults()
        for key, value in bound.arguments.items():
            if isinstance(value, ast.AST):
                raise StopSample(f"Provide {key} explicitly. Its default is calculated by the app.", kind="input")
        self.identity += 1
        frame = Frame(source, name, node, self.identity, bound.arguments, local)
        self.stack.append(frame)
        try:
            self.record(frame, "call", frame.line, caller=caller)
            try:
                self.block(node.body, frame)
            except Returned as result:
                self.record(frame, "return", result.line, result=result.value, caller=caller)
                self.last_place = frame.place(result.line)
                return result.value
            self.record(frame, "return", frame.line, result=None, caller=caller)
            self.last_place = frame.place()
            return None
        except StopSample as problem:
            if problem.place is None:
                problem.place = frame.place()
            if (caller is not None and qualified and problem.kind == "unsupported"
                    and problem.replacement is None and not problem.call):
                problem.replacement = qualified
            raise
        finally:
            self.stack.pop()

    def block(self, body, frame):
        for node in body:
            frame.line = node.lineno
            self.last_place = frame.place()
            if frame.id == 1 and self.values_at_line and self.values_at_line["line"] == frame.line and not self.start_values_used:
                frame.values.update(self.values_at_line["values"])
                self.start_values_used = True
                self.record(frame, "line", frame.line, note="Used your values")
            try:
                self.tick()
                self.statement(node, frame)
            except (StopSample, PythonError, Returned, BreakLoop, ContinueLoop):
                raise
            except (ArithmeticError, AssertionError, AttributeError, LookupError, TypeError, ValueError, NameError, RuntimeError) as error:
                places = [active.place() for active in self.stack]
                self.record(frame, "line", node.lineno, error=error)
                raise PythonError(error, places) from None
            if not isinstance(node, (ast.If, ast.For, ast.While, ast.Try)):
                self.record(frame, "line", node.lineno)

    def statement(self, node, frame):
        values = frame.values
        read = lambda expr: self.expression(expr, frame, values)
        if isinstance(node, ast.Assign):
            value = read(node.value)
            for target in node.targets:
                self.write(target, value, frame, values)
        elif isinstance(node, ast.AnnAssign):
            if node.value is not None:
                self.write(node.target, read(node.value), frame, values)
        elif isinstance(node, ast.AugAssign):
            getter, setter = self.slot(node.target, frame, values)
            value = getter()
            setter(self.binary(node.op, value, read(node.value), in_place=True))
        elif isinstance(node, ast.Delete):
            for target in node.targets:
                self.write(target, MISSING, frame, values)
        elif isinstance(node, ast.If):
            chosen = bool(read(node.test))
            self.record(frame, "line", node.lineno, branch=chosen, note="Condition true" if chosen else "Condition false")
            self.block(node.body if chosen else node.orelse, frame)
        elif isinstance(node, ast.For):
            self.loop(node, frame, iter(read(node.iter)), read)
        elif isinstance(node, ast.While):
            self.loop(node, frame, None, read)
        elif isinstance(node, ast.Return):
            raise Returned(read(node.value), node.lineno)
        elif isinstance(node, ast.Break):
            self.record(frame, "line", node.lineno, note="Left the loop")
            raise BreakLoop()
        elif isinstance(node, ast.Continue):
            self.record(frame, "line", node.lineno, note="Continued the loop")
            raise ContinueLoop()
        elif isinstance(node, ast.Expr):
            read(node.value)
        elif isinstance(node, ast.Assert):
            if not read(node.test):
                raise AssertionError(read(node.msg) if node.msg else "")
        elif isinstance(node, ast.Raise):
            if node.exc is None and frame.error is not None:
                raise frame.error
            name = expression_name(node.exc.func if isinstance(node.exc, ast.Call) else node.exc)
            if name not in ERRORS or name in values or name in frame.members:
                raise StopSample("This line raises a custom error. The sample stopped here.")
            arguments, named = self.arguments(node.exc, frame, values) if isinstance(node.exc, ast.Call) else ([], {})
            raise ERRORS[name](*arguments, **named)
        elif isinstance(node, ast.Try):
            self.try_statement(node, frame)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            if any(alias.name == "*" for alias in node.names):
                raise StopSample("The sample can't follow an import that uses '*'.")
            values.update(imports(node, frame.source.package))
        elif not isinstance(node, ast.Pass):
            if isinstance(node, (ast.With, ast.AsyncWith)):
                raise StopSample("This line opens a resource with 'with'. The sample stopped before opening it.")
            raise StopSample(f"The sample can't follow {type(node).__name__} on this line.")

    def loop(self, node, frame, items, read):
        broken = False
        while True:
            self.tick()
            frame.line = node.lineno
            if items is None:
                if not read(node.test):
                    self.record(frame, "line", node.lineno, note="Left the loop")
                    break
            else:
                item = next(items, MISSING)
                if item is MISSING:
                    break
                self.write(node.target, item, frame, frame.values)
            self.record(frame, "line", node.lineno)
            try:
                self.block(node.body, frame)
            except ContinueLoop:
                continue
            except BreakLoop:
                broken = True
                break
        if not broken:
            self.block(node.orelse, frame)

    def try_statement(self, node, frame):
        # Only real errors from supported operations can enter a Python handler.
        stop = False
        try:
            try:
                self.block(node.body, frame)
            except PythonError as error:
                for handler in node.handlers:
                    types = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
                    names = [expression_name(item) for item in types]
                    if handler.type is not None and any(name not in ERRORS or name in frame.values
                                                       or name in frame.members for name in names):
                        raise StopSample("The sample can't match this custom exception type.") from None
                    if handler.type is None or isinstance(error.original, tuple(ERRORS[name] for name in names)):
                        previous = frame.error
                        frame.error = error
                        if handler.name:
                            frame.values[handler.name] = error.original
                        try:
                            self.block(handler.body, frame)
                        finally:
                            if handler.name and handler.name in frame.values:
                                del frame.values[handler.name]
                            frame.error = previous
                        break
                else:
                    raise
            else:
                self.block(node.orelse, frame)
        except StopSample:
            stop = True
            raise
        finally:
            if not stop:
                self.block(node.finalbody, frame)

    def slot(self, node, frame, values):
        if isinstance(node, ast.Name):
            return (lambda: self.read_name(frame, node.id, values)), (lambda value: values.__setitem__(node.id, value))
        if isinstance(node, ast.Subscript):
            parent = self.expression(node.value, frame, values)
            key = self.expression(subscript_key(node), frame, values)
            return (lambda: parent[key]), (lambda value: self.set_item(parent, key, value))
        if isinstance(node, ast.Attribute) and (self.request or self.replacements):
            parent = self.expression(node.value, frame, values)
            if isinstance(parent, SampleRecord):
                return (lambda: parent[node.attr]), (lambda value: self.set_item(parent, node.attr, value))
            if isinstance(parent, Response) and node.attr == "status_code":
                return (lambda: parent.status), parent.set_status
        raise StopSample("This line changes an object attribute. Try passing a dictionary to a helper.")

    def set_item(self, parent, key, value):
        if isinstance(parent, Fields):
            raise TypeError("Request fields are read-only")
        parent[key] = value
        self.mutation += 1
        self.guarded(parent)

    def write(self, node, value, frame, values):
        if isinstance(node, (ast.List, ast.Tuple)) and value is not MISSING:
            items = list(islice(iter(value), MAX_ITEMS + 1))
            self.guarded(items)
            star = next((index for index, target in enumerate(node.elts) if isinstance(target, ast.Starred)), None)
            if (star is None and len(items) != len(node.elts)) or len(items) < len(node.elts) - 1:
                raise ValueError("Can't unpack these values into the variables on this line")
            if star is not None:
                end = len(items) - (len(node.elts) - star - 1)
                items[star:end] = [items[star:end]]
            for target, item in zip(node.elts, items):
                self.write(target.value if isinstance(target, ast.Starred) else target, item, frame, values)
            return
        if value is MISSING:
            if isinstance(node, ast.Name):
                del values[node.id]
            elif isinstance(node, ast.Subscript):
                parent = self.expression(node.value, frame, values)
                if isinstance(parent, Fields):
                    raise TypeError("Request fields are read-only")
                del parent[self.expression(subscript_key(node), frame, values)]
                self.mutation += 1
            else:
                raise StopSample("This line deletes something other than a value or collection item.")
        else:
            self.slot(node, frame, values)[1](value)

    def binary(self, operation, left, right, in_place=False):
        kind = type(operation)
        if kind in (ast.Pow, ast.LShift) and isinstance(right, int) and right > 4096:
            raise StopSample("This calculation would make a number that is too large.", kind="limit")
        if kind is ast.Mod and isinstance(left, str):
            raise StopSample("Percent-style text formatting isn't supported. The sample can read f-strings.")
        if kind is ast.Mult:
            for sequence, repeat in ((left, right), (right, left)):
                if type(sequence) in (str, tuple, list) and isinstance(repeat, int):
                    if len(sequence) * repeat > (MAX_TEXT if type(sequence) is str else MAX_ITEMS):
                        raise StopSample("This repetition would make a value that is too large.", kind="limit")
        perform = (IN_PLACE.get(kind) if in_place else None) or BINARY.get(kind)
        if perform is None:
            raise StopSample("The sample can't do this calculation.")
        if in_place and isinstance(left, (list, set, dict)):
            self.mutation += 1
        return self.guarded(perform(left, right))

    def expression(self, node, frame, values):
        self.tick()
        read = lambda expr: self.expression(expr, frame, values)
        if node is None:
            return None
        if isinstance(node, ast.Constant):
            if type(node.value) not in (type(None), bool, int, float, str):
                raise StopSample("This literal isn't a supported sample value.")
            return self.guarded(node.value)
        if isinstance(node, ast.Name):
            return self.read_name(frame, node.id, values)
        if isinstance(node, ast.Subscript):
            return read(node.value)[read(subscript_key(node))]
        if isinstance(node, ast.Slice):
            return slice(read(node.lower), read(node.upper), read(node.step))
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            items = []
            for item in node.elts:
                if isinstance(item, ast.Starred):
                    items.extend(islice(iter(read(item.value)), MAX_ITEMS + 1))
                else:
                    items.append(read(item))
                self.guarded(items)
            return tuple(items) if isinstance(node, ast.Tuple) else set(items) if isinstance(node, ast.Set) else items
        if isinstance(node, ast.Dict):
            result = {}
            for key, item in zip(node.keys, node.values):
                if key is None:
                    expanded = read(item)
                    result = {**result, **expanded}
                else:
                    name = read(key)
                    result[name] = read(item)
                self.guarded(result)
            return result
        if isinstance(node, ast.BinOp):
            return self.binary(node.op, read(node.left), read(node.right))
        if isinstance(node, ast.UnaryOp):
            return self.guarded(UNARY[type(node.op)](read(node.operand)))
        if isinstance(node, ast.Compare):
            left = read(node.left)
            for op, compared in zip(node.ops, node.comparators):
                right = read(compared)
                if not COMPARE[type(op)](left, right):
                    return False
                left = right
            return True
        if isinstance(node, ast.BoolOp):
            for operand in node.values[:-1]:
                value = read(operand)
                if bool(value) == isinstance(node.op, ast.Or):
                    return value
            return read(node.values[-1])
        if isinstance(node, ast.IfExp):
            return read(node.body if read(node.test) else node.orelse)
        if isinstance(node, ast.NamedExpr):
            value = read(node.value)
            self.write(node.target, value, frame, values)
            return value
        if isinstance(node, ast.JoinedStr):
            parts = []
            for item in node.values:
                parts.append(read(item))
                if sum(map(len, parts)) > MAX_TEXT:
                    raise StopSample("This formatted text is too large.", kind="limit")
            return "".join(parts)
        if isinstance(node, ast.FormattedValue):
            value = read(node.value)
            conversions = {97: ascii, 114: repr, 115: str}
            if node.conversion in conversions:
                value = conversions[node.conversion](value)
            pattern = read(node.format_spec) if node.format_spec else ""
            if len(pattern) > 60 or any(int(group) > 5000 for group in re.findall(r"\d+", pattern)):
                raise StopSample("This text format is too large.", kind="limit")
            return self.guarded(format(value, pattern))
        if isinstance(node, ast.Call):
            return self.call(node, frame, values)
        if isinstance(node, ast.Await) and isinstance(node.value, ast.Call):
            return self.call(node.value, frame, values, awaited=True)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp)):
            items = self.comprehension(node, frame, values)
            result = dict(items) if isinstance(node, ast.DictComp) else set(items) if isinstance(node, ast.SetComp) else list(items)
            return self.guarded(result)
        if isinstance(node, ast.GeneratorExp):
            return self.comprehension(node, frame, values)
        if isinstance(node, ast.Attribute):
            name = expression_name(node)
            reference = self.reference(name, frame, values)
            if reference and "." in name:
                if isinstance(reference, Reference):
                    return self.import_value(reference, frame)
                return self.constant(frame.source, name, frame.members[name])
            # A call such as lookup(id).price needs its first sample return before
            # we can read the field, even when tracing a function without a request.
            receiver = read(node.value)
            if isinstance(receiver, SampleRecord):
                if node.attr not in receiver:
                    raise StopSample(f"Add the field '{node.attr}' to the sample return for {receiver.call}.",
                                     call=receiver.call, kind="input")
                return receiver[node.attr]
            if isinstance(receiver, Request):
                return receiver.attribute(node.attr)
            if isinstance(receiver, Response):
                if node.attr == "status_code":
                    return receiver.status
                if node.attr == "json":
                    return receiver.get_json()
        raise StopSample(f"The sample can't read {type(node).__name__} on this line.")

    def comprehension(self, node, frame, values):
        if any(generator.is_async for generator in node.generators):
            raise StopSample("The sample can't read an asynchronous iterator.")
        if any(isinstance(item, ast.NamedExpr) for item in ast.walk(node)):
            raise StopSample("The sample can't assign a variable from inside a comprehension.")
        outer = iter(self.expression(node.generators[0].iter, frame, values))
        local = ChainMap({}, values)

        def collect(index):
            generator = node.generators[index]
            items = outer if index == 0 else self.expression(generator.iter, frame, local)
            for value in items:
                self.tick()
                self.write(generator.target, value, frame, local)
                if not all(self.expression(test, frame, local) for test in generator.ifs):
                    continue
                if index + 1 < len(node.generators):
                    yield from collect(index + 1)
                elif isinstance(node, ast.DictComp):
                    yield self.expression(node.key, frame, local), self.expression(node.value, frame, local)
                else:
                    yield self.expression(node.elt, frame, local)

        return collect(0)

    def reference(self, name, frame, values):
        base, _, rest = name.partition(".")
        if base in values or base in frame.local_names:
            member = values.get(base)
        else:
            member = frame.members.get(base)
        if isinstance(member, Reference):
            return Reference(member.name + ("." + rest if rest else ""))
        return name if base not in values and base not in frame.local_names and name in frame.members else None

    def builtin_type(self, node, frame, values):
        if isinstance(node, ast.Tuple):
            return tuple(self.builtin_type(item, frame, values) for item in node.elts)
        if (isinstance(node, ast.Name) and node.id in ("str", "bool", "int", "float", "list", "tuple", "dict", "set")
                and node.id not in values and node.id not in frame.local_names and node.id not in frame.members):
            return BUILTINS[node.id]
        raise StopSample("The sample can't use this custom type.")

    def arguments(self, node, frame, values, *, field_type=None):
        def conversion(item):
            if isinstance(item, ast.Constant) and item.value is None:
                return None
            converter = self.builtin_type(item, frame, values)
            if converter not in (str, bool, int, float):
                raise StopSample("Use a text or number conversion for this request field.")
            return converter

        args = []
        named = {}
        for index, item in enumerate(node.args):
            if isinstance(item, ast.Starred):
                args.extend(islice(iter(self.expression(item.value, frame, values)), MAX_ITEMS + 1))
            elif index == field_type:
                args.append(conversion(item))
            else:
                args.append(self.expression(item, frame, values))
            self.guarded(args)
        for item in node.keywords:
            if field_type is not None and item.arg == "type":
                value = conversion(item.value)
            else:
                value = self.expression(item.value, frame, values)
            if item.arg is None and not isinstance(value, dict):
                raise TypeError("The value after ** must be a dictionary")
            supplied = {item.arg: value} if item.arg is not None else value
            for key, argument in supplied.items():
                if type(key) is not str or key in named:
                    raise TypeError("Keyword arguments must have unique names")
                named[key] = argument
        return args, named

    def call(self, node, frame, values, awaited=False):
        name = expression_name(node.func)
        reference = self.reference(name, frame, values)
        qualified = reference.name if isinstance(reference, Reference) else name or frame.source.call_name(node.func)
        replacements = [qualified, name]
        if isinstance(reference, str):
            qualified = ".".join(filter(None, [frame.source.name, name]))
            replacements.insert(0, qualified)
        replacement = next((key for key in replacements if key and key in self.replacements), None)
        if replacement:
            self.arguments(node, frame, values)
            result = sample_return(self.replacements[replacement], replacement)
            self.record(frame, "line", frame.line, note=f"Used sample return for {replacement}", result=result)
            return result
        receiver = values.get(name.partition(".")[0])
        if isinstance(receiver, ViewInstance) and isinstance(reference, Reference):
            method = frame.source.view_methods.get(reference.name)
            if method is None:
                raise StopSample(f"Give {name} a sample return. It needs the running app.", call=name)
            if isinstance(method, ast.AsyncFunctionDef) != awaited:
                raise StopSample("Use 'await' directly on an async helper call in the sample.")
            args, named = self.arguments(node, frame, values)
            return self.invoke(frame.source, reference.name, method, [receiver, *args], named,
                               frame.place(node.lineno), name)
        if self.request and isinstance(reference, Reference) and not awaited:
            if reference.name in ("flask.jsonify", "flask.json.jsonify", "flask.make_response"):
                args, named = self.arguments(node, frame, values)
                if reference.name == "flask.make_response":
                    return Response.make(*args, **named)
                return Response.jsonify(*args, **named)
            if reference.name.startswith("flask.request."):
                # Resolve the receiver below so aliases and chained calls behave identically.
                reference = None
        if isinstance(reference, Reference):
            target = self.imported(reference, frame.source)
        elif isinstance(reference, str):
            target = frame.source, name, frame.members[name]
        else:
            target = None
        if target:
            owner, function, definition = target
            if isinstance(definition, FUNCTION):
                if isinstance(definition, ast.AsyncFunctionDef) != awaited:
                    raise StopSample("Use 'await' directly on an async helper call in the sample.")
                args, named = self.arguments(node, frame, values)
                caller = frame.place(node.lineno)
                previous_line = frame.line
                result = self.invoke(owner, function, definition, args, named, caller, qualified)
                frame.line = previous_line
                return result
        elif isinstance(reference, Reference) and reference.name in MODULE_CALLS and not awaited:
            args, named = self.arguments(node, frame, values)
            if any(callable(value) for value in named.values()) or any(key in named for key in ("cls", "default", "object_hook", "object_pairs_hook", "parse_int", "parse_float", "parse_constant")):
                raise StopSample("The sample can't call a custom JSON encoder or decoder.")
            if reference.name == "json.dumps" and (type(named.get("indent", 0)) not in (int, type(None)) or (named.get("indent") or 0) > 16):
                raise StopSample("Use a number up to 16 for JSON indentation.")
            return self.guarded(MODULE_CALLS[reference.name](*args, **named))
        elif (isinstance(node.func, ast.Name) and name in BUILTINS and name not in values
              and name not in frame.local_names and reference is None and not awaited):
            args, named = self.arguments(node, frame, values)
            return self.guarded(BUILTINS[name](*args, **named))
        elif (name == "isinstance" and len(node.args) == 2 and not node.keywords and name not in values
              and name not in frame.local_names and reference is None and not awaited):
            value = self.expression(node.args[0], frame, values)
            return isinstance(value, self.builtin_type(node.args[1], frame, values))
        elif isinstance(node.func, ast.Attribute) and reference is None and not awaited:
            method = node.func.attr
            if any(method in choices for choices in METHODS.values()) or (
                    self.request and method in ("get_json", "get_data", "getlist", "to_dict")):
                receiver = self.expression(node.func.value, frame, values)
                if isinstance(receiver, Request) and method in ("get_json", "get_data"):
                    args, named = self.arguments(node, frame, values)
                    return getattr(receiver, method)(*args, **named)
                if isinstance(receiver, Fields) and method in ("get", "getlist", "to_dict", "keys", "values", "items", "copy"):
                    args, named = self.arguments(node, frame, values, field_type={"get": 2, "getlist": 1}.get(method))
                    return self.guarded(getattr(receiver, method)(*args, **named))
                if isinstance(receiver, Response) and method == "get_json" and not node.args and not node.keywords:
                    return receiver.get_json()
                if method in METHODS.get(dict if isinstance(receiver, SampleRecord) else type(receiver), ()):
                    args, named = self.arguments(node, frame, values)
                    if type(receiver) is str:
                        if method == "replace" and len(args) >= 2 and type(args[1]) is str:
                            if (len(receiver) + 1) * len(args[1]) > MAX_TEXT * 4:
                                raise StopSample("This text replacement could make a result that is too large.", kind="limit")
                        if method == "join" and args:
                            args[0] = list(islice(iter(args[0]), MAX_ITEMS + 1))
                            if sum(len(item) + len(receiver) for item in args[0] if type(item) is str) > MAX_TEXT:
                                raise StopSample("The joined string would be too large.", kind="limit")
                    if method in MUTATORS:
                        self.mutation += 1
                    result = self.guarded(getattr(receiver, method)(*args, **named))
                    self.guarded(receiver)
                    return result
        raise StopSample(f"The sample stopped before calling {qualified}.", call=qualified)
