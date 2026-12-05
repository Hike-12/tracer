const { build } = require("esbuild");

Promise.all([build({
  entryPoints: { extension: "src/extension.ts", js_trace: "runners/js_trace.ts" },
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  external: ["vscode"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
}), build({
  entryPoints: { inspector: "webview/inspector.mts" },
  outdir: "media",
  bundle: true,
  platform: "browser",
  target: "chrome132",
  format: "iife",
  minify: true,
  legalComments: "linked",
})]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
