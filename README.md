# InlineTrace

See what your Python, JavaScript, and TypeScript code did on each line. InlineTrace shows values, loop counts, timings, and exceptions beside the source. Hover over a line to expand its values.

## Install

Use VS Code 1.100 or newer. Open the Command Palette and choose **Extensions: Install from VSIX...**, or run this command from the folder containing the package.

```sh
code --install-extension inlinetrace-0.3.1.vsix
```

Python tracing uses the selected Python interpreter. JavaScript and TypeScript tracing require Node.js 22.15 or newer on your PATH. Set `inlinetrace.nodePath` if VS Code needs a specific Node executable.

## Trace requests from Postman

1. Click the **InlineTrace** icon in the Activity Bar. Choose **Start capture** and enter your normal command, such as `python start_market_dashboard.py`, `uvicorn main:app --reload`, `flask --app app run`, or `python manage.py runserver`. InlineTrace uses the selected Python interpreter and remembers the command. Use **Change Server Command** in the Requests view menu to edit it.
2. If you prefer typing commands in a shell, choose **Open tracing terminal** in the sidebar. Activate your usual environment there if needed, then start or restart the server with your normal command. InlineTrace detects Uvicorn, Flask, and Django servers as they start.
3. Send requests to the local address from Postman. Finished requests appear in the sidebar. Click one to open its **Timeline**, including input values, line changes, returns, and source links. **Response**, **SQL**, and **Exception** show details for that request.
4. **Pause capture** keeps the server running. **Resume capture** records new requests. Stop the server from its terminal when you're done.

InlineTrace keeps the latest 100 finished requests in VS Code's local workspace storage. Delete a request with its row's delete button, use **Clear** to empty the list, or export the selected request as Markdown with **Export Trace Logs**. The timeline marks requests that exceed the capture limit.

After a source file changes, the saved timeline remains available. Run the request again to get inline values and source links for the current file.

## Trace a file

1. Open a saved file in a workspace you trust.
2. Press `Ctrl+Alt+T` on Windows or Linux, or `Cmd+Alt+T` on macOS. You can also run **InlineTrace: Run Active File** from the Command Palette.
3. Hover over a traced line to inspect its values, loop samples, or timings. Open another file reached during the run to see its trace.
4. Press `Esc` with the editor focused to clear the run. Closing the last tab for a file clears its inline previews.

For example, save and trace this Python file. The loop body shows five executions and the final total.

```python
total = 0
for number in range(1, 6):
    total += number
```

## Trace a request or test

Right-click a line in a Python function and choose **InlineTrace: Show Data Shape Here**. Select a variable name first to focus the sample on it. **Data Story** follows imports and supported calls back to a route, shows a sample input, and lists field changes through the selected line. It reads unsaved Python buffers, so it can work while the server is stopped. Values from an existing trace appear separately as observed runtime values.

Static results describe one inferred path. Conditions, loop iterations, and calls resolved at runtime can affect the actual result. Use the **Flow** tab for the call diagram and detailed trace panels.

- Select **Trace Request** above a FastAPI, Starlette, Flask, or Django endpoint. Set the path parameters, query string, headers, and JSON body you need, then choose **Send request**. The framework's test client runs the request without a separate server.
- Select **Trace Test** above a Pytest test to run that test and trace the functions it calls. Install the framework or test dependencies in the Python environment selected in VS Code.

For `GET /orders/{order_id}`, enter `{"order_id":42}` under **Path parameters** to trace a request for order 42.

Requests and tests run your code with its normal filesystem and database access. Choose a development configuration for code that writes data.

## Inspect or export a run

Open **InlineTrace: Open Flow Inspector** from the Command Palette or the status bar. Click a participant or arrow to jump to its source. The diagram works offline. For an HTTP request, use the **Response** tab to read the body and **SQL** to see the statements executed during the request.

Use **Export Trace Logs** to copy Markdown to your clipboard or save it under Downloads. InlineTrace masks values for recognized secret names. Review a trace before sharing it outside your workspace.

## Settings

| Setting | Default | What it changes |
| --- | --- | --- |
| `inlinetrace.maxValueLength` | `60` | Limits inline preview length. Split editors use shorter previews. |
| `inlinetrace.runOnSave` | `false` | Runs the saved file after each save. |
| `inlinetrace.timeoutMs` | `5000` | Sets the time limit for a file trace. |
| `inlinetrace.pythonTargetTimeoutMs` | `15000` | Sets the time limit for a Python request or test trace. |
| `inlinetrace.includeLibraries` | `false` | Records library calls for the inspector's **Include Packages** filter. |
| `inlinetrace.pythonApp` | Empty | Sets a Flask or ASGI entrypoint such as `orders.main:app`. |
| `inlinetrace.djangoSettingsModule` | Empty | Sets the Django settings module, such as `orders.settings`. |

See [PUBLISH.md](./PUBLISH.md) for release instructions.

## License

InlineTrace is available under the [MIT license](./LICENSE.txt). Bundled dependencies retain their own licenses.
