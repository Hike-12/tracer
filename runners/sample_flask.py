"""Data-only models of common Flask request and response operations."""

import json
import re
from copy import deepcopy
from http import HTTPStatus
from urllib.parse import parse_qsl, unquote, urlsplit

from sample_source import StopSample


CONVERTERS = {
    "string": (r"[^/]+", str),
    "int": (r"\d+", int),
    "float": (r"\d+\.\d+", float),
    "path": (r"[^/].*?", str),
    "uuid": (r"[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}", str.lower),
}


def path_parameters(rule, path):
    parts = []
    parameters = {}
    end = 0
    for token in re.finditer(r"<(?:(\w+):)?([^\W\d]\w*)>", rule):
        kind = token[1] or "string"
        name = token[2]
        if kind not in CONVERTERS or name in parameters:
            raise StopSample("This URL uses a custom converter. Try the view as a function.", kind="input")
        pattern, convert = CONVERTERS[kind]
        parts.extend([re.escape(rule[end:token.start()]), f"(?P<{name}>{pattern})"])
        parameters[name] = convert
        end = token.end()
    parts.append(re.escape(rule[end:]))
    match = re.fullmatch("".join(parts), path)
    if not match or "<" in path or ">" in path:
        raise StopSample(f"Enter a URL that matches {rule}. Replace each parameter with a value.", kind="input")
    try:
        return {name: convert(match[name]) for name, convert in parameters.items()}
    except ValueError:
        raise StopSample("Check the values in the URL.", kind="input") from None


class Fields(dict):
    """Keep all query values while normal dict access sees the first one."""

    def __init__(self, pairs, *, headers=False):
        super().__init__()
        self.headers = headers
        self.multiple = {}
        for name, value in pairs:
            key = self.key(name)
            self.multiple.setdefault(key, []).append(value)
            self.setdefault(key, value)

    def key(self, name):
        return name.title() if self.headers and isinstance(name, str) else name

    def __contains__(self, name):
        return super().__contains__(self.key(name))

    def __getitem__(self, name):
        return super().__getitem__(self.key(name))

    def get(self, key, default=None, type=None):
        if key not in self:
            return default
        try:
            return self[key] if type is None else type(self[key])
        except (TypeError, ValueError):
            return default

    def getlist(self, key, type=None):
        result = []
        for value in self.multiple.get(self.key(key), []):
            try:
                result.append(value if type is None else type(value))
            except (TypeError, ValueError):
                continue
        return result

    def to_dict(self, flat=True):
        return dict(self) if flat else {key: list(values) for key, values in self.multiple.items()}

    def items(self, multi=False):
        if multi:
            return ((key, value) for key, values in self.multiple.items() for value in values)
        return super().items()


class Request:
    def __init__(self, route, body, raw, headers):
        try:
            url = urlsplit(re.sub(r"^\{\{[^{}]+\}\}", "", route["url"].strip()))
            if url.scheme not in ("", "http", "https") or not url.path.startswith("/"):
                raise ValueError
            self.path = unquote(url.path, errors="strict")
            query = parse_qsl(url.query, keep_blank_values=True, max_num_fields=1500)
        except (ValueError, UnicodeError):
            raise StopSample("Paste a URL or a path starting with /.", kind="input") from None
        self.method = route["method"]
        self.view_args = path_parameters(route["path"], self.path)
        self.args = Fields(query)
        if not isinstance(headers, dict) or any(not isinstance(v, str) for v in headers.values()):
            raise StopSample("Enter headers as a JSON object with text values.", kind="input")
        self.headers = Fields(headers.items(), headers=True)
        if raw and "Content-Type" not in self.headers:
            self.headers = Fields([*headers.items(), ("Content-Type", "application/json")], headers=True)
        content_type = self.headers.get("Content-Type", "").partition(";")[0].lower().strip()
        self.is_json = content_type == "application/json" or (
            content_type.startswith("application/") and content_type.endswith("+json"))
        self.body = body
        self.raw = raw.encode("utf-8")
        self.cached = False
        self.consumed = False

    def inputs(self):
        result = {}
        if self.view_args:
            result["path"] = self.view_args
        if self.args:
            result["query"] = {key: values[0] if len(values) == 1 else values
                               for key, values in self.args.multiple.items()}
        if self.raw:
            result["body"] = self.body
        return result

    def get_data(self, cache=True, as_text=False, parse_form_data=False):
        data = b"" if self.consumed else self.raw
        if cache:
            self.cached = True
        elif not self.cached:
            self.consumed = True
        return data.decode("utf-8") if as_text else data

    def get_json(self, force=False, silent=False, cache=True):
        if not (self.is_json or force):
            if silent:
                return None
            raise StopSample("This route expects a JSON body. Enter JSON and use Content-Type application/json.", kind="input")
        if not self.get_data(cache=cache):
            if silent:
                return None
            raise StopSample("This route needs a JSON body.", kind="input")
        return self.body if cache else json.loads(self.raw)

    def attribute(self, name):
        if name == "json":
            return self.get_json()
        if name == "data":
            return self.get_data()
        if name == "values":
            return self.args
        if name == "form":
            return Fields([])
        if name in ("args", "headers", "path", "method", "is_json", "view_args"):
            return getattr(self, name)
        raise StopSample(f"The sample can't read request.{name}.")


def http_status(name):
    member = name[len("http.HTTPStatus."):]
    if member.endswith(".value"):
        member = member[:-len(".value")]
    if member not in HTTPStatus.__members__:
        raise StopSample(f"The sample can't read {name}.")
    return HTTPStatus[member].value


class Response:
    def __init__(self, body):
        # Flask encodes the response immediately. Later edits to the original
        # dictionary, or to a value from get_json(), can't change its contents.
        self.body = deepcopy(body)
        self.status = 200

    def get_json(self):
        return deepcopy(self.body)

    def set_status(self, status):
        if isinstance(status, str) and status.partition(" ")[0].isdigit():
            status = int(status.partition(" ")[0])
        if type(status) is not int or not 100 <= status < 600:
            raise StopSample("The view returned an invalid HTTP status.", kind="error")
        self.status = status

    @classmethod
    def jsonify(cls, *args, **kwargs):
        if args and kwargs:
            raise TypeError("jsonify accepts either positional or named values")
        if kwargs:
            return cls(kwargs)
        return cls(list(args) if len(args) > 1 else args[0] if args else None)

    @classmethod
    def make(cls, *args):
        value = args[0] if len(args) == 1 else args
        status = None
        if isinstance(value, tuple):
            if len(value) not in (2, 3):
                raise StopSample("Return a body, a status code and optional headers.", kind="error")
            if len(value) == 3 or not isinstance(value[1], (dict, tuple, list)):
                status = value[1]
            value = value[0]
        if not isinstance(value, (Response, dict, list, str, bytes)):
            raise StopSample("This view didn't return a supported Flask response.", kind="error")
        response = value if isinstance(value, Response) else cls(value)
        if status is not None:
            response.set_status(status)
        return response
