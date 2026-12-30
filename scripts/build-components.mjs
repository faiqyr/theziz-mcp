#!/usr/bin/env node
/**
 * build-components.mjs
 *
 * Bundles each package's production entries into self-contained CommonJS
 * bundles under internal_plugins/<pkg>/dist/ via esbuild:
 *
 *   src/index.ts -> dist/index.cjs   Theziz Desktop OTA component
 *   src/mcp.ts   -> dist/mcp.cjs     Standalone MCP server (stdio), with a
 *                                   `#!/usr/bin/env node` shebang for `bin`
 *
 * Runtime dependencies (jszip, @modelcontextprotocol/sdk) are inlined, so
 * both bundles have zero install requirements â€” no user-installed
 * Python/`uv`/node_modules.
 */
import { readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "internal_plugins");

const ENTRIES = [
  { src: "index.ts", out: "index.cjs", banner: false },
  { src: "mcp.ts", out: "mcp.cjs", banner: true },
];

export async function buildComponents() {
  const packages = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const results = [];
  for (const pkg of packages) {
    for (const { src, out, banner } of ENTRIES) {
      const entry = join(PACKAGES_DIR, pkg, "src", src);
      if (!existsSync(entry)) {
        console.log(`[build] skip ${pkg}/${src}: not present`);
        continue;
      }
      const outfile = join(PACKAGES_DIR, pkg, "dist", out);
      await build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node18",
        logLevel: "warning",
        ...(banner ? { banner: { js: "#!/usr/bin/env node" } } : {}),
      });
      results.push({ pkg, outfile });
      console.log(`[build] ${pkg}/${src} -> ${outfile}`);
    }
  }
  return results;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  buildComponents().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
