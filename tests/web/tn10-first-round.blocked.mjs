/**
 * TN10 first browser round: REVIEW DRAFT ONLY, BLOCKED / NOT_RUN.
 *
 * This is deliberately not a live runner. The existing bridge sees wallet-signed
 * transactions only; no available submission barrier accounts for unsigned submits.
 * Executing this file fails before opening a browser, wallet, file, or network.
 * Do not remove the failure until the missing integration is implemented and reviewed.
 *
 * Intended building blocks:
 *   ./kasware-bridge.mjs: openKaswareBridge, switchRole, markAccepted
 *   ./kaswin-v3-bridge-evidence.mjs: createV3Tn10BridgeVerifiers
 *   ./kaswin-v3-tn10-evidence.mjs: createV3Tn10Evidence
 *   ./kaswin-v3-page-driver.mjs: createV3PageDriver
 *   ./lock.mjs: shared wallet locks (already acquired by openKaswareBridge)
 *
 * IMPORTANT: the bridge ledger covers signed intents only. It is not a complete
 * experiment budget. Evidence verification after submission cannot prevent an
 * unsigned transaction from exceeding the budget before it is broadcast.
 */

export const firstRoundPlan = Object.freeze({
  status: 'BLOCKED_NOT_RUN',
  browser: 'chromium',
  viewport: Object.freeze({width: 390, height: 844}),
  networkId: 'testnet-10',
  feeLimitSompi: '200000000',
  create: Object.freeze({role: 'creator', price: '1', minutes: '1'}),
  purchases: Object.freeze([
    Object.freeze({role: 'buyer1', quantity: '2'}),
    Object.freeze({role: 'buyer2', quantity: '2'}),
  ]),
  remaining: Object.freeze(['collect', 'draw', 'winner-payout']),
  acceptance: 'selected-chain node evidence for each actual transaction',
  unknown: 'stop; retain original intent; no automatic retry',
});

/* Before implementing the live entry point:
 *
 * 1. Establish one controlled browser submission path before navigation. Reject
 *    unknown methods/encodings, replacement submits, and all bypass paths. Bind
 *    the actual submit connection and evidence to TN10. Never give keys to page.
 * 2. For EVERY actual transaction, including transactions with no wallet
 *    signature, independently verify all live inputs; calculate the fee from
 *    inputs minus outputs using bigint; enforce the shared 200000000 sompi cap
 *    before sending; persist a crash-safe reservation and exact transaction.
 *    Tie signed submissions to the bridge's exact signed witness. An unknown
 *    result must survive process restart and prevent any further send.
 * 3. Independently identify and authorize the deployed factory/round, action,
 *    inputs and outputs; obtain the exact actual submit and pre-submit cursor.
 *    Reuse the bridge's three shared wallet locks, without taking them twice.
 * 4. Call the page driver only with that real barrier. For every transaction,
 *    verify selected-chain acceptance and actual fee/computeMass/storageMass via
 *    the TN10 evidence adapter; durably record txid, role, action, fee, mass and
 *    acceptance before the next action. Call bridge.markAccepted for every
 *    bridge-signed transaction. Unsigned transactions require the same receipt.
 * 5. Resolve the created round and selected shard from verified chain evidence,
 *    reconnect after switchRole, perform the two purchases, and inspect verified
 *    round state to decide the exact number of collect steps. Independently
 *    determine the winner and confirm payout to that winner. If the 1-minute
 *    round has closed before the purchases, stop; never create a replacement.
 *
 * See tn10-submission-barrier-blocked.md and kaswin-v3-page-driver.md. These
 * requirements are not implemented by SubmissionBarrier or tn10-intent-guard.
 */

throw new Error('TN10_FIRST_ROUND_BLOCKED: unsigned submission budget and acceptance integration is not implemented; review draft only');
