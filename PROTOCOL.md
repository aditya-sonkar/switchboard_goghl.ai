# End-to-End Encrypted Private Notes Protocol

## Overview

Switchboard supports private internal notes on a conversation so agents in the same workspace can collaborate without exposing note contents to the server or customers. Encryption and decryption happen exclusively in the browser using the WebCrypto API (`ECDH P-256`, `HKDF-SHA256`, `AES-256-GCM`).

## Who holds which key

| Key | Holder | Lifetime / Storage | Purpose |
| --- | --- | --- | --- |
| Agent Identity Keypair `(priv_A, pub_A)` (`ECDH P-256`) | Agent's browser (`priv_A` never leaves client) | Stored in browser `localStorage` keyed by `sub`, imported as non-extractable `CryptoKey` for derivation | Unwraps per-note DEKs encrypted for agent `A` |
| Agent Public Key (`pub_A` JWK) | Server (`agent_keys` collection) & workspace peers | Uploaded via `POST /api/e2ee/keys`; fetched by authenticated members of the same workspace | Allows peers in the workspace to wrap note DEKs for `A` |
| Per-Note Data Encryption Key (`DEK`, 256-bit `AES-GCM`) | Ephemeral in author's browser during encryption; unwrapped transiently in reader's browser | Random per note; never stored in plaintext or sent to the server | Encrypts/decrypts the note body with `AAD = "${workspace}\|${contact}"` |
| Ephemeral Keypair `(ephPriv, ephPub)` (`ECDH P-256`) | Author's browser (single-use per recipient envelope) | `ephPriv` discarded immediately after wrapping; `ephPub` stored in the envelope | Derives `KEK = HKDF-SHA256(ECDH(ephPriv, pub_R), salt=wrapIv, info="switchboard-note-wrap\|${workspace}\|${recipientSub}")` |

## What the server stores

In MongoDB (`private_notes`), the server stores only:

- Routing & audit metadata: `noteId`, `workspace`, `contact`, `authorSub`, `authorName`, `createdAt`
- Note ciphertext bundle:
  - `ciphertext` (base64 AES-256-GCM output)
  - `iv` (12-byte random nonce, base64)
  - `aad` (`"${workspace}|${contact}"`, binding ciphertext to a single workspace and contact)
  - `envelopes`: array of `{ recipientSub, ephPubJwk, wrapIv, wrappedDek }`
- Validation rejects requests containing plaintext keys (`text`, `plaintext`) or private JWK fields (`d`).

Because `DEK` is encrypted under `KEK` derived from each recipient's `priv_R` (which never leaves the browser), neither the Express server, Redis, nor MongoDB can decrypt `ciphertext`.

## Three attacks this scheme does NOT stop

1. **Malicious or compromised server substituting public keys (MITM key injection):** Because the server hosts the public-key directory (`GET /api/e2ee/keys`) and serves the frontend JavaScript bundle without out-of-band key fingerprint verification or signed transparency logs, a compromised server could inject its own public key as a workspace member or serve backdoored client code to capture future notes.
2. **Metadata and traffic-analysis leakage:** The server still observes `workspace`, `contact`, `authorSub`, timestamps, ciphertext byte lengths, and the exact list of `recipientSub` values in `envelopes`.
3. **XSS, compromised endpoint, or post-removal history access:** Because `priv_A` is stored in browser `localStorage` and decrypted notes live in browser memory/DOM, an XSS vulnerability or compromised agent machine exposes readable notes. Additionally, revoking an agent's workspace membership stops future wrapping for them, but does not prevent them from decrypting older notes already wrapped for `priv_A` if they retained local copies.
