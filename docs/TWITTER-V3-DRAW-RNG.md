# How Kaswin v3 Draws the Winning Ticket (X / Twitter Copy)

Image: [kaswin-v3-draw-rng.png](images/kaswin-v3-draw-rng.png)

---

## Option A: X Thread (5 posts, each ≤ 275 chars — ready for standard X accounts)

### 1/5 (Hook + Image)
How do you run an on-chain lottery with zero operator trust?

Kaswin v3 uses Kaspa's native covenants (KIP-10/17/20/21) so a future L1 block picks the winner. Copy 14 hex chars from any explorer and verify the ticket on a calculator 👇

[Attach: kaswin-v3-draw-rng.png]

### 2/5 (Step 1: Future Boundary — KIP-10)
1/ Lock a future DAA boundary (KIP-10)

When a round seals into M_SEALED, the covenant reads its UTXO DAA score `d` via introspection and enforces a 100 DAA wait (~10s at 10 BPS).

`boundary = d + 100`

At seal time, that block doesn't exist yet—nobody can pre-pick it.

### 3/5 (Step 2: PASS-A Proof — KIP-21 + KIP-17)
2/ Prove the first crossing block (KIP-21 + KIP-17)

Once the selected chain produces the first block T where `parentDaa < boundary <= targetDaa`, anyone submits a 240B PASS-A proof.

Script checks `OpChainblockSeqCommit(T)` via BLAKE3—unforgeable & non-cherry-pickable.

### 4/5 (Step 3: 7-Byte Modulo)
3/ Compute the ticket number

v3 strips sampling down to the essentials: take the first 7 bytes (first 14 hex chars) of target block hash `thash` as a big-endian 56-bit int:

`ticket = u56(thash[0..7]) % totalTickets`

With 2⁵⁶ ≈ 7.2×10¹⁶, modulo bias is < 10⁻⁷.

### 5/5 (Step 4: 2-Step Lookup & Reroll — KIP-20 + KIP-17)
4/ Scale to 1M+ records (KIP-20 + KIP-17)

M_SEALED stores only 40B batch summaries under a KIP-20 covenant ID. DRAW submits just the winning branch (`batchMeta → batchRaw → sOpen`) for two blake2b checks to lock `winnerPk`.

Un-drawn after 12h (432k DAA)? Anyone can Reroll.

---

## Option B: Single Long Post (for X Premium / X Articles, ~1,450 chars)

How does Kaswin v3 pick a lottery winner on Kaspa L1 without trusting an operator?

Built on Kaspa's Toccata-era covenant stack (**KIP-10, KIP-17, KIP-20, and KIP-21**) using a 14-template SilverScript DAG (no ZK precompiles needed), Kaswin v3 derives the winning ticket directly from a future Kaspa block header—and makes it simple enough to verify on a calculator.

1. **Lock a future boundary (KIP-10)**: When a round seals into `M_SEALED` at UTXO DAA `d` (read via KIP-10 introspection), the covenant enforces a 100 DAA delay (~10s at 10 BPS): `boundary = d + 100`. At seal time, the target block does not exist yet.
2. **Prove the first crossing block (KIP-21 + KIP-17)**: Anyone submits a 240-byte PASS-A proof for the first selected-chain block `T` with `parentDaa < boundary <= targetDaa`. The contract reads `T`'s sequence commitment via `OpChainblockSeqCommit(T)` (KIP-21) and verifies it in-script with BLAKE3 (KIP-17)—preventing block cherry-picking or tampering.
3. **7 bytes & modulo**: Take the first 7 bytes (first 14 hex characters on any explorer) of `thash` as a big-endian 56-bit integer, then compute `ticket = u56(thash[0..7]) % totalTickets`. With `2^56 ≈ 7.2×10^16`, modulo bias is negligible (`< 10^-7`).
4. **2-step hash lookup at 1M+ scale (KIP-20 + KIP-17)**: `M_SEALED` tracks lineage via KIP-20 `covenantId` and stores only 40B batch summaries (`1,024 × 1,024` capacity). `DRAW` supplies only the winning branch (`batchMeta[b] → batchRaw[j] → sOpen.records[i]`), verified with two `blake2b` checks to lock `winnerPk`. If un-drawn after 432,000 DAA (~12h), anyone can permissionlessly call `Reroll` to anchor a fresh future block.

[Attach: kaswin-v3-draw-rng.png]
