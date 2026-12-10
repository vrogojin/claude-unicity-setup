# sphere-sdk

> **Purpose:** TypeScript SDK providing the core API for Unicity token operations — payments, state transitions, identity, and provider-based network access.

## Build & Test

```bash
npx tsup          # Build (outputs to dist/)
npx vitest run    # Run all tests (~1475 tests)
npx eslint .      # Lint
npx tsc --noEmit  # Type check only
```

## Public API (root export `@unicitylabs/sphere-sdk`, checked against 0.19.2)

Subpath exports: `./impl/nodejs`, `./impl/browser` (provider factories `createNodeProviders` / `createBrowserProviders`), `./impl/shared/wallet-api`, `./core`, `./token-engine`, `./payments-v2`, `./connect*`.

### Core
- **`Sphere`** — Main entry point (`Sphere.init/load/import`); needs `storage`, `transport`, `oracle`, `walletApi` and `network` (see the 0.19.x notes). Exposes `sphere.payments` (absent with `walletApi: 'none'`), communications and group-chat modules.
- Identity helpers — `generateMnemonic`, `identityFromMnemonicSync`, `deriveKeyAtPath`, `DEFAULT_DERIVATION_PATH` (`m/44'/0'/0'/0/0`), `getPublicKey`; nametag helpers `normalizeNametag`, `isValidNametag`, `hashNametag`.

### Modules (runtime exports: `CommunicationsModule`, `GroupChatModule`, `MarketModule`, `createPriceProvider`; payments live behind `sphere.payments` and `./payments-v2`)
- **Payments (v2)** — token transfers with server-side custody in wallet-api (not a root-exported class).
- Communications / group chat — Nostr DMs and NIP-29 groups. There are no root-exported `L1PaymentsModule`, `TokensModule` or `ProofsModule`, and no `SphereConfig` type; those names belonged to the 0.5-0.8 line.

### Provider interfaces (types)
- **`TransportProvider`** — peer communication (Nostr implementation).
- **`OracleProvider`** — state/inclusion-proof oracle.
- **`StorageProvider`** — local key-value storage (file / IndexedDB / localStorage). IPFS storage was removed; token custody is the wallet-api backend.

### Types
- `TransferRequest`, `TransferResult`, `TrackedAddress` are exported types; token state and inclusion proofs come from `state-transition-sdk`.

## Version 0.19.x notes (breaking vs 0.14.x)

- Repo moved to `unicity-sphere/sphere-sdk` (npm scope stays `@unicitylabs`). Node `>=22`, peer `ws >=8`. Depends on `state-transition-sdk` exactly `3.0.1` (flag day vs 2.x) and `nostr-js-sdk ^0.6.1`.
- **`walletApi` is required on every entry point** (`Sphere.init/load/import`, provider factories): a config object, or `'none'` for messaging-only wallets (no money, `sphere.payments` throws `PAYMENTS_NOT_COMPOSED`). Omitting it throws `INVALID_CONFIG`. `network` must be the same literal (e.g. `'testnet2'`) in the provider factory, the `walletApi` config and `Sphere.init`.
- Token custody is server-side (wallet-api); local token storage providers and IPFS sync were removed. `StorageProvider.get()` rejects (not `null`) when the store is unreadable; providers expose `backingStoreId`.
- This repo (`lib/sphere-helper.mjs`) only uses the pure helpers (`generateMnemonic`, `identityFromMnemonicSync`, `deriveKeyAtPath`, `DEFAULT_DERIVATION_PATH`, `getPublicKey`, `normalizeNametag`, `isValidNametag`, `hashNametag`) plus `nostr-js-sdk`; it never instantiates `Sphere`, so `walletApi` does not affect it. Any new code that calls `Sphere.init` must pass `walletApi: 'none'` for messaging.

## Dependencies

- `state-transition-sdk` — State transition logic and predicate evaluation
- Network services: aggregator-go (L3), bft-core (L2), alpha (L1)

## Depended On By

- `sphere` — React app uses sphere-sdk via adapter layer
- `openclaw-unicity` — AI agent plugin wraps sphere-sdk for tool access

## Key Patterns

- **Provider pattern**: Network access via injectable providers (transport, oracle, storage). Swap implementations for testing.
- **Module pattern**: Functionality grouped into modules (`sphere.payments`, communications, group chat). Each module is independently testable.
- **Identity-first**: All operations require an `Identity`. Created from mnemonic or raw keypair.
- **Async-first**: All network operations return Promises. Use `await` throughout.

## Constraints

- All crypto uses secp256k1 (NOT ed25519)
- Mnemonics are BIP-39, key derivation is BIP-32
- Token state is immutable — transitions create new state
- Provider implementations must handle Nostr relay disconnections gracefully
- Never log private keys or mnemonics

## Status

Identity, Nostr transport, communications and the wallet-api-backed payments path are the supported surface in 0.19.x. IPFS/IPNS sync and local token storage no longer exist.
