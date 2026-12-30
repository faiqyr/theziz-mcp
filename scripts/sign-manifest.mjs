#!/usr/bin/env node
/**
 * sign-manifest.mjs
 *
 * Signs the EXACT RAW BYTES of dist/manifest.json with the Ed25519 private
 * key and writes the raw 64-byte signature to dist/manifest.sig.
 *
 *   crypto.sign(null, rawBytes, privateKeyPem)  â€” Ed25519 uses null algorithm
 *
 * Compatible verifiers:
 *   Node:     crypto.verify(null, rawBytes, publicKeyPem, sigBuffer)
 *   OpenSSL:  openssl pkeyutl -verify -rawin -pubin -inkey office-update-public.pem \
 *               -in manifest.json -sigfile manifest.sig
 *
 * Private key resolution (first match wins, NEVER printed):
 *   1. OFFICE_UPDATE_PRIVATE_KEY env var â€” inline PEM or base64-encoded PEM
 *      (processed purely in memory via crypto.createPrivateKey)
 *   2. OFFICE_UPDATE_PRIVATE_KEY_PATH env var â€” filesystem path or inline PEM
 *   3. .keys/office-update-private.pem  (gitignored; run `npm run keys`)
 *
 * Verification mode:
 *   node scripts/sign-manifest.mjs --verify
 *   Verifies dist/manifest.sig against dist/manifest.json using the public
 *   key from OFFICE_UPDATE_PUBLIC_KEY env (PEM or base64) or the committed
 *   office-update-public.pem. Exit 1 on mismatch.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { sign, verify, createPrivateKey, createPublicKey } from "node:crypto";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = join(ROOT, "dist", "manifest.json");
const SIG_PATH = join(ROOT, "dist", "manifest.sig");
const DEFAULT_KEY_PATH = join(ROOT, ".keys", "office-update-private.pem");
const DEFAULT_PUBLIC_KEY_PATH = join(ROOT, "office-update-public.pem");

/** Normalize env-supplied key material: PEM passthrough or base64-of-PEM. */
function normalizeKeyMaterial(raw) {
  const trimmed = raw.trim();
  if (trimmed.includes("BEGIN")) return trimmed;
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    if (decoded.includes("BEGIN")) return decoded;
  } catch {
    /* fall through */
  }
  return null;
}

export function loadPrivateKeyPem(env = process.env) {
  const inline = env.OFFICE_UPDATE_PRIVATE_KEY;
  if (inline) {
    const pem = normalizeKeyMaterial(inline);
    if (!pem) throw new Error("OFFICE_UPDATE_PRIVATE_KEY is set but is not valid PEM/base64-PEM material");
    return pem;
  }
  const fromEnv = env.OFFICE_UPDATE_PRIVATE_KEY_PATH;
  if (fromEnv) {
    // Accept either a filesystem path or inline PEM contents.
    if (existsSync(fromEnv) || isAbsolute(fromEnv)) {
      return readFileSync(fromEnv, "utf8");
    }
    const pem = normalizeKeyMaterial(fromEnv);
    if (pem) return pem;
    if (fromEnv.includes("BEGIN PRIVATE KEY")) return fromEnv;
  }
  if (!existsSync(DEFAULT_KEY_PATH)) {
    throw new Error(
      `private key not found. Run \`npm run keys\` to generate .keys/office-update-private.pem, ` +
        `set OFFICE_UPDATE_PRIVATE_KEY (PEM/base64), or OFFICE_UPDATE_PRIVATE_KEY_PATH.`
    );
  }
  return readFileSync(DEFAULT_KEY_PATH, "utf8");
}

export function loadPublicKeyPem(env = process.env) {
  const inline = env.OFFICE_UPDATE_PUBLIC_KEY;
  if (inline) {
    const pem = normalizeKeyMaterial(inline);
    if (!pem) throw new Error("OFFICE_UPDATE_PUBLIC_KEY is set but is not valid PEM/base64-PEM material");
    return pem;
  }
  if (existsSync(DEFAULT_PUBLIC_KEY_PATH)) {
    return readFileSync(DEFAULT_PUBLIC_KEY_PATH, "utf8");
  }
  throw new Error("public key not found: set OFFICE_UPDATE_PUBLIC_KEY or provide office-update-public.pem");
}

export function signManifest({ manifestPath = MANIFEST_PATH, sigPath = SIG_PATH, keyPem } = {}) {
  const pem = keyPem ?? loadPrivateKeyPem();
  const rawBytes = readFileSync(manifestPath);
  const signature = sign(null, rawBytes, createPrivateKey(pem));
  writeFileSync(sigPath, signature);
  return { manifestPath, sigPath, signatureBytes: signature.length };
}

/** Verify manifest.sig over the exact raw bytes of manifest.json. */
export function verifyManifestSignature({
  manifestPath = MANIFEST_PATH,
  sigPath = SIG_PATH,
  publicKeyPem,
} = {}) {
  const pem = publicKeyPem ?? loadPublicKeyPem();
  const rawBytes = readFileSync(manifestPath);
  const sig = readFileSync(sigPath);
  if (sig.length !== 64) throw new Error(`manifest.sig has ${sig.length} bytes, expected 64`);
  return verify(null, rawBytes, createPublicKey(pem), sig);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    if (process.argv.includes("--verify")) {
      const ok = verifyManifestSignature();
      if (!ok) {
        console.error("[sign] VERIFY FAILED â€” manifest.sig does not match manifest.json");
        process.exit(1);
      }
      console.log("[sign] verify OK â€” manifest.sig matches manifest.json");
    } else {
      const { sigPath, signatureBytes } = signManifest();
      console.log(`[sign] wrote ${sigPath} (${signatureBytes} bytes, raw Ed25519)`);
      // Fail loudly if the just-written signature does not verify.
      const ok = verifyManifestSignature();
      if (!ok) {
        console.error("[sign] self-verify FAILED immediately after signing");
        process.exit(1);
      }
    }
  } catch (err) {
    // Never echo key material â€” err.message from our loaders contains no secrets.
    console.error(err.message ?? err);
    process.exit(1);
  }
}
