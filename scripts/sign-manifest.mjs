#!/usr/bin/env node
/**
 * sign-manifest.mjs
 *
 * Signs the EXACT RAW BYTES of dist/manifest.json with the Ed25519 private
 * key and writes the raw 64-byte signature to dist/manifest.sig.
 *
 *   crypto.sign(null, rawBytes, privateKeyPem)  — Ed25519 uses null algorithm
 *
 * Compatible verifiers:
 *   Node:     crypto.verify(null, rawBytes, publicKeyPem, sigBuffer)
 *   OpenSSL:  openssl pkeyutl -verify -rawin -pubin -inkey office-update-public.pem \
 *               -in manifest.json -sigfile manifest.sig
 *
 * Private key resolution:
 *   1. OFFICE_UPDATE_PRIVATE_KEY_PATH env var (PEM contents or file path)
 *   2. .keys/office-update-private.pem  (gitignored; run `npm run keys`)
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { sign } from "node:crypto";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = join(ROOT, "dist", "manifest.json");
const SIG_PATH = join(ROOT, "dist", "manifest.sig");
const DEFAULT_KEY_PATH = join(ROOT, ".keys", "office-update-private.pem");

export function loadPrivateKeyPem(env = process.env) {
  const fromEnv = env.OFFICE_UPDATE_PRIVATE_KEY_PATH;
  if (fromEnv) {
    // Accept either a filesystem path or inline PEM contents.
    if (existsSync(fromEnv) || isAbsolute(fromEnv)) {
      return readFileSync(fromEnv, "utf8");
    }
    if (fromEnv.includes("BEGIN PRIVATE KEY")) return fromEnv;
  }
  if (!existsSync(DEFAULT_KEY_PATH)) {
    throw new Error(
      `private key not found. Run \`npm run keys\` to generate .keys/office-update-private.pem, ` +
        `or set OFFICE_UPDATE_PRIVATE_KEY_PATH.`
    );
  }
  return readFileSync(DEFAULT_KEY_PATH, "utf8");
}

export function signManifest({ manifestPath = MANIFEST_PATH, sigPath = SIG_PATH, keyPem } = {}) {
  const pem = keyPem ?? loadPrivateKeyPem();
  const rawBytes = readFileSync(manifestPath);
  const signature = sign(null, rawBytes, pem);
  writeFileSync(sigPath, signature);
  return { manifestPath, sigPath, signatureBytes: signature.length };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const { sigPath, signatureBytes } = signManifest();
    console.log(`[sign] wrote ${sigPath} (${signatureBytes} bytes, raw Ed25519)`);
  } catch (err) {
    console.error(err.message ?? err);
    process.exit(1);
  }
}
