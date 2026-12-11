"""Find Python definitions by reading source, without importing the project."""

import ast
import hashlib
import tokenize
from dataclasses import dataclass
from pathlib import Path


FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
IGNORED = {".git", ".venv", "venv", "env", "site-packages", "dist-packages", "node_modules", "__pycache__"}
MAX_SOURCE = 4_000_000


class StopSample(Exception):
    def __init__(self, message, *, call=None, kind="unsupported"):
        super().__init__(message)
        self.kind = kind
        self.call = call
        self.replacement = None
        self.place = None


@dataclass(frozen=True)
class Reference:
    name: str


def expression_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = expression_name(node.value)
        return parent + "." + node.attr if parent else ""
    return ""


def functions(body):
    for node in body:
        if isinstance(node, FUNCTION):
            yield node.name, node
        elif isinstance(node, ast.ClassDef):
            for method in node.body:
                if isinstance(method, FUNCTION) and any(expression_name(decorator) == "staticmethod"
                                                        for decorator in method.decorator_list):
                    yield node.name + "." + method.name, method


def first_line(node):
    return min([node.lineno, *(decorator.lineno for decorator in node.decorator_list)])


def imports(node, package):
    if isinstance(node, ast.Import):
        return {alias.asname or alias.name.split(".")[0]:
                Reference(alias.name if alias.asname else alias.name.split(".")[0]) for alias in node.names}
    if node.level > len(package.split(".")) or (node.level and not package):
        return {}
    parts = package.split(".") if node.level else []
    prefix = ".".join([*parts[:len(parts) - node.level + 1], *([node.module] if node.module else [])])
    return {alias.asname or alias.name: Reference(".".join(filter(None, [prefix, alias.name])))
            for alias in node.names if alias.name != "*"}


class Source:
    def __init__(self, file, name, text):
        self.file = file
        self.name = name
        self.package = name if file.name == "__init__.py" else name.rpartition(".")[0]
        self.digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        tree = ast.parse(text, filename=str(file))
        self.functions = tuple(functions(tree.body))
        self.members = {}
        for node in tree.body:
            if isinstance(node, FUNCTION):
                self.members[node.name] = node
            elif isinstance(node, ast.ClassDef):
                self.members[node.name] = node
                for member, method in functions([node]):
                    self.members[member] = method
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                self.members.update(imports(node, self.package))
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        self.members[target.id] = node.value
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                self.members[node.target.id] = node.value

    def at(self, line):
        target = next(((name, node) for name, node in self.functions
                       if first_line(node) <= line <= node.end_lineno), None)
        if target is None:
            raise StopSample("Put the cursor in a Python function or static method, then try again.", kind="input")
        return target


class Workspace:
    def __init__(self, roots, overlays):
        self.roots = tuple(dict.fromkeys(Path(root).resolve() for root in roots))
        self.overlays = {Path(file).resolve(): text for file, text in overlays.items()}
        self.sources = {}
        self.lookups = {}
        self.total_source = 0

    def allowed(self, file):
        return (file.suffix == ".py" and not any(part in IGNORED for part in file.parts)
                and any(root in file.parents for root in self.roots))

    def entry(self, file):
        file = Path(file).resolve()
        if not self.allowed(file):
            raise StopSample("Open a Python file inside the project.", kind="input")
        relative = next(file.relative_to(root) for root in self.roots if root in file.parents)
        parts = list(relative.with_suffix("").parts)
        if parts[0] == "src" and len(parts) > 1:
            parts.pop(0)
        if parts[-1] == "__init__":
            parts.pop()
        return self.read(file, ".".join(parts))

    def read(self, file, name):
        if file in self.sources:
            return self.sources[file]
        if len(self.sources) >= 128:
            raise StopSample("This run needs more Python files than the reader can load.")
        text = self.overlays.get(file)
        if text is None:
            if not file.is_file() or file.stat().st_size > MAX_SOURCE:
                raise StopSample("Couldn't read this Python file, or it's too large.", kind="input")
            with tokenize.open(file) as stream:
                text = stream.read(MAX_SOURCE + 1)
        if len(text) > MAX_SOURCE:
            raise StopSample("This Python file is too large to try with JSON.", kind="input")
        self.total_source += len(text)
        if self.total_source > 8_000_000:
            raise StopSample("The Python files used by this sample exceed the combined size limit.")
        source = Source(file, name, text.replace("\r\n", "\n").replace("\r", "\n"))
        self.sources[file] = source
        return source

    def module(self, name, origin):
        key = origin.file, name
        if key in self.lookups:
            return self.lookups[key]
        parts = name.split(".")
        result = None
        if all(part.isidentifier() for part in parts):
            parents = [parent for parent in origin.file.parents
                       if any(root == parent or root in parent.parents for root in self.roots)]
            directories = dict.fromkeys([*parents, *(root / "src" for root in self.roots), *self.roots])
            for directory in directories:
                base = directory.joinpath(*parts)
                for candidate in (base / "__init__.py", base.with_suffix(".py")):
                    file = candidate.resolve()
                    if self.allowed(file) and (file in self.overlays or file.is_file()):
                        result = self.read(file, name)
                        break
                if result is not None:
                    break
        self.lookups[key] = result
        return result

    def member(self, name, origin):
        parts = name.split(".")
        for end in range(len(parts) - 1, 0, -1):
            module = self.module(".".join(parts[:end]), origin)
            if module is not None:
                member = ".".join(parts[end:])
                return module, member, module.members.get(member)
        return None
