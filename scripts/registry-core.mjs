#!/usr/bin/env node
/**
 * registry-core.mjs
 *
 * Shared, dependency-free core for the Theziz Extension Registry:
 *
 *   registry/extensions/<id>.json   per-extension catalog manifests
 *   registry/categories.json        category slug -> display name/kind map
 *   skills/<slug>/SKILL.md          skill packages (frontmatter = manifest)
 *   packages/<pkg>/component.json   OTA component manifests (id/version/tools)
 *
 * `buildRegistryIndex()` merges all sources into the PUBLIC catalog shape
 * consumed by theziz-startup (GitHub Sync / admin API) and mirrored to
 * theziz-desktop. Only status:'published' extension manifests and valid
 * skills/ packages are emitted — drafts, unpublished and archived entries
 * never reach the public index.
 *
 * Binary integrity fields (sha256/assetUrl/sizeBytes) are intentionally NOT
 * duplicated here for OTA components: they live exclusively in the signed
 * dist/manifest.json release artifact. Non-OTA `package` blocks are passed
 * through verbatim for future use.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { validateRegistryExtension, validateComponentJson } from "../shared/schemas/validate.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTRY_DIR = join(ROOT, "registry");
export const EXTENSIONS_DIR = join(REGISTRY_DIR, "extensions");
export const CATEGORIES_PATH = join(REGISTRY_DIR, "categories.json");
export const INDEX_PATH = join(REGISTRY_DIR, "index.json");
export const SKILLS_DIR = join(ROOT, "skills");
export const PACKAGES_DIR = join(ROOT, "packages");

export const REGISTRY_SCHEMA_VERSION = 1;
export const REGISTRY_ID_RE = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,127}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** All packages/<pkg>/component.json manifests -> Map<id, componentJson>. */
export function loadComponents() {
  const map = new Map();
  if (!existsSync(PACKAGES_DIR)) return map;
  for (const d of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const p = join(PACKAGES_DIR, d.name, "component.json");
    if (!existsSync(p)) continue;
    const c = readJson(p);
    const check = validateComponentJson(c);
    if (check.ok) map.set(c.id, c);
  }
  return map;
}

/** registry/categories.json -> Map<slug, {name, kind, description?, icon?, sortOrder?}>. */
export function loadCategories() {
  const map = new Map();
  if (!existsSync(CATEGORIES_PATH)) return map;
  const doc = readJson(CATEGORIES_PATH);
  for (const c of doc.categories ?? []) {
    if (c && typeof c.slug === "string") map.set(c.slug, c);
  }
  return map;
}

/** All registry/extensions/*.json -> [{ file, data }]. */
export function loadExtensionManifests() {
  const out = [];
  if (!existsSync(EXTENSIONS_DIR)) return out;
  for (const f of readdirSync(EXTENSIONS_DIR).filter((n) => n.endsWith(".json")).sort()) {
    out.push({ file: f, data: readJson(join(EXTENSIONS_DIR, f)) });
  }
  return out;
}

/** Parse one SKILL.md -> { frontmatter, body } or throws. */
export function parseSkillMarkdown(text) {
  const m = text.match(FRONTMATTER_RE);
  if (!m) throw new Error("missing YAML frontmatter");
  const fm = parseYaml(m[1]);
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) {
    throw new Error("frontmatter is not a YAML mapping");
  }
  return { frontmatter: fm, body: m[2] ?? "" };
}

/** All valid skills/<slug>/SKILL.md -> Map<slug, {frontmatter, body, sha256, bytes}>. */
export function loadSkills() {
  const map = new Map();
  if (!existsSync(SKILLS_DIR)) return map;
  for (const d of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name === "README.md") continue;
    const p = join(SKILLS_DIR, d.name, "SKILL.md");
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    try {
      const { frontmatter, body } = parseSkillMarkdown(text);
      map.set(d.name, {
        slug: d.name,
        frontmatter,
        body,
        sha256: createHash("sha256").update(text, "utf8").digest("hex"),
        bytes: Buffer.byteLength(text, "utf8"),
      });
    } catch {
      /* invalid SKILL.md — validation layer reports it; index skips it */
    }
  }
  return map;
}

function categoryFor(manifest, categories) {
  const slug = manifest.category ?? null;
  if (!slug) return null;
  const cat = categories.get(slug);
  return {
    slug,
    name: manifest.categoryName ?? cat?.name ?? slug,
  };
}

/**
 * Resolve the effective distributionMode for an extension manifest.
 * Explicit `distributionMode` wins; otherwise derive from the existing
 * contract fields (documented in docs/REGISTRY.md):
 *   kind=skill                        -> skill-package
 *   componentId bound to packages/    -> ota-component
 *   extensionType=builtin             -> builtin
 *   extensionType/connection remote-mcp -> remote-mcp
 *   package{} block                   -> github-package
 * Returns undefined when underdetermined (field omitted from index).
 */
export function deriveDistributionMode(data, componentIds = new Set()) {
  if (typeof data.distributionMode === "string") return data.distributionMode;
  if (data.kind === "skill") return "skill-package";
  if (data.componentId && componentIds.has(data.componentId)) return "ota-component";
  if (data.extensionType === "remote-mcp" || data.connection?.mode === "remote-mcp") {
    return "remote-mcp";
  }
  if (data.extensionType === "builtin" || data.sourceType === "builtin") return "builtin";
  if (data.package) return "github-package";
  return undefined;
}

/** Optional catalog fields copied verbatim from manifest -> index item. */
const PASSTHROUGH_FIELDS = [
  "tagline", "longDescription", "notice", "categories", "workflowTags",
  "tryPrompts", "showcase", "relatedIds", "featuredRank", "links",
  "security", "compatibility", "license", "listedAt",
  "hasConnector", "hasSkills", "skillPaths", "components",
  "connection", "auth", "minDesktopVersion", "supportedPlatforms",
];

/**
 * Build the public registry index.
 * Returns { index, report } — report lists skipped/invalid sources for
 * diagnostics (never silently dropped without a trace).
 */
export function buildRegistryIndex({ now = new Date() } = {}) {
  const components = loadComponents();
  const categories = loadCategories();
  const extensions = loadExtensionManifests();
  const skills = loadSkills();

  const componentIds = new Set(components.keys());
  const skillSlugs = new Set(skills.keys());
  // Registry-wide id space for relatedIds/components cross-references:
  // extension ids + skills/ slugs (both are public catalog ids).
  const registryIds = new Set([
    ...extensions.map((m) => m.data?.id).filter(Boolean),
    ...skillSlugs,
  ]);
  const ctx = { componentIds, categorySlugs: new Set(categories.keys()), skillSlugs, registryIds };

  const items = [];
  const report = { extensions: [], skills: [], warnings: [] };

  // ── registry/extensions/*.json ──
  const seenIds = new Set();
  for (const { file, data } of extensions) {
    const check = validateRegistryExtension(data, ctx);
    const entry = { file, id: data?.id ?? file, ok: check.ok, errors: check.errors };
    report.extensions.push(entry);
    if (!check.ok) {
      report.warnings.push(`${file}: ${check.errors.join("; ")}`);
      continue;
    }
    // Soft-deleted entries never reach the public catalog.
    if (data.deletedAt) {
      report.warnings.push(`${file}: skipped (deletedAt=${data.deletedAt})`);
      continue;
    }
    if (seenIds.has(data.id)) {
      report.warnings.push(`${file}: duplicate registry id "${data.id}"`);
      continue;
    }
    seenIds.add(data.id);

    // Only published entries reach the public catalog.
    if (data.status !== "published") continue;

    const kind = data.kind;
    const item = {
      kind,
      id: data.id,
      slug: data.slug,
      name: data.name,
      description: data.description ?? null,
      iconUrl: data.iconUrl ?? null,
      category: categoryFor(data, categories),
      trustTier: data.trustTier ?? "community",
      author: data.author ?? null,
      sourceType: data.sourceType ?? "official",
      sourceRepo: data.sourceRepo ?? null,
      latestVersion: null,
      releaseDate: null,
      distributionPolicy: data.distributionPolicy ?? "available",
    };

    if (kind === "plugin") {
      item.extensionType = data.extensionType;
      item.componentId = data.componentId ?? null;
      // Version source priority: bound OTA component.json > explicit manifest version.
      const comp = data.componentId ? components.get(data.componentId) : null;
      item.latestVersion = comp?.version ?? data.version ?? null;
      if (comp?.changelog) item.changelog = comp.changelog;
      else if (data.changelog) item.changelog = data.changelog;
    } else {
      // kind === 'skill' — prefer the skills/ package when present.
      const sk = skills.get(data.id) ?? skills.get(data.slug);
      const fm = sk?.frontmatter ?? {};
      item.commandSlug = data.commandSlug ?? fm.commandSlug ?? data.slug;
      item.latestVersion = typeof fm.version === "string" && SEMVER_RE.test(fm.version)
        ? fm.version
        : (data.version ?? null);
      item.description = item.description ?? (typeof fm.description === "string" ? fm.description : null);
      item.name = data.name || fm.name || data.slug;
    }

    // Pass through optional public metadata consumers may use.
    if (data.homepageUrl) item.homepageUrl = data.homepageUrl;
    if (data.permissions?.length) item.permissions = data.permissions;
    if (data.package) item.package = data.package;
    if (data.publishedAt) item.publishedAt = data.publishedAt;

    // Effective distribution mode (explicit or derived — see deriveDistributionMode).
    const mode = deriveDistributionMode(data, componentIds);
    if (mode) item.distributionMode = mode;

    // Marketplace / bundle / connector optional metadata (validated upstream).
    for (const f of PASSTHROUGH_FIELDS) {
      if (data[f] !== undefined) item[f] = data[f];
    }

    items.push(item);
    report.extensions[report.extensions.length - 1].published = true;
  }

  // ── skills/ packages without an explicit extension manifest ──
  // Skills are their own manifest (SKILL.md frontmatter) — same semantics as
  // the startup GitHub Sync: presence on the default branch = published.
  for (const [slug, sk] of skills) {
    if (seenIds.has(slug)) continue; // explicit manifest already emitted
    const fm = sk.frontmatter;
    const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : slug;
    const version = typeof fm.version === "string" && SEMVER_RE.test(fm.version) ? fm.version : null;
    items.push({
      kind: "skill",
      id: slug,
      slug,
      name,
      description: typeof fm.description === "string" ? fm.description : null,
      iconUrl: typeof fm.iconUrl === "string" ? fm.iconUrl : null,
      category: fm.category
        ? { slug: String(fm.category), name: categories.get(String(fm.category))?.name ?? String(fm.category) }
        : null,
      trustTier: "community",
      author: typeof fm.author === "string" ? fm.author : "Theziz",
      sourceType: "github",
      sourceRepo: "faiqyr/theziz-mcp",
      latestVersion: version,
      releaseDate: null,
      distributionPolicy: "available",
      distributionMode: "skill-package",
      commandSlug: typeof fm.commandSlug === "string" ? fm.commandSlug : slug,
    });
    report.skills.push({ slug, version, ok: true });
  }

  items.sort((a, b) => a.id.localeCompare(b.id));

  const index = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    registryVersion: `registry-${now.toISOString().slice(0, 10)}`,
    items,
    categories: [...categories.values()]
      .map((c) => ({
        slug: c.slug,
        name: c.name,
        kind: c.kind ?? "plugin",
        description: c.description ?? null,
        icon: c.icon ?? null,
        sortOrder: typeof c.sortOrder === "number" ? c.sortOrder : 0,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.slug.localeCompare(b.slug)),
  };

  return { index, report };
}
