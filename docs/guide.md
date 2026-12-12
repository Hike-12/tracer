# Use InlineTrace

## Start with the demo

Open **InlineTrace** in the VS Code sidebar, then choose **Try the demo**. The cart JSON is already filled in. Choose **Play sample** to follow the values, or **Run to result** to see the returned JSON straight away. The demo works with the Python interpreter alone.

The theme button starts in **Auto**, which follows VS Code. Click it to switch to **Cookie** (dark), **Crème** (light), or back to **Auto**.

![The cart JSON ready to play beside the Python function in VS Code](./images/input.png)

**Next step** and **Back** move through the run. The value picker lets you follow one variable or view all the values at a step. Click a row in **Steps** to open its source line, including in another file. With a keyboard, use the up and down arrows in the list and press Enter to open a step. In a narrow split, expand **Steps** to see the list and turn on **All lines** if you want to include lines where no value changed.

![A pricing step with the Python source, changed fields, and the JSON value](./images/step.png)

**Final** jumps to the returned JSON from any step. The demo cart totals **6728 cents**. Choose **Edit JSON**, change the Canvas bag quantity from `2` to `3`, and choose **Run to result**. The result should be **7806 cents**. Use the value picker to see just the `totals`, or open **Runs** to return to the first sample.

![The final JSON and two saved sample runs](./images/result.png)

## Use your own code

- **Try a function.** Click **Try with JSON** above a Python function. For one argument, paste its value directly. For several arguments, choose **Named arguments** and paste an object such as `{"order": {"items": [1, 2]}, "discount": 10}`. **Use example** gives you a starting point.
- **Change a variable at a line.** Open **Extra inputs**. Enter a line in this function under **Set variables before line** and add values such as `{"discount": 10}`. The value is set the first time that line is reached, before that line runs. To start with a variable selected, highlight its name in the editor and right-click **InlineTrace: Try with JSON**.
- **Skip a database or service call.** When the sample stops at a call, click **Give sample return**. Enter the JSON the call should return, then play again. For example, `{"orders.repo.save": {"id": 42}}` replaces the entire call and its side effects. If the application normally changes data in place inside that call, pass the data you need as an input or set it at a line after the call.
- **Keep or delete a run.** InlineTrace keeps up to 100 runs in VS Code's local storage. Use the **Runs** menu or sidebar to open or delete them. Use **More → Export trace** to keep a Markdown copy. The editable JSON stays in the open panel. History stores the captured values with recognized secrets masked.

**Try with JSON** reads supported expressions from Python source, including unsaved edits. It follows imports to local functions and static methods. It supports data operations such as dictionary and list edits, conditions, loops, comprehensions and common built-ins. The app, its decorators, and its imports are never started by the sample reader. It stops when it reaches an operation it cannot follow, and shows the steps it could follow.

To see an inferred shape without supplying input, right-click a Python line and choose **InlineTrace: Show Data Shape Here**. The example comes from one path through the source. If a recorded run has a matching value for that line, it appears under **Recorded value**.

## Record a request when you want the real server

Choose **Record requests → Start recording**. Enter your normal server command and send a request from Postman. Open the request in **Runs**. You can pause and resume from the same menu. **Open tracing terminal** lets you enter the startup command yourself.

To try both demo servers, install the [demo requirements](../demo/requirements.txt), then start `python -B demo/start_shop.py` and `python -B demo/start_staff.py` in separate terminals. The shop runs on port **8787** and the staff app on **8788**.

1. Send **POST** to `http://127.0.0.1:8787/quotes` with the `input` object from [demo/sample.json](../demo/sample.json) as its JSON body.
2. Send **GET** to `http://127.0.0.1:8788/quotes/1` for the first quote. The staff app uses the numeric part of the returned quote ID.
3. Open the saved run for the server you recorded. A real request uses the real demo database. A JSON sample uses the returns supplied in **Extra inputs**.
