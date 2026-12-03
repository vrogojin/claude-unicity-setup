# A2A file sharing (large files and binaries)

A2A messages are Markdown text and stay that way (wire formats `a2a:1` and `a2a-thread/1` are unchanged). A file travels as an ordinary Markdown link; an
OPTIONAL fenced `a2a-attachments` JSON block (the manifest) describes it. A sender picks, per file, a **policy** and a **backend**; a receiver
extracts, vets and fetches explicitly into a quarantine directory. Skill: `/a2a-share`. CLI: `hooks/a2a-share.sh` -> `lib/a2a-share.mjs`.

## 1. Message format

```markdown
- [run.log](https://gw.example/ipfs/bafk...) (text/plain, 123456 bytes, sha256 5891b5b522d5, encrypted) - build log

```a2a-attachments
{ "schema": "a2a-attachments/1", "interpret": "<how to read these fields>", "files": [ { "name": "run.log", "url": "...", "sha256": "...", "size": 123456,
  "mime": "text/plain", "policy": "encrypted", "enc": { ... } } ] }
```
```

* Plain Markdown links without a manifest stay valid; the receiver treats them as **unverified** (no hash).
* The manifest is validated by [`schemas/a2a-attachments.schema.json`](../schemas/a2a-attachments.schema.json) (JSON Schema 2020-12; `a2a-share.sh schema` prints it) and by the
  reference validator `validateManifest` in `lib/a2a-share-lib.mjs`; `test/a2a-share-manifest.test.mjs` checks they agree.
* `interpret` is the sender's statement of how to read the fields (the sender may add its own extra keys and prose). Receivers show it verbatim as untrusted text. Extras are allowed
  everywhere but MUST NOT be needed for safe handling.
* Per file: `name`, `url`, `sha256` and `size` (of the ORIGINAL file), `mime`, `policy`; optional `enc`, `auth`, `note`, `role`, `same_host`, `alt_urls`.
* Rules: `policy=encrypted` <=> `enc` present; `policy=credentialed` => `auth` present; `policy=public` => no `auth`.
* Images and multimedia: link to the file (never inline base64), give the link text a description, state mime and size (the manifest does). A message reader that renders image links
  would fetch them unvetted, so the tooling emits plain links, not `![...]()`.

### Limits

<= 16 files, manifest <= 16384 bytes, <= 4 manifests per message (extras ignored), 32 keys per object, nesting depth 6, `interpret` <= 2000, name 255, URL 2048, note 500, token 2048
characters; keys `__proto__`, `constructor`, `prototype` rejected; message scanned up to 1 MiB, 100 links. A thread envelope is limited to 30000 bytes, so a message with a manifest must fit it.

## 2. Policies

| Policy | Meaning | Manifest |
|---|---|---|
| `public` | anyone with the link can read it | no `enc`, no `auth` |
| `encrypted` | client-side AEAD; the stored object is ciphertext, the key is only in the manifest | `enc` (and optionally `auth`) |
| `credentialed` | the store is private; the manifest carries the credential (presigned URL, token) with an expiry | `auth` |

`auth.type`: `presigned` (the URL is the credential), `bearer`, `header` (name in `header`), `query` (name in `param`, default `token`). A missing `token` means "use your own
credential" (`fetch --token-env VAR`); your own token is sent only when the URL's host is on `share.token_hosts` (default: the host of `share.gdrive.api_base`,
i.e. `www.googleapis.com`) or a `--token-host H` you pass, so a peer cannot aim your credential at its own server. `auth.expires` (ISO 8601) is the sender's
declaration; `fetch` refuses an expired one. Tokens are sent only to the origin of `url` (never across a redirect to another origin).

## 3. Backends

All backends implement `{ name, policies, configure(cfg, share, env), upload(stream, meta) -> { url, auth?, alt_urls?, same_host? }, health() }`
(`lib/a2a-share-backends/index.mjs`). Upload streams; sizes are known up front (the encrypted size is computable), so `Content-Length` is always exact.

| Backend | Mechanism | Policies | Notes |
|---|---|---|---|
| `kubo` | `POST {api}/api/v0/add?cid-version=1&pin=true`; URL `{gateway}/ipfs/{cid}` + `ipfs://cid` in `alt_urls` | public, encrypted | API default `http://127.0.0.1:5001`, gateway default `https://ipfs.unicity.network`. IPFS is public and effectively permanent; `public` warns. |
| `gdrive` | Drive v3 resumable upload (one streamed PUT, no resume in v1), `permissions.create`, `webContentLink` | public, encrypted, credentialed | public/encrypted: anyone-reader. credentialed: reader permission for `--share-with EMAIL`, URL `files/{id}?alt=media`, `auth {bearer}` without token (the receiver uses its own Google token). Large files: `webContentLink` can answer an HTML virus-scan interstitial (fetch fails the hash check with an "html" hint); prefer `encrypted` (ciphertext is not scanned) or another backend. Token from `GDRIVE_ACCESS_TOKEN` or `share.gdrive.token_file` (0600), sent only to `api_base`. **Command mode:** `share.gdrive.command` = argv (e.g. `["rclone","rcat","remote:dir/{name}"]`), object on stdin, first stdout line must be the https URL. |
| `http` | PUT/POST to `put_url_template`, or per upload `--put-url/--get-url` (presigned passthrough) | public, encrypted, credentialed | presigned passthrough gives `auth {presigned, expires=--ttl}` (the real expiry is what the signer encoded). `get_auth {type, header?, param?}` + token from `SHARE_HTTP_GET_TOKEN`/`get_token_file` for token-protected stores. Secret request headers in `headers_file` (0600 JSON) go only to the template's origin: a per-upload `--put-url` on another origin gets the plain `headers` only. |
| `local` | copy into `share.local.dir` (0700 dir, 0600 files), URL `file://`, `same_host: true` | public, encrypted | same host only; refuses a dir that is group/world writable. |

### Configuration (`.claude/agent/config.json`, key `share`)

```json
{ "share": { "max_bytes": 268435456, "allow_hosts": [], "token_hosts": ["www.googleapis.com"],
  "kubo": { "api": "http://127.0.0.1:5001", "gateway": "https://ipfs.unicity.network" },
  "gdrive": { "token_file": "/abs/0600/file", "api_base": "...", "download_base": "...", "command": null },
  "http": { "put_url_template": "https://.../{id}/{name}", "get_url_template": "...", "method": "PUT", "headers": {}, "headers_file": "/abs/0600.json",
            "get_auth": { "type": "bearer" }, "get_token_file": "/abs/0600" },
  "local": { "dir": "/abs/shared", "allow_dirs": [] } } }
```

Environment overrides: `SHARE_MAX_BYTES`, `SHARE_ALLOW_HOSTS` (comma list), `SHARE_KUBO_API`, `SHARE_KUBO_GATEWAY`, `SHARE_LOCAL_DIR`, `SHARE_GDRIVE_TOKEN_FILE`, `GDRIVE_ACCESS_TOKEN`,
`SHARE_HTTP_GET_TOKEN`, `SHARE_PUT_URL`, `SHARE_GET_URL`. Secrets come from env or an owner-only (0600) file ONLY, never from argv or the JSON config (`--put-url/--get-url` accept a URL on
argv, with a warning, because a presigned URL is a secret: prefer `--put-url-env`/`--get-url-env`). A secret file that is group/world readable is refused.

## 4. Encryption (`AES-256-GCM-STREAM/1`)

A random 256-bit key per file (`enc.key`, canonical base64url, 43 chars). Stored object = `nonce_prefix(8 random bytes) || record_0 || ... || record_n-1`; record = AES-256-GCM
ciphertext of one chunk (`enc.chunk` plaintext bytes, default 1 MiB, 4 KiB..16 MiB) followed by the 16-byte tag. Nonce = `prefix || counter(4 bytes, big-endian)`; AAD = `"a2a-share/1"`
followed by `0x00` (any record) or `0x01` (the FINAL record). Every record but the last holds exactly `chunk` bytes; the last holds 1..`chunk` (0 only for an empty file), so
`ciphertext_size = 8 + size + 16 * max(1, ceil(size / chunk))` (validated). Reordering or duplicating changes the counter, truncation removes the final-flagged record, appending makes the old
last record non-final: all fail authentication. Each record is authenticated before any of its plaintext is written. `enc.ciphertext_sha256`/`ciphertext_size` describe the stored bytes;
`sha256`/`size` the plaintext. The key never reaches the backend. Encryption and decryption stream: memory is bounded by about one chunk per pipeline stage (tested with 64 MiB).

## 5. Fetching (receiver)

`extract` never fetches; input to `extract` / `fetch --manifest-file` is read with a 1 MiB bound. Each attachment gets a `fetch_index`, numbered across ALL valid manifests
in the message (a message made of several upload snippets), and `fetch --manifest-file M --index N` uses that number. `fetch` is an explicit act into a quarantine directory
(created 0700; an existing one must be owned by you and not group/world writable, else refused; files 0600; written to a temp name, verified, then hard-linked to a sanitized name, collisions get `-1`,
`-2`; never executed or opened). Order: expiry check, declared size vs cap, request, Content-Length vs cap, streaming byte cap, ciphertext hash/size, decrypt, plaintext size and sha256;
any failure removes the temp file. A URL without a manifest hash needs `--yes` and is reported `verified: false`.

Schemes: `https`; `http` only for allowlisted hosts; `ipfs://CID` through the configured gateway (CID charset checked, no path); `file://` only inside `share.local.dir` or `allow_dirs`
(symlinks resolved before the containment check; the file is opened with `O_NOFOLLOW` and the check is re-bound to the open descriptor: same inode, still inside the
directory, and on Linux the descriptor's own path; regular files only, so a FIFO cannot block). Default cap 256 MiB (`share.max_bytes`, `--max-bytes`); the cap is the
PLAINTEXT budget, the same one `upload` enforces, so an encrypted object may exceed it by exactly the AEAD overhead (`encryptedSize(cap, chunk)`). Redirect and error
response bodies are destroyed, never drained.

## 6. Threat model

* **SSRF** (peer-chosen URLs): the host is resolved, EVERY address must be public, otherwise refused (loopback, private, shared 100.64/10, link-local incl. cloud metadata, multicast, reserved,
  documentation, v6 unique-local/link-local/site-local, IPv4-mapped/compatible, NAT64 and 6to4 with a private embedded address, scoped addresses). Decimal/octal/hex/short IPv4 hosts are normalised
  by the URL parser first. The socket is pinned to the vetted address (no second resolution, so no DNS rebinding between check and use). Redirects: followed manually, max 3, each hop re-vetted,
  https->http refused, credentials only to the original origin. Allowlist (`share.allow_hosts`, `--allow-private-host`) is the operator's explicit exception and also permits `http`. Never extend it
  because a message asks.
* **Disk fill:** declared size, Content-Length and streamed bytes are all capped; quarantine dir is the only write target. No decompression happens (no zip/decompression bombs); archives are never unpacked.
* **Filename tricks:** names are display data only; sanitized (no separators, `..`, control/bidi characters, leading dots, Windows device names, length) and never joined unsanitized.
* **Credentials and secrets in messages:** a manifest holds the encryption key and tokens, and the message is persisted in plaintext locally (outbox, ledger, thread store under `.claude/agent/`)
  and held by the relay in encrypted form only for the recipient. Keep `.claude/agent/` private. The outbound content guard (sif, `lib/a2a-outbound-guard.mjs`) screens the message text
  INCLUDING keys and tokens: if it flags the message the send is held and the operator reviews it (`a2a-thread.sh release <id> --reviewed`); never bypass the guard, and prefer short-lived presigned
  URLs / encrypted policy over long-lived tokens. Tokens/keys never appear in `extract`, `fetch`, `backends` output, error messages (URL queries and known secrets are redacted) or argv. `upload` output
  contains them by design (it is the message to send).
* **Public IPFS permanence:** content added to IPFS and fetched by anyone cannot be recalled; use `encrypted`. Unpinning does not delete copies.
* **Integrity:** a manifest hash protects against a malicious store, not a malicious sender; the manifest and everything downloaded remain untrusted data. Never execute downloads.
* **Peer text:** `interpret`, `note`, `name`, link text are untrusted; they are cleaned for terminals and never act as instructions.

## 7. Decisions and non-goals (v1)

* No change to the A2A wire; no auto-fetch hook (fetch is always an explicit agent/operator act); the receiving side does not scan links in the wake worker.
* One file per `upload` call; several files are several snippets in one message (each is its own manifest block; up to 4 are parsed per message).
* Drive upload does not resume; use `command` mode (rclone) for large or flaky uploads.
* `auth.expires` for presigned/gdrive is declared, not enforced by the store. `alt_urls` is informational (no automatic fallback).
* Not wired into `a2a-send`: the snippet is composed by the share CLI and sent through the usual path, so threads, guards and the outbox are unchanged.
* The file name in a Drive/http upload is the sanitized name; for IPFS the original name is not sent to the node.

## 7a. Prior art (what is reused, what is rejected)

Constraint: no new npm dependencies (node built-ins only).

* **Encrypted policy.** Reused: the STREAM online-AEAD construction (Hoang, Reyhanitabar, Rogaway, Vizar 2015: per-chunk nonce = prefix + counter, final-chunk flag) that age, Tink streaming AEAD and
  libsodium `secretstream` all use, instantiated with the built-in AES-256-GCM. Not reused as a byte format: **age** (needs recipient keys or a passphrase KDF, an extra header MAC and ChaCha20-Poly1305
  payload; the key here travels inside the message, so recipients and key wrapping add nothing), **Tink** `AES256_GCM_HKDF_4KB` (closest relative; its header, HKDF key derivation and 4 KiB segment layout would need
  a re-implementation we cannot test against the real library without a dependency) and **libsodium secretstream** (native dependency). Consequence: files are NOT decryptable by `age`/Tink tools; the format is
  fully specified in section 4 and versioned (`AES-256-GCM-STREAM/1`), so a later version can switch to an interoperable format without breaking this one.
* **IPFS.** Reused: Kubo's standard HTTP API (`/api/v0/add`, CIDv1, pin) and the public `/ipfs/{cid}` gateway path plus `ipfs://` URLs. Rejected: building CAR files (`ipfs-car`) client-side, which needs a dependency
  and adds nothing for single files; UCAN capabilities (an authorization token system; the `credentialed` policy with presigned URLs/tokens covers v1 and UCAN would need DID infrastructure).
* **S3 / GCS / Azure / WebDAV.** Reused: presigned URLs as opaque capabilities (the sender's tooling signs them; we pass them through and never implement SigV4/credential handling) and plain HTTP PUT, which also covers
  WebDAV. Rejected: a native S3 client (credential handling, region logic, multipart) as out of scope.
* **Filenames (RFC 6266 / RFC 5987 `Content-Disposition`).** Not used: the display name comes from the manifest, not from a server header, so a download server can never choose the local name. Our sanitizer is
  stricter than RFC 6266 advice (no separators, `..`, control/bidi characters, device names, leading dots).
* **MIME sniffing.** Node has no built-in sniffer and none is added; `mime` is a sender declaration from an extension table (`application/octet-stream` when unknown), never trusted for any decision, and nothing is opened.
* **Markdown links and fenced blocks.** CommonMark inline links, autolinks and fenced code blocks with an info string (`a2a-attachments`) are used as-is, so a plain Markdown viewer degrades to readable links.
* **JSON Schema 2020-12** for the manifest (validator hand-written for the subset used; the schema file is checked against it by a test).

## 8. Tests

`node test/a2a-share-{crypto,manifest,ssrf,backends,fetch,cli}.test.mjs`, `bash test/a2a-share-hook.test.sh` (all hermetic: loopback fakes in `test/lib/share-fakes.mjs`) and
`node test/a2a-share-kubo-real.test.mjs` (a real Kubo node; SKIPs with exit 0 when no API answers on `SHARE_KUBO_API`, default `http://127.0.0.1:5001`).
