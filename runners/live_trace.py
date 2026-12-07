"""Collect one trace per local HTTP request without changing the application."""

import contextvars
import json
import os
import sys
import tempfile
import threading
import time
from types import GetSetDescriptorType
import uuid
from importlib.machinery import PathFinder
from urllib.parse import parse_qsl

from api_trace import remember_json_secrets, response_preview
from py_trace import SECRET_NAME, Trace, wrap_sqlite


MAX_STEPS = 1600
MAX_BODY = 16384
MAX_RECORD = 16 * 1024 * 1024
active_request = contextvars.ContextVar("inlinetrace_request", default=None)


def trace_event(frame, event, arg):
    current = active_request.get()
    if current is None or not current.capturing:
        return None
    try:
        return trace_event if current.trace(frame, event, arg) is not None else None
    except Exception:
        current.incomplete = True
        return None


def profile_event(frame, event, arg):
    current = active_request.get()
    if current is not None:
        try:
            current.profile(frame, event, arg)
        except Exception:
            current.incomplete = True


class SqlContext:
    fallback = threading.local()

    @property
    def db(self):
        current = active_request.get()
        return current.db if current else self.fallback


class RequestTrace(Trace):
    def __init__(self, options, generation, method, path, headers, query):
        super().__init__(options["roots"], options["includeLibraries"], "", None, __file__)
        self.options = options
        self.generation = generation
        self.id = uuid.uuid4().hex
        self.received_at = int(time.time() * 1000)
        self.method = method
        self.path = path
        self.status = 0
        self.content_type = ""
        self.body = bytearray()
        self.body_size = 0
        self.steps = []
        self.incomplete = False
        self.truncated = False
        self.request_body = bytearray()
        for name, value in [*headers, *parse_qsl(query[:16384])]:
            self.secret(name, value)

    def secret(self, name, value):
        if SECRET_NAME.search(name):
            self.hide(value)
            for part in value.replace(";", " ").split():
                self.hide(part.partition("=")[2] or part)

    def publish(self, outcome="running"):
        pass

    def safe_value(self, value, depth=0):
        kind = type(value)
        parents = type.__getattribute__(kind, "__mro__")
        pydantic = sys.modules.get("pydantic.main")
        model = pydantic and vars(pydantic).get("BaseModel")
        if (model is not None and model in parents) or any("__dataclass_fields__" in vars(parent) for parent in parents):
            descriptor = next((vars(parent)["__dict__"] for parent in parents if "__dict__" in vars(parent)), None)
            if isinstance(descriptor, GetSetDescriptorType):
                fields = descriptor.__get__(value, kind)
                if type(fields) is dict:
                    return {"type": kind.__name__, "fields": super().safe_value(fields, depth)}
        return super().safe_value(value, depth)

    def record(self, state, line, kind, values=None):
        if len(self.steps) >= MAX_STEPS:
            self.truncated = True
            return None
        if kind == "call" and state["frame"].f_code.co_name == "<module>":
            return None
        step = {"kind": kind, "file": state["file"], "line": line,
                "func": state["frame"].f_code.co_name, "callId": state["id"]}
        self.steps.append(step)
        if values:
            step["values"] = values
        return step

    def trace(self, frame, event, arg):
        if event == "call" and not self.file_for(frame.f_code.co_filename):
            return None
        with self.lock:
            previous = self.frames.get(id(frame))
            callback = super().trace(frame, event, arg)
            state = self.frames.get(id(frame))
            if state and event == "call" and previous is not state:
                self.record(state, frame.f_code.co_firstlineno, "call", state["args"])
            elif state and event == "line":
                state["step"] = self.record(state, frame.f_lineno, "line")
            return callback

    def finish_line(self, state, frame, now):
        super().finish_line(state, frame, now)
        step = state.pop("step", None)
        if step is not None:
            row = self.file(step["file"])["lines"].get(step["line"])
            if row:
                step["values"] = row["values"]
            if state.get("exc") and state.get("failure_line") == step["line"]:
                failure = state["failure"]
                step["exception"] = "{}: {}".format(failure["type"], failure["message"])

    def add_hop(self, frame, state, value, unwinding):
        super().add_hop(frame, state, value, unwinding)
        if frame.f_code.co_name != "<module>" and not unwinding:
            self.record(state, frame.f_lineno, "return", {"return": self.value("", value)})

    def remember_body(self, chunk, complete):
        if self.request_body is None:
            return
        if len(self.request_body) + len(chunk) > MAX_BODY:
            self.request_body = None
            return
        self.request_body.extend(chunk)
        if complete and self.request_body:
            data, self.request_body = self.request_body, None
            try:
                remember_json_secrets(self, json.loads(data))
            except (ValueError, RecursionError):
                pass

    def response_start(self, status, headers):
        self.status = status
        self.content_type = next((value for name, value in headers if name.lower() == "content-type"), "")
        for name, value in headers:
            self.secret(name, value)

    def response_chunk(self, chunk):
        self.body_size += len(chunk)
        self.body.extend(chunk[:MAX_BODY - len(self.body)])

    def finish(self, crashed):
        self.capturing = False
        if read_generation(self.options) != self.generation:
            return
        with self.lock:
            now = time.perf_counter()
            first = self.steps[0] if self.steps else {"file": self.options["roots"][0], "line": 1}
            preview = "<response too large to preview>" if self.body_size > MAX_BODY else response_preview(
                self, bytes(self.body), self.content_type, "utf-8")
            self.result = {"kind": "request", "file": first["file"], "line": first["line"],
                           "method": self.method, "path": self.path,
                           "status": self.status or (500 if crashed else 0),
                           "durationMs": (now - self.started) * 1000, "queryCount": self.query_count,
                           "queryDurationMs": self.query_duration, "bodyPreview": preview,
                           "contentType": self.content_type}
            snapshot = self.snapshot("error" if crashed or self.status >= 500 else "completed", now)
            snapshot["steps"] = self.steps
            snapshot["stepsTruncated"] = self.truncated
            if self.incomplete:
                snapshot["error"] = "Some trace events could not be captured."
            record = {"id": self.id, "receivedAt": self.received_at, "snapshot": self.scrub_snapshot(snapshot)}
            payload = json.dumps(record, ensure_ascii=True, separators=(",", ":"))
            if len(payload) > MAX_RECORD:
                record["snapshot"]["steps"] = record["snapshot"]["steps"][:200]
                record["snapshot"]["stepsTruncated"] = True
                payload = json.dumps(record, ensure_ascii=True, separators=(",", ":"))
            if len(payload) > MAX_RECORD:
                record["snapshot"].update(files={}, steps=[], stepsTruncated=True)
                payload = json.dumps(record, ensure_ascii=True, separators=(",", ":"))
        folder = self.options["directory"]
        with tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False, suffix=".tmp") as stream:
            temporary = stream.name
            stream.write(payload)
        try:
            os.replace(temporary, os.path.join(folder, self.id + ".json"))
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def scrub_snapshot(self, value, key=""):
        if isinstance(value, dict):
            return {name: self.scrub_snapshot(item, name) for name, item in value.items()}
        if isinstance(value, list):
            return [self.scrub_snapshot(item, key) for item in value]
        if isinstance(value, str) and key in {"summary", "preview", "bodyPreview", "message", "exception", "path", "statement"}:
            return self.scrub_known(value)
        return value


def read_generation(options):
    try:
        with open(os.path.join(options["directory"], "capture"), encoding="ascii") as stream:
            return stream.read(80) or None
    except OSError:
        return None


def start(options, method, path, headers, query):
    if active_request.get() is not None:
        return None
    generation = read_generation(options)
    if generation:
        try:
            return RequestTrace(options, generation, method, path, headers, query)
        except Exception as error:
            print("InlineTrace could not start a request trace ({})".format(type(error).__name__), file=sys.stderr)
    return None


def finish(trace, token, crashed):
    active_request.reset(token)
    try:
        trace.finish(crashed)
    except Exception as error:
        print("InlineTrace could not save a request ({})".format(type(error).__name__), file=sys.stderr)


def text_headers(headers):
    return [(name.decode("latin-1"), value.decode("latin-1")) for name, value in headers]


def wrap_asgi(app, options):
    async def traced(scope, receive, send):
        trace = None
        if scope["type"] == "http":
            trace = start(options, scope["method"], scope["path"],
                          text_headers(scope.get("headers", [])), scope.get("query_string", b"").decode("latin-1"))
        if trace is None:
            return await app(scope, receive, send)

        async def traced_receive():
            message = await receive()
            if message["type"] == "http.request":
                trace.remember_body(message.get("body", b""), not message.get("more_body"))
            return message

        async def traced_send(message):
            if message["type"] == "http.response.start":
                trace.response_start(message["status"], text_headers(message.get("headers", [])))
            elif message["type"] == "http.response.body":
                trace.response_chunk(message.get("body", b""))
            await send(message)

        token = active_request.set(trace)
        crashed = True
        try:
            await app(scope, traced_receive, traced_send)
            crashed = False
        finally:
            finish(trace, token, crashed)

    return traced


class JsonInput:
    """Observe bytes the app already reads from WSGI input."""

    def __init__(self, stream, trace, content_length):
        self.stream = stream
        self.trace = trace
        self.size = 0
        try:
            self.length = int(content_length)
        except (TypeError, ValueError):
            self.length = None

    def observe(self, chunk, eof=False):
        self.size += len(chunk)
        self.trace.remember_body(chunk, eof or (self.length is not None and self.size >= self.length))

    def __iter__(self):
        return self

    def __next__(self):
        line = self.stream.readline()
        self.observe(line, not line)
        if not line:
            raise StopIteration
        return line

    def __getattr__(self, name):
        method = getattr(self.stream, name)
        if name not in {"read", "readline", "readlines", "readinto", "readinto1", "read1"}:
            return method

        def read(*args, **kwargs):
            result = method(*args, **kwargs)
            if name.startswith("readinto"):
                if result is not None:
                    self.observe(memoryview(args[0]).cast("B")[:result], result == 0)
            elif name == "readlines":
                for line in result:
                    self.observe(line)
                if not result or not args:
                    self.observe(b"", True)
            elif isinstance(result, bytes):
                size = args[0] if args else kwargs.get("size", -1)
                self.observe(result, (not result and size != 0) or (name == "read" and (size is None or size < 0)))
            return result

        return read


def wrap_wsgi(app, options):
    def traced(instance, environ, start_response):
        headers = [(key[5:], value) for key, value in environ.items() if key.startswith("HTTP_") and isinstance(value, str)]
        trace = start(options, environ["REQUEST_METHOD"], environ.get("SCRIPT_NAME", "") + environ["PATH_INFO"],
                      headers, environ.get("QUERY_STRING", ""))
        if trace is None:
            return app(instance, environ, start_response)

        def traced_start(status, headers, exc_info=None):
            write = start_response(status, headers, exc_info)
            trace.response_start(int(status.split(" ", 1)[0]), headers)

            def traced_write(chunk):
                trace.response_chunk(chunk)
                return write(chunk)

            return traced_write

        def iterate():
            token = active_request.set(trace)
            crashed = True
            response = None
            original_input = environ.get("wsgi.input")
            content_type = environ.get("CONTENT_TYPE", "").lower().split(";", 1)[0].strip()
            observe_json = original_input is not None and (content_type == "application/json" or content_type.endswith("+json"))
            try:
                if observe_json:
                    environ["wsgi.input"] = JsonInput(original_input, trace, environ.get("CONTENT_LENGTH"))
                response = app(instance, environ, traced_start)
                for chunk in response:
                    trace.response_chunk(chunk)
                    yield chunk
                crashed = False
            finally:
                try:
                    close = getattr(response, "close", None)
                    if close:
                        close()
                finally:
                    if observe_json:
                        environ["wsgi.input"] = original_input
                    finish(trace, token, crashed)

        return iterate()

    return traced


class ServerLoader:
    def __init__(self, loader, configure):
        self.loader = loader
        self.configure = configure

    def create_module(self, spec):
        return self.loader.create_module(spec)

    def exec_module(self, module):
        self.loader.exec_module(module)
        self.configure(module)

    def __getattr__(self, name):
        return getattr(self.loader, name)


class ServerImports:
    def __init__(self, options):
        self.options = options
        self.enabled = False
        self.adapters = {
            "uvicorn.config": self.uvicorn,
            "flask.app": self.flask,
            "django.core.handlers.wsgi": self.django,
        }

    def find_spec(self, fullname, paths, target=None):
        adapter = self.adapters.get(fullname)
        if adapter is None:
            return None
        spec = PathFinder.find_spec(fullname, paths, target)
        if spec is not None and spec.loader is not None:
            def configure(module):
                adapter(module)
                self.enable()

            spec.loader = ServerLoader(spec.loader, configure)
        return spec

    def enable(self):
        if self.enabled:
            return
        self.enabled = True
        wrap_sqlite(SqlContext())
        threading.settrace(trace_event)
        threading.setprofile(profile_event)
        sys.settrace(trace_event)
        sys.setprofile(profile_event)

    def uvicorn(self, module):
        load = module.Config.load

        def traced_load(config):
            load(config)
            config.loaded_app = wrap_asgi(config.loaded_app, self.options)

        module.Config.load = traced_load

    def flask(self, module):
        flask = module.Flask
        flask.wsgi_app = wrap_wsgi(flask.wsgi_app, self.options)

    def django(self, module):
        handler = module.WSGIHandler
        handler.__call__ = wrap_wsgi(handler.__call__, self.options)


def install(options):
    # Leave framework imports to the application, including when its entry point is a script.
    sys.meta_path.insert(0, ServerImports(options))
