"""Trace a local framework request or one pytest node without starting a server."""

import ast
import contextlib
import importlib
import inspect
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import tokenize
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

from py_trace import SECRET_NAME, TraceError, run_traced, truncate
from python_targets import argument, discover, literal, name_of


APP_CONSTRUCTORS = {"FastAPI", "Starlette", "Flask"}
APP_FACTORIES = {"create_app", "make_app"}
ENTRY_FILES = ("main.py", "app.py", "application.py", "asgi.py", "wsgi.py", "__init__.py")
IGNORED_DIRS = {"venv", "node_modules", "__pycache__", "dist", "site-packages"}
PARAMETER = re.compile(r"\{(?P<asgi>\w+)(?::(?P<asgi_type>\w+))?\}|<(?:(?P<converter>\w+):)?(?P<name>\w+)>")


def read_ast(file):
    try:
        if file.stat().st_size <= 4_000_000:
            with tokenize.open(file) as source:
                return ast.parse(source.read(), filename=str(file))
    except (OSError, SyntaxError, UnicodeError):
        pass
    return None


def package_module(file, root):
    source = root / "src"
    base = source if source in file.parents and not (source / "__init__.py").is_file() else root
    if (base / "__init__.py").is_file():
        base = base.parent
    if base not in file.parents:
        base = file.parent
    if str(base) not in sys.path:
        sys.path.insert(0, str(base))
    relative = file.relative_to(base)
    parts = list(relative.with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def app_symbols(tree):
    constructors = set(APP_CONSTRUCTORS)
    for node in tree.body:
        if isinstance(node, ast.ImportFrom):
            constructors.update(alias.asname or alias.name for alias in node.names if alias.name in APP_CONSTRUCTORS)
    for node in tree.body:
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, ast.AnnAssign):
            targets, value = [node.target], node.value
        elif isinstance(node, ast.FunctionDef) and node.name in APP_FACTORIES:
            if any(isinstance(call, ast.Call) and name_of(call.func) in constructors for call in ast.walk(node)):
                yield node.name, True
            continue
        else:
            continue
        if isinstance(value, ast.Call) and name_of(value.func) in constructors | APP_FACTORIES:
            for target in targets:
                if isinstance(target, ast.Name):
                    yield target.id, False


def candidate_files(file, root):
    seen = {file}
    yield file
    for folder in file.parents:
        if folder != root and root not in folder.parents:
            break
        for name in ENTRY_FILES:
            candidate = folder / name
            if candidate not in seen and candidate.is_file():
                seen.add(candidate)
                yield candidate
    for folder, directories, files in os.walk(root):
        directories[:] = sorted(name for name in directories if not name.startswith(".") and name not in IGNORED_DIRS)
        for name in sorted(files):
            candidate = Path(folder) / name
            if name.endswith(".py") and candidate not in seen:
                seen.add(candidate)
                if len(seen) > 500:
                    return
                yield candidate


def same_endpoint(callback, file, target):
    if callback is None:
        return False
    owner, _, handler = target["name"].rpartition(".")
    view_class = getattr(callback, "view_class", None)
    if view_class is not None and owner:
        callback = getattr(view_class, handler, None)
    try:
        original = inspect.unwrap(callback)
        return (Path(inspect.getfile(original)).resolve() == file and
                original.__qualname__ == target["name"])
    except (AttributeError, OSError, TypeError, ValueError):
        return False


def asgi_routes(routes, prefix=""):
    # Newer FastAPI versions retain router inclusions until route contexts are expanded.
    expand = getattr(sys.modules.get("fastapi.routing"), "iter_route_contexts", None)
    for route in expand(routes) if expand else routes:
        route_path = prefix + (getattr(route, "path", None) or "")
        children = getattr(route, "routes", None)
        if children:
            yield from asgi_routes(children, route_path.rstrip("/"))
        elif getattr(route, "methods", None):
            yield route_path, route.endpoint, route.methods


def web_app(app):
    if callable(getattr(app, "test_client", None)) and getattr(app, "url_map", None) is not None:
        routes = ((rule.rule, app.view_functions.get(rule.endpoint), rule.methods)
                  for rule in app.url_map.iter_rules() if not rule.build_only)
        return "flask", routes
    if callable(app) and getattr(app, "routes", None) is not None:
        return "asgi", asgi_routes(app.routes)
    return None, ()


def matching_route(app, file, target, request):
    kind, routes = web_app(app)
    method = request["method"]
    matching = [(route, methods) for route, endpoint, methods in routes
                if same_endpoint(endpoint, file, target)]
    if not matching:
        return None
    hinted = target.get("path", "")
    route, _ = max(matching, key=lambda item: (bool(hinted and item[0] == hinted),
                                                bool(hinted and item[0].endswith(hinted)), method in item[1]))
    return kind, app, route


def discover_app(file, root, target, request, override):
    if override:
        module, sep, symbol = override.partition(":")
        symbol = symbol if sep else "app"
        if not module or not symbol:
            raise TraceError("Use module:app or module:create_app() for inlinetrace.pythonApp.")
        factory = symbol.endswith("()")
        app = getattr(importlib.import_module(module), symbol[:-2] if factory else symbol, None)
        if app is None:
            raise TraceError("The configured Python app entrypoint was not found.")
        if factory:
            app = app()
        match = matching_route(app, file, target, request)
        if match:
            return match
        kind, _ = web_app(app)
        if kind and request.get("path"):
            return kind, app, None
        raise TraceError("The configured app does not register the selected view. Check the entrypoint or enter a request path.")

    first_import_error = None
    for candidate in candidate_files(file, root):
        tree = read_ast(candidate)
        symbols = list(app_symbols(tree)) if tree else []
        if not symbols:
            continue
        try:
            module = importlib.import_module(package_module(candidate, root))
            for name, factory in symbols:
                app = getattr(module, name)
                if factory:
                    try:
                        inspect.signature(app).bind()
                    except (TypeError, ValueError):
                        continue
                    app = app()
                match = matching_route(app, file, target, request)
                if match:
                    return match
        except Exception as error:
            if first_import_error is None:
                first_import_error = error
    if first_import_error is not None:
        raise TraceError("Could not load a matching Python app ({}). Set inlinetrace.pythonApp or check the selected interpreter.".format(first_import_error)) from first_import_error
    raise TraceError("No app registered this view. Set inlinetrace.pythonApp or inlinetrace.djangoSettingsModule for this project.")


def django_settings(file, root, override):
    if override or os.environ.get("DJANGO_SETTINGS_MODULE"):
        return override or os.environ["DJANGO_SETTINGS_MODULE"]
    folders = [folder for folder in file.parents if folder == root or root in folder.parents]
    for folder in folders:
        tree = read_ast(folder / "manage.py")
        if tree is None:
            continue
        for call in ast.walk(tree):
            if isinstance(call, ast.Call) and name_of(call.func) == "setdefault":
                if literal(argument(call, 0)) == "DJANGO_SETTINGS_MODULE":
                    value = literal(argument(call, 1))
                    if isinstance(value, str) and value:
                        if str(folder) not in sys.path:
                            sys.path.insert(0, str(folder))
                        return value
    return None


def django_urls(patterns, prefix=""):
    from django.urls import URLResolver

    for pattern in patterns:
        route = prefix + str(pattern.pattern)
        if isinstance(pattern, URLResolver):
            yield from django_urls(pattern.url_patterns, route)
        else:
            yield route, pattern.callback


def django_route(file, target, request, settings_module):
    if not settings_module:
        raise TraceError("Set DJANGO_SETTINGS_MODULE or inlinetrace.djangoSettingsModule for this Django project.")
    import django
    from django.urls import get_resolver

    os.environ["DJANGO_SETTINGS_MODULE"] = settings_module
    django.setup()
    matches = [route for route, callback in django_urls(get_resolver().url_patterns)
               if same_endpoint(callback, file, target)]
    if matches:
        hinted = target.get("path", "").lstrip("/")
        route = next((item for item in matches if hinted and item.endswith(hinted)), matches[0])
        if not request.get("path") and any(char in route for char in "^$()[]\\"):
            raise TraceError("Enter a concrete request path for this Django URL pattern.")
        return "django", None, "/" + route.lstrip("/")
    if request.get("path"):
        return "django", None, None
    raise TraceError("Could not match this view to a Django URL. Enter its request path.")


def request_path(template, request):
    def substitute(match):
        name = match["asgi"] or match["name"]
        params = request.get("pathParams", {})
        if name not in params:
            raise TraceError("Enter a value for the {} path parameter or provide the complete request path.".format(name))
        converter = match["asgi_type"] or match["converter"]
        return quote(str(params[name]), safe="/" if converter == "path" else "")

    raw = request.get("path") or PARAMETER.sub(substitute, template or "")
    if not raw.startswith("/") or raw.startswith("//") or "\\" in raw or any(ord(c) < 32 for c in raw):
        raise TraceError("Enter a local request path starting with a single slash.")
    parts = urlsplit(raw)
    if parts.scheme or parts.netloc or parts.fragment or parts.query:
        raise TraceError("Enter just the local path. Use the query string field for query parameters.")
    query = urlencode(parse_qsl(request.get("query", "").lstrip("?"), keep_blank_values=True))
    return parts.path + ("?" + query if query else "")


def response_preview(trace, raw, content_type, encoding):
    if len(raw) > 16384 and "json" in content_type.lower():
        return "<response too large to preview>"
    try:
        as_text = raw[:16384].decode(encoding or "utf-8", errors="replace")
    except LookupError:
        as_text = raw[:16384].decode("utf-8", errors="replace")
    if "json" in content_type.lower() and len(raw) <= 16384:
        try:
            data = json.loads(as_text)
            remember_json_secrets(trace, data)

            def clean(value):
                if isinstance(value, dict):
                    return {trace.scrub(key): "***" if SECRET_NAME.search(key) else clean(item)
                            for key, item in value.items()}
                if isinstance(value, list):
                    return [clean(item) for item in value]
                return trace.scrub(value) if isinstance(value, str) else value

            return truncate(json.dumps(clean(data), indent=2, ensure_ascii=False), 1400)
        except (ValueError, RecursionError):
            pass
    if content_type and not content_type.startswith("text/") and "json" not in content_type.lower():
        return "<{} response>".format(content_type.split(";", 1)[0])
    return truncate(trace.scrub(as_text), 1400)


def remember_json_secrets(trace, value):
    if isinstance(value, dict):
        for key, item in value.items():
            if SECRET_NAME.search(key):
                trace.hide(item)
            remember_json_secrets(trace, item)
    elif isinstance(value, list):
        for item in value:
            remember_json_secrets(trace, item)


def client_response(trace, kind, app, method, url, headers, body):
    def measure(send, read, encoding):
        started = time.perf_counter()
        trace.trace_current_thread()
        try:
            response = send()
            raw = read(response)
        finally:
            trace.capturing = False
            sys.settrace(None)
            sys.setprofile(None)
        return (response.status_code, raw, response.headers.get("content-type", ""), encoding(response),
                (time.perf_counter() - started) * 1000, trace.query_count, trace.query_duration)

    if kind == "asgi":
        from starlette.testclient import TestClient

        with TestClient(app, raise_server_exceptions=False) as client:
            return measure(lambda: client.request(method, url, headers=headers, content=body, follow_redirects=False),
                           lambda response: response.content, lambda response: response.encoding)
    if kind == "flask":
        app.config["PROPAGATE_EXCEPTIONS"] = False
        return measure(lambda: app.test_client().open(url, method=method, headers=headers, data=body),
                       lambda response: response.get_data(), lambda _: "utf-8")

    from django.conf import settings
    from django.test import Client, override_settings

    def django_content(response):
        if not response.streaming:
            return response.content
        with contextlib.closing(response):
            if response.is_async:
                from asgiref.sync import async_to_sync

                async def read_async():
                    raw = b""
                    count = 0
                    async for chunk in response.streaming_content:
                        raw += chunk[:16385 - len(raw)]
                        count += 1
                        if len(raw) >= 16385 or count >= 128:
                            break
                    return raw

                return async_to_sync(read_async)()
            raw = b""
            for count, chunk in enumerate(response.streaming_content):
                raw += chunk[:16385 - len(raw)]
                if len(raw) >= 16385 or count >= 127:
                    break
            return raw

    content_type = next((value for key, value in headers.items() if key.lower() == "content-type"), "application/octet-stream")
    with override_settings(ALLOWED_HOSTS=[*settings.ALLOWED_HOSTS, "testserver"]):
        client = Client(raise_request_exception=False)
        return measure(lambda: client.generic(method, url, data=body or b"", content_type=content_type, headers=headers),
                       django_content, lambda response: response.charset)


def run_request(trace, file, root, options):
    trace.capturing = False
    request, target = options["request"], options["target"]
    for fields in (request.get("headers", {}), request.get("pathParams", {}), request.get("body")):
        remember_json_secrets(trace, fields)
    if "body" in request:
        trace.request_sample = trace.safe_value(request["body"])
    trace.steps = []
    for key, value in parse_qsl(request.get("query", "").lstrip("?"), keep_blank_values=True):
        if SECRET_NAME.search(key):
            trace.hide(value)
    settings = django_settings(file, root, options.get("djangoSettingsModule"))
    override = options.get("pythonApp")
    is_django = target.get("framework") == "django" and not override
    if is_django or settings and target.get("framework") == "auto" and not override and not target.get("path"):
        kind, app, template = django_route(file, target, request, settings)
    else:
        kind, app, template = discover_app(file, root, target, request, override)
    url = request_path(template, request)
    method = request["method"]
    headers = dict(request.get("headers", {}))
    body = json.dumps(request["body"], ensure_ascii=False).encode("utf-8") if "body" in request else None
    if body is not None and not any(key.lower() == "content-type" for key in headers):
        headers["Content-Type"] = "application/json"
    status, content, content_type, encoding, elapsed, queries, query_time = client_response(trace, kind, app, method, url, headers, body)
    preview = response_preview(trace, content, content_type or "", encoding)
    safe_path = urlsplit(url).path
    for secret in sorted(trace.secrets, key=len, reverse=True):
        safe_path = safe_path.replace(quote(secret, safe=""), "***")
    trace.result = {"kind": "request", "file": str(file), "line": target["line"], "method": method,
                    "path": trace.scrub(safe_path), "status": status, "durationMs": elapsed,
                    "queryCount": queries, "queryDurationMs": query_time,
                    "bodyPreview": preview, "contentType": (content_type or "").split(";", 1)[0]}


def run_test(trace, file, target):
    import pytest

    outcomes = {}

    class Results:
        def pytest_runtest_logreport(self, report):
            if report.failed or (report.skipped and outcomes.get(report.nodeid) != "failed"):
                outcomes[report.nodeid] = report.outcome
            elif report.when == "call" and report.nodeid not in outcomes:
                outcomes[report.nodeid] = report.outcome

    node = str(file) + "::" + target["name"].replace(".", "::")
    started = time.perf_counter()
    previous = os.environ.pop("PYTEST_ADDOPTS", None)
    try:
        with tempfile.TemporaryDirectory(prefix="inlinetrace-pytest-") as directory:
            trace.trace_current_thread()
            code = pytest.main([node, "-q", "-o", "addopts=", "-o", "log_file=", "-p", "no:cacheprovider",
                                "-p", "no:cov", "--basetemp", str(Path(directory) / "files")], plugins=[Results()])
    finally:
        if previous is not None:
            os.environ["PYTEST_ADDOPTS"] = previous
    trace.result = {"kind": "test", "file": str(file), "line": target["line"], "name": target["name"],
                    "exitCode": int(code), "durationMs": (time.perf_counter() - started) * 1000,
                    **{name: list(outcomes.values()).count(name) for name in ("passed", "failed", "skipped")}}
    if int(code) not in (0, 1):
        trace.error = "Pytest could not run this test (exit code {}). Check collection and the selected interpreter.".format(code)
    return code == 0


def main():
    if sys.argv[1:] == ["--discover"]:
        print(json.dumps(discover(sys.stdin.read())))
        return 0
    options = json.load(sys.stdin)
    root = Path.cwd().resolve()
    args = sys.argv[1:]

    def operation(trace, file):
        file = Path(file).resolve()
        package_module(file, root)
        try:
            if options["target"]["kind"] == "test":
                return run_test(trace, file, options["target"])
            return run_request(trace, file, root, options)
        except ModuleNotFoundError as error:
            raise TraceError("Python module {} is missing. Install the project's test dependencies in the selected interpreter.".format(error.name)) from error

    return run_traced(*args, operation, runner_file=__file__, defer_capture=True)


if __name__ == "__main__":
    sys.exit(main())
