#!/usr/bin/env node
/**
 * pack-mcp.mjs
 *
 * Packs every internal_plugins/<pkg> that ships a `bin` entry AND a built
 * dist/mcp.cjs into an individual npm tarball:
 *
 *   dist/npm/theziz-word-mcp-<version>.tgz
 *   dist/npm/theziz-excel-mcp-<version>.tgz
 *   dist/npm/theziz-powerpoint-mcp-<version>.tgz
 *
 * All runtime JS is bundled into dist/mcp.cjs, so the tarballs have ZERO
 * runtime dependencies â€” installable from a GitHub Release URL or via
 * `npm publish` / `npx` later with no auth required for tarball installs.
 *
 * Requires `npm run build` first (dist/mcp.cjs must exist).
 */
import { readdirSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "internal_plugins");
const OUT_DIR = join(ROOT, "dist", "npm");

/** Resolve npm-cli.js next to the running node binary (works on all platforms). */
export function npmCliPath() {
  const candidate = join(
    dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js"
  );
  if (existsSync(candidate)) return candidate;
  // Fallback: npm on PATH via shell (Windows needs cmd for npm.cmd).
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function npmCmd() {
  const cli = npmCliPath();
  return cli.endsWith(".js") ? { cmd: process.execPath, prefix: [cli] } : { cmd: cli, prefix: [] };
}

/** Packages that are publishable standalone MCPs (have bin + built mcp.cjs). */
export function listMcpPackages() {
  return readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((pkg) => {
      const pkgJsonPath = join(PACKAGES_DIR, pkg, "package.json");
      if (!existsSync(pkgJsonPath)) return false;
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      return Boolean(pkgJson.bin) && existsSync(join(PACKAGES_DIR, pkg, "dist", "mcp.cjs"));
    });
}

export function packMcp() {
  const packages = listMcpPackages();
  if (packages.length === 0) {
    throw new Error("no packages with bin + dist/mcp.cjs found â€” run npm run build first");
  }
  mkdirSync(OUT_DIR, { recursive: true });

  const { cmd, prefix } = npmCmd();
  const packed = [];
  for (const pkg of packages) {
    const pkgDir = join(PACKAGES_DIR, pkg);
    const stdout = execFileSync(
      cmd,
      [...prefix, "pack", "--pack-destination", OUT_DIR, "--json"],
      { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
    );
    const parsed = JSON.parse(stdout);
    const filename = Array.isArray(parsed) ? parsed[0].filename : parsed.filename;
    const outPath = join(OUT_DIR, filename);
    if (!existsSync(outPath)) {
      throw new Error(`npm pack reported ${filename} but it does not exist in ${OUT_DIR}`);
    }
    packed.push(outPath);
    console.log(`[pack:mcp] ${pkg} -> ${outPath}`);
  }
  return packed;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    packMcp();
  } catch (err) {
    console.error(err.message ?? err);
    process.exit(1);
  }
}
