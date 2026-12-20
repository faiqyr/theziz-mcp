#!/usr/bin/env node
/**
 * generate-manifest.mjs
 *
 * Computes real SHA-256 hashes and exact byte sizes of the built ZIPs in
 * dist/components/, then writes dist/manifest.json.
 *
 * Entries for components whose ZIP is byte-identical to the previous
 * manifest are preserved verbatim — including their immutable tagged
 * assetUrl — so releasing a new Word version does NOT invalidate or
 * require re-uploading the Excel/PowerPoint assets.
 *
 * New/changed entries get an immutable assetUrl of the form:
 *   https://github.com/faiqyr/theziz-mcp/releases/download/<catalogTag>/<zipFile>
 *
 * catalogTag resolution order:
 *   1. --tag=<tag> CLI argument
 *   2. CATALOG_TAG environment variable
 *   3. catalog-YYYYMMDD (UTC date)
 */
import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zipFileName } from "./package-components.mjs";
import { validateComponentJson, validateReleaseManifest } from "../shared/schemas/validate.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "packages");
const COMPONENTS_DIR = join(ROOT, "dist", "components");
const MANIFEST_PATH = join(ROOT, "dist", "manifest.json");
const REPO_DOWNLOAD_BASE =
  "https://github.com/faiqyr/theziz-mcp/releases/download";

export function resolveCatalogTag(argv = process.argv, env = process.env) {
  const arg = argv.find((a) => a.startsWith("--tag="));
  if (arg) return arg.slice("--tag=".length);
  if (env.CATALOG_TAG) return env.CATALOG_TAG;
  const d = new Date();
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  return `catalog-${ymd}`;
}

export function assetUrlFor(catalogTag, zipFile) {
  return `${REPO_DOWNLOAD_BASE}/${catalogTag}/${zipFile}`;
}

export function generateManifest({ catalogTag } = {}) {
  const tag = catalogTag ?? resolveCatalogTag();

  const prev = existsSync(MANIFEST_PATH)
    ? JSON.parse(readFileSync(MANIFEST_PATH, "utf8"))
    : null;
  const prevByKey = new Map();
  if (prev && Array.isArray(prev.components)) {
    for (const c of prev.components) prevByKey.set(`${c.id}@${c.version}`, c);
  }

  const components = [];
  for (const pkg of readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)) {
    const manifestPath = join(PACKAGES_DIR, pkg, "component.json");
    if (!existsSync(manifestPath)) continue;

    const c = JSON.parse(readFileSync(manifestPath, "utf8"));
    const check = validateComponentJson(c);
    if (!check.ok) {
      throw new Error(`packages/${pkg}/component.json invalid: ${check.errors.join("; ")}`);
    }

    const zipFile = zipFileName(c);
    const zipPath = join(COMPONENTS_DIR, zipFile);
    if (!existsSync(zipPath)) {
      throw new Error(
        `missing built ZIP ${zipPath} — run npm run build && npm run package first`
      );
    }

    const sha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
    const size = statSync(zipPath).size;
    const key = `${c.id}@${c.version}`;
    const prevEntry = prevByKey.get(key);

    if (prevEntry && prevEntry.sha256 === sha256 && prevEntry.size === size) {
      // Unchanged artifact: keep the previous entry (and its immutable
      // tagged assetUrl) so clients don't need to re-download it.
      components.push(prevEntry);
      console.log(`[manifest] ${key}: unchanged, kept assetUrl ${prevEntry.assetUrl}`);
      continue;
    }

    components.push({
      id: c.id,
      name: c.name,
      version: c.version,
      platform: c.platform,
      architecture: c.architecture,
      zipFile,
      sha256,
      size,
      assetUrl: assetUrlFor(tag, zipFile),
    });
    console.log(`[manifest] ${key}: new/changed -> ${assetUrlFor(tag, zipFile)}`);
  }

  components.sort((a, b) => a.id.localeCompare(b.id));

  const manifest = {
    catalogTag: tag,
    generatedAt: new Date().toISOString(),
    components,
  };

  const check = validateReleaseManifest(manifest);
  if (!check.ok) {
    throw new Error(`generated manifest failed validation: ${check.errors.join("; ")}`);
  }

  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  // Write exact bytes once; sign-manifest.mjs signs these same raw bytes.
  writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    generateManifest();
    console.log(`[manifest] wrote ${MANIFEST_PATH}`);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
