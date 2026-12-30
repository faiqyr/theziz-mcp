#!/usr/bin/env node
/**
 * generate-registry-index.mjs
 *
 * Builds the PUBLIC registry catalog dist/catalog/marketplace.json from:
 *   registry/extensions/*.json  (per-extension manifests, published only)
 *   skills/<slug>/SKILL.md       (skill packages, frontmatter = manifest)
 *   registry/categories.json     (category slug -> display name/kind)
 *
 * The output mirrors the RegistryCatalogItem shape consumed by
 * startup-theziz's GitHub Sync / public API and theziz-desktop. Binary
 * integrity fields are NOT duplicated for OTA components â€” they stay
 * exclusively in the signed release manifest.json.
 *
 * Catalog-level release fields (all additive):
 *   sequence   â€” monotonic integer; bumps only when catalog content changes
 *   expiresAt  â€” optional ISO-8601 catalog expiry (--expires-at / EXPIRES_AT)
 *   keyId      â€” optional signing-key id    (--key-id / REGISTRY_KEY_ID)
 *   revoked    â€” deterministic [{id,version,reason,severity,revokedAt}] list
 *
 * Usage:
 *   node scripts/generate-registry-index.mjs            # write dist/catalog/marketplace.json
 *   node scripts/generate-registry-index.mjs --check    # verify up-to-date, no write
 *   node scripts/generate-registry-index.mjs --expires-at=2027-01-01T00:00:00Z --key-id=primary
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRegistryIndex, CATALOG_PATH } from "./registry-core.mjs";
import { validateRegistryIndex } from "../schemas/validate.mjs";

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

/** Resolve release-managed catalog options from CLI args / env. */
export function resolveCatalogOptions(argv = process.argv, env = process.env) {
  const expiresAt = argValue(argv, "expires-at") ?? env.EXPIRES_AT ?? undefined;
  if (expiresAt !== undefined && Number.isNaN(Date.parse(expiresAt))) {
    throw new Error(`expiresAt is not a valid ISO-8601 timestamp: ${expiresAt}`);
  }
  const keyId = argValue(argv, "key-id") ?? env.REGISTRY_KEY_ID ?? undefined;
  return { expiresAt, keyId };
}

/** Read the committed catalog/marketplace.json (if any) for sequence/fingerprint continuity. */
export function readPrevIndex(path = CATALOG_PATH) {
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

export function indexJson({ now, expiresAt, keyId, prevIndex } = {}) {
  const { index, report } = buildRegistryIndex({
    now,
    expiresAt: expiresAt ?? resolveCatalogOptions().expiresAt,
    keyId: keyId ?? resolveCatalogOptions().keyId,
    prevIndex: prevIndex ?? readPrevIndex(),
  });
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
    const { index, report } = indexJson({ ...resolveCatalogOptions() });
    const serialized = JSON.stringify(index, null, 2) + "\n";

    if (process.argv.includes("--check")) {
      const current = existsSync(CATALOG_PATH) ? readFileSync(CATALOG_PATH, "utf8") : null;
      // Compare ignoring generatedAt â€” freshness is checked separately.
      const strip = (s) => s && s.replace(/"generatedAt": "[^"]+"/, '"generatedAt": ""');
      if (strip(current) !== strip(serialized)) {
        console.error("[registry] catalog/marketplace.json is STALE â€” run `npm run catalog:index` and commit the result");
        process.exit(1);
      }
      console.log("[registry] catalog/marketplace.json is up to date");
    } else {
      mkdirSync(dirname(CATALOG_PATH), { recursive: true });
      writeFileSync(CATALOG_PATH, serialized, "utf8");
      console.log(`[registry] wrote ${CATALOG_PATH} â€” ${index.items.length} published item(s), sequence ${index.sequence}`);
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
