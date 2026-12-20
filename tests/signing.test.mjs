import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signManifest } from "../scripts/sign-manifest.mjs";

test("signManifest produces a raw Ed25519 signature verifiable over exact bytes", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });

  const dir = mkdtempSync(join(tmpdir(), "theziz-sign-"));
  try {
    const manifestBytes = Buffer.from(
      JSON.stringify({ catalogTag: "t", generatedAt: new Date().toISOString(), components: [] }) + "\n",
      "utf8"
    );
    const manifestPath = join(dir, "manifest.json");
    const sigPath = join(dir, "manifest.sig");
    writeFileSync(manifestPath, manifestBytes);

    const { signatureBytes } = signManifest({ manifestPath, sigPath, keyPem: privatePem });
    assert.equal(signatureBytes, 64); // raw Ed25519 signature size

    const sig = readFileSync(sigPath);
    assert.equal(sig.length, 64);

    // Exact-bytes verification, same as theziz-desktop will do.
    assert.equal(verify(null, manifestBytes, publicPem, sig), true);

    // Tampering with a single byte must fail.
    const tampered = Buffer.from(manifestBytes);
    tampered[10] ^= 0xff;
    assert.equal(verify(null, tampered, publicPem, sig), false);

    // Cross-check with an independent crypto.sign call.
    assert.deepEqual(sig, sign(null, manifestBytes, privatePem));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
