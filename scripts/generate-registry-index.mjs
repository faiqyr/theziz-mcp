#!/usr/bin/env node
/**
 * generate-registry-index.mjs
 *
 * Builds the PUBLIC registry catalog registry/index.json from:
 *   registry/extensions/*.json  (per-extension manifests, published only)
 *   skills/<slug>/SKILL.md       (skill packages, frontmatter = manifest)
 *   registry/categories.json     (category slug -> display name/kind)
 *
 * The output mirrors the RegistryCatalogItem shape consumed by
 * theziz-startup's GitHub Sync / public API and theziz-desktop. Binary
 * integrity fields are NOT duplicated for OTA components — they stay
 * exclusively in the signed release manifest.json.
 *
 * Usage:
 *   node scripts/generate-registry-index.mjs            # write registry/index.json
 *   node scripts/generate-registry-index.mjs --check    # verify up-to-date, no write
 */
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRegistryIndex, INDEX_PATH } from "./registry-core.mjs";
import { validateRegistryIndex } from "../shared/schemas/validate.mjs";

export function indexJson({ now } = {}) {
  const { index, report } = buildRegistryIndex({ now });
  const check = validateRegistryIndex(index);
  if (!check.ok) {
    throw new Error(`generated index failed validation: ${check.errors.join("; ")}`);
  }
  return { index, report };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const { index, report } = indexJson();
    const serialized = JSON.stringify(index, null, 2) + "\n";

    if (process.argv.includes("--check")) {
      const current = existsSync(INDEX_PATH) ? readFileSync(INDEX_PATH, "utf8") : null;
      // Compare ignoring generatedAt — freshness is checked separately.
      const strip = (s) => s && s.replace(/"generatedAt": "[^"]+"/, '"generatedAt": ""');
      if (strip(current) !== strip(serialized)) {
        console.error("[registry] index.json is STALE — run `npm run registry:index` and commit the result");
        process.exit(1);
      }
      console.log("[registry] index.json is up to date");
    } else {
      writeFileSync(INDEX_PATH, serialized, "utf8");
      console.log(`[registry] wrote ${INDEX_PATH} — ${index.items.length} published item(s)`);
    }

    for (const w of report.warnings) console.warn(`[registry] WARN ${w}`);
    const skipped = report.extensions.filter((e) => e.ok && !e.published);
    if (skipped.length) {
      console.log(`[registry] ${skipped.length} non-published manifest(s) excluded from index`);
    }
    if (report.warnings.length) process.exitCode = 1;
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
