import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import type { SealedCrypto } from "./relay-sealed-core";

/**
 * The primitives of relay-sealed-core.ts from the noble packages: one
 * implementation for every webview (X25519 in WebCrypto is not in all of them).
 * `random` and the text codec come from the runtime.
 */
export function nobleSealedCrypto(o: { random(length: number): Uint8Array; encode(text: string): Uint8Array; decode(bytes: Uint8Array): string }): SealedCrypto {
  return {
    ...o,
    agreement() {
      const mine = o.random(32);
      return {
        publicKey: x25519.getPublicKey(mine),
        // Throws for a public key that would give an all-zero secret.
        shared: theirs => x25519.getSharedSecret(mine, theirs),
      };
    },
    hkdfSha256: (input, salt, info) => hkdf(sha256, input, salt, info, 32),
    hmacSha256: (mac, data) => hmac(sha256, mac, data),
    sha256: data => sha256(data),
    gcmSeal: (aes, nonce, plain, aad) => gcm(aes, nonce, aad).encrypt(plain),
    gcmOpen: (aes, nonce, sealed, aad) => gcm(aes, nonce, aad).decrypt(sealed),
    verify(publicKeyHex, signature, message) {
      // Platform signers do not normalise s, so a high s is valid here.
      try { return p256.verify(signature, message, hexToBytes(publicKeyHex), { lowS: false, prehash: true, format: "compact" }); } catch { return false; }
    },
  };
}
