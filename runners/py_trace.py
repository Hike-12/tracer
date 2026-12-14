"""Run a Python file and stream InlineTrace snapshots to the extension host."""

import atexit
import dis
import itertools
import json
import math
import os
import re
import runpy
import signal
import sqlite3
import sys
import threading
import time
from functools import lru_cache
from types import FunctionType, GetSetDescriptorType, MemberDescriptorType, MethodType, ModuleType


SECRET_NAME = re.compile(r"KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE", re.IGNORECASE)
SECRET_TEXT = re.compile(
    r"""(?i)((?:\b[\w-]*(?:key|secret|token|password|auth|cookie)[\w-]*["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)"""
)
MAX_LINES = 8192
MAX_VALUES = 12
MAX_CALLS = 300
NO_BODY = object()
SQL_LITERALS = re.compile(
    r"""--[^\r\n]*|/\*[\s\S]*?(?:\*/|$)|\$(?P<tag>\w*)\$[\s\S]*?(?:\$(?P=tag)\$|$)|"""
    r"""'(?:''|\\[\s\S]|[^'\\])*(?:'|$)|"(?:""|\\[\s\S]|[^"\\])*(?:"|$)|"""
    r"""`[^`]*(?:`|$)|\[[^\]]*(?:\]|$)|(?<![\w$])(?:0[xX][\da-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)(?![\w$])"""
)


class TraceError(Exception):
    """An actionable runner error that can be shown in the editor."""


def truncate(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"


def class_fields(kind):
    return type.__dict__["__dict__"].__get__(kind)


def object_fields(value):
    kind = type(value)
    parents = type.__dict__["__mro__"].__get__(kind)
    if any(parent is type or parent is ModuleType or parent is FunctionType or parent is MethodType for parent in parents):
        return None
    row_module = sys.modules.get("sqlalchemy.engine.row")
    if row_module is not None and kind is vars(row_module).get("Row"):
        # Use the installed Row type's own storage interface, never a lookalike's property.
        mapping = class_fields(kind).get("_mapping")
        if type(mapping) is property:
            return dict(mapping.fget(value))
    namespaces = [class_fields(parent) for parent in parents]
    storage = next((fields["__dict__"] for fields in namespaces if "__dict__" in fields), None)
    raw = storage.__get__(value, kind) if type(storage) is GetSetDescriptorType else None
    fields = {key: item for key, item in itertools.islice(raw.items(), 48)
              if type(key) is str and not key.startswith("_")} if type(raw) is dict else {}
    dataclass = next((namespace["__dataclass_fields__"] for namespace in namespaces
                      if type(namespace.get("__dataclass_fields__")) is dict), None)
    if dataclass is not None:
        for name in itertools.islice(dataclass, 48):
            if type(name) is not str or name.startswith("_") or name in fields:
                continue
            descriptor = next((namespace[name] for namespace in namespaces if name in namespace), None)
            if type(descriptor) is MemberDescriptorType:
                try:
                    fields[name] = descriptor.__get__(value, kind)
                except AttributeError:
                    pass
    return fields or ({} if dataclass is not None else None)


@lru_cache(maxsize=2048)
def suspension_offsets(code):
    offsets = set()
    previous = None
    for instruction in dis.get_instructions(code):
        if instruction.opname.startswith("YIELD"):
            offsets.add(instruction.offset)
            if instruction.opname == "YIELD_FROM" and previous:
                # Older CPython rewinds to the preceding instruction to resume YIELD_FROM.
                offsets.add(previous.offset)
        elif instruction.opname == "RESUME" and previous and previous.opname.startswith("YIELD"):
            # Some CPython versions report the following RESUME as f_lasti on suspension.
            offsets.add(instruction.offset)
        previous = instruction
    return offsets


@lru_cache(maxsize=2048)
def return_offsets(code):
    return {instruction.offset for instruction in dis.get_instructions(code)
            if instruction.opname in {"RETURN_VALUE", "RETURN_CONST"}}


def source_filter(roots, include_libraries, runner_file):
    def prefix(directory):
        return os.path.normcase(os.path.realpath(directory)).rstrip(os.sep) + os.sep

    workspace = tuple(prefix(root) for root in roots)
    system = tuple(prefix(root) for root in {sys.prefix, sys.base_prefix} if root)
    runners = {os.path.normcase(os.path.realpath(os.path.join(os.path.dirname(__file__), name)))
               for name in ("py_trace.py", "live_trace.py", "api_trace.py", "python_targets.py")}
    runners.add(os.path.normcase(os.path.realpath(runner_file)))

    @lru_cache(maxsize=4096)
    def file_for(filename):
        if not filename or filename.startswith("<"):
            return None
        file = os.path.realpath(filename)
        key = os.path.normcase(file)
        if key in runners:
            return None
        library = key.startswith(system) or any(part in {".venv", "venv", "site-packages", "dist-packages", ".git"}
                                                for part in key.split(os.sep))
        if library:
            return file if include_libraries else None
        return file if key.startswith(workspace) else None

    return file_for


class Trace:
    def __init__(self, roots, include_libraries, prefix, output, runner_file, file_for=None):
        self.file_for = file_for or source_filter(roots, include_libraries, runner_file)
        self.prefix = prefix
        self.output = output
        self.files = {}
        self.line_count = 0
        self.frames = {}
        self.db = threading.local()
        self.query_count = 0
        self.query_duration = 0.0
        self.queries = []
        self.started = time.perf_counter()
        self.hop_id = 0
        self.failure = None
        self.exception_origins = {}
        self.capturing = True
        self.result = None
        self.request_sample = NO_BODY
        self.steps = None
        self.record_modules = False
        self.event_order = 0
        self.step_limit = 300
        self.truncated = False
        self.error = None
        self.secrets = set()
        self.ordered_secrets = ()
        self.last_publish = 0.0
        self.lock = threading.RLock()

    def file(self, file):
        if file not in self.files:
            self.files[file] = {"lines": {}, "calls": []}
        return self.files[file]

    def row(self, file, line):
        if line <= 0:
            return None
        lines = self.file(file)["lines"]
        if line not in lines:
            if self.line_count >= MAX_LINES:
                self.truncated = True
                return None
            self.line_count += 1
            lines[line] = {"count": 0, "elapsedMs": 0.0, "values": {}, "first": [], "last": []}
        return lines[line]

    def hide(self, value):
        if type(value) is str and 3 <= len(value) <= 512 and len(self.secrets) < 128 and value not in self.secrets:
            self.secrets.add(value)
            self.ordered_secrets = tuple(sorted(self.secrets, key=len, reverse=True))

    def scrub_known(self, text):
        for secret in self.ordered_secrets:
            text = text.replace(secret, "***")
        return text

    def scrub(self, text):
        text = self.scrub_known(text)
        return SECRET_TEXT.sub(r"\g<1>***", text) if ":" in text or "=" in text else text

    def safe_value(self, value, depth=0):
        kind = type(value)
        if kind is str:
            return truncate(self.scrub(value), 240)
        if value is None or kind is bool:
            return value
        if kind is float:
            return value if math.isfinite(value) else str(value)
        if kind is int:
            if value.bit_length() > 53:
                return str(value) if value.bit_length() < 512 else "<large int>"
            return value
        if kind is bytes:
            return "<bytes({})>".format(len(value))
        if kind is list or kind is tuple or kind is set or kind is frozenset or kind is dict:
            if depth >= 3:
                return "<{}({})>".format(kind.__name__, len(value))
            if kind is dict:
                result = {}
                items = list(itertools.islice(value.items(), 8))
                for key, item in items:
                    if type(key) is str and SECRET_NAME.search(key):
                        self.hide(item)
                for key, item in items:
                    name = truncate(self.scrub(key), 80) if type(key) is str else truncate(repr(self.safe_value(key, depth + 1)), 80)
                    if type(key) is str and SECRET_NAME.search(key):
                        result[name] = "***"
                    else:
                        result[name] = self.safe_value(item, depth + 1)
                if len(value) > 8:
                    result["…"] = "{} more".format(len(value) - 8)
                return result
            result = [self.safe_value(item, depth + 1) for item in itertools.islice(value, 8)]
            if len(value) > 8:
                result.append("… {} more".format(len(value) - 8))
            return result
        if depth < 3:
            fields = object_fields(value)
            if fields is not None:
                return self.safe_value(fields, depth)
        return "<{}>".format(truncate(type.__dict__["__name__"].__get__(kind), 64))

    def value(self, name, value):
        if SECRET_NAME.search(name):
            self.hide(value)
            return {"summary": "***", "preview": "***"}
        safe = self.safe_value(value)
        kind = type(value)
        if kind is list or kind is tuple or kind is dict or kind is set or kind is frozenset or kind is bytes:
            summary = "{}({})".format(kind.__name__, len(value))
        else:
            summary = json.dumps(safe, ensure_ascii=False, separators=(",", ":")) if type(safe) is dict else repr(safe)
        if type(safe) is str:
            preview = json.dumps(safe, ensure_ascii=False)
        elif isinstance(safe, (list, dict)):
            preview = json.dumps(safe, indent=2, ensure_ascii=True)
        else:
            preview = summary
        return {"summary": truncate(summary, 80), "preview": truncate(preview, 1200)}

    def locals(self, frame, arguments=False):
        local = frame.f_locals
        code = frame.f_code
        arg_count = code.co_argcount + code.co_kwonlyargcount + bool(code.co_flags & 4) + bool(code.co_flags & 8)
        names = code.co_varnames[:arg_count] if arguments else local.keys()
        for name in names:
            if name in local and SECRET_NAME.search(name):
                self.hide(local[name])
        values = ((name, local[name]) for name in names if not name.startswith("__") and name in local)
        return {name: self.value(name, value) for name, value in itertools.islice(values, 48)}

    def location(self, frame):
        while frame:
            file = self.file_for(frame.f_code.co_filename)
            if file and (frame.f_lineno > 0):
                return frame, file
            frame = frame.f_back
        return None

    def snapshot(self, outcome, now):
        snapshot = {"files": self.files, "outcome": outcome, "sql": self.queries,
                    "queryCount": self.query_count, "queryDurationMs": self.query_duration,
                    "durationMs": (now - self.started) * 1000}
        if self.result is not None:
            snapshot["result"] = self.result
        if self.request_sample is not NO_BODY:
            snapshot["requestSample"] = self.request_sample
        if self.steps is not None:
            snapshot["steps"] = self.steps
            snapshot["stepsTruncated"] = self.truncated
        if self.error is not None:
            snapshot["error"] = self.error
        if self.failure is not None and (outcome == "error" or (self.result or {}).get("status", 0) >= 500):
            snapshot["failure"] = self.failure
        return snapshot

    def scrub_snapshot(self, value, key=""):
        if key == "requestSample":
            return self.scrub_sample(value)
        if isinstance(value, dict):
            return {name: self.scrub_snapshot(item, name) for name, item in value.items()}
        if isinstance(value, list):
            return [self.scrub_snapshot(item, key) for item in value]
        if isinstance(value, str) and key in {"summary", "preview", "bodyPreview", "message", "exception", "path", "statement"}:
            return self.scrub_known(value)
        return value

    def scrub_sample(self, value):
        if type(value) is dict:
            return {self.scrub_known(name): self.scrub_sample(item) for name, item in value.items()}
        if type(value) is list:
            return [self.scrub_sample(item) for item in value]
        return self.scrub_known(value) if type(value) is str else value

    def publish(self, outcome="running"):
        now = time.perf_counter()
        if outcome == "running" and now - self.last_publish < 0.15:
            return
        with self.lock:
            if outcome == "running" and now - self.last_publish < 0.15:
                return
            self.last_publish = now
            snapshot = self.snapshot(outcome, now)
            if self.secrets:
                snapshot = self.scrub_snapshot(snapshot)
            payload = json.dumps(snapshot, ensure_ascii=True, separators=(",", ":"))
            self.output.write(self.prefix + payload + "\n")
            self.output.flush()

    def finish_line(self, state, frame, now):
        if state["line"] is None:
            return
        row = self.row(state["file"], state["line"])
        current = self.locals(frame)
        previous = state["values"]
        changed = {name: value for name, value in current.items() if previous.get(name) != value}
        if row is not None:
            row["count"] += 1
            row["elapsedMs"] += (now - state["line_at"]) * 1000
            row["values"] = dict(itertools.islice(changed.items(), MAX_VALUES))
            sample = {
                "iteration": row["count"],
                "values": {name: {"summary": value["summary"], "preview": value["summary"]}
                           for name, value in itertools.islice(changed.items(), 4)},
            }
            if len(row["first"]) < 5:
                row["first"].append(sample)
            row["last"].append(sample)
            if len(row["last"]) > 5:
                row["last"].pop(0)
        step = state.pop("step", None)
        if step is not None:
            self.event_order += 1
            step["order"] = self.event_order
            step["values"] = changed
            removed = sorted(previous.keys() - current.keys())
            if removed:
                step["removed"] = removed
            if state.get("exc") and state.get("failure_line") == step["line"]:
                failure = state["failure"]
                step["exception"] = "{}: {}".format(failure["type"], failure["message"])
        state["values"] = current
        state["line"] = None

    def record_step(self, state, line, kind, values=None):
        if self.steps is None or (not self.record_modules and state["frame"].f_code.co_name == "<module>"):
            return None
        if len(self.steps) >= self.step_limit:
            self.truncated = True
            return None
        step = {"kind": kind, "file": state["file"], "line": line,
                "func": state["frame"].f_code.co_name, "callId": state["id"]}
        if kind != "line":
            self.event_order += 1
            step["order"] = self.event_order
        if values:
            step["values"] = values
        self.steps.append(step)
        return step

    def add_hop(self, frame, state, value, unwinding):
        if frame.f_code.co_name == "<module>":
            return
        file, line = state["file"], max(frame.f_code.co_firstlineno, 1)
        caller_file, caller_line, caller_func, caller_definition = state["caller"] or (file, line, frame.f_code.co_name, line)
        calls = self.file(file)["calls"]
        hop = {"id": state["id"], "callerFile": caller_file, "callerLine": caller_line, "calleeFile": file,
               "callerFunc": caller_func, "callerDefinitionLine": caller_definition,
               "calleeLine": line, "funcName": frame.f_code.co_name, "argsSummary": state["args"],
               "durationMs": state["duration"], "locals": state["values"]}
        if not unwinding:
            hop["returnSummary"] = self.value("", value)
            self.record_step(state, frame.f_lineno, "return", {"return": hop["returnSummary"]})
        elif state.get("failure"):
            hop["failure"] = state["failure"]
        for target in (calls,) if caller_file == file else (calls, self.file(caller_file)["calls"]):
            target.append(hop)
            if len(target) > MAX_CALLS:
                target.pop(0)

    def exception(self, file, line, error):
        row = self.row(file, line)
        if row is not None:
            row["exception"] = {"type": type.__dict__["__name__"].__get__(type(error)),
                                "message": self.exception_message(error, 500), "line": line}

    def exception_message(self, error, limit):
        args = BaseException.args.__get__(error)
        if not args:
            return ""
        if len(args) == 1:
            value = self.safe_value(args[0])
            is_key_error = any(parent is KeyError for parent in type.__dict__["__mro__"].__get__(type(error)))
            message = value if type(value) is str and not is_key_error else repr(value)
        else:
            message = repr(tuple(self.safe_value(value) for value in args[:8]))
        return truncate(self.scrub(message), limit)

    def capture_failure(self, frame, file, line, error, traceback):
        stack = []
        last_project = (frame, file, line)
        while traceback is not None:
            called = traceback.tb_frame
            filename = called.f_code.co_filename
            stack.append({"file": filename, "line": traceback.tb_lineno, "func": called.f_code.co_name})
            source = self.file_for(filename)
            if source:
                last_project = (called, source, traceback.tb_lineno)
            traceback = traceback.tb_next
        failed, source, source_line = last_project
        if not stack:
            stack.append({"file": file, "line": line, "func": frame.f_code.co_name})
        identity = (id(error), id(failed), source_line)
        origin = self.exception_origins.get(identity)
        if origin is None or origin[0] is not error:
            origin = (error, self.locals(failed))
            self.exception_origins[identity] = origin
            if len(self.exception_origins) > 64:
                self.exception_origins.pop(next(iter(self.exception_origins)))
        failure = {"file": source, "line": source_line, "func": failed.f_code.co_name,
                   "type": type.__dict__["__name__"].__get__(type(error)), "message": self.exception_message(error, 1500),
                   "stack": stack, "locals": origin[1]}
        return failure

    def trace(self, frame, event, arg):
        if not self.capturing:
            return None
        if event == "call":
            file = self.file_for(frame.f_code.co_filename)
            if not file:
                return None
        with self.lock:
            frame_id = id(frame)
            now = time.perf_counter()
            state = self.frames.get(frame_id)
            if event == "call":
                if state is None or state["frame"] is not frame:
                    # Holding suspended frames prevents their ids from being reused.
                    if len(self.frames) >= 2048:
                        return None
                    self.hop_id += 1
                    location = self.location(frame.f_back)
                    caller = None
                    if location:
                        at, caller_file = location
                        caller = caller_file, at.f_lineno, at.f_code.co_name, max(at.f_code.co_firstlineno, 1)
                    state = {"id": self.hop_id, "file": file, "frame": frame, "line": None, "values": {},
                             "caller": caller, "args": self.locals(frame, arguments=True),
                             "duration": 0.0, "exc": False}
                    self.frames[frame_id] = state
                    self.record_step(state, frame.f_code.co_firstlineno, "call", state["args"])
                state["active_at"] = now
                return self.trace
            if state is None:
                return None
            if event == "line":
                self.finish_line(state, frame, now)
                state.update(line=frame.f_lineno, line_at=time.perf_counter(), exc=False)
                if self.steps is not None:
                    state["step"] = self.record_step(state, frame.f_lineno, "line")
            elif event == "exception" and not isinstance(arg[1], (StopIteration, StopAsyncIteration, GeneratorExit)):
                state["failure"] = self.capture_failure(frame, state["file"], frame.f_lineno, arg[1], arg[2])
                state["failure_line"] = frame.f_lineno
                state["exc"] = True
            elif event == "return":
                self.finish_line(state, frame, now)
                state["duration"] += (now - state["active_at"]) * 1000
                suspendable = frame.f_code.co_flags & (0x20 | 0x80 | 0x200)
                suspended = suspendable and not state["exc"] and frame.f_lasti in suspension_offsets(frame.f_code)
                if not suspended:
                    self.frames.pop(frame_id, None)
                    unwinding = bool(state.get("failure")) and frame.f_lasti not in return_offsets(frame.f_code)
                    if unwinding:
                        self.failure = state["failure"]
                        line = state["failure_line"]
                        failed_line = self.row(state["file"], line)
                        if failed_line is not None:
                            failed_line["exception"] = {
                                "type": self.failure["type"], "message": truncate(self.failure["message"], 500), "line": line,
                            }
                    self.add_hop(frame, state, arg, unwinding)
            self.publish()
            return self.trace

    def trace_current_thread(self):
        self.capturing = True
        sys.settrace(self.trace)
        sys.setprofile(self.profile)

    def profile(self, frame, event, arg):
        if not self.capturing:
            return
        if event.startswith("c_"):
            if getattr(arg, "__name__", "") not in {"execute", "executemany", "executescript"}:
                return
            if not isinstance(getattr(arg, "__self__", None), (sqlite3.Cursor, sqlite3.Connection)):
                return
            entering = event == "c_call"
            driver = "SQLite"
            statement = getattr(self.db, "statement", None)
        elif event in {"call", "return"}:
            name = frame.f_code.co_name
            if name not in {"_execute", "_executemany", "do_execute", "do_execute_no_params", "do_executemany"}:
                return
            module = frame.f_globals.get("__name__", "")
            if not isinstance(module, str):
                return
            django = module == "django.db.backends.utils" and name in {"_execute", "_executemany"}
            sqlalchemy = module.startswith("sqlalchemy.") and name in {"do_execute", "do_execute_no_params", "do_executemany"}
            if not (django or sqlalchemy):
                return
            entering = event == "call"
            driver = "Django" if django else "SQLAlchemy"
            statement = frame.f_locals.get("sql" if django else "statement")
        else:
            return
        stack = getattr(self.db, "stack", None)
        if stack is None:
            stack = self.db.stack = []
        if entering:
            stack.append((time.perf_counter(), self.location(frame), frame, driver, statement))
        elif stack and stack[-1][2] is frame:
            started, location, _, driver, statement = stack.pop()
            if not stack:
                elapsed = (time.perf_counter() - started) * 1000
                with self.lock:
                    self.query_count += 1
                    self.query_duration += elapsed
                    if location:
                        at, file = location
                        row = self.row(file, at.f_lineno)
                        state = self.frames.get(id(at))
                        query = {"id": self.query_count, "file": file, "line": at.f_lineno,
                                 "func": at.f_code.co_name, "driver": driver, "elapsedMs": elapsed}
                        if state:
                            query["hopId"] = state["id"]
                        if connection_setup(frame):
                            query["connectionSetup"] = True
                        if type(statement) is str:
                            shape = SQL_LITERALS.sub("?", statement[:8192])
                            query["statement"] = truncate(self.scrub_known(" ".join(shape.split())), 500)
                        self.queries.append(query)
                        if len(self.queries) > 300:
                            self.queries.pop(0)
                    else:
                        row = None
                    if row is not None:
                        db = row.setdefault("db", {"count": 0, "elapsedMs": 0.0})
                        db["count"] += 1
                        db["elapsedMs"] += elapsed


def connection_setup(frame):
    while frame:
        module = frame.f_globals.get("__name__", "")
        if isinstance(module, str) and module.startswith("django.db.backends.") and frame.f_code.co_name in {
            "get_new_connection", "init_connection_state", "ensure_connection",
        }:
            return True
        frame = frame.f_back
    return False


def wrap_sqlite(trace):
    connect = sqlite3.connect

    def timed(execute, sql, *args):
        previous = getattr(trace.db, "statement", None)
        trace.db.statement = sql
        try:
            return execute(sql, *args)
        finally:
            trace.db.statement = previous

    class Cursor(sqlite3.Cursor):
        def execute(self, sql, parameters=(), /):
            return timed(super().execute, sql, parameters)

        def executemany(self, sql, parameters, /):
            return timed(super().executemany, sql, parameters)

        def executescript(self, sql, /):
            return timed(super().executescript, sql)

    class Connection(sqlite3.Connection):
        def cursor(self, factory=Cursor):
            return super().cursor(factory)

        def execute(self, sql, parameters=(), /):
            return timed(super().execute, sql, parameters)

        def executemany(self, sql, parameters, /):
            return timed(super().executemany, sql, parameters)

        def executescript(self, sql, /):
            return timed(super().executescript, sql)

    def traced_connect(*args, **kwargs):
        if len(args) < 6:
            kwargs.setdefault("factory", Connection)
        return connect(*args, **kwargs)

    sqlite3.connect = sqlite3.dbapi2.connect = traced_connect

    def restore():
        sqlite3.connect = sqlite3.dbapi2.connect = connect

    return restore


def run_traced(file, roots, timeout_ms, include_libraries, operation, runner_file=__file__, defer_capture=False):
    file = os.path.abspath(file)
    seconds = max(0.001, int(timeout_ms) / 1000)
    prefix = os.environ.pop("INLINETRACE_PREFIX", "inlinetrace ")
    output, sys.stdout = sys.stdout, sys.stderr
    trace = Trace(json.loads(roots), include_libraries == "1", prefix, output, runner_file)
    sys.dont_write_bytecode = True
    sys.argv = [file]
    sys.path[0] = os.path.dirname(file)

    def stop(*_):
        sys.settrace(None)
        sys.setprofile(None)
        # Give an in-flight snapshot a chance to finish while the host's hard deadline approaches.
        if trace.lock.acquire(timeout=0.1):
            try:
                trace.publish("timeout")
            finally:
                trace.lock.release()
        os._exit(124)

    timer = None
    if hasattr(signal, "setitimer") and hasattr(signal, "SIGALRM"):
        signal.signal(signal.SIGALRM, stop)
        signal.setitimer(signal.ITIMER_REAL, seconds)
    else:
        timer = threading.Timer(seconds, stop)
        timer.daemon = True
        timer.start()

    outcome = "completed"
    restore_sqlite = wrap_sqlite(trace)

    def finish():
        restore_sqlite()
        trace.publish(outcome)
        if timer is not None:
            timer.cancel()
        else:
            signal.setitimer(signal.ITIMER_REAL, 0)

    atexit.register(finish)
    try:
        trace.capturing = not defer_capture
        threading.settrace(trace.trace)
        threading.setprofile(trace.profile)
        if not defer_capture:
            trace.trace_current_thread()
        if operation(trace, file) is False:
            outcome = "error"
    except SystemExit as error:
        outcome = "completed" if error.code in (None, 0) else "error"
    except TraceError as error:
        trace.error = trace.exception_message(error, 500)
        outcome = "error"
    except BaseException as error:
        outcome = "error"
        sys.settrace(None)
        sys.setprofile(None)
        with trace.lock:
            if runner_file != __file__:
                trace.error = truncate("{}: {}".format(type(error).__name__, trace.exception_message(error, 500)), 500)
            if isinstance(error, SyntaxError) and error.filename and error.lineno:
                filename = os.path.realpath(error.filename)
                trace.exception(filename, error.lineno, error)
                trace.failure = {"file": filename, "line": error.lineno, "type": type(error).__name__,
                                 "message": truncate(trace.scrub(error.msg), 1500),
                                 "stack": [{"file": filename, "line": error.lineno}]}
            else:
                traceback = error.__traceback__
                first_project = None
                while traceback:
                    filename = trace.file_for(traceback.tb_frame.f_code.co_filename)
                    if filename:
                        first_project = (traceback, filename)
                        break
                    traceback = traceback.tb_next
                if first_project:
                    traceback, filename = first_project
                    trace.failure = trace.capture_failure(traceback.tb_frame, filename, traceback.tb_lineno, error, error.__traceback__)
                    trace.exception(trace.failure["file"], trace.failure["line"], error)
    finally:
        sys.settrace(None)
        sys.setprofile(None)
        threading.settrace(None)
        threading.setprofile(None)
    return 0 if outcome == "completed" else 1


def main():
    def run_file(trace, file):
        trace.steps = []
        trace.record_modules = True
        return runpy.run_path(file, run_name="__main__")

    return run_traced(*sys.argv[1:], run_file)


if __name__ == "__main__":
    sys.exit(main())
