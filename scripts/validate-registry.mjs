#!/usr/bin/env node
/**
 * validate-registry.mjs
 *
 * Full registry validation gate â€” run locally and in CI before any
 * registry change is considered publishable:
 *
 *   1. marketplace.json categories parses and has unique slugs.
 *   2. Every plugin.json: *.json passes validateRegistryExtension
 *      with cross-reference context (componentIds, category slugs, skill slugs).
 *   3. skills/ audit (reuses audit-skills rules: slug, frontmatter, secrets).
 *   4. Cross-checks: unique registry ids, no id collisions between
 *      extensions and skills packages, componentId bindings resolve.
 *   5. dist/catalog/marketplace.json exists, validates, and is up-to-date
 *      (regenerated in-memory and compared, ignoring generatedAt).
 *
 * Usage: node scripts/validate-registry.mjs [--skills-dir=DIR] [--extensions-dir=DIR]
 * Exit 1 on any error; warnings do not fail the run.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildRegistryIndex, loadComponents, loadCategories, loadPluginManifests,
  loadSkills, analyzeDependencyGraph, CATALOG_PATH, ROOT,
} from "./registry-core.mjs";
import { validateRegistryExtension, validateRegistryIndex } from "../schemas/validate.mjs";
import { auditSkills } from "./audit-skills.mjs";
import { ensurePluginManifests } from "./sync-registry-index.mjs";

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

export function validateRegistry({ skillsDir, extensionsDir } = {}) {
  const errors = [];
  const warnings = [];

  const components = loadComponents();
  const categories = loadCategories();
  const extensions = loadPluginManifests();
  const skills = loadSkills();
  const componentIds = new Set(components.keys());
  const skillSlugs = new Set(skills.keys());
  const categorySlugs = new Set(categories.keys());
  const registryIds = new Set([
    ...extensions.map((m) => m.data?.id).filter(Boolean),
    ...skillSlugs,
  ]);
  const ctx = { componentIds, categorySlugs, skillSlugs, registryIds };

  // â”€â”€ 1. extension manifests â”€â”€
  const seenIds = new Map(); // id -> file
  for (const { file, data } of extensions) {
    const check = validateRegistryExtension(data, ctx);
    for (const e of check.errors) errors.push(`plugin.json: ${file}: ${e}`);
    const id = data?.id;
    if (typeof id === "string" && REGISTRY_ID_RE_SAFE.test(id)) {
      if (seenIds.has(id)) {
        errors.push(`registry id "${id}" defined twice: ${seenIds.get(id)} and ${file}`);
      } else {
        seenIds.set(id, file);
      }
      if (skillSlugs.has(id)) {
        warnings.push(`registry id "${id}" also exists as a skills package â€” manifest wins`);
      }
    }
  }

  // â”€â”€ 2. categories referenced must exist â”€â”€
  for (const { file, dir, data } of extensions) {
    if (typeof data?.category === "string" && data.category && !categorySlugs.has(data.category)) {
      errors.push(`${file}: unknown category "${data.category}" (see .theziz-plugin/marketplace.json)`);
    }
    // skillPaths entries must point at real files/dirs inside the plugin dir.
    if (Array.isArray(data?.skillPaths)) {
      for (const p of data.skillPaths) {
        if (typeof p === "string" && p.startsWith("skills/") && !existsSync(join(dir, p))) {
          errors.push(`${file}: skillPaths "${p}" does not exist in the plugin`);
        }
      }
    }
    // componentId-bound manifests must not carry a contradicting version â€”
    // the bound packages/*/component.json is the version source of truth.
    if (data?.componentId && typeof data.version === "string" && components.has(data.componentId)) {
      const compVersion = components.get(data.componentId).version;
      if (compVersion && data.version !== compVersion) {
        errors.push(
          `plugin.json: ${file}: version "${data.version}" contradicts ` +
          `packages component.json "${compVersion}" for ${data.componentId} â€” remove the manifest version field`
        );
      }
    }
  }

  // â”€â”€ 2b. dependency graph: missing ids + cycles â”€â”€
  const depEntries = extensions
    .map((m) => ({ id: m.data?.id, dependencies: m.data?.dependencies }))
    .filter((e) => typeof e.id === "string");
  const graph = analyzeDependencyGraph(depEntries, registryIds);
  for (const m of graph.missing) {
    errors.push(`dependency "${m.dependency}" of "${m.id}" not found in catalog (extensions or skills/)`);
  }
  for (const c of graph.cycles) {
    errors.push(`circular dependency detected: ${c.join(" -> ")}`);
  }

  // â”€â”€ 3. skills audit (existing rules) â”€â”€
  const skillReport = auditSkills({ skillsDir });
  for (const e of skillReport.errors) errors.push(e);
  for (const w of skillReport.warnings) warnings.push(w);

  // â”€â”€ 3b. secret / unsafe-content scan on extension manifests â”€â”€
  const SECRET_RE =
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|secret|token|password)["'\s]*[:=]["'\s]*[A-Za-z0-9_\-]{20,}/i;
  const INSECURE_URL_RE = /"(?:homepageUrl|iconUrl|url)"\s*:\s*"http:\/\/(?!localhost|127\.0\.0\.1)/;
  for (const { file } of extensions) {
    const raw = readFileSync(join(ROOT, file), "utf8");
    if (SECRET_RE.test(raw)) errors.push(`plugin.json: ${file}: possible secret material`);
    if (INSECURE_URL_RE.test(raw)) errors.push(`plugin.json: ${file}: insecure http:// URL (https or localhost only)`);
  }

  // â”€â”€ 3c. 1:1 parity â€” every packages/*/component.json must be registered â”€â”€
  const parity = ensurePluginManifests({ dryRun: true });
  for (const id of parity.created) {
    errors.push(`packages component "${id}" has no plugin.json manifest â€” run \`npm run sync:registry\``);
  }
  for (const o of parity.orphans) {
    warnings.push(`orphan manifest (componentId has no package): ${o}`);
  }

  // â”€â”€ 3d. no phantom official plugins â”€â”€
  // A published kind=plugin with sourceType official/builtin must be backed
  // by a real implementation: a packages/ component, a `package` block, or an
  // explicit remote-mcp extension type. Everything else is a seed placeholder.
  for (const { file, data } of extensions) {
    if (
      data?.kind === "plugin" &&
      (data.sourceType === "official" || data.sourceType === "builtin") &&
      data.status === "published" &&
      data.extensionType !== "remote-mcp" &&
      !data.package
    ) {
      const backed = data.componentId && components.has(data.componentId);
      if (!backed) {
        errors.push(
          `plugin.json: ${file}: published official plugin "${data.id}" has no packages/ implementation ` +
          `(set componentId, a package block, or extensionType "remote-mcp")`
        );
      }
    }
  }

  // â”€â”€ 4. index freshness + source parity â”€â”€
  // Pass the committed index so `sequence` stays monotonic/continuous.
  let committedIndex;
  if (existsSync(CATALOG_PATH)) {
    try { committedIndex = JSON.parse(readFileSync(CATALOG_PATH, "utf8")); } catch { /* reported below */ }
  }
  const { index } = buildRegistryIndex({ prevIndex: committedIndex });
  const idxCheck = validateRegistryIndex(index);
  for (const e of idxCheck.errors) errors.push(`generated index: ${e}`);

  if (!existsSync(CATALOG_PATH)) {
    errors.push("dist/catalog/marketplace.json missing â€” run `npm run registry:index`");
  } else {
    let current;
    try {
      current = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
    } catch (e) {
      errors.push(`dist/catalog/marketplace.json is not valid JSON: ${e.message}`);
    }
    if (current) {
      const curCheck = validateRegistryIndex(current);
      for (const e of curCheck.errors) errors.push(`dist/catalog/marketplace.json: ${e}`);
      const strip = (o) => JSON.stringify({ ...o, generatedAt: "" });
      if (strip(current) !== strip(index)) {
        errors.push("dist/catalog/marketplace.json is STALE â€” run `npm run registry:index` and commit the result");
      }
      // Explicit source parity on the COMMITTED index: every plugin item must
      // trace to a plugin.json manifest; every skill item to skills/.
      const extById = new Map(extensions.map((m) => [m.data?.id, m]));
      for (const it of current.items ?? []) {
        if (it.kind === "plugin") {
          const m = extById.get(it.id);
          if (!m) {
            errors.push(`index item "${it.id}": no plugin.json manifest`);
          } else if (m.data.status !== "published" || m.data.deletedAt) {
            errors.push(`index item "${it.id}": manifest is not published (status=${m.data.status})`);
          }
        } else if (it.kind === "skill" && !skillSlugs.has(it.id) && !skillSlugs.has(it.commandSlug)) {
          errors.push(`index item "${it.id}": no skills/${it.id}/SKILL.md package`);
        }
      }
      // ...and the reverse: every published manifest must appear in the index.
      for (const { data } of extensions) {
        if (data?.status === "published" && !data.deletedAt) {
          const inIndex = (current.items ?? []).some((it) => it.id === data.id);
          if (!inIndex) errors.push(`published manifest "${data.id}" missing from index.json`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, counts: {
    extensions: extensions.length,
    published: index.items.filter((i) => i.kind === "plugin").length,
    skills: index.items.filter((i) => i.kind === "skill").length,
  } };
}

const REGISTRY_ID_RE_SAFE = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,127}$/;

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const report = validateRegistry({
      skillsDir: argValue(process.argv, "skills-dir"),
    });
    for (const w of report.warnings) console.warn(`[validate:registry] WARN ${w}`);
    for (const e of report.errors) console.error(`[validate:registry] FAIL ${e}`);
    if (!report.ok) process.exit(1);
    console.log(
      `[validate:registry] OK â€” ${report.counts.extensions} extension manifest(s), ` +
      `${report.counts.published} published plugin/connector(s), ${report.counts.skills} skill(s) in index`
    );
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
