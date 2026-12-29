#!/usr/bin/env node
/**
 * sync-registry-index.mjs
 *
 * Keeps registry/extensions/ in 1:1 parity with the REAL implementation:
 *
 *   1. Every packages/<pkg>/component.json MUST have a matching
 *      registry/extensions/<id>.json manifest. Missing manifests are
 *      created as minimal stubs (status published, componentId bound) —
 *      so adding N new packages and running `npm run sync:registry`
 *      automatically grows registry/index.json with zero manual edits.
 *   2. registry/index.json is then regenerated from the manifests.
 *
 * Safety rules:
 *   - Existing manifests are NEVER overwritten — Admin-edited metadata
 *     (including `metadataLocked: true`) is preserved byte-for-byte.
 *   - Entries marked `deletedAt` are left alone and stay excluded from
 *     the index (handled by buildRegistryIndex).
 *   - skills/<slug>/SKILL.md packages need no manifest — they are
 *     auto-included in the index from their frontmatter.
 *
 * Usage: node scripts/sync-registry-index.mjs [--check]
 *   --check  verify parity + index freshness without writing anything.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EXTENSIONS_DIR, INDEX_PATH, loadComponents, loadExtensionManifests,
} from "./registry-core.mjs";
import { indexJson } from "./generate-registry-index.mjs";
import { validateRegistryExtension } from "../shared/schemas/validate.mjs";

/** Minimal published manifest stub for one component manifest. */
export function stubForComponent(component) {
  const manifest = {
    kind: "plugin",
    status: "published",
    distributionPolicy: "available",
    trustTier: "verified",
    sourceType: "official",
    apiVersion: component.apiVersion ?? 1,
    supportedPlatforms: component.platform ? [component.platform] : [],
    permissions: [],
    dependencies: [],
    id: component.id,
    slug: component.id,
    name: component.name,
    description: `TheZiz ${component.id} component.`,
    author: "Theziz",
    homepageUrl: "https://theziz.my.id",
    extensionType: "plugin",
    componentId: component.id,
    capabilities: [],
  };
  if (component.id.startsWith("office.")) manifest.category = "office";
  return manifest;
}

/**
 * Ensure every component has an extension manifest.
 * Returns { created: string[], existing: string[], missingComponent: string[] }.
 */
export function ensureExtensionManifests({ dryRun = false } = {}) {
  const components = loadComponents();
  const manifests = loadExtensionManifests();
  const byId = new Map(manifests.map((m) => [m.data?.id, m]));
  const byComponentId = new Map(
    manifests.filter((m) => m.data?.componentId).map((m) => [m.data.componentId, m]),
  );

  const created = [];
  const existing = [];
  const orphans = [];

  for (const [id, component] of components) {
    const hit = byId.get(id) ?? byComponentId.get(id);
    if (hit) {
      existing.push(id);
      continue;
    }
    const stub = stubForComponent(component);
    const check = validateRegistryExtension(stub, { componentIds: new Set(components.keys()) });
    if (!check.ok) {
      throw new Error(`cannot stub ${id}: ${check.errors.join("; ")}`);
    }
    if (!dryRun) {
      const file = join(EXTENSIONS_DIR, `${id}.json`);
      writeFileSync(file, JSON.stringify(stub, null, 2) + "\n", "utf8");
    }
    created.push(id);
  }

  // Manifests bound to a componentId that no longer exists are orphans —
  // reported (not deleted) so a human decides.
  for (const m of manifests) {
    const cid = m.data?.componentId;
    if (cid && !components.has(cid)) orphans.push(`${m.file} -> ${cid}`);
  }

  return { created, existing, orphans, components: components.size };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const checkOnly = process.argv.includes("--check");
    const parity = ensureExtensionManifests({ dryRun: checkOnly });

    for (const id of parity.created) {
      console.log(`[sync:registry] ${checkOnly ? "MISSING" : "created"} registry/extensions/${id}.json`);
    }
    for (const o of parity.orphans) {
      console.warn(`[sync:registry] WARN orphan manifest (componentId has no package): ${o}`);
    }

    const { index } = indexJson();
    if (checkOnly) {
      const strip = (s) => s && s.replace(/"generatedAt": "[^"]+"/, '"generatedAt": ""');
      const current = existsSync(INDEX_PATH) ? readFileSync(INDEX_PATH, "utf8") : null;
      const serialized = JSON.stringify(index, null, 2) + "\n";
      if (parity.created.length || strip(current) !== strip(serialized)) {
        console.error("[sync:registry] registry out of sync — run `npm run sync:registry`");
        process.exit(1);
      }
      console.log(`[sync:registry] OK — ${parity.existing.length} component(s) registered, index fresh (${index.items.length} items)`);
    } else {
      writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2) + "\n", "utf8");
      console.log(
        `[sync:registry] wrote ${INDEX_PATH} — ${index.items.length} item(s) ` +
        `(${parity.created.length} manifest(s) created, ${parity.existing.length} already registered)`
      );
    }
    if (parity.orphans.length) process.exitCode = 1;
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
