const { build } = require("esbuild");
const { readFile, readdir, writeFile } = require("node:fs/promises");
const path = require("node:path");

async function writeThirdPartyNotices(bundles) {
  const dependencies = new Set();
  for (const bundle of bundles) {
    for (const input of Object.keys(bundle.metafile.inputs)) {
      const absolute = path.resolve(input).split(path.sep).join("/");
      const marker = "/node_modules/";
      const boundary = absolute.lastIndexOf(marker);
      if (boundary === -1) continue;
      const start = boundary + marker.length;
      const [namespace, name] = absolute.slice(start).split("/");
      dependencies.add(absolute.slice(0, start) + (namespace.startsWith("@") ? `${namespace}/${name}` : namespace));
    }
  }

  const notices = await Promise.all([...dependencies].sort().map(async (directory) => {
    const metadata = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
    const files = await readdir(directory, { withFileTypes: true });
    const texts = await Promise.all(files.filter((file) => file.isFile() &&
      /^(?:licen[cs]e|copying|notice|thirdpartynotice)(?:[._-].*|text\.txt)?$/i.test(file.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async ({ name }) => `${name}\n\n${(await readFile(path.join(directory, name), "utf8")).trim()}`));
    return [`${metadata.name} ${metadata.version} (${metadata.license ?? "see upstream license"})`, ...texts].join("\n\n");
  }));
  await writeFile("media/THIRD_PARTY_NOTICES.txt", [
    "Third-party software bundled with InlineTrace", ...notices,
  ].join("\n\n===============================================================================\n\n") + "\n", "utf8");
}

const webview = {
  outdir: "media",
  bundle: true,
  platform: "browser",
  target: "chrome132",
  format: "iife",
  minify: true,
  legalComments: "linked",
  metafile: true,
};

Promise.all([build({
  entryPoints: { extension: "src/extension.ts", js_trace: "runners/js_trace.ts" },
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  external: ["vscode"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  metafile: true,
}), build({
  entryPoints: { inspector: "webview/inspector.mts" },
  ...webview,
}), build({
  ...webview,
  entryPoints: { diagram: "mermaid" },
  globalName: "InlineTraceDiagram",
})]).then(writeThirdPartyNotices).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
