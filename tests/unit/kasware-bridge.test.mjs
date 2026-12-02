import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createKaswareBridgeTestFactory} from '../web/kasware-bridge.mjs';
import {extensionSafeJson} from '../../scripts/wallet/extension-wallet.mjs';
import {openMemoryWallet} from '../../scripts/wallet/wallet.mjs';
import {fixture, fund, profile, PRICE, FEE} from '../contracts/fixtures.mjs';
import {buildAction} from '../contracts/transactions.mjs';

const secret=createHash('sha256').update('synthetic-kasware-bridge-test').digest('hex');
const wallet=openMemoryWallet(secret);
function request(){
  const draft=buildAction(fixture({module:'sales'}).manager,profile,{action:'BUY',quantity:1,actorKey:wallet.key},{funds:[fund(3,10n*PRICE,wallet.key)],fee:FEE,budgets:[10,10]});
  return {txJsonString:extensionSafeJson(draft,{address:wallet.address}),options:{signInputs:draft.authorizedInputIndices.map(index=>({index,sighashType:1}))}};
}
function fakePage(){
  const frame={url:()=> 'http://127.0.0.1:9000/'};
  return {bindings:{},events:[],mainFrame:()=>frame,async exposeBinding(name,fn){this.bindings[name]=fn;},async addInitScript(){},async evaluate(_fn,arg){this.events.push(arg);}};
}
async function setup(t,{onPersistStep=()=>{},signThrows=false,verifyAccepted=async()=>true}={}){
  const root=await mkdtemp(join(tmpdir(),'kaswin-bridge-test-'));t.after(()=>rm(root,{recursive:true,force:true}));
  let signs=0,closes=0;const names=[];
  const factory=await createKaswareBridgeTestFactory({ledgerRoot:root,onPersistStep,acquireLock:(_root,name)=>{names.push(name);return ()=>{};},openSigner:async(role)=>({address:wallet.address,key:wallet.key,close(){closes++;},async sign(draft){signs++;if(signThrows)throw Error('SYNTHETIC_SIGN_FAILURE');for(const i of draft.authorizedInputIndices)draft.transaction.inputs[i].signatureScript='41'+'ab'.repeat(64)+'01';}})});
  const page=fakePage();const opts={page,role:'creator',networkId:'testnet-10',origin:'http://127.0.0.1:9000',verifyUtxos:async()=>true,verifyAccepted};
  const bridge=await factory.open(opts);t.after(()=>bridge.close());
  const invoke=req=>page.bindings.__kaswinTn10Sign({page,frame:page.mainFrame()},req);
  return {root,factory,page,opts,bridge,invoke,names,get signs(){return signs;},get closes(){return closes;}};
}

test('bridge persists reservation before signing and signed bytes before returning; pending blocks replacement',async t=>{
  let reserved=false,signed=false;
  const env=await setup(t,{onPersistStep:async({phase,stage})=>{if(phase==='reserved'&&stage==='afterDirSync')reserved=true;if(phase==='signed'&&stage==='afterDirSync')signed=true;}});
  assert.deepEqual(env.names,['creator','b1','b2']);
  const req=request();const result=await env.invoke(req);
  assert.ok(reserved&&signed);assert.equal(env.signs,1);
  const ledger=JSON.parse(await readFile(env.bridge.ledgerPath,'utf8'));
  assert.equal(ledger.intents[0].status,'SIGNED');assert.equal(ledger.intents[0].response,result);
  assert.equal(await env.invoke(req),result);assert.equal(env.signs,1);
  const changed={...req,options:{...req.options,nonce:'different'}};
  await assert.rejects(()=>env.invoke(changed),/BRIDGE_PENDING_INTENT/);
});

test('failed signer leaves durable reservation and blocks replacement after restart',async t=>{
  const env=await setup(t,{signThrows:true});const req=request();
  await assert.rejects(()=>env.invoke(req),/SYNTHETIC_SIGN_FAILURE/);
  const ledger=JSON.parse(await readFile(env.bridge.ledgerPath,'utf8'));assert.equal(ledger.intents[0].status,'RESERVED');
  await env.bridge.close();const page=fakePage();const bridge=await env.factory.open({...env.opts,page});t.after(()=>bridge.close());
  const source={page,frame:page.mainFrame()};
  await assert.rejects(()=>page.bindings.__kaswinTn10Sign(source,req),/BRIDGE_INTENT_UNKNOWN/);
  await assert.rejects(()=>page.bindings.__kaswinTn10Sign(source,{...req,options:{...req.options,nonce:'different'}}),/BRIDGE_PENDING_INTENT/);
});

test('acceptance stores only verified node evidence and rejects invalid results',async t=>{
  let result=true;
  const env=await setup(t,{verifyAccepted:async()=>result});
  const req=request();await env.invoke(req);const txid=JSON.parse(req.txJsonString).id;
  const hint={cursor:'a'.repeat(64),source:'external'};
  for(const value of [true,{source:'node',network:'testnet-10',txid,accepted:true,depth:'99'},
    {source:'node',network:'testnet-10',txid:'b'.repeat(64),accepted:true,depth:'100'},
    {source:'node',network:'mainnet',txid,accepted:true,depth:'100'},
    {source:'node',network:'testnet-10',txid,accepted:false,depth:'100'}]){
    result=value;await assert.rejects(()=>env.bridge.markAccepted(txid,hint),/BRIDGE_ACCEPTANCE_UNVERIFIED/);
  }
  result={source:'node',network:'testnet-10',txid,accepted:true,depth:'100',acceptingBlock:'c'.repeat(64)};
  await env.bridge.markAccepted(txid,hint);
  const ledger=JSON.parse(await readFile(env.bridge.ledgerPath,'utf8'));
  assert.deepEqual(ledger.intents[0].acceptance,result);
  assert.notDeepEqual(ledger.intents[0].acceptance,hint);
});
