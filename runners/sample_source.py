"""Find Python definitions by reading source, without importing the project."""

import ast
import hashlib
import os
import re
import stat
import tokenize
from bisect import bisect_right
from collections import ChainMap, OrderedDict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from python_targets import HTTP_METHODS


FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
IGNORED = {".git", ".venv", "venv", "env", "site-packages", "dist-packages", "node_modules", "__pycache__"}
MAX_SOURCE = 4_000_000
ROUTING = re.compile(r"\b(?:Flask|Blueprint|register_blueprint|add_url_rule|add_resource)\b|@\s*[\w.]+\s*\.\s*(?:route|get|post|put|patch|delete)\b")


def relative_to_root(path, roots):
    for root in roots:
        try:
            return path.relative_to(root)
        except ValueError:
            continue
    return None


@lru_cache(maxsize=4096)
def source_path(roots, file):
    if file.suffix != ".py" or any(part in IGNORED or part == ".." for part in file.parts):
        return None
    return relative_to_root(file, roots)


@lru_cache(maxsize=1024)
def module_candidates(roots, directories, name):
    # Only cache path construction. Each run still checks for created, edited and deleted files.
    parts = name.split(".")
    candidates = []
    if all(part.isidentifier() for part in parts):
        for directory in directories:
            base = directory.joinpath(*parts)
            package, file = base / "__init__.py", base.with_suffix(".py")
            if source_path(roots, file) is not None:
                package = package if source_path(roots, package) is not None else None
                candidates.append((file.parent, base.name.lower(), package, file))
    return tuple(candidates)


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


def is_view(node):
    return isinstance(node, ast.ClassDef) and any(
        expression_name(base).split(".")[-1] in ("MethodView", "Resource") for base in node.bases
    )


def functions(body):
    for node in body:
        if isinstance(node, FUNCTION):
            yield node.name, node
            # Flask factories can declare handlers inside create_app().
            for nested in node.body:
                if isinstance(nested, FUNCTION) and any(
                    isinstance(item, ast.Call) and isinstance(item.func, ast.Attribute)
                    and item.func.attr in ("route", "get", "put", "post", "patch", "delete")
                    for item in nested.decorator_list
                ):
                    yield nested.name, nested
        elif isinstance(node, ast.ClassDef):
            view = is_view(node)
            for method in node.body:
                if isinstance(method, FUNCTION) and (
                    (view and method.name.upper() in HTTP_METHODS) or
                    any(expression_name(decorator) == "staticmethod" for decorator in method.decorator_list)
                ):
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
    def __init__(self, file, name, text, digest, stamp):
        self.file = file
        self.name = name
        self.package = name if file.name == "__init__.py" else name.rpartition(".")[0]
        self.digest = digest
        self.stamp = stamp
        self.size = len(text)
        self.tree = ast.parse(text, filename=str(file))
        # Python 3.8 has no ast.unparse. Index its normalized source once instead of
        # scanning the whole file for each chained call. AST columns count UTF-8 bytes.
        self.source_lines = None if hasattr(ast, "unparse") else text.encode("utf-8").split(b"\n")
        self.call_names = {}
        self.functions = tuple(functions(self.tree.body))
        self.starts = tuple(first_line(node) for _, node in self.functions)
        self.definitions = {}
        for label, function in self.functions:
            self.definitions.setdefault(label, []).append(function)
        self.local_names = {}
        self.scopes = {}
        self.view_methods = {}
        self.lenses = None
        self.routes = None
        self.description = None
        self.members = {}
        for node in self.tree.body:
            if isinstance(node, FUNCTION):
                self.members[node.name] = node
                nested = {item.name: item for item in node.body if isinstance(item, FUNCTION)}
                if nested:
                    # Read the names available to views declared inside an app factory.
                    # The factory itself is never invoked.
                    scope = ChainMap(nested.copy(), self.members)
                    for item in node.body:
                        if isinstance(item, (ast.Import, ast.ImportFrom)):
                            scope.update(imports(item, self.package))
                        elif isinstance(item, ast.Assign):
                            for target in item.targets:
                                if isinstance(target, ast.Name):
                                    scope[target.id] = item.value
                    for child in nested.values():
                        self.scopes[child] = scope
            elif isinstance(node, ast.ClassDef):
                self.members[node.name] = node
                if is_view(node):
                    for method in node.body:
                        if isinstance(method, FUNCTION) and not any(
                                expression_name(decorator) == "staticmethod" for decorator in method.decorator_list):
                            self.view_methods[node.name + "." + method.name] = method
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
        # A factory can contain a view, so prefer the innermost definition.
        for index in range(bisect_right(self.starts, line) - 1, -1, -1):
            name, node = self.functions[index]
            if line <= node.end_lineno:
                return name, node
        raise StopSample("Put the cursor in a Python function or static method, then try again.", kind="input")

    def scope(self, node):
        return self.scopes.get(node, self.members)

    def call_name(self, node):
        if node not in self.call_names:
            if self.source_lines is None:
                name = ast.unparse(node)
            else:
                lines = self.source_lines[node.lineno - 1:node.end_lineno]
                lines[-1] = lines[-1][:node.end_col_offset]
                lines[0] = lines[0][node.col_offset:]
                name = b"\n".join(lines).decode("utf-8")
            self.call_names[node] = name[:160]
        return self.call_names[node]


class SourceCache:
    """Bounded worker cache. Values, defaults and simulated state belong to a single run."""

    def __init__(self):
        self.entries = OrderedDict()
        self.non_routes = OrderedDict()
        self.size = 0
        self.roots = {}

    def root(self, path):
        if path not in self.roots:
            self.roots[path] = Path(path).resolve()
        return self.roots[path]

    def read(self, file, name, overlay, *, routes_only=False, info=None):
        key = file, name
        cached = self.entries.get(key)
        stamp = None
        if overlay is None:
            if info is None:
                info = file.stat()
            if info.st_size > MAX_SOURCE or not stat.S_ISREG(info.st_mode):
                raise StopSample("Couldn't read this Python file, or it's too large.", kind="input")
            # Windows directory listings include timestamps and size, but not the file ID.
            stamp = (info.st_mtime_ns, info.st_ctime_ns, info.st_size, info.st_ino if os.name != "nt" else None)
            if routes_only and self.non_routes.get(file) == stamp:
                self.non_routes.move_to_end(file)
                return None
            if cached and stamp == cached.stamp:
                self.entries.move_to_end(key)
                return cached
            if file.resolve() != file:
                raise StopSample("Open the original Python file instead of a link.", kind="input")
            with tokenize.open(file) as stream:
                text = stream.read(MAX_SOURCE + 1)
        else:
            text = overlay
        if len(text) > MAX_SOURCE:
            raise StopSample("This Python file is too large to try with JSON.", kind="input")
        if routes_only and not ROUTING.search(text):
            if stamp is not None:
                self.non_routes[file] = stamp
                if len(self.non_routes) > 16_384:
                    self.non_routes.popitem(last=False)
            return None
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if cached and digest == cached.digest:
            if stamp is not None:
                cached.stamp = stamp
            self.entries.move_to_end(key)
            return cached
        source = Source(file, name, text, digest, stamp)
        if cached:
            self.size -= self.entries.pop(key).size
        self.entries[key] = source
        self.size += source.size
        while len(self.entries) > 128 or self.size > 8_000_000:
            self.size -= self.entries.popitem(last=False)[1].size
        return source


class Workspace:
    def __init__(self, roots, overlays, cache=None, *, discovering=False):
        self.cache = cache or SourceCache()
        self.roots = tuple(dict.fromkeys(self.cache.root(root) for root in roots))
        self.overlays = {Path(file).resolve(): text for file, text in overlays.items()}
        self.sources = {}
        self.discovering = discovering
        self.lookups = {}
        self.search_paths = {}
        self.listings = {}
        self.total_source = 0

    def allowed(self, file):
        return source_path(self.roots, file) is not None

    def module_name(self, file):
        relative = source_path(self.roots, file)
        if relative is None:
            raise StopSample("Open a Python file inside the project.", kind="input")
        parts = list(relative.with_suffix("").parts)
        if parts[0] == "src" and len(parts) > 1:
            parts.pop(0)
        if parts[-1] == "__init__":
            parts.pop()
        return ".".join(parts)

    def entry(self, file):
        file = Path(file)
        if not self.allowed(file):
            file = file.resolve()
        return self.read(file, self.module_name(file))

    def read(self, file, name, info=None):
        if self.discovering:
            return self.cache.read(file, name, self.overlays.get(file), info=info)
        if file in self.sources:
            return self.sources[file]
        if len(self.sources) >= 128:
            raise StopSample("This run needs more Python files than the reader can load.")
        source = self.cache.read(file, name, self.overlays.get(file), info=info)
        self.total_source += source.size
        if self.total_source > 8_000_000:
            raise StopSample("The Python files used by this sample exceed the combined size limit.")
        self.sources[file] = source
        return source

    def directories(self, directory):
        if directory not in self.search_paths:
            search = []
            parent = directory
            while relative_to_root(parent, self.roots) is not None:
                search.append(parent)
                if parent == parent.parent:
                    break
                parent = parent.parent
            search.extend(root / "src" for root in self.roots)
            search.extend(self.roots)
            self.search_paths[directory] = tuple(dict.fromkeys(search))
        return self.search_paths[directory]

    def listing(self, directory):
        # On Windows a single directory read includes the metadata for sibling modules.
        # A listing lives for one request and is never shared across edits.
        if os.name != "nt":
            return None
        if directory not in self.listings:
            items = {}
            try:
                with os.scandir(directory) as entries:
                    for entry in entries:
                        if len(items) >= 512:
                            items = None
                            break
                        items[entry.name.lower()] = entry
            except (FileNotFoundError, NotADirectoryError):
                pass
            except OSError:
                items = None
            self.listings[directory] = items
        return self.listings[directory]

    def module(self, name, origin):
        key = origin.parent, name
        if key in self.lookups:
            return self.lookups[key]
        result = None
        for directory, key_name, package, file in module_candidates(self.roots, self.directories(origin.parent), name):
            listing = self.listing(directory)
            for candidate, match in ((package, key_name), (file, key_name + ".py")):
                if candidate is None:
                    continue
                if candidate in self.overlays:
                    info = None
                else:
                    if listing is not None and match not in listing:
                        continue
                    try:
                        info = listing[match].stat() if listing is not None and candidate == file else candidate.stat()
                    except (FileNotFoundError, NotADirectoryError):
                        continue
                result = self.read(candidate, name, info)
                break
            if result is not None:
                break
        if not self.discovering:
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
