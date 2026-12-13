const { buildSync } = require("esbuild");
const os = require("node:os");
const path = require("node:path");
const { Script } = require("node:vm");

const source = buildSync({
  entryPoints: [path.join(__dirname, "inspector.entry.ts")],
  write: false, bundle: true, platform: "node", external: ["vscode"],
}).outputFiles[0].text;
const inspectorScript = new Script(`(function(require, module, exports) { ${source}\n})`);

exports.loadInspector = function loadInspector(vscode = {}, home) {
  const module = { exports: {} };
  inspectorScript.runInThisContext()((name) => {
    if (name === "vscode") return vscode;
    if (name === "node:os" && home) return { ...os, homedir: () => home };
    return require(name);
  }, module, module.exports);
  return module.exports;
};
