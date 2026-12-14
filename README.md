# InlineTrace

Paste a Flask URL and sample JSON to see what your handler would return. Step into helpers across files, inspect the values, and change the input to try another path. Samples stay on your machine and work with the app and database off.

## Try it in VS Code

1. In VS Code 1.100 or newer, run **Extensions: Install from VSIX…** and select `inlinetrace-0.6.3.vsix`. Open your project folder and choose Python 3.8 or newer. Samples use only the Python standard library.
2. Open **InlineTrace → Find Flask route** and paste a method and URL such as `POST {{baseUrl}}/api/orders/42?coupon=SAVE`. You can also click **Try route with JSON** above a handler or **Try with JSON** above a function.
3. Paste a sample body or choose **Use example** when available. **Format** indents pasted JSON. Choose **Play sample** to step through the code or **Run to result** to go straight to the response.

Use **←** and **→** to step, **Home** to start over, or **End** to jump to **Final**. Click **Steps** to make more room for JSON. You can collapse nested fields and still use **Copy JSON** to copy the whole selected value.

Press **Ctrl+Alt+P** (**⌘⌥P** on Mac) to turn InlineTrace off or on. You can also click **InlineTrace** in the status bar. The switch applies to this workspace and keeps your saved runs.

**Try the demo** opens a checkout across eight Python files. Change the first quantity from `2` to `3` with **Edit JSON**, then run it again. Expand **Changes from the previous run** to see why delivery became free.

If the code needs a database or service, choose **Give sample return** and supply the JSON the call should return. The reader evaluates supported Python operations without importing the app or sending a request. It skips decorators and middleware and stops at operations it cannot follow.

For long runs, choose **Calls only** or search **Steps** by file, function, variable, or line. The reader accepts Python files up to 4 MB each. It keeps up to 8,192 steps within a 2 MB step budget. **Final** still shows the result when a longer sample finishes.

If VS Code misses your interpreter, open Settings, search for `inlinetrace.pythonPath`, and paste the full path to your Python executable. Leave it blank to follow VS Code’s interpreter selection.

See the [guide with screenshots](./docs/guide.md) for a first run, changing a variable mid-function, and switching between saved runs.

## Record a real request

Open **InlineTrace**, then choose **Record requests → Start recording**. Enter your usual local command, such as `python start_market_dashboard.py`, `flask --app app run`, `uvicorn main:app`, or `python manage.py runserver`. Send a request in Postman and open it under **Runs**. **Pause recording** leaves the server running.

**Run real request…** and **Trace Test** execute your project code and can read or write your database. **Run Active File** runs the saved Python, JavaScript, or TypeScript file with `Ctrl+Alt+T` (`Cmd+Alt+T` on macOS). Hover over an inline value for more detail. Press `Esc` in the editor to clear inline results. JavaScript and TypeScript require Node.js 22.15 or newer.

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
