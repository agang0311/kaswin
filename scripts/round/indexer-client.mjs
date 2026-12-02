/** Read-only Rolling index discovery. REST supplies candidates; this module authenticates the head against the user's node. */
import {ascii,cat,check,DRAW_DELAY,hex,unhex,ZERO,totalTickets,fromLe} from '../core.mjs';
import {decodeSpend,drawSample,identify,interpretAccepted,verifyManager} from '../core.mjs';
import {redeem} from '../core.mjs';
import {blake2b256} from '../core/lib/hashes.js';
import {same} from '../core/lib/bytes.js';
import {acceptedAt} from '../chain/chain.mjs';
import {parseSpk} from '../chain/nodes.mjs';
import {parseJson} from '../chain/json.mjs';
import {roundFromText,applyRoundDelta,interpretGenesis} from './round.mjs';
import {liveRound} from './prepare.mjs';
import {TN10_NETWORK_ID,TN10_GENESIS,TN10_PROFILE_ID} from '../contract/protocol.mjs';
import {createIndexerClient,indexerBase,isPrunedHistoryError,scope} from './indexer-http.mjs';
export {createIndexerClient,indexerBase,isPrunedHistoryError};
const HASH=/^[0-9a-f]{64}$/;

/** Extract node-authenticated DRAW winning shard/record/ticket & verification proof directly from the DRAW tx witness & target block commitment. */
export async function verifyDrawReceipt(round,rpc,profile,{net=null,fetcher=null}={}) {
  const drawRc=round?.receipts?.find(x=>x?.action==='DRAW'&&typeof x.txid==='string'&&HASH.test(x.txid));
  if(!drawRc)return null;
  let acceptingBlock=typeof drawRc.acceptingBlock==='string'&&HASH.test(drawRc.acceptingBlock)?drawRc.acceptingBlock:null;
  if(!acceptingBlock&&net?.rest&&typeof fetcher==='function'){
    try{
      const restBase=String(net.rest).replace(/\/+$/,'');
      const res=await fetcher(`${restBase}/transactions/${encodeURIComponent(drawRc.txid)}?inputs=false&outputs=false`,{method:'GET',credentials:'omit',cache:'no-store'});
      if(res.ok){
        const j=await res.json();
        const ab=String(j?.accepting_block_hash??'').toLowerCase();
        if(HASH.test(ab))acceptingBlock=ab;
      }
    }catch{}
  }
  if(!acceptingBlock)return null;
  const ev=await acceptedAt(rpc,drawRc.txid,acceptingBlock);
  const tx=ev.tx,w=decodeSpend(tx.inputs[0].signatureScript,profile);
  check(w.args?.action===4n,'INDEXER_DRAW_ACTION');
  const d=w.args.data,proof=d.slice(0,240),shard=Number(fromLe(d.slice(240,242))),record=Number(fromLe(d.slice(242,244))),targetHash=hex(proof.slice(0,32));
  const tb=(await rpc.call('getBlock',{hash:targetHash,includeTransactions:false}))?.block;
  check(tb?.header?.hash===targetHash&&tb.verboseData?.isChainBlock===true,'DRAW_TARGET_NOT_CHAIN');
  const sealedOutpoint=tx.inputs[0].previousOutpoint;
  const sealedDaa=BigInt(ev.inputs[0].daa);
  const boundaryDaa=sealedDaa+DRAW_DELAY;
  const sample=drawSample({cid:round.cid,outpoint:sealedOutpoint,utxoDaa:sealedDaa,currentDaa:ev.acceptingDaa},w.state,
    {proof,accessor:{blockHash:targetHash,sequenceCommitment:tb.header.acceptedIdMerkleRoot}});
  const digest=blake2b256(cat(ascii('KASWIN_V2_SAMPLE'),sample.seed,new Uint8Array(8)));
  const sampleVal=fromLe(digest.slice(0,7));
  const tot=totalTickets(w.state);
  return {
    txid:drawRc.txid,
    shard,
    record,
    ticket:sample.ticket,
    proof:{
      scheme:'rolling-v1',
      seedDomain:'KASWIN_ROLLING_DRAW_V1',
      sampleDomain:'KASWIN_V2_SAMPLE',
      cid:round.cid,
      sealedTxid:sealedOutpoint.transactionId,
      sealedIndex:Number(sealedOutpoint.index),
      sealedDaa:sealedDaa.toString(),
      boundaryDaa:boundaryDaa.toString(),
      targetBlockHash:targetHash,
      targetBlockDaa:fromLe(proof.slice(104,112)).toString(),
      parentBlockDaa:fromLe(proof.slice(224,232)).toString(),
      sequenceCommitment:tb.header.acceptedIdMerkleRoot,
      seed:hex(sample.seed),
      digest:hex(digest),
      sample:sampleVal.toString(),
      totalTickets:tot,
      winningTicket:sample.ticket+1,
      rejectionSampled:true,
    },
  };
}

/** Materialize a full, delta, or unchanged (with cached baseRound) Indexer export document into an offline-validated Round record. */
export function materializeIndexedDocument(document,profile,{baseRound=null,network=TN10_NETWORK_ID,profileId=profile?.id??TN10_PROFILE_ID}={}) {
  if(document?.mode==='delta')return applyRoundDelta(baseRound,document,profile,{network,profileId});
  if(document?.mode==='unchanged'){
    check(baseRound&&typeof baseRound==='object'&&baseRound.cid===document.cid&&baseRound.receipts?.at(-1)?.txid===document.head?.txid,'DELTA_BASE_INVALID');
    const cloned=structuredClone(baseRound);
    const preimages=new Map();
    for(const f of cloned.frozen??[])if(f?.redeemScript instanceof Uint8Array)preimages.set(hex(blake2b256(f.redeemScript)),f.redeemScript);
    for(const sh of cloned.history?.shards??[])if(sh?.hash&&Array.isArray(sh.records)){
      try{preimages.set(sh.hash,redeem({module:'frozen',records:sh.records},profile));}catch{}
    }
    return {round:cloned,preimages};
  }
  return {round:roundFromText(document.roundText,profile,{network,profileId}),preimages:null};
}

/** Reconstruct contexts from NODE-served spent inputs and witnesses, never REST input amounts/scripts. */
export async function verifyIndexedSnapshot(document,rpc,profile,{networkId=TN10_NETWORK_ID,genesisHash=TN10_GENESIS,profileId=profile?.id??TN10_PROFILE_ID,baseRound=null}={}) {
  scope(document,{networkId,genesisHash,profileId});const {round,preimages}=materializeIndexedDocument(document,profile,{baseRound,network:networkId,profileId}),head=document.head;
  check(round.cid===document.cid&&head&&HASH.test(head.txid)&&HASH.test(head.acceptingBlock)&&/^(0|[1-9][0-9]{0,24})$/.test(String(document.revision)),'INDEXER_RESPONSE_INVALID');
  check(!round.intent&&!round.pending.length&&!round.halted,'INDEXER_PENDING_STATE');
  const daa=await rpc.currentDaa();
  let evidence=null,prunedErr=null;
  try{evidence=await acceptedAt(rpc,head.txid,head.acceptingBlock);}
  catch(e){
    if(!isPrunedHistoryError(e))throw e;
    prunedErr=e;
  }
  if(!evidence){
    // The node has pruned the accepting block (>~30h retention window).
    // Active rounds are still authoritatively verified via the node's live UTXO index (manager + all frozen shards).
    if(round.manager&&!round.terminal){
      let live;
      try{live=await liveRound(rpc,round,profile,{targets:round.frozen});}
      catch(e){if((e?.code??e?.safeCode)==='STALE_INPUT')e.prunedSeedRound=round;throw e;}
      check(live.manager.outpoint.transactionId===head.txid&&live.manager.outpoint.index===0,'INDEXER_HEAD_EFFECTS');
      const liveState=verifyManager(live.manager,profile);
      for(const key of ['ticketPrice','ticketCap','minTickets','closeEligibleDaa'])check(round.settings[key]===liveState[key],'INDEXER_SETTINGS');
      const receipt=round.receipts.at(-1);
      check(round.accepting===head.acceptingBlock&&receipt?.txid===head.txid,'INDEXER_HEAD_BINDING');
      if(daa<live.manager.utxoDaa+100n){
        const err=Object.assign(new Error('INDEXER_HEAD_NOT_FINAL'),{code:'INDEXER_HEAD_NOT_FINAL',safeCode:'INDEXER_HEAD_NOT_FINAL',headVerifiedRound:round});
        throw err;
      }
      round.manager=live.manager;round.frozen=live.targets;
      return round;
    }
    // Terminal rounds older than node retention have no remaining UTXOs and no writable actions.
    // Accept the offline-validated archive record and explicitly mark prunedAtNode so the UI never claims node block verification.
    if(round.terminal&&!round.manager){
      check(round.frozen.length===0&&['EMPTY','PAID','REFUNDED'].includes(round.terminal),'INDEXER_TERMINAL');
      const receipt=round.receipts.at(-1);
      check(round.accepting===head.acceptingBlock&&receipt?.txid===head.txid,'INDEXER_HEAD_BINDING');
      round.indexer={...round.indexer,prunedAtNode:true};
      return round;
    }
    throw prunedErr;
  }
  const tx=evidence.tx;check(evidence.inputs.length===tx.inputs.length&&evidence.inputs.every(Boolean),'MISSING_ACCEPTED_INPUT_CONTEXT');
  const contexts=evidence.inputs.map((u,i)=>({outpoint:tx.inputs[i].previousOutpoint,value:u.value,spk:typeof u.spk==='string'?parseSpk(u.spk):u.spk,
    utxoDaa:u.daa,cid:u.covenantId??null,covenantId:u.covenantId??null}));
  let result,state;
  if(!contexts[0].cid||contexts[0].cid===ZERO){result=interpretGenesis(tx,profile);state=result.next;}
  else {
    const witness=decodeSpend(tx.inputs[0].signatureScript,profile);state=witness.state;
    const origin=state.module==='sales'?{transactionId:hex(witness.args.originTxId),index:Number(witness.args.originIndex)}:round.origin;
    const manager={...contexts[0],origin,currentDaa:evidence.acceptingDaa,redeemScript:witness.raw},targets=[],funds=[];let funding=false;
    for(let i=1;i<contexts.length;i++){
      const context=contexts[i];if(context.cid&&context.cid!==ZERO){check(!funding&&context.cid===manager.cid,'TARGET_LAYOUT');const w=decodeSpend(tx.inputs[i].signatureScript,profile);check(w.state.module==='frozen','TARGET_ROLE');targets.push({...context,redeemScript:w.raw});}
      else{funding=true;funds.push(context);}
    }
    let accessor;
    if(state.module==='sealed'&&witness.args.action===4n){
      check(witness.args.data.length>=240,'DRAW_DATA');const hash=hex(witness.args.data.slice(0,32));
      const block=(await rpc.call('getBlock',{hash,includeTransactions:false}))?.block;
      check(block?.header?.hash===hash&&block.verboseData?.isChainBlock===true,'DRAW_TARGET_NOT_CHAIN');unhex(block.header.acceptedIdMerkleRoot,32);
      accessor={blockHash:hash,sequenceCommitment:block.header.acceptedIdMerkleRoot};
    }
    result=interpretAccepted({manager,targets,funds,transaction:tx,accessor},profile);
  }
  check(result.cid===round.cid&&(result.terminal??null)===round.terminal,'INDEXER_HEAD_EFFECTS');
  for(const key of ['ticketPrice','ticketCap','minTickets','closeEligibleDaa'])check(round.settings[key]===state[key],'INDEXER_SETTINGS');
  const receipt=round.receipts.at(-1),headFee=contexts.reduce((n,u)=>n+u.value,0n)-tx.outputs.reduce((n,o)=>n+o.value,0n);
  check(round.accepting===head.acceptingBlock&&receipt?.txid===head.txid&&receipt.action===(result.action??'GENESIS')&&BigInt(receipt.feeSompi)===headFee,'INDEXER_HEAD_BINDING');
  if(daa<evidence.acceptingDaa+100n){
    const err=Object.assign(new Error('INDEXER_HEAD_NOT_FINAL'),{code:'INDEXER_HEAD_NOT_FINAL',safeCode:'INDEXER_HEAD_NOT_FINAL',headVerifiedRound:round});
    throw err;
  }
  if(result.next){
    const manager=round.manager,out=tx.outputs[0];
    check(manager&&manager.outpoint.transactionId===head.txid&&manager.outpoint.index===0&&manager.value===out.value&&same(manager.redeemScript,redeem(result.next,profile)),'INDEXER_HEAD_EFFECTS');
    let live;
    try{live=await liveRound(rpc,round,profile,{targets:round.frozen});}
    catch(e){if((e?.code??e?.safeCode)==='STALE_INPUT')e.headVerifiedRound=round;throw e;}
    round.manager=live.manager;round.frozen=live.targets;
  }else{
    check(round.manager===null&&round.frozen.length===0&&['EMPTY','PAID','REFUNDED'].includes(result.terminal),'INDEXER_TERMINAL');
    round.bought=totalTickets(state);
    if(result.terminal!=='EMPTY'&&(state.indices.length>0||state.records.length>0)){
      const supplied=new Map();
      if(preimages)for(const [h,raw] of preimages)supplied.set(h,raw);
      for(const item of Array.isArray(document.historicalShards?.shards)?document.historicalShards.shards:[]){
        if(item&&typeof item.hash==='string'&&typeof item.redeemHex==='string')supplied.set(item.hash,unhex(item.redeemHex));
      }
      const shards=state.indices.map(idx=>{
        const raw=supplied.get(idx.hash);
        if(raw){
          check(hex(blake2b256(raw))===idx.hash,'INDEXER_HISTORICAL_SHARD_HASH');
          const decoded=identify(raw,profile);
          check(decoded.module==='frozen','INDEXER_HISTORICAL_SHARD_MODULE');
          return {end:idx.end,hash:idx.hash,records:decoded.records.map(rec=>({end:rec.end,key:rec.key}))};
        }
        if(document.mode==='delta'||document.mode==='unchanged')throw Object.assign(new Error('DELTA_MISSING_PREIMAGE'),{code:'DELTA_MISSING_PREIMAGE'});
        return {end:idx.end,hash:idx.hash,records:null};
      });
      round.history={
        terminal:result.terminal,
        winnerKey:state.winnerKey??null,
        localRecords:state.records.map(rec=>({end:rec.end,key:rec.key})),
        shards,
      };
    }
  }
  if((result.terminal==='PAID'||state.module==='win')&&!round.draw){
    try{const drawInfo=await verifyDrawReceipt(round,rpc,profile);if(drawInfo)round.draw=drawInfo;}catch{}
  }
  const counted=result.next??state;round.bought=totalTickets(counted);round.buys=counted.indices.length*256+counted.records.length;
  if(result.next||((result.terminal==='PAID'||state.module==='win')&&round.draw)){
    const fb=(await rpc.call('getBlock',{hash:head.acceptingBlock,includeTransactions:false}))?.block;
    check(fb?.header?.hash===head.acceptingBlock&&fb.verboseData?.isChainBlock===true&&BigInt(fb.header.daaScore)===evidence.acceptingDaa,'INDEXER_HEAD_MOVED');
  }
  round.indexer={revision:String(document.revision),headTxid:head.txid,acceptingBlock:head.acceptingBlock,checkedAt:Date.now(),nodeEndpoint:rpc.url??null};
  return round;
}
