/** Controller entry point with legacy rolling-v1 fallback wired in (used by Node.js multi-protocol tests).
 * Browser builds import `createControllerCore` from `./controller-core.mjs` directly to avoid bundling legacy rolling-v1 code. */
import {createControllerCore} from './controller-core.mjs';
import {advanceRound,availableActions,describeRound,validateRound} from './round.mjs';
import {checkAcceptance,recheckCandidate} from '../tracking/intent.mjs';
import {liveRound} from './prepare.mjs';
import {discoverRestRollingRounds,syncRoundThreeTier} from './catchup.mjs';
import {createRollingV1Adapter} from '../protocols/rolling-v1.mjs';

const LEGACY_ROLLING = Object.freeze({
  createRollingV1Adapter,
  advanceRound,
  availableActions,
  describeRound,
  validateRound,
  checkAcceptance,
  recheckCandidate,
  liveRound,
  discoverRestRollingRounds,
  syncRoundThreeTier,
});

export function createController(opts) {
  return createControllerCore({...opts, legacy: opts?.legacy ?? LEGACY_ROLLING});
}
