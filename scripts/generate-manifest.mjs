#!/usr/bin/env node
/**
 * generate-manifest.mjs
 *
 * Computes real SHA-256 hashes and exact byte sizes of the built ZIPs in
 * dist/components/, then writes dist/manifest.json.
 *
 * Entries for components whose ZIP is byte-identical to the previous
 * manifest are preserved verbatim â€” including their immutable tagged
 * assetUrl â€” so releasing a new Word version does NOT invalidate or
 * require re-uploading the Excel/PowerPoint assets.
 *
 * New/changed entries get an immutable assetUrl of the form:
 *   https://github.com/faiqyr/theziz-mcp/releases/download/<catalogTag>/<zipFile>
 *
 * catalogTag resolution order:
 *   1. --tag=<tag> CLI argument
 *   2. CATALOG_TAG environment variable
 *   3. catalog-YYYYMMDD (UTC date)
 *
 * Additional root fields:
 *   schemaVersion    â€” manifest schema version (currently 1)
 *   catalogVersion   â€” release/catalog version shown to users (e.g. "1.0.1").
 *                      --catalog-version=<v> arg, CATALOG_VERSION env, else tag.
 *   minAppVersion    â€” minimum theziz-desktop version that can consume this
 *                      catalog. --min-app-version=<v> arg, MIN_APP_VERSION env,
 *                      else "1.0.0".
 *
 * Each component entry carries both canonical fields (architecture, size)
 * and additive aliases (arch, sizeBytes, apiVersion) consumed by
 * theziz-startup's registry; theziz-desktop accepts either spelling.
 *
 * If a component.json contains a `changelog` array of strings, an
 * `expectedTools` array of tool-name strings, or a `tools` array of
 * OpenAI-style function definitions, they are copied into that component's
 * manifest entry verbatim so the updater can health-check the tool surface
 * without downloading the ZIP.
 */
import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zipFileName } from "./package-components.mjs";
import { validateComponentJson, validateReleaseManifest } from "../schemas/validate.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "internal_plugins");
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

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

export function resolveCatalogVersion(argv = process.argv, env = process.env, tag) {
  return argValue(argv, "catalog-version") ?? env.CATALOG_VERSION ?? tag;
}

export function resolveMinAppVersion(argv = process.argv, env = process.env) {
  return argValue(argv, "min-app-version") ?? env.MIN_APP_VERSION ?? "1.0.0";
}

/**
 * Backfill additive alias fields on a preserved manifest entry.
 * Older published manifests lack apiVersion/arch/sizeBytes; fill them from
 * the canonical fields without ever mutating sha256/size/assetUrl.
 */
export function backfillEntryAliases(entry) {
  const out = { ...entry };
  if (typeof out.apiVersion !== "number") out.apiVersion = 1;
  if (typeof out.arch !== "string" && typeof out.architecture === "string") {
    out.arch = out.architecture;
  }
  if (typeof out.sizeBytes !== "number" && typeof out.size === "number") {
    out.sizeBytes = out.size;
  }
  return out;
}

/**
 * Pure cumulative-manifest merge: given the previous manifest and freshly
 * measured ZIP artifacts, produce the component entries for the new
 * manifest. Unchanged artifacts keep their previous entry verbatim
 * (immutable assetUrl); changed/new ones get a fresh tagged assetUrl.
 *
 * items: [{ c: componentJson, zipFile, sha256, size }]
 */
export function buildManifestEntries({ prev, items, catalogTag }) {
  const prevByKey = new Map();
  if (prev && Array.isArray(prev.components)) {
    for (const c of prev.components) prevByKey.set(`${c.id}@${c.version}`, c);
  }

  const components = [];
  for (const { c, zipFile, sha256, size } of items) {
    const key = `${c.id}@${c.version}`;
    const prevEntry = prevByKey.get(key);

    if (prevEntry && prevEntry.sha256 === sha256 && prevEntry.size === size) {
      components.push(backfillEntryAliases(prevEntry));
      console.log(`[manifest] ${key}: unchanged, kept assetUrl ${prevEntry.assetUrl}`);
      continue;
    }

    const entry = {
      id: c.id,
      name: c.name,
      version: c.version,
      apiVersion: typeof c.apiVersion === "number" ? c.apiVersion : 1,
      platform: c.platform,
      architecture: c.architecture,
      arch: c.architecture,
      zipFile,
      sha256,
      size,
      sizeBytes: size,
      assetUrl: assetUrlFor(catalogTag, zipFile),
    };
    if (Array.isArray(c.changelog) && c.changelog.every((s) => typeof s === "string")) {
      entry.changelog = c.changelog;
    }
    if (Array.isArray(c.expectedTools) && c.expectedTools.every((s) => typeof s === "string")) {
      entry.expectedTools = c.expectedTools;
    }
    if (Array.isArray(c.tools)) {
      entry.tools = c.tools;
    }
    components.push(entry);
    console.log(`[manifest] ${key}: new/changed -> ${assetUrlFor(catalogTag, zipFile)}`);
  }

  components.sort((a, b) => a.id.localeCompare(b.id));
  return components;
}

export function generateManifest({ catalogTag, catalogVersion, minAppVersion } = {}) {
  const tag = catalogTag ?? resolveCatalogTag();
  const cver = catalogVersion ?? resolveCatalogVersion(process.argv, process.env, tag);
  const minApp = minAppVersion ?? resolveMinAppVersion();

  const prev = existsSync(MANIFEST_PATH)
    ? JSON.parse(readFileSync(MANIFEST_PATH, "utf8"))
    : null;

  const items = [];
  for (const pkg of readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)) {
    const manifestPath = join(PACKAGES_DIR, pkg, "component.json");
    if (!existsSync(manifestPath)) continue;

    const c = JSON.parse(readFileSync(manifestPath, "utf8"));
    const check = validateComponentJson(c);
    if (!check.ok) {
      throw new Error(`internal_plugins/${pkg}/component.json invalid: ${check.errors.join("; ")}`);
    }

    const zipFile = zipFileName(c);
    const zipPath = join(COMPONENTS_DIR, zipFile);
    if (!existsSync(zipPath)) {
      throw new Error(
        `missing built ZIP ${zipPath} â€” run npm run build && npm run package first`
      );
    }

    const sha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
    const size = statSync(zipPath).size;
    items.push({ c, zipFile, sha256, size });
  }

  const components = buildManifestEntries({ prev, items, catalogTag: tag });

  const manifest = {
    schemaVersion: 1,
    catalogVersion: cver,
    catalogTag: tag,
    minAppVersion: minApp,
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
