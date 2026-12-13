---
name: inlinetrace
description: Follow request data through Flask, FastAPI, or Django code to a selected line. Use for sample JSON, field changes, InlineTrace verification in VS Code, or interpreting an exported trace.
---

# Trace the data to a line

When asked “what does this data look like here?” or “how do I trace this in InlineTrace?”, give a **Sample JSON** data story and one exact **Open in InlineTrace** action.

1. Anchor the answer to the requested `file:line` and variable. Follow calls back to the entry route or script. Check blueprint, router, and URL prefixes to resolve the registered path.
2. Build sample input from request reads and Pydantic, TypedDict, or dataclass fields. Use model or SQLAlchemy column types for inferred data. Mark unknown fields and branch choices. Use `***` for secrets and placeholders for any required credentials.
3. List the relevant calls and mutations in order with `file:line` references. Mark fields `+` added, `~` changed, or `-` removed. Show the final sample as JSON. Label values from an attached trace as **Observed** and keep those separate from inferred samples.
4. Give one action suited to the question. Use the actual file, line, variable, or route from the code.

| What to verify | Action in VS Code |
| --- | --- |
| A function with your own JSON | Click **Try with JSON** above the function. Give the exact JSON to paste and any sample return for a database or service call. Choose **Play sample** for the steps or **Run to result** for the returned value. |
| Shape at a line | Select the variable on the target line, then right-click and choose **InlineTrace: Show Data Shape Here**. **Sample JSON** shows an example. **Recorded value** shows what a matching trace saw. The sample also works with unsaved code and the server stopped. |
| A Flask route without running the app | Choose **InlineTrace → Find Flask route**, paste a method and path like `POST /orders/42` and pick the handler. Enter `{"quantity":2}` under **Input JSON**. Choose **Play sample** or **Run to result**. Use **Give sample return** for a database lookup. |
| A real HTTP request with permission to run the app | Click **Run real request…** above the route. Supply the method, mounted path, **Path parameters**, **Query string**, **Headers** and **JSON body** as needed. Choose **Send request**. The framework test client runs application code and can read or write the database. |
| A request already captured from Postman | Click the exact entry in **InlineTrace → Runs**. To record a new request, first launch the server with **Record requests → Start recording** or **Open tracing terminal**, then send the request normally. |
| A standalone script | With the saved file active, press `Ctrl+Alt+T` on Windows or Linux or `Cmd+Alt+T` on macOS (**InlineTrace: Run Active File**). Hover the target line for recorded values. |

Click a step to go to its source line. **More → Export trace** copies Markdown or saves a `.md` file under Downloads. Read its input, steps, response, and error when available.

## Cursor User Rules setup

1. In **Cursor Settings**, find **User Rules**.
2. Paste the **InlineTrace** section from [inlinetrace.mdc](https://github.com/Hike-12/tracer/blob/main/cursor/inlinetrace.mdc) into a new user rule, leaving the YAML frontmatter out.
3. Save it and ask your next data-shape question in Cursor. No Cursor plugin is needed.
