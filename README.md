# InlineTrace

Give a Python function some JSON. See what changes at each line, including inside helpers in other files.

## Try it in VS Code

1. Install `inlinetrace-0.5.3.vsix` with **Extensions: Install from VSIX…** in VS Code 1.100 or newer. Use **Python: Select Interpreter** if your project has its own Python environment.
2. Click **Try with JSON** above a function, or open **InlineTrace** in the left sidebar and choose **Try the demo**. The demo opens with an input already filled in.
3. Choose **Play sample** to follow the values with **Next step**, or **Run to result** to see the returned JSON right away. In a run, **Final** jumps to the result and clicking a step opens its line in the editor.

The sample reader works with the server off. It follows supported Python operations on the data you give it. If the code needs a database, service, or helper the reader can't follow, it stops at that line. Use **Give sample return** to tell it what the call should return.

You can start at a function anywhere in a large file. The sample reader accepts Python files up to 4 MB and keeps up to 8,192 steps within a 2 MB step budget. If the history fills up, **Final** still shows the result when the sample finishes.

See the [guide with screenshots](./docs/guide.md) for a first run, changing a variable mid-function, and switching between saved runs.

## Record a real request

Open **InlineTrace**, then choose **Record requests → Start recording**. Enter your usual local command, such as `python start_market_dashboard.py`, `flask --app app run`, `uvicorn main:app`, or `python manage.py runserver`. Send a request in Postman and open it under **Runs**. **Pause recording** leaves the server running.

**Trace Request** and **Trace Test**, above supported Python routes or tests, run the real code in your development environment. **Run Active File** runs the saved Python, JavaScript, or TypeScript file with `Ctrl+Alt+T` (`Cmd+Alt+T` on macOS). Hover over an inline value for more detail. Press `Esc` in the editor to clear inline results. JavaScript and TypeScript require Node.js 22.15 or newer.

Use **More → Export trace** on a saved run to copy Markdown or save it to Downloads. **Copy Mermaid** gives you a top-to-bottom chart of the calls.

## Demo servers

The [demo](./demo) has 12 Python files. Its checkout server writes quotes to a local demo SQLite database. Its staff server reads those quotes. Both use Flask under Uvicorn. You can also use the same checkout function with JSON in InlineTrace while both servers are off.

```sh
python -m pip install -r demo/requirements.txt
python -B demo/start_shop.py
```

In another terminal, run `python -B demo/start_staff.py`. Send `POST http://127.0.0.1:8787/quotes` with the `input` from [demo/sample.json](./demo/sample.json). Then send `GET http://127.0.0.1:8788/quotes/1` for the first quote. The database lives in your system's temporary directory. Set `INLINETRACE_DEMO_DB` to a new path if you want a fresh demo database.

## Cursor Integration (No Plugin Needed)

Copy the body of [cursor/inlinetrace.mdc](./cursor/inlinetrace.mdc) into **Cursor Settings → User Rules**. It tells Cursor how to explain the data at a line and give you one way to verify it in InlineTrace. For a project skill, copy [cursor/SKILL.md](./cursor/SKILL.md) to `.cursor/skills/inlinetrace/SKILL.md`.

## Settings

| Setting | Default | What it changes |
| --- | --- | --- |
| `inlinetrace.runOnSave` | `false` | Run supported files on save. |
| `inlinetrace.maxValueLength` | `60` | Characters shown beside each line. Hover for more. |
| `inlinetrace.timeoutMs` | `5000` | File run time limit, in milliseconds. |
| `inlinetrace.pythonTargetTimeoutMs` | `15000` | Request and test time limit, in milliseconds. |
| `inlinetrace.includeLibraries` | `false` | Record package and library code on real runs. |
| `inlinetrace.pythonApp` | Empty | Set the Flask or ASGI app, such as `orders.main:app` or `orders.main:create_app()`. |
| `inlinetrace.djangoSettingsModule` | Empty | Set the Django settings module, such as `orders.settings`. |
| `inlinetrace.nodePath` | `node` | Node.js executable for JavaScript and TypeScript. |

[Build and release](./PUBLISH.md) · [MIT license](./LICENSE.txt)
