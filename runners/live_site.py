"""Copied to a temporary sitecustomize.py for the tracing-enabled process."""

import json
import os
import sys


if "INLINETRACE_LIVE" in os.environ:
    runners = os.environ["INLINETRACE_RUNNERS"]
    sys.path.insert(0, runners)
    try:
        from live_trace import install

        install(json.loads(os.environ["INLINETRACE_LIVE"]))
    except Exception as error:
        raise SystemExit("InlineTrace could not start capture: {}".format(error)) from error
    finally:
        sys.path.remove(runners)
