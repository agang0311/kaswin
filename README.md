# Kaswin

**Permissionless, serverless on-chain raffles on Kaspa L1.**

English | [中文](README.zh-CN.md) · [Live App](https://win.kaspay.top) · [Releases](https://github.com/agang0311/kaswin/releases) · [Changelog](CHANGELOG.md)

Kaswin is an open-source Kaspa Layer-1 raffle protocol and static single-page web application built with [SilverScript](https://github.com/kaspanet/silverscript) covenants and a TypeScript/JavaScript client. Funds are held exclusively by L1 covenant scripts—there is no backend operator, no admin key, and no platform fee.

## Highlights

- **100% On-Chain Covenant Custody** — Ticket funds, draws, payouts, and refunds are enforced directly by Kaspa L1 covenants. **0% platform fee**; participants only pay Kaspa network fees.
- **Unified Multi-Asset Protocol (`kaswin-v3`)** — One 11-template `M_SETTLE` covenant DAG supports both native **`KAS` / `TKAS`** and any standard **KCC-20** token (with built-in Mainnet `kUSDT` and automatic on-chain **KCC-23** metadata lookup). Each round scales up to **1,024 parallel shards × 1,024 entries** with no ticket cap and zero listing fee via the 4-slot Factory covenant.
- **Independently Verifiable On-Chain Draw** — After closing and sealing, the winning ticket is computed deterministically from the big-endian 7-byte prefix of the target selected-chain block hash 100 DAA after sealing (`int(target_block_hash[:14], 16) % total_tickets + 1`). Every drawn round includes built-in local recomputation and a one-click, zero-dependency Python 3 verification script.
- **Serverless & Dual Discovery** — Compiles into a self-contained static web bundle (`dist/index.html` + `dist/kaspire-wc.js`) that connects directly to Kaspa nodes over wRPC, combining a read-only KCI indexer with zero-trust node-direct covenant discovery (`getUtxosByCovenantIds` & `getTransactionsByAcceptingBlock`).
- **Permissionless Settlement, Self-Claim Window & Full Refunds** — Anyone can advance shard collection (funded from a built-in per-shard reserve pool), drawing, rerolling after a 12h draw timeout, or settlement. Winners have a **12-hour exclusive fee-free self-claim window**, after which anyone can push payout for the configured per-shard incentive. Rounds closing with fewer than 3 tickets refund all ticket funds and deposits automatically.
- **Wallet Support** — Works with **KasWare**, **Kastle**, **Kaspire** (WalletConnect), and watch-only recipient addresses. Mainnet disables in-memory plaintext private keys; Testnet 10 retains them for testing.

## How It Works

1. **Create** — Choose native `KAS` / `TKAS`, a known KCC-20 token (such as Mainnet `kUSDT`), or any custom KCC-20 Covenant ID, set ticket price and draw duration, optionally customize the timeout payout incentive, and lock a refundable **4 KAS** creator deposit (auto-listed via the Factory with no listing fee).
2. **Buy** — Before collection starts, anyone can buy tickets into open parallel shards. Opening a new shard locks a refundable shard deposit (**2 KAS** for native rounds, or **4 KAS** for KCC-20: 2 KAS ledger + 2 KAS vault) plus a small collect-reserve incentive, returned in full at settlement.
3. **Collect, Seal & Draw** — Once the close DAA is reached, anyone can collect open shards into compact frozen leaves (`S_FROZEN`) and seal the round (or close immediately if empty / refund directly if fewer than 3 tickets were sold). At 100 DAA after sealing, anyone triggers the on-chain draw against the target block hash.
4. **Payout or Refund** — The winner claims 100% of the prize pool fee-free during the 12-hour self-claim window; after 12 hours, helpers can push payout and earn the configured per-shard incentive. When all shards are settled, creator and shard deposits return automatically in full.

## Built-in Protocol & Contract Profile

The web bundle compiles and pins the `kaswin-v3` 11-template `M_SETTLE` protocol by its deterministic 64-hex Contract Profile ID (the pinned `factory` template hash):

| Protocol | Assets | Networks | Sharding Model | Contract Profile ID |
|---|---|---|---|---|
| `kaswin-v3` | `KAS` / `TKAS` & any KCC-20 token | Mainnet, Testnet 10 | Up to 1,024 parallel shards × 1,024 entries | `5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c` |

Pinned 4-slot Factory Covenant IDs (`contracts/kaswin-v3/artifacts/network-pins.json`):

- **Kaspa Mainnet**: `c0cacc182193fc5e307ee9f1c7d38b35724095c8488ef6b3a11067fd4bfd6cbd`
- **Testnet 10**: `fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832`

- **Legacy Profile Isolation**: `kaswin-v3` drops frontend compatibility with legacy `rolling-v1` and `kusdt-v2` profiles. To view or settle historical rounds created under older profiles, use the matching historical build from [Releases](https://github.com/agang0311/kaswin/releases).
- **Node-Direct & Pruning Resilience**: Active and unsettled `kaswin-v3` rounds always keep a live Manager UTXO under `kaswinCid`, enabling indexer-free discovery and settlement verification against live node UTXOs; `redeemScript` preimages are reconstructed from local cache, KCI, or REST fallback when historical blocks are pruned.

## Build & Self-Host

Requires **Node.js 22+**:

```sh
npm ci
npm run build        # Mainnet-default bundle (switchable to Testnet 10 in Settings)
# or:
npm run build:tn10   # Testnet 10-default bundle
```

Outputs in `dist/`:

```text
dist/
  index.html           # Self-contained SPA with pinned kaswin-v3 artifacts & CSP hash
  kaspire-wc.js        # Lazy-loaded WalletConnect bundle for Kaspire (SRI-pinned)
  build-manifest.json  # Reproducible input hashes, version, and compatibleProfiles
  _headers             # Security headers for static hosts (e.g. Cloudflare Pages)
```

Serve `dist/` on any static host or open locally. To override default endpoints at build time without editing source files, pass CLI flags (`--mainnet-indexer`, `--tn10-indexer`, `--mainnet-node`, `--tn10-node`) or the corresponding `KASWIN_*` environment variables.

## Security & Verification Boundaries

- **Node-Verified State**: On Kaspa L1, block inclusion does not equal transaction acceptance. Indexers and REST endpoints are used only for read-only discovery; the client verifies UTXO state, pinned template hashes, and transaction acceptance directly against the connected Kaspa node.
- **Randomness Boundary**: Draws commit to the future selected-chain block hash 100 DAA after sealing, so neither the frontend nor the round creator can influence outcomes. For very large prize pools, however, a miner who happens to mine the target block could theoretically forfeit the block reward to withhold the block and trigger a reroll.
- **Key Hygiene & Precision**: Private keys never leave browser extension wallets or mobile WalletConnect signers on Mainnet (in-memory plaintext keys are disabled on Mainnet). All monetary amounts are handled as `bigint` or decimal strings.
- **Audit Status**: These contracts have not undergone a formal third-party commercial security audit. Review contract rules and transaction previews before committing mainnet funds.

## Repository Layout

```text
contracts/   SilverScript sources, templates, and pinned artifacts (kaswin-v3 active; rolling-v1 & kusdt-v2 archived)
scripts/     Core codec/crypto/mass (TS), protocol plugins (kaswin-v3), chain RPC, round controller, wallets & indexer
web/         TypeScript SPA orchestration (app/) and views, styles, locales (ui/)
build/       Core TS compiler, protocol bundle loader, static HTML builder & deployment tools
tests/       Unit, contract/VM, red-team baseline, and browser regression suites
docs/        Architecture, development guide, and protocol specifications
```

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md)
- [Development Guide](docs/DEVELOPMENT.md)
- [Kaswin v3 Contracts (`kaswin-v3`)](contracts/kaswin-v3/README.md) · [Kaswin v3 Unified Specification](docs/V3-UNIFIED-SPEC.md)
- [Archived Legacy Contracts (`rolling-v1`)](contracts/README.md) · [Archived Legacy Contracts (`kusdt-v2`)](contracts/kusdt-v2/README.md)
- [Runtime & Protocol Scripts](scripts/README.md) · [Web Client](web/README.md)
- [Changelog & Profile Compatibility Policy](CHANGELOG.md)
