/** TN10-only signer for the three pre-existing dedicated test wallets. Keys never leave this closure. */
import {readFile,lstat} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {schnorrSign,schnorrVerify,xonlyPubkey} from '../../scripts/wallet/schnorr.mjs';
import {schnorrSighash} from '../../scripts/wallet/sighash.mjs';
import {pubkeyToAddress,spkToAddress} from '../../scripts/wallet/address.mjs';
import {p2pk} from '../../scripts/core/lib/covenant-id.js';
import {REGISTRATION_SOMPI} from '../../scripts/core/lib/registry.js';
import {TN10} from '../../scripts/chain/tn10.mjs';
import {pushBytes,blake2b256} from '../../scripts/core.mjs';
import {decodeKcc20State,extractKcc20Suffix} from '../../scripts/protocols/kusdt-v2/codec.mjs';
import {KCC20_PREFIX_HEX,KCC20_OWNER_SCHEME} from '../../scripts/protocols/kusdt-v2/constants.mjs';
import {spliceScriptSignature} from '../../scripts/wallet/wallet.mjs';
import {hex,unhex,check} from './state.mjs';
const SECP256K1_N=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const POOL_DOMAIN=Buffer.from('KASWIN_TN10_BUYER_POOL_V1','ascii');
const WALLETS={
 creator:['tn10-test-only.json','kaspatest:qrg05u38z50weug9f8lcws7p07fzzvfsx9ap82f0akk4gxcs0ew86qd384xyt'],
 buyer1:['tn10-f3-buyer-1.json','kaspatest:qqhgp2pqztujn0mljt35xgmtz9edparth9f67upv3s5rxmdm4lkc2jqp65s3w'],
 buyer2:['tn10-f3-buyer-2.json','kaspatest:qzf372g3n7lfyscmemmkclu2487m6xctjc3uhslmc55dcdxrr556v963skl4p'],
};
export const publicWallets=()=>Object.entries(WALLETS).map(([role,[,address]])=>({role,address}));
export function decodeTestWallet(text) {try{return JSON.parse(text);}catch {throw new Error('TEST_WALLET_READ_FAILED');}}
async function loadWalletSecret(role,networkId) {
 check(networkId==='testnet-10'&&Object.hasOwn(WALLETS,role),'TEST_SIGNER_SCOPE');
 const [name,address]=WALLETS[role],path=new URL(`../web/wallets/${name}`,import.meta.url);
 const stat=await lstat(path);check(stat.isFile()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0,'TEST_WALLET_PERMISSIONS');
 let doc;try {doc=decodeTestWallet(await readFile(path,'utf8'));}catch {throw new Error('TEST_WALLET_READ_FAILED');}
 check(doc.network==='testnet-10'&&doc.address===address,'TEST_WALLET_IDENTITY');
 const secret=unhex(doc.privateKey,32);delete doc.privateKey;
 const key=hex(xonlyPubkey(secret));check(pubkeyToAddress(key,'kaspatest')===address,'TEST_WALLET_ADDRESS');
 return {address,key,secret};
}
function deriveSecret(baseSecret,index) {
 check(baseSecret instanceof Uint8Array&&baseSecret.length===32,'DERIVE_BASE_SECRET');
 check(Number.isSafeInteger(index)&&index>=0&&index<65536,'DERIVE_INDEX');
 const idx=Buffer.alloc(4);idx.writeUInt32BE(index,0);
 const ctr=Buffer.alloc(4);
 for(let c=0;c<256;c++) {
  ctr.writeUInt32BE(c,0);
  const h=createHash('sha256').update(baseSecret).update(POOL_DOMAIN).update(idx).update(ctr).digest();
  const n=BigInt('0x'+h.toString('hex'));
  if(n>=1n&&n<SECP256K1_N)return new Uint8Array(h);
 }
 throw new Error('DERIVE_SECRET_EXHAUSTED');
}
export function createDerivedBuyerPoolFromSecret(baseSecret,baseAddress,count,{prefix='kaspatest'}={}) {
 check(Number.isSafeInteger(count)&&count>=1&&count<=256,'BUYER_POOL_SIZE');
 check(typeof baseAddress==='string'&&baseAddress.startsWith(`${prefix}:`),'DERIVED_SWEEP_BASE_ADDRESS');
 const secrets=[],entries=[];
 for(let i=0;i<count;i++) {
  const sec=deriveSecret(baseSecret,i),key=hex(xonlyPubkey(sec)),address=pubkeyToAddress(key,prefix);
  secrets.push(sec);entries.push(Object.freeze({index:i,key,address,spk:p2pk(key)}));
 }
 let closed=false;
 return {
  baseAddress,
  entries:Object.freeze(entries),
  close(){if(closed)return;closed=true;for(const s of secrets)s.fill(0);},
  async signSweep(index,draft) {
   check(!closed,'SIGNER_CLOSED');
   check(Number.isSafeInteger(index)&&index>=0&&index<entries.length,'DERIVE_INDEX');
   check(draft.fee>0n&&draft.fee<=50000000n,'SIGNER_FEE_SCOPE');
   for(const o of draft.transaction.outputs) {
    check(!o.covenant&&spkToAddress(o.scriptPublicKey,prefix)===baseAddress,'DERIVED_SWEEP_RECIPIENT_SCOPE');
   }
   check(draft.inputUtxos.reduce((n,u)=>n+u.value,0n)-draft.transaction.outputs.reduce((n,o)=>n+o.value,0n)===draft.fee,'SIGNER_CONSERVATION');
   const entry=entries[index],sec=secrets[index],utxos=draft.inputUtxos.map(u=>({value:u.value,spk:u.spk}));
   for(const i of draft.authorizedInputIndices) {
    check(draft.inputUtxos[i].spk.script===entry.spk.script&&!draft.inputUtxos[i].covenantId,'SIGNER_INPUT_SCOPE');
    const hash=schnorrSighash(draft.transaction,utxos,i),sig=schnorrSign(sec,hash,randomBytes(32));
    check(await schnorrVerify(unhex(entry.key),hash,sig),'LOCAL_SIGNATURE_CHECK');
    draft.transaction.inputs[i].signatureScript='41'+hex(sig)+'01';
   }
  },
 };
}
export async function openDerivedBuyerPool(baseRole,count,networkId) {
 const {address,secret}=await loadWalletSecret(baseRole,networkId);
 try {
  const pool=createDerivedBuyerPoolFromSecret(secret,address,count,{prefix:'kaspatest'});
  return {baseRole,...pool};
 }finally{secret.fill(0);}
}
// Only canonical Argent leader P2PK witnesses are accepted. The offset comes from
// parsing the pushes, never from a caller-supplied signatureOffsets array.
export function leaderSignatureOffset(script,utxo,key,allowedCids) {
 check(typeof script==='string'&&/^(?:[0-9a-f]{2})+$/.test(script),'SIGNER_SCRIPT_WITNESS');
 check(allowedCids.has(utxo.covenantId),'SIGNER_COVENANT_SCOPE');
 const bytes=unhex(script); let pos=0;
 const push=()=>{
  const start=pos;check(pos<bytes.length,'SIGNER_SCRIPT_WITNESS');
  const op=bytes[pos++];let n;
  if(op<=75)n=op;
  else if(op===0x4c){check(pos<bytes.length,'SIGNER_SCRIPT_WITNESS');n=bytes[pos++];}
  else if(op===0x4d){check(pos+2<=bytes.length,'SIGNER_SCRIPT_WITNESS');n=bytes[pos]+256*bytes[pos+1];pos+=2;}
  else throw new Error('SIGNER_SCRIPT_WITNESS');
  const offset=pos;check(pos+n<=bytes.length,'SIGNER_SCRIPT_WITNESS');
  const data=bytes.slice(pos,pos+n);pos+=n;
  check(hex(pushBytes(data))===hex(bytes.slice(start,pos)),'SIGNER_SCRIPT_WITNESS');
  return {data,offset};
 };
 const cols=Array.from({length:6},push),arg=push(),tag=push(),redeem=push();
 check(pos===bytes.length&&hex(tag.data)==='79c71c23','SIGNER_SCRIPT_LEADER');
 const count=cols[0].data.length/8;
 check(Number.isInteger(count)&&count>=1&&count<=3&&cols[1].data.length===32*count&&
  cols[2].data.length===count&&cols[3].data.length===count&&cols[4].data.length===32*count&&cols[5].data.length===32*count,'SIGNER_SCRIPT_COLUMNS');
 check(arg.data.length===66&&arg.data[0]===0&&hex(arg.data.slice(1))==='00'.repeat(65),'SIGNER_SCRIPT_SLOT');
 const r=redeem.data;
 check(hex(r.slice(0,34))===KCC20_PREFIX_HEX,'SIGNER_SCRIPT_TEMPLATE');
 extractKcc20Suffix(r);
 const state=decodeKcc20State(r.slice(34,146));
 check(state.owner===key&&state.ownerScheme===KCC20_OWNER_SCHEME.P2PK_SCHNORR&&state.amount>=0n,'SIGNER_SCRIPT_OWNER');
 check(utxo.spk.version===0&&utxo.spk.script==='aa20'+hex(blake2b256(r))+'87','SIGNER_SCRIPT_SPK');
 return arg.offset+1;
}

export async function openTestSigner(role,networkId,{allowedKcc20CovenantIds=[]}={}) {
 check(Array.isArray(allowedKcc20CovenantIds)&&allowedKcc20CovenantIds.every(x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)),'SIGNER_COVENANT_CONFIG');
 const allowedCids=new Set(allowedKcc20CovenantIds);
 const {address,key,secret}=await loadWalletSecret(role,networkId);
 let closed=false;
 return {address,key,spk:p2pk(key),close(){secret.fill(0);closed=true;},async sign(draft){
   check(!closed,'SIGNER_CLOSED');
   check(draft.fee>0n&&draft.fee<=50000000n,'SIGNER_FEE_SCOPE');
   const allowed=new Set(publicWallets().map(w=>w.address));
   for(const o of draft.transaction.outputs) if(!o.covenant) {
    const outAddr=spkToAddress(o.scriptPublicKey,'kaspatest');
    check(allowed.has(outAddr)||(outAddr===TN10.registry.address&&o.value===REGISTRATION_SOMPI),'SIGNER_RECIPIENT_SCOPE');
   }
   check(draft.inputUtxos.reduce((n,u)=>n+u.value,0n)-draft.transaction.outputs.reduce((n,o)=>n+o.value,0n)===draft.fee,'SIGNER_CONSERVATION');
   const utxos=draft.inputUtxos.map(u=>({value:u.value,spk:u.spk}));
   const scripts=draft.scriptInputs??[], seen=new Set(draft.authorizedInputIndices);
   check(Array.isArray(scripts)&&seen.size===draft.authorizedInputIndices.length,'SIGNER_INPUT_SCOPE');
   const scriptPlans=scripts.map(si=>{
    const i=si?.inputIndex;
    check(Number.isSafeInteger(i)&&i>=0&&i<draft.transaction.inputs.length&&!seen.has(i),'SIGNER_INPUT_SCOPE');seen.add(i);
    check(draft.transaction.inputs[i].signatureScript===si.prebuiltSignatureScript,'SIGNER_ALREADY_SIGNED');
    const offset=leaderSignatureOffset(si.prebuiltSignatureScript,draft.inputUtxos[i],key,allowedCids);
    const hash=schnorrSighash(draft.transaction,utxos,i);
    if(si.expectedSighash)check(si.expectedSighash===hex(hash),'SCRIPT_SIGHASH_MISMATCH');
    return {i,offset,hash,prebuilt:si.prebuiltSignatureScript};
   });
   for(const i of draft.authorizedInputIndices) {
     check(Number.isSafeInteger(i)&&i>=0&&i<draft.transaction.inputs.length,'SIGNER_INPUT_SCOPE');
     check(draft.inputUtxos[i].spk.version===0&&draft.inputUtxos[i].spk.script===p2pk(key).script&&!draft.inputUtxos[i].covenantId,'SIGNER_INPUT_SCOPE');
     const hash=schnorrSighash(draft.transaction,utxos,i),sig=schnorrSign(secret,hash,randomBytes(32));
     check(await schnorrVerify(unhex(key),hash,sig),'LOCAL_SIGNATURE_CHECK');
     draft.transaction.inputs[i].signatureScript='41'+hex(sig)+'01';
   }
   for(const plan of scriptPlans) {
     const sig=schnorrSign(secret,plan.hash,randomBytes(32));
     check(await schnorrVerify(unhex(key),plan.hash,sig),'LOCAL_SIGNATURE_CHECK');
     draft.transaction.inputs[plan.i].signatureScript=spliceScriptSignature(plan.prebuilt,[plan.offset],hex(sig)+'01');
   }
 }};
}
