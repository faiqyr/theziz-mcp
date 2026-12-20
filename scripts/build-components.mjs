#!/usr/bin/env node
/**
 * build-components.mjs
 *
 * Bundles each package's production entry (packages/<pkg>/src/index.ts) into a
 * self-contained CommonJS bundle at packages/<pkg>/dist/index.cjs via esbuild.
 * Runtime dependencies (e.g. jszip) are inlined, so the shipped bundle has
 * zero install requirements — no user-installed Python/`uv`/node_modules.
 */
import { readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "packages");

export async function buildComponents() {
  const packages = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const results = [];
  for (const pkg of packages) {
    const entry = join(PACKAGES_DIR, pkg, "src", "index.ts");
    if (!existsSync(entry)) {
      console.log(`[build] skip ${pkg}: no src/index.ts`);
      continue;
    }
    const outfile = join(PACKAGES_DIR, pkg, "dist", "index.cjs");
    await build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node18",
      logLevel: "warning",
    });
    results.push({ pkg, outfile });
    console.log(`[build] ${pkg} -> ${outfile}`);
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
