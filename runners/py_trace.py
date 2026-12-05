"""Run a Python file and stream InlineTrace snapshots to the extension host."""

import atexit
import dis
import itertools
import json
import os
import re
import runpy
import signal
import sqlite3
import sys
import threading
import time
from functools import lru_cache


SECRET_NAME = re.compile(r"KEY|SECRET|TOKEN|PASSWORD|AUTH|COOKIE", re.IGNORECASE)
SECRET_TEXT = re.compile(
    r"""(?i)((?:\b[\w-]*(?:key|secret|token|password|auth|cookie)[\w-]*["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)"""
)
MAX_LINES = 2000
MAX_VALUES = 12
MAX_CALLS = 300


class TraceError(Exception):
    """An actionable runner error that can be shown in the editor."""


def truncate(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"


@lru_cache(maxsize=2048)
def suspension_offsets(code):
    offsets = set()
    previous = None
    for instruction in dis.get_instructions(code):
        if instruction.opname.startswith("YIELD"):
            offsets.add(instruction.offset)
        elif instruction.opname == "RESUME" and previous and previous.opname.startswith("YIELD"):
            # Some CPython versions report the following RESUME as f_lasti on suspension.
            offsets.add(instruction.offset)
        previous = instruction
    return offsets


class Trace:
    def __init__(self, roots, include_libraries, prefix, output, runner_file):
        self.roots = [os.path.normcase(os.path.realpath(root)).rstrip(os.sep) + os.sep for root in roots]
        self.system = tuple(os.path.normcase(os.path.realpath(root)).rstrip(os.sep) + os.sep
                            for root in {sys.prefix, sys.base_prefix} if root)
        self.include_libraries = include_libraries
        self.runner_files = {os.path.normcase(os.path.realpath(file)) for file in (__file__, runner_file)}
        self.prefix = prefix
        self.output = output
        self.files = {}
        self.line_count = 0
        self.frames = {}
        self.db = threading.local()
        self.query_count = 0
        self.result = None
        self.error = None
        self.secrets = set()
        self.last_publish = 0.0
        self.lock = threading.RLock()

    @lru_cache(maxsize=4096)
    def file_for(self, filename):
        if not filename or filename.startswith("<"):
            return None
        file = os.path.realpath(filename)
        key = os.path.normcase(file)
        if key in self.runner_files:
            return None
        project = any(key.startswith(root) for root in self.roots)
        library = (key.startswith(self.system) or
                   any(part in {".venv", "venv", "site-packages", "dist-packages", ".git"}
                       for part in key.split(os.sep)))
        if (project and not library) or (self.include_libraries and library):
            return file
        return None

    def file(self, file):
        return self.files.setdefault(file, {"lines": {}, "calls": []})

    def row(self, file, line):
        if line <= 0:
            return None
        lines = self.file(file)["lines"]
        if line not in lines:
            if self.line_count >= MAX_LINES:
                return None
            self.line_count += 1
            lines[line] = {"count": 0, "elapsedMs": 0.0, "values": {}, "first": [], "last": []}
        return lines[line]

    def hide(self, value):
        if type(value) is str and 3 <= len(value) <= 512 and len(self.secrets) < 128:
            self.secrets.add(value)

    def scrub(self, text):
        for secret in sorted(self.secrets, key=len, reverse=True):
            text = text.replace(secret, "***")
        return SECRET_TEXT.sub(r"\g<1>***", text)

    def safe_value(self, value, depth=0):
        kind = type(value)
        if kind is str:
            return truncate(self.scrub(value), 240)
        if value is None or kind in (bool, float):
            return value
        if kind is int:
            return value if value.bit_length() < 512 else "<large int>"
        if kind is bytes:
            return "<bytes({})>".format(len(value))
        if kind in (list, tuple, set, frozenset, dict):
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
        # Do not invoke a user-defined repr, iterator, or property from the trace hook.
        return "<{}>".format(truncate(kind.__name__, 64))

    def value(self, name, value):
        if SECRET_NAME.search(name):
            self.hide(value)
            return {"summary": "***", "preview": "***"}
        safe = self.safe_value(value)
        kind = type(value)
        summary = "{}({})".format(kind.__name__, len(value)) if kind in (list, tuple, dict, set, frozenset, bytes) else repr(safe)
        preview = json.dumps(safe, indent=2, ensure_ascii=True) if isinstance(safe, (list, dict)) else repr(safe)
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
                return file, frame.f_lineno
            frame = frame.f_back
        return None

    def publish(self, outcome="running"):
        now = time.perf_counter()
        if outcome == "running" and now - self.last_publish < 0.15:
            return
        with self.lock:
            if outcome == "running" and now - self.last_publish < 0.15:
                return
            self.last_publish = now
            snapshot = {"files": self.files, "outcome": outcome}
            if self.result is not None:
                snapshot["result"] = self.result
            if self.error is not None:
                snapshot["error"] = self.error
            payload = json.dumps(snapshot, ensure_ascii=True, separators=(",", ":"))
            self.output.write(self.prefix + payload + "\n")
            self.output.flush()

    def finish_line(self, state, frame, now):
        if state["line"] is None:
            return
        row = self.row(state["file"], state["line"])
        current = self.locals(frame)
        if row is not None:
            changed = {name: value for name, value in current.items() if state["values"].get(name) != value}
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
        state["values"] = current
        state["line"] = None

    def add_hop(self, frame, state, value, unwinding):
        if frame.f_code.co_name == "<module>":
            return
        file, line = state["file"], max(frame.f_code.co_firstlineno, 1)
        caller_file, caller_line = state["caller"] or (file, line)
        calls = self.file(file)["calls"]
        hop = {"callerFile": caller_file, "callerLine": caller_line, "calleeFile": file,
               "calleeLine": line, "funcName": frame.f_code.co_name, "argsSummary": state["args"],
               "durationMs": state["duration"]}
        if not unwinding:
            hop["returnSummary"] = self.value("", value)
        for target in (calls,) if caller_file == file else (calls, self.file(caller_file)["calls"]):
            target.append(hop)
            if len(target) > MAX_CALLS:
                target.pop(0)

    def exception(self, file, line, error):
        row = self.row(file, line)
        if row is not None:
            try:
                message = str(error)
            except Exception:
                message = "<unavailable>"
            row["exception"] = {"type": type(error).__name__, "message": truncate(self.scrub(message), 500), "line": line}

    def trace(self, frame, event, arg):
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
                    state = {"file": file, "frame": frame, "line": None, "values": {},
                             "caller": self.location(frame.f_back), "args": self.locals(frame, arguments=True),
                             "duration": 0.0, "exc": False}
                    self.frames[frame_id] = state
                state["active_at"] = now
                return self.trace
            if state is None:
                return None
            if event == "line":
                self.finish_line(state, frame, now)
                state.update(line=frame.f_lineno, line_at=time.perf_counter(), exc=False)
            elif event == "exception" and not isinstance(arg[1], (StopIteration, StopAsyncIteration, GeneratorExit)):
                self.exception(state["file"], frame.f_lineno, arg[1])
                state["exc"] = True
            elif event == "return":
                self.finish_line(state, frame, now)
                state["duration"] += (now - state["active_at"]) * 1000
                suspendable = frame.f_code.co_flags & (0x20 | 0x80 | 0x200)
                suspended = suspendable and not state["exc"] and frame.f_lasti in suspension_offsets(frame.f_code)
                if not suspended:
                    self.frames.pop(frame_id, None)
                    self.add_hop(frame, state, arg, state["exc"])
            self.publish()
            return self.trace

    def profile(self, frame, event, arg):
        if event.startswith("c_"):
            if getattr(arg, "__name__", "") not in {"execute", "executemany", "executescript"}:
                return
            if not isinstance(getattr(arg, "__self__", None), (sqlite3.Cursor, sqlite3.Connection)):
                return
            entering = event == "c_call"
        elif event in {"call", "return"}:
            module = frame.f_globals.get("__name__", "")
            name = frame.f_code.co_name
            if not isinstance(module, str):
                return
            django = module == "django.db.backends.utils" and name in {"_execute", "_executemany"}
            sqlalchemy = module.startswith("sqlalchemy.") and name in {"do_execute", "do_execute_no_params", "do_executemany"}
            if not (django or sqlalchemy):
                return
            entering = event == "call"
        else:
            return
        stack = getattr(self.db, "stack", None)
        if stack is None:
            stack = self.db.stack = []
        if entering:
            stack.append((time.perf_counter(), self.location(frame), frame))
        elif stack and stack[-1][2] is frame:
            started, location, _ = stack.pop()
            if not stack:
                elapsed = (time.perf_counter() - started) * 1000
                with self.lock:
                    self.query_count += 1
                    row = self.row(*location) if location else None
                    if row is not None:
                        db = row.setdefault("db", {"count": 0, "elapsedMs": 0.0})
                        db["count"] += 1
                        db["elapsedMs"] += elapsed


def run_traced(file, roots, timeout_ms, include_libraries, operation, runner_file=__file__):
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

    def finish():
        trace.publish(outcome)
        if timer is not None:
            timer.cancel()
        else:
            signal.setitimer(signal.ITIMER_REAL, 0)

    atexit.register(finish)
    try:
        threading.settrace(trace.trace)
        threading.setprofile(trace.profile)
        sys.settrace(trace.trace)
        sys.setprofile(trace.profile)
        if operation(trace, file) is False:
            outcome = "error"
    except SystemExit as error:
        outcome = "completed" if error.code in (None, 0) else "error"
    except TraceError as error:
        trace.error = truncate(trace.scrub(str(error)), 500)
        outcome = "error"
    except BaseException as error:
        outcome = "error"
        sys.settrace(None)
        sys.setprofile(None)
        with trace.lock:
            if runner_file != __file__:
                trace.error = truncate(trace.scrub("{}: {}".format(type(error).__name__, error)), 500)
            if isinstance(error, SyntaxError) and error.filename and error.lineno:
                trace.exception(os.path.realpath(error.filename), error.lineno, error)
            else:
                traceback = error.__traceback__
                while traceback:
                    filename = trace.file_for(traceback.tb_frame.f_code.co_filename)
                    if filename:
                        trace.exception(filename, traceback.tb_lineno, error)
                    traceback = traceback.tb_next
    finally:
        sys.settrace(None)
        sys.setprofile(None)
        threading.settrace(None)
        threading.setprofile(None)
    return 0 if outcome == "completed" else 1


def main():
    return run_traced(*sys.argv[1:], lambda _, file: runpy.run_path(file, run_name="__main__"))


if __name__ == "__main__":
    sys.exit(main())
