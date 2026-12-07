// Builds what @daemon/openui ships in ../lib, so nothing is built where daemon runs:
//   renderer.js / renderer.css  the card page's code (React 19 + OpenUI), posted into each show_ui iframe
//   renderer.js.LEGAL.txt       the bundled packages' license comments
//   lang-core.mjs               the openui-lang parser for the host's show_ui check
//   schema.json                 the library's root and JSON schema for that parser
//   prompt.md                   the openui-lang guide added to the daemon-chat preset's system prompt
// Run: npm ci && npm run build (Node 24), here in packages/openui/renderer.
import { build } from "esbuild";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, "..", "lib");
const scratch = join(here, ".build");

const quiet = { ".css": "empty", ".woff2": "empty", ".woff": "empty", ".ttf": "empty", ".png": "empty", ".svg": "empty" };

/** `maplibre-worker-source`: MapLibre's self-contained worker module, as a string (see basemap.ts). */
const workerSource = {
  name: "maplibre-worker-source",
  setup(b) {
    b.onResolve({ filter: /^maplibre-worker-source$/ }, () => ({ path: join(here, "node_modules", "maplibre-gl", "dist", "maplibre-gl-worker.mjs"), namespace: "worker-text" }));
    b.onLoad({ filter: /.*/, namespace: "worker-text" }, async (args) => ({ contents: await readFile(args.path, "utf8"), loader: "text" }));
  },
};

await mkdir(lib, { recursive: true });

await build({
  entryPoints: [join(here, "src", "entry.tsx")],
  outfile: join(lib, "renderer.js"),
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  jsx: "automatic",
  legalComments: "external",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [workerSource],
  // KaTeX lists woff2 first, so the other font formats are never fetched; inline only woff2.
  loader: { ".woff2": "dataurl", ".woff": "empty", ".ttf": "empty", ".png": "dataurl", ".svg": "dataurl" },
  logLevel: "warning",
});

await build({
  entryPoints: [join(here, "src", "lang-core.ts")],
  outfile: join(lib, "lang-core.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  minify: true,
  legalComments: "eof",
  logLevel: "warning",
});

await build({
  entryPoints: [join(here, "src", "node-build.ts")],
  outfile: join(scratch, "node-build.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  jsx: "automatic",
  loader: quiet,
  plugins: [workerSource],
  logLevel: "warning",
});
const { prompt, schema } = await import(pathToFileURL(join(scratch, "node-build.mjs")).href);
await writeFile(join(lib, "prompt.md"), `${prompt.trim()}\n`);
await writeFile(join(lib, "schema.json"), `${JSON.stringify(schema)}\n`);
await rm(scratch, { recursive: true, force: true });

console.log("built ../lib: renderer.js, renderer.css, lang-core.mjs, schema.json, prompt.md");
