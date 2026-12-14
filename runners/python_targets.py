"""Find traceable Python definitions without importing the workspace."""

import ast
import sys


HTTP_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "TRACE")


def subscript_key(node):
    # Python 3.8 wraps a simple key in ast.Index, but leaves slices like [1:] alone.
    key = node.slice
    if sys.version_info < (3, 9) and isinstance(key, ast.Index):
        return key.value
    return key


def name_of(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return ""


def literal(node):
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError, SyntaxError):
        return None


def argument(call, position, *names):
    if len(call.args) > position:
        return call.args[position]
    return next((item.value for item in call.keywords if item.arg in names), None)


def http_methods(call, default="GET"):
    methods = literal(argument(call, len(call.args), "methods"))
    if isinstance(methods, (list, tuple, set)):
        known = sorted({value.upper() for value in methods if isinstance(value, str)}.intersection(HTTP_METHODS),
                       key=HTTP_METHODS.index)
        if known:
            return known
    return [default]


def discover(source):
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []
    return discover_tree(tree, source)


def discover_tree(tree, source=None):
    registrations = {}
    django_calls = {"path", "re_path"}
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("django.urls"):
            django_calls.update(alias.asname or alias.name for alias in node.names if alias.name in django_calls)
    registration_names = django_calls | {"Route", "add_route", "add_api_route"}
    # Non-ASCII identifiers may normalize to a registration name during parsing.
    scan_calls = source is None or not source.isascii() or any(name in source for name in registration_names)
    for node in ast.walk(tree) if scan_calls else ():
        if not isinstance(node, ast.Call):
            continue
        kind = name_of(node.func)
        if kind not in registration_names:
            continue
        location = literal(argument(node, 0, "route", "path"))
        endpoint = argument(node, 1, "view", "endpoint")
        if isinstance(location, str) and name_of(endpoint):
            framework = "django" if kind in django_calls else "asgi"
            registrations.setdefault(name_of(endpoint), []).append((framework, location, http_methods(node)))

    def route(node, name, framework, location, methods, line):
        return {"kind": "request", "name": name, "line": line, "definitionLine": node.lineno,
                "framework": framework, "path": location, "methods": methods}

    def function_targets(node, name, owner=None):
        if node.name.startswith("test_"):
            if owner is None or owner.name.startswith("Test") or any(name_of(base) == "TestCase" for base in owner.bases):
                yield {"kind": "test", "name": name, "line": node.lineno, "definitionLine": node.lineno}
            return
        decorated = False
        for decorator in node.decorator_list:
            if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute):
                continue
            action = decorator.func.attr.upper()
            if action not in (*HTTP_METHODS, "ROUTE", "API_ROUTE"):
                continue
            location = literal(argument(decorator, 0, "path", "rule"))
            if not isinstance(location, str):
                location = ""
            elif location and not location.startswith("/"):
                continue
            framework = "asgi" if action == "API_ROUTE" else "auto"
            methods = [action] if action in HTTP_METHODS else http_methods(decorator)
            yield route(node, name, framework, location, methods, decorator.lineno)
            decorated = True
        endpoints = registrations.get(node.name, []) if owner is None else []
        for framework, location, methods in endpoints:
            yield route(node, name, framework, "/" + location.lstrip("/"), methods, node.lineno)
        params = [*node.args.posonlyargs, *node.args.args]
        if not decorated and not endpoints and len(params) > (owner is not None) and params[int(owner is not None)].arg == "request":
            if owner is None or node.name.upper() in HTTP_METHODS:
                methods = [node.name.upper()] if owner is not None else ["GET"]
                target = route(node, name, "auto", "", methods, node.lineno)
                target["parameterHints"] = [parameter.arg for parameter in params[int(owner is not None) + 1:]]
                yield target

    targets = []
    for statement in tree.body:
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
            targets.extend(function_targets(statement, statement.name))
        elif isinstance(statement, ast.ClassDef):
            for method in statement.body:
                if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    targets.extend(function_targets(method, statement.name + "." + method.name, statement))
    return sorted(targets, key=lambda item: item["line"])


if __name__ == "__main__":
    import json
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from sample_source import first_line, functions

    source = sys.stdin.read()
    try:
        tree = ast.parse(source)
        definitions = [{"line": first_line(node), "definitionLine": node.lineno}
                       for _, node in functions(tree.body)]
    except SyntaxError:
        targets = []
        definitions = []
    else:
        targets = discover_tree(tree, source)
    print(json.dumps({"targets": targets, "functions": definitions}))
