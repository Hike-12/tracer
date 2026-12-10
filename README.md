# InlineTrace

Send a request from Postman and see which lines ran, what changed, and what your API returned.

## 30-second quickstart

In VS Code 1.100 or newer, install `inlinetrace-0.4.1.vsix` with **Extensions: Install from VSIX…**. Open your project and select the Python environment you use to run it.

1. Open **InlineTrace** in the left sidebar and click **Start capture**.
2. Enter your usual server command, such as `python start_market_dashboard.py`, `flask --app app run`, `uvicorn main:app --reload`, or `python manage.py runserver`.
3. Send a request from Postman. Click it under **Requests** to follow its data through your files.

**Pause capture** leaves the server running. The sidebar keeps the latest 100 requests. Click an older request to stay on it, or the newest one to follow incoming requests. Delete a request in the sidebar or use **Export Trace Logs** to keep a copy. To start your server by hand, choose **Open tracing terminal** and run your command there.

**Tracing a script?** Open the saved file and press `Ctrl+Alt+T` (`Cmd+Alt+T` on macOS), or run **InlineTrace: Run Active File**. This works for Python, JavaScript, and TypeScript. JavaScript and TypeScript require Node.js 22.15 or newer. Hover over a value for details or press `Esc` in the editor to clear the trace.

## Inspect data at a line

Right-click a Python line and choose **InlineTrace: Show Data Shape Here**, or click **Show Data Shape** above a supported route. Select a variable name first to focus the sample on it.

**Data Story** opens first. It shows the input, the fields that changed, and the value at your line. **Sample JSON** is an example built from the code and works with the server stopped or the file unsaved. **Recorded value** comes from a matching trace. Large collections show a preview. Large integer IDs are shown as text to preserve their digits.

Open **Flow** to see the call diagram and runtime details. For request traces, **Response**, **SQL**, and **Exception** are available there. Use **Export Trace Logs** to copy Markdown or save a `.md` file under Downloads. Review the export before sharing it.

## Trace one request or test

**Trace Request** uses your framework's test client. For `POST /orders/{order_id}`, enter `{"order_id":42}` under **Path parameters** and `{"quantity":2}` under **JSON body**, then choose **Send request**. Supply query parameters or headers if the route needs them.

Click **Trace Test** above a Pytest test to trace the functions it calls. Requests and tests use the app's normal database and filesystem access, so select your development configuration.

## Cursor Integration (No Plugin Needed)

Edit your code in Cursor and inspect the same workspace in VS Code with InlineTrace.

1. In **Cursor Settings**, find **User Rules**.
2. Paste the **InlineTrace** section from [cursor/inlinetrace.mdc](./cursor/inlinetrace.mdc) into a new user rule, leaving the YAML frontmatter out.
3. Save it, then ask “what does this data look like here?” Cursor should give a sample JSON story and one exact action to verify it in VS Code.

For a project skill, copy [cursor/SKILL.md](./cursor/SKILL.md) to `.cursor/skills/inlinetrace/SKILL.md` in your app repository. To use the `.mdc` as a project rule, copy it to `.cursor/rules/inlinetrace.mdc`.

## Settings

| Setting | Default | What it changes |
| --- | --- | --- |
| `inlinetrace.runOnSave` | `false` | Traces each saved Python, JavaScript, or TypeScript file on save. |
| `inlinetrace.maxValueLength` | `60` | Limits inline preview length from 1 to 240 characters. Split editors use shorter previews. |
| `inlinetrace.timeoutMs` | `5000` | Time limit for a file trace in milliseconds. |
| `inlinetrace.pythonTargetTimeoutMs` | `15000` | Time limit for a Python request or test trace, including startup or collection. |
| `inlinetrace.includeLibraries` | `false` | Records library calls for the **Include Packages** filter. |
| `inlinetrace.pythonApp` | Empty | Overrides Flask or ASGI app discovery with a value like `orders.main:app` or `orders.main:create_app()`. |
| `inlinetrace.djangoSettingsModule` | Empty | Overrides Django settings discovery with a module like `orders.settings`. |
| `inlinetrace.nodePath` | `node` | Selects the Node.js executable for JavaScript and TypeScript tracing. |

See [PUBLISH.md](./PUBLISH.md) for packaging and release instructions. InlineTrace is available under the [MIT license](./LICENSE.txt).
