import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {initialTn10GuardState,createTn10IntentGuard} from '../web/tn10-intent-guard.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const cid='ab'.repeat(32), txid='cd'.repeat(32), input='ef'.repeat(32);
const unsignedBytes=new Uint8Array([1,2,3]), signedBytes=new Uint8Array([1,2,3,4]);
const config={network:'testnet-10',allowedCids:[cid],approvals:[{requestId:'one',txid,unsignedHash:hash(unsignedBytes)}]};
const request={requestId:'one',network:'testnet-10',cid,unsignedBytes,signedBytes,transaction:{txid,inputs:[{txid:input,index:0}],outputs:[{amount:'9950000000'}]},utxos:[{txid:input,index:0,amount:'10000000000'}],fee:'50000000'};
function setup(){let state=initialTn10GuardState(config);const store={async transact(fn){state=await fn(structuredClone(state));}};
  const guard=createTn10IntentGuard({config,store,verifyNodeEvidence:async(phase,{intent,signedHash})=>({source:'node',network:'testnet-10',phase,requestId:intent.requestId,txid:intent.txid,unsignedHash:intent.unsignedHash,signedHash,evidenceId:'synthetic',accepted:true}),verifySignedApproval:async({intent,signedHash})=>({approved:true,requestId:intent.requestId,txid:intent.txid,unsignedHash:intent.unsignedHash,signedHash,approvalId:'synthetic'})});
  return {guard,get state(){return state;}};
}
test('guard permits large input with fee at limit and prevents changed witness',async()=>{
  const {guard}=setup();await guard.reserveBeforeSign(request);await guard.bindSigned(request);
  await assert.rejects(()=>guard.reserveBeforeSend({...request,signedBytes:new Uint8Array([9])}),/SIGNED_HASH_CHANGED/);
  await guard.reserveBeforeSend(request);await guard.confirm(request);
});
test('guard rejects fee over single limit and unapproved network',async()=>{
  const {guard}=setup();
  await assert.rejects(()=>guard.reserveBeforeSign({...request,fee:'50000001',transaction:{...request.transaction,outputs:[{amount:'9949999999'}]}}),/SINGLE_FEE_LIMIT/);
  await assert.rejects(()=>guard.reserveBeforeSign({...request,network:'mainnet'}),/REQUEST/);
});
test('unknown send state blocks replacement and duplicate send',async()=>{
  const {guard}=setup();await guard.reserveBeforeSign(request);await guard.bindSigned(request);await guard.reserveBeforeSend(request);
  await assert.rejects(()=>guard.reserveBeforeSend(request),/STATE_TRANSITION/);
  await assert.rejects(()=>guard.reserveBeforeSign(request),/REQUEST_EXISTS/);
});
