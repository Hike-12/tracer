# InlineTrace

See runtime values beside your code in VS Code. For Python requests, follow the input through each file to the result.

## 30-second quickstart

1. In VS Code 1.100 or newer, run **Extensions: Install from VSIX…** and select `inlinetrace-0.4.0.vsix`.
2. Open a trusted workspace. For Python, use **Python: Select Interpreter** to select the environment where your app's dependencies are installed.
3. Start with the action that fits your code.

| Code | Start here |
| --- | --- |
| Flask | Click **Trace Request** above a route, or click **Start capture** in the InlineTrace sidebar and enter `flask --app app run`. |
| FastAPI | Click **Trace Request** above a route, or click **Start capture** and enter `uvicorn main:app --reload`. |
| Django | Click **Trace Request** above a supported view, or click **Start capture** and enter `python manage.py runserver`. |
| Python script | Open the saved script and press `Ctrl+Alt+T` on Windows or Linux, or `Cmd+Alt+T` on macOS. The Command Palette action is **InlineTrace: Run Active File**. |

Use your project's app module and server command. If you normally run a launcher script, enter that command under **Start capture** or run it in **Open tracing terminal**. Send your request from Postman or another HTTP client and select it in **Requests**. You can pause recording without stopping the server.

JavaScript and TypeScript use the same file shortcut and require Node.js 22.15 or newer. Hover over an inline value for details. Press `Esc` with the editor focused to clear the active trace, or run **InlineTrace: Clear Traces**.

## Inspect data at a line

Right-click a Python line and choose **InlineTrace: Show Data Shape Here**, or click **Show Data Shape** above a supported route. Select a variable name first to focus the sample on it.

**Data Story** is the default Inspector view. It shows the entry JSON, added, changed, and removed fields, and the sample at the selected line. It reads unsaved Python code and works while the server is stopped. A static story follows one inferred path. Matching runtime values appear separately under **Observed runtime value**.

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
