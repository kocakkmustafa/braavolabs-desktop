# Sealed companion sessions (ONY-15)

Off by default. A build has it only with both `VITE_BRAAVO_SEALED_RELAY=1` (page) and `BRAAVO_SEALED_RELAY=1` (native host) in its environment; the server needs `RELAY_SEALED_ENVELOPE`. With only one of the two, turning Companion on fails and nothing is sent.

- The relay stores and forwards the session's text, output, approvals and messages but cannot read them. Contract: the platform's `docs/relay-sealed-envelope.md`. If a session cannot be sealed it is not started; there is no readable fallback.
- This computer signs with its executor key. A start never makes that key: while the computer is not connected, the native question of `computer_executor_connect` comes first, and without a yes there (or with a closed window) nothing is made, sent or started. If the server wants the code from the e-mail, Companion's settings ask for it. The key stays in the native host, which builds the signed text itself from the session id, an agreement key and an epoch (`relay_sealed.rs`).
- The server names the paired phones, but a phone reads only after the owner allowed it in Settings, Companion. Compare the letters there with the letters the phone shows. The list is kept per computer key in the page's local storage (public keys only).
- `relay-sealed-core.ts` and `relay-sealed-host.ts` are the same files, byte for byte, as in the CLI; the phone app has the same core. Change them together.
- Crypto: `@noble/curves`, `@noble/ciphers`, `@noble/hashes`, exact versions, because X25519 is not in every webview.
