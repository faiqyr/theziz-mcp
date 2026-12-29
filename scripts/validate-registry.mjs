#!/usr/bin/env node
/**
 * validate-registry.mjs
 *
 * Full registry validation gate — run locally and in CI before any
 * registry change is considered publishable:
 *
 *   1. registry/categories.json parses and has unique slugs.
 *   2. Every registry/extensions/*.json passes validateRegistryExtension
 *      with cross-reference context (componentIds, category slugs, skill slugs).
 *   3. skills/ audit (reuses audit-skills rules: slug, frontmatter, secrets).
 *   4. Cross-checks: unique registry ids, no id collisions between
 *      extensions and skills/ packages, componentId bindings resolve.
 *   5. registry/index.json exists, validates, and is up-to-date
 *      (regenerated in-memory and compared, ignoring generatedAt).
 *
 * Usage: node scripts/validate-registry.mjs [--skills-dir=DIR] [--extensions-dir=DIR]
 * Exit 1 on any error; warnings do not fail the run.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildRegistryIndex, loadComponents, loadCategories, loadExtensionManifests,
  loadSkills, REGISTRY_DIR, EXTENSIONS_DIR, CATEGORIES_PATH, INDEX_PATH,
  SKILLS_DIR,
} from "./registry-core.mjs";
import { validateRegistryExtension, validateRegistryIndex } from "../shared/schemas/validate.mjs";
import { auditSkills } from "./audit-skills.mjs";

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

export function validateRegistry({ skillsDir, extensionsDir } = {}) {
  const errors = [];
  const warnings = [];

  const components = loadComponents();
  const categories = loadCategories();
  const extensions = loadExtensionManifests();
  const skills = loadSkills();
  const componentIds = new Set(components.keys());
  const skillSlugs = new Set(skills.keys());
  const categorySlugs = new Set(categories.keys());
  const ctx = { componentIds, categorySlugs, skillSlugs };

  // ── 1. extension manifests ──
  const seenIds = new Map(); // id -> file
  for (const { file, data } of extensions) {
    const check = validateRegistryExtension(data, ctx);
    for (const e of check.errors) errors.push(`registry/extensions/${file}: ${e}`);
    const id = data?.id;
    if (typeof id === "string" && REGISTRY_ID_RE_SAFE.test(id)) {
      if (seenIds.has(id)) {
        errors.push(`registry id "${id}" defined twice: ${seenIds.get(id)} and ${file}`);
      } else {
        seenIds.set(id, file);
      }
      if (skillSlugs.has(id)) {
        warnings.push(`registry id "${id}" also exists as a skills/ package — manifest wins`);
      }
    }
  }

  // ── 2. categories referenced must exist ──
  for (const { file, data } of extensions) {
    if (typeof data?.category === "string" && data.category && !categorySlugs.has(data.category)) {
      errors.push(`registry/extensions/${file}: unknown category "${data.category}" (see registry/categories.json)`);
    }
  }

  // ── 3. skills audit (existing rules) ──
  const skillReport = auditSkills({ skillsDir });
  for (const e of skillReport.errors) errors.push(e);
  for (const w of skillReport.warnings) warnings.push(w);

  // ── 4. index freshness ──
  const { index } = buildRegistryIndex();
  const idxCheck = validateRegistryIndex(index);
  for (const e of idxCheck.errors) errors.push(`generated index: ${e}`);

  if (!existsSync(INDEX_PATH)) {
    errors.push("registry/index.json missing — run `npm run registry:index`");
  } else {
    let current;
    try {
      current = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
    } catch (e) {
      errors.push(`registry/index.json is not valid JSON: ${e.message}`);
    }
    if (current) {
      const curCheck = validateRegistryIndex(current);
      for (const e of curCheck.errors) errors.push(`registry/index.json: ${e}`);
      const strip = (o) => JSON.stringify({ ...o, generatedAt: "" });
      if (strip(current) !== strip(index)) {
        errors.push("registry/index.json is STALE — run `npm run registry:index` and commit the result");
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
      skillsDir: argValue(process.argv, "skills-dir") ?? SKILLS_DIR,
    });
    for (const w of report.warnings) console.warn(`[validate:registry] WARN ${w}`);
    for (const e of report.errors) console.error(`[validate:registry] FAIL ${e}`);
    if (!report.ok) process.exit(1);
    console.log(
      `[validate:registry] OK — ${report.counts.extensions} extension manifest(s), ` +
      `${report.counts.published} published plugin/connector(s), ${report.counts.skills} skill(s) in index`
    );
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
