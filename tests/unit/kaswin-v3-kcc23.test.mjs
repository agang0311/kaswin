import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeKcc23Payload,parseKcc23Payload} from '../../scripts/protocols/kaswin-v3/kcc20.mjs';

const payload=x=>'00'+Buffer.from(JSON.stringify(x),'utf8').toString('hex');
test('KCC-23 payload preserves UTF-8 metadata and decimal boundaries',()=>{
  for(const decimals of [0,6,18]){
    const encoded=encodeKcc23Payload({name:'测试代币',symbol:'tUSD',decimals});
    assert.ok(encoded.startsWith('00'));
    const decoded=parseKcc23Payload(encoded);
    assert.equal(decoded.name,'测试代币');assert.equal(decoded.symbol,'tUSD');assert.equal(decoded.decimals,decimals);
  }
  for(const decimals of [-1,19,1.5])assert.throws(()=>encodeKcc23Payload({name:'Token',symbol:'TOK',decimals}),/KCC23_DECIMALS/);
});
test('KCC-23 parser rejects invalid codec, malformed UTF-8, BOM and missing symbol',()=>{
  const valid=encodeKcc23Payload({name:'Test USDT',symbol:'tUSDT',decimals:6});
  assert.equal(parseKcc23Payload('01'+valid.slice(2)),null);
  assert.equal(parseKcc23Payload('00efbbbf7b7d'),null);
  assert.equal(parseKcc23Payload('00c328'),null);
  assert.equal(parseKcc23Payload('00zz'),null);
  assert.equal(parseKcc23Payload(payload({decimals:6})),null);
  assert.equal(parseKcc23Payload('00'+Buffer.from('[]').toString('hex')),null);
});
