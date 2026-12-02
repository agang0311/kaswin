import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {JsonRpc, RpcError, txToRpc, spkText} from '../../scripts/chain/nodes.mjs';
import {referenceTxId} from '../../scripts/core/lib/transaction.js';
import {openMemoryWallet} from '../../scripts/wallet/wallet.mjs';
import {fixture, fund, profile, PRICE, FEE} from '../contracts/fixtures.mjs';
import {buildAction} from '../contracts/transactions.mjs';
import {createV3Tn10Evidence} from '../web/kaswin-v3-tn10-evidence.mjs';
const GENESIS='f896a3034873be1739fc4359236899fd3d65d2bc94f9780df0d0da3eb1cc4370';
const wallet=openMemoryWallet(createHash('sha256').update('evidence-synthetic-no-funds').digest('hex'));
function sample(){
 const draft=buildAction(fixture({module:'sales'}).manager,profile,{action:'BUY',quantity:1,actorKey:wallet.key},{funds:[fund(3,10n*PRICE,wallet.key)],fee:FEE,budgets:[10,10]});
 return {draft,receipt:{txid:referenceTxId(draft.transaction),transaction:txToRpc(draft.transaction),inputs:draft.inputUtxos.map(u=>({outpoint:u.outpoint,value:u.value,spk:u.spk,covenantId:u.covenantId??null})),feeSompi:draft.fee}};
}
function fakeRpc(draft,{network='testnet-10',genesisMissing=false,mutate=false}={}){
 const rpc=Object.create(JsonRpc.prototype);rpc.ws={readyState:1};rpc.epoch=1;rpc.chainRevision=0;
 rpc.holdChainObservation=async()=>({});rpc.chainObservationCurrent=()=>true;
 rpc.call=async(method)=>{
  if(method==='getServerInfo')return {networkId:network,isSynced:true,hasUtxoIndex:true,serverVersion:'synthetic',virtualDaaScore:'1000'};
  if(method==='getBlockDagInfo')return {network,virtualDaaScore:'1000',pruningPointHash:GENESIS};
  if(method==='getBlock'){if(genesisMissing)throw Error('synthetic header missing');return {block:{header:{hash:GENESIS}}};}
  if(method==='getUtxosByAddresses')return {entries:draft.inputUtxos.map((u,i)=>({outpoint:u.outpoint,utxoEntry:{amount:(u.value+(mutate&&i===0?1n:0n)).toString(),scriptPublicKey:spkText(u.spk),blockDaaScore:'100',isCoinbase:false,covenantId:u.covenantId??null}}))};
  throw Error(`unexpected ${method}`);
 };return rpc;
}
test('node evidence live verifies every synthetic UTXO and rejects altered value',async()=>{
 const {draft,receipt}=sample();const ok=await createV3Tn10Evidence({rpc:fakeRpc(draft)}).live(receipt);
 assert.equal(ok.source,'node');assert.equal(ok.identitySource,'actual-genesis');assert.equal(ok.genesis,GENESIS);assert.equal(ok.pruningPointHash,GENESIS);assert.equal(ok.feeSompi,String(draft.fee));assert.equal(ok.inputs.length,draft.inputUtxos.length);
 await assert.rejects(()=>createV3Tn10Evidence({rpc:fakeRpc(draft,{mutate:true})}).live(receipt),/INPUT_MISMATCH/);
});
test('node evidence fails closed on wrong network and missing genesis header',async()=>{
 const {draft,receipt}=sample();
 await assert.rejects(()=>createV3Tn10Evidence({rpc:fakeRpc(draft,{network:'mainnet'})}).live(receipt),/NODE_IDENTITY/);
 await assert.rejects(()=>createV3Tn10Evidence({rpc:fakeRpc(draft,{genesisMissing:true})}).live(receipt),/synthetic header missing/);
});

test('pruned genesis uses only an explicitly successful fenced chain anchor verifier',async()=>{
 const {draft,receipt}=sample();const rpc=fakeRpc(draft), original=rpc.call;
 rpc.call=async(method,params)=>method==='getBlock'?Promise.reject(new RpcError('getBlock',{message:`cannot find header ${GENESIS}`})):original(method,params);
 let calls=0;
 const verifyChainAnchor=async({call,network,expectedGenesis,pruningPointHash})=>{
  calls++;assert.equal(network,'testnet-10');assert.equal(expectedGenesis,GENESIS);assert.equal(pruningPointHash,GENESIS);
  assert.equal((await call('getServerInfo')).networkId,network);return true;
 };
 const evidence=createV3Tn10Evidence({rpc,verifyChainAnchor});const ev=await evidence.live(receipt);
 assert.equal(calls,1);assert.equal(ev.identitySource,'chain-anchor-verification');assert.equal(ev.genesis,null);assert.equal(ev.pruningPointHash,GENESIS);
 await assert.rejects(()=>createV3Tn10Evidence({rpc}).live(receipt),/cannot find header/);
 await assert.rejects(()=>createV3Tn10Evidence({rpc,verifyChainAnchor:async()=>false}).live(receipt),/CHAIN_ANCHOR_VERIFICATION/);
 await assert.rejects(()=>createV3Tn10Evidence({rpc,verifyChainAnchor:async({call})=>call('submitTransaction')}).live(receipt),/CHAIN_ANCHOR_RPC_METHOD/);
 rpc.call=async(method,params)=>method==='getBlock'?Promise.reject(new RpcError('getBlock',{message:'timeout'})):original(method,params);
 await assert.rejects(()=>evidence.live(receipt),/timeout/);assert.equal(calls,1);
 rpc.call=async(method,params)=>method==='getBlock'?Promise.reject(new RpcError('getBlock',{message:`cannot find header ${'ff'.repeat(32)}`})):original(method,params);
 await assert.rejects(()=>evidence.live(receipt),/cannot find header/);assert.equal(calls,1);
 rpc.call=async(method,params)=>method==='getBlock'?Promise.reject(new RpcError('getBlock',{message:`cannot find header ${GENESIS}`})):original(method,params);
 await assert.rejects(()=>createV3Tn10Evidence({rpc,verifyChainAnchor:async()=>{rpc.chainRevision++;return true;}}).live(receipt),/READ_VIEW_CHANGED/);
});

// Handwritten public data: no wallet, key, signature, network, or block inclusion claim.
const CURSOR='11'.repeat(32), ACCEPTING='22'.repeat(32), PARENT='33'.repeat(32);
function acceptanceSample(){
 const tx={version:1,inputs:[{previousOutpoint:{transactionId:'44'.repeat(32),index:0},signatureScript:'0102',sequence:0n,computeBudget:10}],
  outputs:[{value:900n,scriptPublicKey:{version:0,script:'51'},covenant:null}],lockTime:0n,subnetworkId:'00'.repeat(20),gas:0n,payload:'',storageMass:12n};
 const receipt={txid:referenceTxId(tx),transaction:txToRpc(tx),inputs:[{outpoint:tx.inputs[0].previousOutpoint,value:1000n,spk:{version:0,script:'51'},covenantId:null}],feeSompi:100n};
 return {tx,receipt};
}
function acceptanceRpc(receipt,{daa='900',witness=false,reorg=false,revision=false,missingCompute=false,missingStorage=false}={}){
 const rpc=Object.create(JsonRpc.prototype);rpc.ws={readyState:1};rpc.epoch=1;rpc.chainRevision=0;
 rpc.holdChainObservation=async()=>({});rpc.chainObservationCurrent=()=>true;
 const raw=structuredClone(receipt.transaction);
 raw.verboseData={transactionId:receipt.txid,computeMass:'1234'};
 raw.inputs[0].verboseData={utxoEntry:{amount:'1000',scriptPublicKey:'000051',blockDaaScore:'100',isCoinbase:false,covenantId:null}};
 if(witness)raw.inputs[0].signatureScript='0103';
 if(missingCompute)delete raw.verboseData.computeMass;
 if(missingStorage)delete raw.storageMass;
 rpc.call=async(method,params={})=>{
  if(method==='getServerInfo')return {networkId:'testnet-10',isSynced:true,hasUtxoIndex:true,serverVersion:'synthetic',virtualDaaScore:'1000'};
  if(method==='getBlockDagInfo')return {network:'testnet-10',virtualDaaScore:'1000',pruningPointHash:GENESIS};
  if(method==='getBlock'){
   if(params.hash===GENESIS)return {block:{header:{hash:GENESIS}}};
   assert.ok(params.hash===CURSOR||params.hash===ACCEPTING);
   return {block:{header:{hash:params.hash,blueScore:params.hash===CURSOR?'10':'20'},verboseData:{isChainBlock:true,selectedParentHash:PARENT}}};
  }
  if(method==='getSinkBlueScore')return {blueScore:'30'};
  if(method==='getVirtualChainFromBlock'){
   assert.deepEqual(params,{startHash:CURSOR,includeAcceptedTransactionIds:true});
   return {removedChainBlockHashes:[],addedChainBlockHashes:[ACCEPTING],acceptedTransactionIds:[{acceptingBlockHash:ACCEPTING,acceptedTransactionIds:[receipt.txid]}]};
  }
  if(method==='getVirtualChainFromBlockV2'){
   assert.deepEqual(params,{startHash:PARENT,dataVerbosityLevel:'Full',minConfirmationCount:9});
   if(revision)rpc.chainRevision++;
   return {removedChainBlockHashes:reorg?[ACCEPTING]:[],addedChainBlockHashes:[ACCEPTING],chainBlockAcceptedTransactions:[{chainBlockHeader:{hash:ACCEPTING,blueScore:'20',daaScore:daa},acceptedTransactions:[raw]}]};
  }
  throw Error(`unexpected ${method}`);
 };
 return rpc;
}

test('selected-chain Full evidence matches transaction and inputs at exactly 100 DAA',async()=>{
 const {tx,receipt}=acceptanceSample();
 const ev=await createV3Tn10Evidence({rpc:acceptanceRpc(receipt)}).accepted(receipt,{cursor:CURSOR});
 assert.equal(ev.source,'node');assert.equal(ev.accepted,true);assert.equal(ev.txid,receipt.txid);
 assert.equal(ev.acceptingBlock,ACCEPTING);assert.equal(ev.acceptingDaa,'900');assert.equal(ev.virtualDaa,'1000');assert.equal(ev.depth,'100');
 assert.equal(ev.feeSompi,'100');assert.equal(ev.computeMass,'1234');assert.equal(ev.storageMass,'12');
 assert.equal(ev.transaction.inputs[0].signatureScript,tx.inputs[0].signatureScript);
 assert.deepEqual(ev.inputs,[{...receipt.inputs[0],value:'1000',daa:'100',isCoinbase:false}]);
});
test('pruned genesis leaves Full acceptance and witness checks intact',async()=>{
 const {receipt}=acceptanceSample();
 for(const witness of [false,true]){
  const rpc=acceptanceRpc(receipt,{witness}),original=rpc.call;
  rpc.call=async(method,params)=>method==='getBlock'&&params?.hash===GENESIS
   ?Promise.reject(new RpcError('getBlock',{message:`cannot find header ${GENESIS}`})):original(method,params);
  const evidence=createV3Tn10Evidence({rpc,verifyChainAnchor:async()=>true});
  if(witness)await assert.rejects(()=>evidence.accepted(receipt,{cursor:CURSOR}),/ACCEPTED_TRANSACTION_MISMATCH/);
  else {const ev=await evidence.accepted(receipt,{cursor:CURSOR});assert.equal(ev.identitySource,'chain-anchor-verification');assert.equal(ev.genesis,null);assert.equal(ev.accepted,true);}
 }
});

test('selected-chain Full evidence rejects altered witness even when txid is unchanged',async()=>{
 const {tx,receipt}=acceptanceSample();const altered=structuredClone(tx);altered.inputs[0].signatureScript='0103';
 assert.equal(referenceTxId(altered),receipt.txid);
 await assert.rejects(()=>createV3Tn10Evidence({rpc:acceptanceRpc(receipt,{witness:true})}).accepted(receipt,{cursor:CURSOR}),/ACCEPTED_TRANSACTION_MISMATCH/);
});
test('selected-chain Full evidence rejects 99 DAA',async()=>{
 const {receipt}=acceptanceSample();
 await assert.rejects(()=>createV3Tn10Evidence({rpc:acceptanceRpc(receipt,{daa:'901'})}).accepted(receipt,{cursor:CURSOR}),/ACCEPTANCE_DEPTH/);
});
test('selected-chain Full evidence rejects reorg and changed read view',async()=>{
 const {receipt}=acceptanceSample();
 await assert.rejects(()=>createV3Tn10Evidence({rpc:acceptanceRpc(receipt,{reorg:true})}).accepted(receipt,{cursor:CURSOR}),e=>e.code==='REORG');
 await assert.rejects(()=>createV3Tn10Evidence({rpc:acceptanceRpc(receipt,{revision:true})}).accepted(receipt,{cursor:CURSOR}),/READ_VIEW_CHANGED/);
});
test('selected-chain Full evidence rejects missing compute or storage mass',async()=>{
 const {receipt}=acceptanceSample();
 await assert.rejects(()=>createV3Tn10Evidence({rpc:acceptanceRpc(receipt,{missingCompute:true})}).accepted(receipt,{cursor:CURSOR}),/COMPUTE_MASS_MISSING/);
 await assert.rejects(()=>createV3Tn10Evidence({rpc:acceptanceRpc(receipt,{missingStorage:true})}).accepted(receipt,{cursor:CURSOR}),/TX_FIELDS/);
});
