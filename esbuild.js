const { build } = require("esbuild");

build({
  entryPoints: { extension: "src/extension.ts", js_trace: "runners/js_trace.ts" },
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  external: ["vscode"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
