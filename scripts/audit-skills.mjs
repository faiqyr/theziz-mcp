#!/usr/bin/env node
/**
 * audit-skills.mjs
 *
 * Static audit of the official `skills/` folder synced by theziz-startup's
 * GitHub Sync (`skills/<slug>/SKILL.md`). Pure file checks â€” no network,
 * no execution of skill content.
 *
 * Per skill folder it validates:
 *   1. Slug safety: ^[a-z0-9][a-z0-9-]{0,63}$ (exact SKILL_DIR_RE used by
 *      githubSync.ts â€” underscores/dots/uppercase would be silently skipped)
 *      and not a reserved system name.
 *   2. SKILL.md exists, <= 512 KB (MAX_SKILL_MD_BYTES in githubSync.ts).
 *   3. YAML frontmatter block parses to a mapping and carries the required
 *      fields: name, description, version (semver), category, commandSlug.
 *   4. Companion files: no .env / secret / key material, no symlinks, no
 *      path-traversal or absolute names, no node_modules.
 *
 * Usage: node scripts/audit-skills.mjs [--skills-dir=DIR]
 * Exit code 1 on any failure; warnings do not fail the run.
 */
import { readdirSync, readFileSync, existsSync, lstatSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* Mirrors frontend/src/lib/admin/githubSync.ts in theziz-startup. */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_MD_BYTES = 512 * 1024;
const MAX_SKILLS = 100;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/* Slugs that would collide with registry/system surfaces or confuse users. */
const RESERVED_SLUGS = new Set([
  "admin", "api", "assets", "auth", "categories", "components", "config",
  "dashboard", "docs", "download", "health", "icon", "icons", "manifest",
  "marketplace", "official", "plugins", "registry", "releases", "skills",
  "static", "status", "sync", "system", "theziz", "uploads", "users",
  "versions", "v1", "v2", "internal", "root", "null", "undefined",
]);

const FORBIDDEN_NAME_RES = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.keys\//i,
  /(^|\/)node_modules\//i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)/i,
];

const SECRET_CONTENT_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgho_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
];

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.isFile() || entry.isSymbolicLink()) yield p;
  }
}

/** Path-safety + forbidden-name check for one file inside a skill folder. */
function checkCompanionPath(absPath, skillDir) {
  const errors = [];
  const rel = relative(skillDir, absPath).split(sep).join("/");
  if (!rel || rel.startsWith("..") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    errors.push(`unsafe path in skill: ${rel}`);
    return errors;
  }
  for (const re of FORBIDDEN_NAME_RES) {
    if (re.test(rel)) errors.push(`forbidden file in skill: ${rel}`);
  }
  return errors;
}

function isTextual(name) {
  return /\.(md|txt|json|ya?ml|ts|js|cjs|mjs|py|sh|xml|csv|toml)$/i.test(name);
}

/** Parse + validate one SKILL.md. Returns { errors, warnings, frontmatter }. */
export function auditSkillMarkdown(text, { slug } = {}) {
  const errors = [];
  const warnings = [];

  const m = text.match(FRONTMATTER_RE);
  if (!m) {
    errors.push("SKILL.md missing YAML frontmatter (--- ... --- block)");
    return { errors, warnings, frontmatter: null };
  }

  let fm;
  try {
    fm = parseYaml(m[1]);
  } catch (err) {
    errors.push(`invalid YAML frontmatter: ${err.message}`);
    return { errors, warnings, frontmatter: null };
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) {
    errors.push("SKILL.md frontmatter is not a YAML mapping");
    return { errors, warnings, frontmatter: null };
  }

  const name = typeof fm.name === "string" ? fm.name.trim() : "";
  const description = typeof fm.description === "string" ? fm.description.trim() : "";
  const version = typeof fm.version === "string" ? fm.version.trim() : "";
  const category = typeof fm.category === "string" ? fm.category.trim() : "";
  const commandSlug = typeof fm.commandSlug === "string" ? fm.commandSlug.trim() : "";

  if (!name) errors.push("frontmatter.name is required");
  else if (!SLUG_RE.test(name)) errors.push(`frontmatter.name "${name}" is not a clean slug`);
  if (!description) errors.push("frontmatter.description is required");
  if (!version) errors.push("frontmatter.version is required");
  else if (!SEMVER_RE.test(version)) errors.push(`frontmatter.version "${version}" is not semver`);
  if (!category) errors.push("frontmatter.category is required");
  if (!commandSlug) errors.push("frontmatter.commandSlug is required");
  else if (!SLUG_RE.test(commandSlug)) errors.push(`frontmatter.commandSlug "${commandSlug}" is not a clean slug`);

  if (slug && name && name !== slug) {
    warnings.push(`frontmatter.name "${name}" differs from folder slug "${slug}"`);
  }

  return { errors, warnings, frontmatter: fm };
}

/** Audit every <scope>/<plugin>/skills/<slug>/ folder. Returns { errors, warnings, skills }. */
export function auditSkills({ skillsDir } = {}) {
  if (!skillsDir) {
    // Default: scan internal_plugins/*/skills and external_plugins/*/skills.
    const merged = { errors: [], warnings: [], skills: [] };
    for (const scope of ["internal_plugins", "external_plugins"]) {
      const base = join(ROOT, scope);
      if (!existsSync(base)) continue;
      for (const d of readdirSync(base, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const sub = join(base, d.name, "skills");
        if (!existsSync(sub)) continue;
        const part = auditSkills({ skillsDir: sub });
        merged.errors.push(...part.errors.map((e) => `${scope}/${d.name}: ${e}`));
        merged.warnings.push(...part.warnings.map((w) => `${scope}/${d.name}: ${w}`));
        merged.skills.push(...part.skills);
      }
    }
    return merged;
  }
  const sDir = skillsDir;
  const report = { errors: [], warnings: [], skills: [] };

  if (!existsSync(sDir)) {
    report.warnings.push(`skills dir not found: ${sDir} â€” nothing to audit`);
    return report;
  }

  const entries = readdirSync(sDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const strayFiles = entries.filter((e) => !e.isDirectory() && e.name !== "README.md");
  for (const f of strayFiles) {
    report.warnings.push(`unexpected file at skills/ root (ignored by sync): ${f.name}`);
  }
  if (dirs.length > MAX_SKILLS) {
    report.errors.push(`too many skill folders: ${dirs.length} > ${MAX_SKILLS}`);
  }

  for (const slug of dirs) {
    const skillDir = join(sDir, slug);
    const comp = { slug };
    report.skills.push(comp);

    if (!SLUG_RE.test(slug)) {
      report.errors.push(`skills/${slug}: invalid slug â€” must match ${SLUG_RE}`);
      continue;
    }
    if (RESERVED_SLUGS.has(slug)) {
      report.errors.push(`skills/${slug}: reserved slug`);
    }

    const skillMdPath = join(skillDir, "SKILL.md");
    if (!existsSync(skillMdPath)) {
      report.errors.push(`skills/${slug}: SKILL.md missing`);
      continue;
    }

    const mdStat = statSync(skillMdPath);
    if (mdStat.size > MAX_SKILL_MD_BYTES) {
      report.errors.push(`skills/${slug}: SKILL.md too large (${mdStat.size} > ${MAX_SKILL_MD_BYTES} bytes)`);
    }

    const text = readFileSync(skillMdPath, "utf8");
    const parsed = auditSkillMarkdown(text, { slug });
    for (const e of parsed.errors) report.errors.push(`skills/${slug}: ${e}`);
    for (const w of parsed.warnings) report.warnings.push(`skills/${slug}: ${w}`);
    if (parsed.frontmatter?.version) comp.version = parsed.frontmatter.version;
    if (parsed.frontmatter?.name) comp.name = parsed.frontmatter.name;
    comp.sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    comp.bytes = Buffer.byteLength(text, "utf8");

    // Companion files (everything except SKILL.md itself).
    let files = 0;
    for (const abs of walk(skillDir)) {
      if (abs === skillMdPath) continue;
      files++;
      for (const e of checkCompanionPath(abs, skillDir)) report.errors.push(`skills/${slug}: ${e}`);
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        report.errors.push(`skills/${slug}: symlink not allowed: ${relative(skillDir, abs)}`);
        continue;
      }
      const rel = relative(skillDir, abs).split(sep).join("/");
      if (isTextual(rel) && lst.size <= 2 * 1024 * 1024) {
        const body = readFileSync(abs, "utf8");
        for (const re of SECRET_CONTENT_RES) {
          if (re.test(body)) {
            report.errors.push(`skills/${slug}: possible secret material in ${rel} (${re.source})`);
          }
        }
      }
    }
    comp.companionFiles = files;
  }

  return report;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const report = auditSkills({ skillsDir: argValue(process.argv, "skills-dir") });
    for (const w of report.warnings) console.warn(`[audit:skills] WARN ${w}`);
    for (const s of report.skills) {
      console.log(
        `[audit:skills] ${s.slug}@${s.version ?? "?"}: ${s.bytes ?? "?"} bytes SKILL.md, ` +
          `${s.companionFiles ?? 0} companion file(s)`
      );
    }
    if (report.errors.length > 0) {
      for (const e of report.errors) console.error(`[audit:skills] FAIL ${e}`);
      process.exit(1);
    }
    console.log(`[audit:skills] OK â€” ${report.skills.length} skill(s) audited`);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
