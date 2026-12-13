"""Resolve literal Flask routes without loading Flask, app factories or views."""

import ast
from collections import defaultdict
from dataclasses import dataclass, replace
from pathlib import Path

from python_targets import HTTP_METHODS, argument, http_methods, literal
from sample_source import FUNCTION, Reference, StopSample, expression_name, imports, is_view


@dataclass(frozen=True)
class Handler:
    file: Path
    owner: str
    name: str
    line: int
    rule: str
    methods: tuple
    known: bool
    view: bool = False


def definitions(handler, source, name, node):
    if handler.view and is_view(node):
        for method in node.body:
            if not isinstance(method, FUNCTION):
                continue
            verb = method.name.upper()
            if verb in (handler.methods or HTTP_METHODS):
                yield replace(handler, file=source.file, name=name + "." + method.name,
                              line=method.lineno, methods=(verb,))
    elif not handler.view and isinstance(node, FUNCTION):
        yield replace(handler, file=source.file, name=name, line=node.lineno)


def join_rule(prefix, rule):
    if not prefix:
        return rule
    return prefix.rstrip("/") + "/" + rule.lstrip("/") if rule else prefix


def route_info(source):
    if source.routes is not None:
        return source.routes
    owners = {}
    mounts = []
    endpoints = []
    flask = any(isinstance(value, Reference) and value.name.split(".")[0] == "flask"
                for value in source.members.values())

    def visit(body, aliases, views):
        def qualify(node):
            name = expression_name(node)
            root, _, suffix = name.partition(".")
            if not root:
                return ""
            ref = aliases.get(root)
            if isinstance(ref, Reference):
                return ".".join(filter(None, [ref.name, suffix]))
            return ".".join(filter(None, [source.name, name]))

        def string(node):
            if isinstance(node, ast.Name):
                node = source.members.get(node.id)
            return literal(node) if isinstance(node, ast.AST) else None

        def add(call, endpoint, line, action, *, view=False, location=None):
            rule = string(location if location is not None else argument(call, 0, "rule"))
            if not isinstance(rule, str) or not endpoint or (rule and not rule.startswith("/")):
                return
            methods = [action] if action in HTTP_METHODS else http_methods(call)
            if view and not any(item.arg == "methods" for item in call.keywords):
                methods = []
            owner = qualify(call.func.value)
            # Verb decorators also occur in other frameworks. Require Flask evidence.
            known = flask or action in ("ROUTE", "ADD_URL_RULE", "ADD_RESOURCE") or "<" in rule
            handler = Handler(source.file, owner, endpoint, line, rule, tuple(methods), known, view)
            name = endpoint.rsplit(".", 1)[-1]
            if not line and endpoint == ".".join(filter(None, [source.name, name])):
                endpoints.extend(definitions(handler, source, name, source.members.get(name)))
            else:
                endpoints.append(handler)

        for node in body:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                aliases.update(imports(node, source.package))
            elif isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call):
                call = node.value
                kind = qualify(call.func)
                if kind in ("flask.Blueprint", "flask.Flask", "flask.blueprints.Blueprint", "flask_restful.Api"):
                    prefix = string(argument(call, len(call.args), "url_prefix", "prefix"))
                    for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                        if isinstance(target, ast.Name):
                            owners[qualify(target)] = prefix if isinstance(prefix, str) else ""
                            if kind == "flask_restful.Api" and call.args:
                                mounts.append((qualify(call.args[0]), qualify(target), None))
                elif isinstance(call.func, ast.Attribute) and call.func.attr == "as_view":
                    for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                        if isinstance(target, ast.Name):
                            views[qualify(target)] = qualify(call.func.value)
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                call = node.value
                if not isinstance(call.func, ast.Attribute):
                    continue
                if call.func.attr == "register_blueprint":
                    child = qualify(argument(call, 0, "blueprint"))
                    prefix = string(argument(call, len(call.args), "url_prefix"))
                    if child:
                        mounts.append((qualify(call.func.value), child, prefix if isinstance(prefix, str) else None))
                elif call.func.attr == "add_url_rule":
                    target = argument(call, 2, "view_func")
                    if isinstance(target, ast.Call) and isinstance(target.func, ast.Attribute) and target.func.attr == "as_view":
                        add(call, qualify(target.func.value), 0, "ADD_URL_RULE", view=True)
                    else:
                        endpoint = qualify(target)
                        add(call, views.get(endpoint, endpoint), 0, "ADD_URL_RULE", view=endpoint in views)
                elif call.func.attr == "add_resource" and call.args:
                    for location in call.args[1:]:
                        add(call, qualify(call.args[0]), 0, "ADD_RESOURCE", view=True, location=location)
            elif is_view(node):
                for decorator in node.decorator_list:
                    if isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Attribute) and decorator.func.attr == "route":
                        add(decorator, ".".join(filter(None, [source.name, node.name])), 0, "ROUTE", view=True)
            elif isinstance(node, FUNCTION):
                for decorator in node.decorator_list:
                    if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute):
                        continue
                    action = decorator.func.attr.upper()
                    if action == "ROUTE" or action in HTTP_METHODS:
                        add(decorator, node.name, node.lineno, action)
                # Declarations inside app factories are common. Never call the factory.
                if body is source.tree.body:
                    visit(node.body, aliases.copy(), views.copy())

    visit(source.tree.body, {}, {})
    source.routes = owners, mounts, endpoints
    return source.routes


def resolve_routes(modules, workspace=None):
    owners = {}
    mounts = defaultdict(list)
    endpoints = []
    for source in modules:
        local, registrations, handlers = route_info(source)
        owners.update(local)
        for parent, child, prefix in registrations:
            mounts[child].append((parent, prefix))
        endpoints.extend(handlers)

    def prefixes(owner, visited=()):
        if owner in visited or len(visited) >= 12:
            return
        if not mounts.get(owner):
            yield owners.get(owner, "")
            return
        for parent, override in mounts[owner]:
            prefix = owners.get(owner, "") if override is None else override
            for outer in prefixes(parent, (*visited, owner)):
                yield join_rule(outer, prefix)

    def resolved():
        for item in endpoints:
            if not item.known and item.owner not in owners and item.owner not in mounts:
                continue
            if item.line:
                yield item
            elif workspace is not None:
                try:
                    found = workspace.member(item.name, item.file)
                except (OSError, UnicodeError, SyntaxError, StopSample):
                    continue
                if found:
                    yield from definitions(item, *found)

    results = {}
    for item in resolved():
        for prefix in prefixes(item.owner):
            path = join_rule(prefix, item.rule)
            if not path.startswith("/"):
                continue
            key = (str(item.file), item.line, path)
            if key in results:
                results[key]["methods"] = list(dict.fromkeys([*results[key]["methods"], *item.methods]))
            else:
                results[key] = {"name": item.name, "file": str(item.file), "line": item.line,
                                "path": path, "methods": list(item.methods)}
    return list(results.values())


def find_routes(workspace, files):
    skipped = 0

    def modules():
        nonlocal skipped
        for filename in files:
            try:
                file = Path(filename)
                if not workspace.allowed(file):
                    file = file.resolve()
                name = workspace.module_name(file)
                source = workspace.cache.read(file, name, workspace.overlays.get(file), routes_only=True)
                if source:
                    yield source
            except (SyntaxError, LookupError, OSError, UnicodeError, StopSample, RecursionError):
                skipped += 1
    # Keep only the routing facts. Large projects must not pin every parsed tree.
    return {"routes": resolve_routes(modules(), workspace), "skipped": skipped}
