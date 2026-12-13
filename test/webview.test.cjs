const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright-core");
const { loadInspector } = require("../tests/loadInspector.cjs");

const root = path.resolve(__dirname, "..");
const file = path.join(root, "demo", "shop", "pricing.py");
const form = { id: "sample", file, line: 1, endLine: 17, name: "price_items",
  parameters: [{ name: "items", required: true }] };
const value = data => ({ summary: JSON.stringify(data), preview: JSON.stringify(data) });
const cart = qty => ({ items: [{ sku: "A", qty }], total: qty * 10 });
const replay = {
  id: "checkout", title: "POST /quotes", kind: "sample", roots: [root], state: "completed",
  source: form, notes: [], input: cart(1), output: cart(2), status: 201,
  steps: [
    { kind: "call", title: "Enter price_items", file, line: 1, callId: 1, values: { cart: value(cart(1)) } },
    { kind: "line", title: "Update cart", file, line: 2, callId: 1, values: { cart: value(cart(2)) } },
    ...Array.from({ length: 6_000 }, (_, i) => ({
      kind: "line", title: "Set price " + i, file, line: i + 3, callId: 1, values: { price: value(i) },
    })),
  ],
};

test("Offline playback in a wide editor and a narrow split", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "inlinetrace-ui-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = name => pathToFileURL(path.join(root, "media", name)).href;
  const html = loadInspector().inspectorHtml(media("inspector.js"), media("inspector.css"), "file:",
    "test-nonce", media("activity.svg"));
  const entry = path.join(dir, "inspector.html");
  await fs.writeFile(entry, html);
  const executablePath = process.env.INLINETRACE_BROWSER;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, reducedMotion: "reduce", viewport: { width: 820, height: 700 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (request.url().startsWith("http")) errors.push(request.url()); });
  await page.addInitScript(() => {
    window.messages = [];
    window.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage: msg => window.messages.push(msg) });
    document.addEventListener("securitypolicyviolation", event => window.messages.push({ type: "blocked", url: event.blockedURI }));
  });
  await page.goto(pathToFileURL(entry).href);
  await page.waitForFunction(() => window.messages.some(msg => msg.type === "ready"));
  const button = name => page.getByRole("button", { name, exact: true });
  const lastMessage = type => page.evaluate(type => window.messages.findLast(msg => msg.type === type), type);
  const snapshot = data => page.evaluate(data => {
    window.dispatchEvent(new MessageEvent("message", { data }));
  }, { type: "snapshot", form, ...data });
  const title = page.locator("#step-title");
  const input = page.getByLabel("Input JSON", { exact: true });
  const steps = page.locator("#step-list");
  const active = steps.locator("#steps [tabindex='0']");
  const position = () => active.evaluate(el => Number(el.parentElement.getAttribute("aria-posinset")));

  await t.test("validate and format a pasted body without silently changing the request", async () => {
    await snapshot({ inputOpen: true });
    await input.fill("{");
    await button("Run to result").click();
    assert.equal(await input.getAttribute("aria-invalid"), "true");
    assert.equal(await lastMessage("play-sample"), undefined);
    await input.fill('{"id":9007199254740993,"qty":2}');
    await button("Format").click();
    const formatted = '{\n  "id": 9007199254740993,\n  "qty": 2\n}';
    assert.equal(await input.inputValue(), formatted);
    const history = paused => page.evaluate(paused => {
      window.dispatchEvent(new MessageEvent("message", {
        data: { type: "history", saved: { paused, state: "stopped", runs: [] } },
      }));
    }, paused);
    await history(true);
    assert(await button("Run to result").isDisabled());
    await input.press("Control+Enter");
    assert.equal(await lastMessage("play-sample"), undefined);
    await button("Turn on").click();
    assert(await lastMessage("resume-tracing"));
    await history(false);
    assert.equal(await input.inputValue(), formatted);
    assert(await button("Turn on").isHidden());
    await input.press("Control+Enter");
    assert.equal((await lastMessage("play-sample")).input, formatted);
  });

  await t.test("follow changes inside a folded array and copy its complete value", async () => {
    await snapshot({ replay, position: "first" });
    await page.keyboard.press("ArrowRight");
    assert.equal(await title.innerText(), "Enter price_items");
    await button("Collapse items").click();
    await button("Next step").click();
    assert.equal(await title.innerText(), "Update cart");
    assert(await button("Expand items").isVisible());
    assert.match(await page.locator("#changes").innerText(), /cart\.items\[0\]\.qty/);
    assert.equal(await page.locator("#value .json-changed").count(), 3);
    await button("Copy JSON").click();
    assert.deepEqual(JSON.parse((await lastMessage("copy-value")).text), cart(2));
    await button("Edit JSON").click();
    await snapshot({ inputOpen: true, draft: { run: replay.id, input: { input: "{}", returns: "{}" } } });
    await input.fill('{"qty":3}');
    await button("Cancel edits").click();
    assert(await lastMessage("cancel-edit"));
    await snapshot({ replay });
    assert.equal(await title.innerText(), "Update cart");
    assert(await button("Expand items").isVisible());
  });

  await t.test("navigate across a page boundary without skipping or rendering thousands of steps", async () => {
    await page.keyboard.press("End");
    assert.equal(await title.innerText(), "Result");
    assert(await steps.locator(".step-link").count() <= 40);
    const first = Number(await steps.locator("#steps li").first().getAttribute("aria-posinset"));
    await button("Show earlier steps").click();
    assert.equal(await position(), first - 1);
    await active.press("Home");
    assert.equal(await position(), 1);
    await button("Show later steps").click();
    assert.equal(await position(), 41);
    await active.press("ArrowUp");
    assert.equal(await position(), 40);
    await active.press("End");
    assert.equal(await position(), replay.steps.length + 2);
    await page.locator("#step-toggle").click();
    assert(await steps.isHidden());
  });

  await t.test("find a source line from a narrow dark panel and jump back to the result", async () => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.body.classList.add("vscode-dark"));
    await page.locator("#step-toggle").click();
    const search = page.getByLabel("Find a step");
    await search.fill("5999");
    await search.press("Enter");
    assert.equal(await title.innerText(), "Set price 5996");
    assert(await steps.isHidden());
    await button("Final").click();
    assert.equal(await title.innerText(), "Result");
    await page.setViewportSize({ width: 258, height: 640 });
    await page.evaluate(() => {
      const runs = Array.from({ length: 100 }, (_, i) => ({
        id: String(i), kind: "sample", label: "POST /quotes", date: Date.now(), status: "HTTP 201",
      }));
      window.dispatchEvent(new MessageEvent("message", { data: { type: "history", saved: { state: "on", runs } } }));
    });
    await button("Back").click();
    assert.equal(await title.innerText(), "Set price 5999");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await lastMessage("blocked"), undefined);
    assert.deepEqual(errors, []);
  });
});
