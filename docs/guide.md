# Use InlineTrace

## Start from a Postman URL

Open the Flask project folder in VS Code. Samples need Python 3.8 or newer. Leave the server off and keep your database disconnected.

1. Open **InlineTrace** in the sidebar and choose **Find Flask route**. You can also run **InlineTrace: Find Flask Route** from the Command Palette.
2. Paste a method and URL, such as `POST {{baseUrl}}/api/orders/42?coupon=SAVE`. You can type part of the path, handler name or filename instead. Pick the matching handler. InlineTrace drops the host and keeps the path and query.
3. Paste a sample body, such as `{"qty": 2}`, under **Input JSON**. Choose **Format** to indent a compact body. Leave it blank if the request has no body. When available, **Use example** suggests fields based on the Python code. Replace any guesses with your own values.
4. Choose **Play sample** to step through the code, or **Run to result** to see the HTTP status and response straight away.

If the handler reads headers, open **Extra inputs → Headers** and enter a JSON object such as `{"X-Region": "IN"}`. Use made-up credentials. No HTTP request is sent.

Already looking at the code? Click **Try route with JSON** above the handler. For an ordinary Python function, click **Try with JSON**. Both work with unsaved edits.

## Choose your Python interpreter

InlineTrace normally uses the interpreter selected in VS Code. If **Python: Select Interpreter** misses your environment, you can choose it just for InlineTrace.

1. In a terminal where your project’s Python works, run `python -c "import sys; print(sys.executable)"`.
2. Open VS Code Settings and search for `inlinetrace.pythonPath`. Paste the printed path, including `python.exe` on Windows. Choose the **Workspace** tab to apply it to this project only.
3. Try the sample again. Clear the setting to follow VS Code’s interpreter selection.

Samples work without Flask installed. Recording real requests and running tests use your project’s installed dependencies.

## Try a checkout in eight files

Choose **Try the demo** in the sidebar. The `POST /quotes` sample includes a cart, a catalog and a pretend save result. Choose **Play sample** or press `Ctrl+Enter` (`Cmd+Enter` on macOS).

The theme button starts in **Auto**, which follows VS Code. Click it to switch to **Cookie** (dark), **Crème** (light), or back to **Auto**.

Press **Ctrl+Alt+P** (**⌘⌥P** on Mac) to turn InlineTrace off or on. You can also click **InlineTrace** in the status bar or run **InlineTrace: Toggle On or Off** from the Command Palette. Turning it off hides inline values and stops new captures. The server stays up, saved runs stay available, and VS Code remembers the switch for this workspace.

![The POST /quotes route and its sample cart side by side in VS Code](./images/input.png)

Use **Next step** and **Back** or the **←** and **→** keys to move through the run. **Home** returns to the first step and **End** jumps to the result.

Click **Steps** to show or hide the list. Select a row to open its source line. Inside the list, **↑** and **↓** move the focus and **Enter** opens the selected step. In a narrow split, the list closes when you pick a step.

Choose a variable in the value picker to follow it, or choose **All values**. Changed fields are highlighted in the JSON. Click the arrow beside an object or array to fold it. It stays folded as you step, and its row lights up if a field inside changes. **Copy JSON** includes folded fields in the selected value.

| To see | Choose |
| --- | --- |
| Assignments and decisions | **Changes** |
| Which functions receive and return data | **Calls only** |
| Every recorded line, including unchanged values | **All lines** |

On long runs, type a function, file, variable, or line number in the search box under **Steps**. Press Enter to open the first match. Try `pricing.py:9` in the demo. The first item costs 1,250 cents each, so the line total for two is 2,500 cents.

![A pricing step with the Python source and the JSON for one item](./images/step.png)

**Final** jumps to the result from any step. The first cart totals **6,728 cents**. Choose **Edit JSON**, change the first `qty` from `2` to `3`, then choose **Run to result**. The total becomes **7,806 cents**. You can also choose **Cancel edits** to discard your changes and return to the same step.

Open **Changes from the previous run**. Delivery drops from 250 cents to zero. Select **First different condition** to see the check in `delivery.py` that gave you free delivery. Use **Runs** to reopen the earlier cart. To test a rejected order, set `items` to `[]` and run again. The route returns 422.

![The comparison shows the changed quantity, free delivery, and new total](./images/result.png)

## When the code needs a database

The reader stops before a call it cannot follow. Click **Give sample return**. InlineTrace fills in the call name and selects `null`. Replace that value with the result the next line needs. For a lookup, try a fake row.

```json
{
  "orders.repo.fetch": {
    "id": 42,
    "total": 28,
    "customer": { "name": "Asha" }
  }
}
```

Run again. The sample can read `order["total"]` or `order.customer.name` from this return. Edit the return to `null` to try a missing row. Each call with that name gets a fresh copy. The skipped call performs no writes. If it normally changes other variables, set those values explicitly.

## Start inside a function

- **Try a function.** Click **Try with JSON** above a Python function. For one argument, paste its value directly. For several arguments, choose **Named arguments** and paste an object such as `{"order": {"items": [1, 2]}, "discount": 10}`. **Use example** gives you a starting point.
- **Change a variable at a line.** Open **Extra inputs**. Enter a line in this function under **Set variables before line** and add values such as `{"discount": 10}`. The value is set the first time that line is reached, before that line runs. To start with a variable selected, highlight its name in the editor and right-click **InlineTrace: Try with JSON**.

For the same demo starting from a function, open `demo/shop/pipeline.py` and click **Try with JSON** above `build_quote`. Use `input` from [demo/sample.json](../demo/sample.json) as the `cart` argument and paste its `returns` object into **Extra inputs → Sample returns for skipped calls**. This path covers seven files and returns the same quote.

## What stays local

InlineTrace keeps up to 100 runs in VS Code's local storage. **Runs** lets you open or delete them. Editable inputs, headers and sample returns stay in the open panel. Closing it clears those drafts. Saved traces include captured values with recognized secrets masked. Use synthetic data and check **More → Export trace** output before sharing.

The local reader follows supported Python operations, including basic collections, conditions, loops, comprehensions and calls to local helpers. It reads literal Flask routes, blueprint registrations, and common class-based views. It never imports your app or runs its startup code, decorators, middleware, authentication hooks or database connections. Those can change a real response. Dynamic route registration and custom converters may require starting at a function instead.

Large values can be shortened. The reader keeps up to 8,192 steps within a 2 MB step budget. If a sample finishes after that budget fills, **Final** still shows the result.

To see an inferred shape without supplying input, right-click a Python line and choose **InlineTrace: Show Data Shape Here**. The example comes from one path through the source. If a recorded run has a matching value for that line, it appears under **Recorded value**.

## Record a request when you want the real server

**Run real request…**, **Record requests**, **Trace Test** and **Run Active File** execute project code. Only use them when the app is allowed to read or write its database.

Choose **Record requests → Start recording**. Enter your normal server command and send a request from Postman. Open the request in **Runs**. You can pause and resume from the same menu. **Open tracing terminal** lets you enter the startup command yourself.

To try both demo servers, install the [demo requirements](../demo/requirements.txt), then start `python -B demo/start_shop.py` and `python -B demo/start_staff.py` in separate terminals. The shop runs on port **8787** and the staff app on **8788**.

1. Send **POST** to `http://127.0.0.1:8787/quotes` with the `input` object from [demo/sample.json](../demo/sample.json) as its JSON body.
2. Send **GET** to `http://127.0.0.1:8788/quotes/1` for the first quote. The staff app uses the numeric part of the returned quote ID.
3. Open the saved run for the server you recorded. A real request uses the real demo database. A JSON sample uses the returns supplied in **Extra inputs**.
