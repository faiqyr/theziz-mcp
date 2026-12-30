#!/usr/bin/env node
/**
 * sync-registry-index.mjs
 *
 * Keeps internal_plugins/ in 1:1 parity with the REAL implementation:
 *
 *   1. Every internal_plugins/<pkg>/component.json MUST have a matching
 *      <pkg>/.theziz-plugin/plugin.json manifest (componentId bound).
 *      Missing manifests are created as minimal stubs — so adding N new
 *      packages and running `npm run sync:registry` automatically grows
 *      the release catalog with zero manual edits.
 *   2. dist/catalog/marketplace.json is then regenerated from the
 *      plugin manifests (gitignored build artifact).
 *
 * Safety rules:
 *   - Existing plugin.json files are NEVER overwritten — Admin-edited
 *     metadata is preserved byte-for-byte.
 *   - Entries marked `deletedAt` stay excluded from the catalog.
 *   - skills/<slug>/SKILL.md packages need no extra manifest — they are
 *     discovered from each plugin's skills/ folder.
 *
 * Usage: node scripts/sync-registry-index.mjs [--check]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  INTERNAL_PLUGINS_DIR, CATALOG_PATH, loadComponents, loadPluginManifests,
} from "./registry-core.mjs";
import { indexJson } from "./generate-registry-index.mjs";
import { validateRegistryExtension } from "../schemas/validate.mjs";

/** Minimal published plugin.json stub for one component manifest. */
export function stubForComponent(component) {
  const slug = component.id.split(".").pop();
  return {
    name: slug,
    displayName: component.name,
    version: component.version,
    description: `TheZiz ${component.id} component.`,
    author: { name: "TheZiz" },
    homepageUrl: "https://theziz.my.id",
    sourceRepo: "faiqyr/theziz-mcp",
    id: component.id,
    slug: component.id,
    legacyId: component.id,
    kind: "plugin",
    status: "published",
    distributionPolicy: "available",
    trustTier: "verified",
    sourceType: "official",
    minThezizVersion: "1.0.0",
    apiVersion: component.apiVersion ?? 1,
    supportedPlatforms: component.platform ? [component.platform] : [],
    permissions: [],
    dependencies: [],
    extensionType: "plugin",
    componentId: component.id,
    distributionMode: "ota-component",
    ownership: "internal",
    installPolicy: "bundled",
    lifecycleStatus: "published",
    components: { hasSkills: false, hasConnectors: true, hasLocalRuntime: true },
    license: "MIT",
    category: component.id.startsWith("office.") ? "office" : undefined,
  };
}

/**
 * Ensure every component has a plugin.json manifest.
 * Returns { created, existing, orphans, components }.
 */
export function ensurePluginManifests({ dryRun = false } = {}) {
  const components = loadComponents();
  const manifests = loadPluginManifests();
  const byId = new Map(manifests.map((m) => [m.data?.id ?? m.data?.legacyId, m]));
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
      // Place the stub next to its component.json inside internal_plugins/.
      const pkgDir = [...components.keys()].length
        ? join(INTERNAL_PLUGINS_DIR, slugDirFor(component))
        : null;
      mkdirSync(join(pkgDir, ".theziz-plugin"), { recursive: true });
      writeFileSync(join(pkgDir, ".theziz-plugin", "plugin.json"), JSON.stringify(stub, null, 2) + "\n", "utf8");
    }
    created.push(id);
  }

  for (const m of manifests) {
    const cid = m.data?.componentId;
    if (cid && !components.has(cid)) orphans.push(`${m.file} -> ${cid}`);
  }

  return { created, existing, orphans, components: components.size };
}

function slugDirFor(component) {
  // component.json lives at internal_plugins/<dir>/component.json; find the dir
  // by scanning (cheap — few plugins).
  for (const d of readdirSync(INTERNAL_PLUGINS_DIR, { withFileTypes: true })) {
    if (d.isDirectory() && existsSync(join(INTERNAL_PLUGINS_DIR, d.name, "component.json"))) {
      try {
        const c = JSON.parse(readFileSync(join(INTERNAL_PLUGINS_DIR, d.name, "component.json"), "utf8"));
        if (c.id === component.id) return d.name;
      } catch { /* skip */ }
    }
  }
  return component.id.split(".").pop();
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const checkOnly = process.argv.includes("--check");
    const parity = ensurePluginManifests({ dryRun: checkOnly });

    for (const id of parity.created) {
      console.log(`[sync:registry] ${checkOnly ? "MISSING" : "created"} plugin.json for ${id}`);
    }
    for (const o of parity.orphans) {
      console.warn(`[sync:registry] WARN orphan manifest (componentId has no package): ${o}`);
    }

    const { index } = indexJson();
    if (checkOnly) {
      const strip = (s) => s && s.replace(/"generatedAt": "[^"]+"/, '"generatedAt": ""');
      const current = existsSync(CATALOG_PATH) ? readFileSync(CATALOG_PATH, "utf8") : null;
      const serialized = JSON.stringify(index, null, 2) + "\n";
      if (parity.created.length || strip(current) !== strip(serialized)) {
        console.error("[sync:registry] catalog out of sync — run `npm run sync:registry`");
        process.exit(1);
      }
      console.log(`[sync:registry] OK — ${parity.existing.length} component(s) registered, catalog fresh (${index.items.length} items)`);
    } else {
      mkdirSync(dirname(CATALOG_PATH), { recursive: true });
      writeFileSync(CATALOG_PATH, JSON.stringify(index, null, 2) + "\n", "utf8");
      console.log(
        `[sync:registry] wrote ${CATALOG_PATH} — ${index.items.length} item(s) ` +
        `(${parity.created.length} manifest(s) created, ${parity.existing.length} already registered)`
      );
    }
    if (parity.orphans.length) process.exitCode = 1;
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
