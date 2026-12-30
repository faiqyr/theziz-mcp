#!/usr/bin/env node
/**
 * package-components.mjs
 *
 * For every internal_plugins/<pkg> with a component.json and a built dist/index.cjs,
 * produces dist/components/<id>-<version>-<platform>-<arch>.zip containing
 * exactly:
 *   component.json
 *   index.cjs
 *   LICENSES/**   (third-party notices; NOTICE.txt fallback if absent)
 *
 * ZIP entries always use forward slashes, never contain ".." or absolute
 * paths, and never include dev files, tests, or sources.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, statSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import JSZip from "jszip";
import { validateComponentJson } from "../schemas/validate.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(ROOT, "internal_plugins");
const OUT_DIR = join(ROOT, "dist", "components");

const NOTICE_FALLBACK =
  "This component has no third-party runtime dependencies bundled separately.\n";

/**
 * Fixed DOS timestamp for every ZIP entry so builds are byte-reproducible.
 * Without this, JSZip stamps each entry with the current time and every
 * rebuild produces a different SHA-256 â€” which would defeat the cumulative
 * manifest's unchanged-artifact detection (and force needless re-downloads).
 */
const ZIP_DATE = new Date("1980-01-01T00:00:00Z");

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.isFile()) yield p;
  }
}

/** Normalize a filesystem path to a safe ZIP entry name (forward slashes). */
function zipEntryName(absPath, baseDir, prefix) {
  const rel = relative(baseDir, absPath).split(sep).join("/");
  const name = prefix ? `${prefix}/${rel}` : rel;
  if (name.includes("..") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`unsafe zip entry path: ${name}`);
  }
  return name;
}

export function zipFileName(c) {
  return `${c.id}-${c.version}-${c.platform}-${c.architecture}.zip`;
}

export async function packageComponents() {
  mkdirSync(OUT_DIR, { recursive: true });
  const written = [];

  for (const pkg of readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)) {
    const pkgDir = join(PACKAGES_DIR, pkg);
    const manifestPath = join(pkgDir, "component.json");
    const bundlePath = join(pkgDir, "dist", "index.cjs");
    if (!existsSync(manifestPath)) continue;

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const check = validateComponentJson(manifest);
    if (!check.ok) {
      throw new Error(`internal_plugins/${pkg}/component.json invalid: ${check.errors.join("; ")}`);
    }
    if (!existsSync(bundlePath)) {
      throw new Error(`internal_plugins/${pkg}: missing dist/index.cjs â€” run npm run build first`);
    }

    const zip = new JSZip();
    zip.file("component.json", readFileSync(manifestPath), { date: ZIP_DATE });
    zip.file(manifest.entry ?? "index.cjs", readFileSync(bundlePath), { date: ZIP_DATE });

    const licensesDir = join(pkgDir, "LICENSES");
    if (existsSync(licensesDir) && statSync(licensesDir).isDirectory()) {
      for (const file of walk(licensesDir)) {
        zip.file(zipEntryName(file, licensesDir, "LICENSES"), readFileSync(file), { date: ZIP_DATE });
      }
    } else {
      zip.file("LICENSES/NOTICE.txt", NOTICE_FALLBACK, { date: ZIP_DATE });
    }

    // Pin EVERY entry â€” including implicit directory entries like LICENSES/
    // that JSZip stamps with the current time â€” to the fixed DOS timestamp.
    // Without this, rebuilds produce different SHA-256s and defeat the
    // cumulative manifest's unchanged-artifact detection.
    for (const entry of Object.values(zip.files)) entry.date = ZIP_DATE;

    const outPath = join(OUT_DIR, zipFileName(manifest));
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    writeFileSync(outPath, buf);
    written.push(outPath);
    console.log(`[package] ${manifest.id}@${manifest.version} -> ${outPath} (${buf.length} bytes)`);
  }

  // Remove stale ZIPs from previous builds so dist/components only holds
  // artifacts referenced by the current package set. Older versions remain
  // downloadable from their immutable release tags â€” the cumulative manifest
  // keeps pointing at those URLs.
  const keep = new Set(written.map((p) => p.split(sep).pop()));
  for (const f of readdirSync(OUT_DIR)) {
    if (f.endsWith(".zip") && !keep.has(f)) {
      console.log(`[package] removing stale ${f}`);
      rmSync(join(OUT_DIR, f), { force: true });
    }
  }

  return written;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  packageComponents().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
