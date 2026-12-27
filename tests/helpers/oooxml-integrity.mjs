import JSZip from "jszip";
import assert from "node:assert/strict";

/**
 * Lightweight OOXML integrity checks (no Excel/PowerPoint required):
 *  - every .xml/.rels part is well-formed (balanced tags, escaped entities)
 *  - every relationship Target resolves to a part inside the ZIP
 *  - every ZIP part is covered by a [Content_Types].xml Default or Override
 *  - no path traversal / absolute entry names
 */

function stripPrologAndComments(xml) {
  return xml
    .replace(/<\?xml[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/g, "");
}

export function assertXmlWellFormed(name, xml) {
  const body = stripPrologAndComments(xml);
  // Illegal unescaped ampersands.
  const badAmp = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.exec(body);
  assert.equal(badAmp, null, `${name}: unescaped '&' at "${body.slice(Math.max(0, badAmp?.index ?? 0), (badAmp?.index ?? 0) + 40)}"`);

  const stack = [];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = tagRe.exec(body)) !== null) {
    const [, closing, tag, attrs] = m;
    const selfClosing = /\/\s*$/.test(attrs);
    if (closing) {
      const open = stack.pop();
      assert.equal(open, tag, `${name}: mismatched tag — expected </${open}> got </${tag}>`);
    } else if (!selfClosing) {
      stack.push(tag);
    }
  }
  assert.equal(stack.length, 0, `${name}: unclosed tags: ${stack.join(",")}`);
}

function resolveRelTarget(baseDir, target) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return null; // external
  const parts = (baseDir ? baseDir.split("/") : []).concat(target.split("/"));
  const out = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== "." && p !== "") out.push(p);
  }
  return out.join("/");
}

export async function assertOoxmlIntegrity(buffer, label = "package") {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);

  for (const n of names) {
    assert.ok(!n.includes("..") && !n.startsWith("/") && !n.includes("\\"), `${label}: unsafe entry name "${n}"`);
  }

  // Parse content types.
  const ctFile = zip.file("[Content_Types].xml");
  assert.ok(ctFile, `${label}: missing [Content_Types].xml`);
  const ctXml = await ctFile.async("string");
  assertXmlWellFormed("[Content_Types].xml", ctXml);
  const defaultExts = new Set([...ctXml.matchAll(/<Default\b[^>]*\bExtension="([^"]+)"/g)].map((m) => m[1].toLowerCase()));
  const overrideParts = new Set([...ctXml.matchAll(/<Override\b[^>]*\bPartName="([^"]+)"/g)].map((m) => m[1].replace(/^\//, "")));

  for (const n of names) {
    if (n.endsWith(".rels") || n.endsWith(".xml")) {
      const xml = await zip.file(n).async("string");
      assertXmlWellFormed(n, xml);
    }
    const ext = n.includes(".") ? n.split(".").pop().toLowerCase() : "";
    const covered = defaultExts.has(ext) || overrideParts.has(n) || n === "[Content_Types].xml";
    assert.ok(covered, `${label}: part "${n}" not covered by [Content_Types].xml`);
  }

  // Relationship targets must resolve inside the package.
  for (const n of names.filter((x) => x.endsWith(".rels"))) {
    const xml = await zip.file(n).async("string");
    const relRe = /<Relationship\b([^>]*)\/>/g;
    let m;
    while ((m = relRe.exec(xml)) !== null) {
      const attrs = {};
      const attrRe = /([\w:]+)="([^"]*)"/g;
      let am;
      while ((am = attrRe.exec(m[1])) !== null) attrs[am[1]] = am[2];
      if (attrs.TargetMode === "External") continue;
      // For root _rels/.rels the base dir is ""; otherwise the part's dir.
      const basePath = n === "_rels/.rels" ? "" : n.slice(0, n.indexOf("/_rels/"));
      const targetPath = resolveRelTarget(basePath, attrs.Target);
      assert.ok(zip.file(targetPath), `${label}: ${n} references missing part "${attrs.Target}" (resolved "${targetPath}")`);
    }
  }
  return zip;
}

export function decodeBase64(b64) {
  return Buffer.from(b64, "base64");
}
