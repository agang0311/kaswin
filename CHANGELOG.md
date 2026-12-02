# Changelog

All notable changes to Kaswin are documented in this file.

## Contract Profile Compatibility Policy

Every GitHub Release explicitly lists all **compatible contract profiles** compiled into that build.
When a release **adds, changes, or drops** any compatible contract profile:

1. The release entry below **must** include a `Contract Profile Changes` section documenting the old and new 64-hex Profile IDs and backward-compatibility impact.
2. GitHub Actions (`release.yml`) automatically diffs `compatibleProfiles` against the previous `v*` tag and blocks publication if a profile change is not documented in this file.
3. Rounds created under older/incompatible profiles remain read-only under **Incompatible rounds** in newer builds; to settle or operate historical rounds on an older profile, use the matching historical Release artifact.

---

## [v0.1.4.0.38] - 2026-12-02

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `kaswin-v3` | `KAS` / `TKAS` & KCC-20 | `5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c` | **Added** — Unified 11-template `M_SETTLE` DAG (4-slot `factory` root, 1,024 parallel shards × 1,024 records, immediate collect-reserve incentive pool, 12h winner self-claim window) |

### Contract Profile Changes

- **Added `kaswin-v3` (`5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c`)**: Unified native `KAS`/`TKAS` + arbitrary KCC-20 raffle covenant (11 frozen templates compiled with `silverscript-lang 1.0.1`). Pinned 4-slot Factory `kaswinCid` on Mainnet (`c0cacc182193fc5e307ee9f1c7d38b35724095c8488ef6b3a11067fd4bfd6cbd`) and Testnet 10 (`fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832`).
- **Removed `rolling-v1` (`b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5`)**: Dropped legacy `rolling-v1` frontend bundle & plaza compatibility; use Release `v0.1.3.9` or earlier to operate historical `rolling-v1` rounds.
- **Removed `kusdt-v2` (`39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445`)**: Dropped legacy `kusdt-v2` frontend bundle & plaza compatibility; use Release `v0.1.3.9` or earlier to operate historical `kusdt-v2` rounds.

### Added
- **Kaswin v3 11-Template `M_SETTLE` Contracts & Runtime (`contracts/kaswin-v3/*`, `scripts/protocols/kaswin-v3/*`, `scripts/protocols/kaswin-v3.mjs`)**:
  - Unified settlement via `m_settle_kas` (`MAX_BATCH=8`) / `m_settle_kcc20` (`MAX_KCC20_BATCH=3`, aligned with Mainnet 3,885B KCC-20 `MAX_DELEGATES=2`) and compact `264B` `s_frozen` leaves.
  - Built-in Mainnet `kUSDT` plus arbitrary KCC-20 Covenant ID support with on-chain KCC-23 metadata lookup (`symbol`, `name`, `decimals`) and balance detection.
  - Zero-trust PR #1164 node-direct discovery (`getUtxosByCovenantIds` & `getTransactionsByAcceptingBlock`) alongside KCI indexer (`protocol=kaswin-v3`) and REST fallback verified via `p2sh(blake2b256(redeemScript)) === utxo.spk`.
  - Self-contained `unlockDaa` anchoring for the 12-hour exclusive winner self-claim window and per-shard timeout executor incentive.
  - `kaswin-v3` on-chain draw verification (`scheme: 'kaswin-v3'`, big-endian 7-byte target block hash prefix modulo total tickets) with built-in recomputation and one-click Python 3 verification script.
- **Offline Browser & Contract Verification Suites**: Added `tests/web/kaswin-v3-browser.test.mjs`, `tests/contracts/kaswin-v3-vm-verify.mjs`, `tests/redteam/kaswin-v3-redteam.mjs`, and `tests/unit/kaswin-v3-*.test.mjs`.

### Changed
- **Pure `kaswin-v3` Web Bundle (`build/protocol-bundles.mjs`, `build/build.mjs`, `scripts/round/controller.mjs`, `scripts/round/indexer-http.mjs`)**: Bundled `kaswin-v3` exclusively, filtered KCI queries with `protocol=kaswin-v3`, hid legacy incompatible-round sections from Plaza, and switched default production indexers to `https://indexer.kaspay.top/{mainnet,tn10}` with automatic migration from legacy staging caches.
- **Dynamic 1,024-Entry Pixel Ticket Wall (`web/ui/views.ts`, `web/ui/styles.css`)**: Upgraded shard overview tiles to `32×32` adaptive density (`2×2`→`32×32` by fill count, 8 cols ≤ 8 shards / 16 cols > 8 shards) and changed expanded shard matrices to grow row-by-row (`8` cols for `1–32`, `16` cols for `33–256`, `32` cols compact pixel mode for `257–1,024`) instead of pre-filling blank slots.
- **Streamlined Plaza, Create & Rules UX (`web/ui/views.ts`, `web/ui/locales/{zh-cn,en}.ts`, `web/ui/styles.css`)**:
  - Kept the Plaza bottom "Join by round ID / share link" bar always open (single-row on mobile) and removed the redundant Plaza top-right search bar/toggle.
  - Condensed Create view hints, merged KCC-20 new-shard deposit notes into a single deposit bar, and preserved `<details>` open state across live re-renders (`data-dkey`).
  - Enforced strict winner vs. non-winner payout action exclusivity across the 12h self-claim window and allowed `BUY` / `OPEN_SHARD` while `M_OPEN` remains live past `closeDaa`.
  - Removed the warning banner in Rules view, replaced absolute "unmanipulable" wording in Rules intro, and documented the miner block-withholding randomness boundary for very large pools.

### Fixed
- **v3 Settlement & Edge Cases**: Fixed `kaswin-v3` `records` / `frozenRecords` fallback on empty arrays, `shardSize: 1024` propagation in `ProtocolViewMeta`, KCI `assetCid` / `tokenCovenantId` interoperability, and `REROLL` Chinese label (`超时重掷`).

---

## [v0.1.3.9] - 2026-11-27

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Changed
- **KCI `poolValue` & `ticketPrice` support for `rolling-v1`**: Preserved `poolValue` in `sanitizeDiscoveredRound` (`scripts/store/round-store.mjs`) and `DiscoveredRound` (`web/app/types.ts`), and updated `indexedKasPool` in `web/ui/views.ts` to prefer KCI's `poolValue` (and `tickets × ticketPrice`) so multi-shard `rolling-v1` rounds display the full prize pool including frozen shards without the 4 KAS state deposit, falling back to `managerValue - 4 KAS` for older indexers.

---

## [v0.1.3.8] - 2026-11-27

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Fixed
- **Plaza indexed KAS pool display**: Subtract the 4 KAS refundable manager deposit from `managerValue` in `indexedCard`, `discoveredDetailView`, and `exploreView` value sorting so un-synced `rolling-v1` rounds display the actual ticket pool rather than `pool + 4 KAS`.
- **Documentation**: Synced `contracts/kusdt-v2/README.md` frozen template hash table with `contracts/kusdt-v2/artifacts/template-pins.json`.

---

## [v0.1.3.7] - 2026-11-27

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Changed
- **Brand & PWA icons**: Replaced the Kaswin header logo, `favicon`, `apple-touch-icon`, and dynamic PWA manifest icons with the new mint-green ticket + gold `K` emblem (`docs/images/kaswin-icon.svg` and `docs/images/kaswin-icon.png`, scaled to 1.6× / ~90% width), and fixed the `512x512` manifest icon reference.

---

## [v0.1.3.6] - 2026-11-26

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Changed
- **Documentation**: Removed stale `UNVALIDATED` labels across `README.md`, `README.zh-CN.md`, `docs/ARCHITECTURE.md`, `docs/DEVELOPMENT.md`, and `contracts/README.md`; added `docs/REVIEW-V0.1.3.1-20261124.md` and `docs/V3-RESEARCH-NOTES.md`.
- **Redteam baseline**: Added `tests/redteam/kusdt-v2-baseline.mjs` exporting `kaspa-redteam/baseline/1` suites for all 7 `kusdt-v2` contracts.

---

## [v0.1.3.5] - 2026-11-25

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Changed
- **Mobile navigation & compact plaza**: Moved mobile `Explore / Create / Mine / Settings` and theme toggle into a top-right dropdown menu, removed the floating bottom bar and top help icon (keeping **How it works** in the footer), and collapsed the plaza controls into a single compact row (`Live / Ended / Starred` + collapsible search + refresh).
- **Wallet header & Create duration**: Displayed connected wallet balance as a compact two-decimal pill (`bigint`-formatted, no truncated address clutter) and added `Min / Hr / Day` unit selection for custom draw durations.
- **Round detail polish**: Styled starred state with a filled gold star, gave the round hero KPI/stepper more breathing room with a concise single-line close countdown, and removed nested double-card padding in the action panel.
- **Public build & repository hygiene**: Replaced hardcoded staging build flags/URLs and absolute local paths across source, build scripts, tests, and docs with generic build-time/environment configuration; added `win.kaspay.top` to README.

---

## [v0.1.3.4] - 2026-11-25

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Changed
- **ProtocolPlugin architecture & decoupled i18n**: Decoupled `web/` from covenant-specific code via build-time `@kaswin/protocol-bundles`, unified `ProtocolPlugin` / `ProtocolAdapter` interfaces, and structured `web/ui/locales/` (`zh-CN` / `en`) schema.
- **Simplified consumer raffle UI**: Streamlined top navigation (`Explore / Create / Mine`), moved How-it-works to a modal and removed the legacy budget SVG, simplified plaza cards and single-column Create flow (1h / 24h / Custom presets; 1 / 10 ticket quick pills), compacted the round hero KPI bar, and streamlined detail tabs to `Info` (default) + `Pixel wall`.
- **Parallel-shard smart buy & congestion handling**: Switched default kUSDT v2 buy routing to random open-shard selection with automatic UTXO-conflict failover, 3-strike congestion prompt (when active shards `< 8`), and a collapsed **Advanced options** shard selector.
- **Faster transaction preparation**: Parallelized `kusdt-v2` prepare I/O (`Promise.all` + batched node UTXO verification), added 15s wallet KCC-20 candidate prefetch/caching and 5s node fee-rate caching without relaxing on-chain verification.
- **Draw verification & live countdowns**: Enabled two-stage sealed draw countdowns and live 1s sales countdowns across all protocols; added collapsible **Verify draw** in round Info with local BLAKE2b-256 recomputation and a one-click zero-dependency Python 3 verification script.

---

## [v0.1.3.3] - 2026-11-24

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID | Notes |
|---|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` | Unchanged |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` | Unchanged from `v0.1.3.2` (token `50b3477e…1513fd3`) |

### Changed
- **Profile isolation & incompatible rounds**: Verify `kusdt-v2` canonical genesis root / template match on stored rounds (`matchesProfile`) to prevent legacy-profile rounds from polluting active plaza lists; group legacy / incompatible-profile rounds into a low-profile **Incompatible rounds** collapsible section at the bottom of the plaza.
- **Profile transparency**: Display full 64-hex compatible contract Profiles (with one-click copy and GitHub Releases link) on the Rules page and footer; show each round's contract protocol and Profile ID in round details, and show full 64-hex Profile + copy button + GitHub Releases lookup link on incompatible round detail pages.
- **Indexer Profile coverage check**: Validate KCI `/info.profiles` and per-round `protocolId`/`profileId`, surfacing coverage status in Advanced settings and warning in the plaza when a connected indexer does not cover all active Profiles.
- **Branding**: Simplify browser tab title, header brand, footer, PWA manifest, and Kaspire wallet metadata to `Kaswin`.
- **Build & Release**: Record `compatibleProfiles` in `build-manifest.json`; update `.github/workflows/release.yml` to publish all compatible profiles, include matching `CHANGELOG.md` notes, and enforce changelog documentation whenever compatible profiles change.

---

## [v0.1.3.2] - 2026-11-24

### ⚠️ Contract Profile Changes (Breaking for `kusdt-v2`)

- **`kusdt-v2` Profile upgraded (incompatible with `v0.1.3.1` rounds)**:
  - Old (`v0.1.3.1`): `559e67acf808e5d48283421e01ac7dc3134d91109f09ac1257324fa85feb8f2a`
  - New (`v0.1.3.2`): `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445`
  - Reason: canonical genesis root verification, covenant template updates, and audit fixes. Rounds created under `559e67ac…` cannot be operated in `v0.1.3.2+`; use Release `v0.1.3.1` if needed.
- **`rolling-v1` Profile**: unchanged (`b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5`).

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID |
|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` |
| `kusdt-v2` | `kUSDT` (KCC-20) | `39a29f4e215a2d264aa1dad63ec61b41633c7ff3822fe8e8c6d888b32d2e5445` |

### Fixed
- Enforce canonical `kusdt-v2` genesis root verification, submission fence, terminal guards, and security audit fixes.

---

## [v0.1.3.1] - 2026-11-23

### Contract Profile Changes

- **Added `kusdt-v2`**: `559e67acf808e5d48283421e01ac7dc3134d91109f09ac1257324fa85feb8f2a` (KCC-20 kUSDT parallel-shard rounds).
- **`rolling-v1` Profile**: unchanged (`b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5`).

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID |
|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` |
| `kusdt-v2` | `kUSDT` (KCC-20) | `559e67acf808e5d48283421e01ac7dc3134d91109f09ac1257324fa85feb8f2a` |

### Added
- Parallel-shard `kUSDT v2` round creation, buying, drawing, payout/refund settlement, unified UI, confirmation breakdown, and i18n.

---

## [v0.1.0] – [v0.1.2.5]

### Compatible Contract Profiles

| Protocol | Asset | Contract Profile ID |
|---|---|---|
| `rolling-v1` | `KAS` / `TKAS` | `b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5` |

- Initial Rolling v1 sharded KAS covenant release, dual-network switch (Mainnet default + Testnet 10), Kaspire WalletConnect v2 support, terminal shard history preservation, and UI/i18n refinements.
