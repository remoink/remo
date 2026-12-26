import test from 'node:test'
import assert from 'node:assert/strict'
import {scaledAmount,normalizeSpot} from './ink_spot.mjs'
import assets from './ink_quote_assets.json' with {type:'json'}
import catalog from '../app/private-stock-catalog.json' with {type:'json'}

test('every Ink wrapper has a distinct Solana route',()=>{
  assert.deepEqual(Object.keys(assets).sort(),Object.keys(catalog.markets).sort())
  assert.equal(new Set(Object.values(assets).map(a=>a.mint)).size,14)
  for(const [key,a] of Object.entries(assets)){
    assert.equal(a.ink,catalog.markets[key].base)
    assert.equal('w'+a.symbol,catalog.markets[key].tokenSymbol)
  }
})

const ratio=112n*10n**16n
test('Token-2022 multiplier switches only at its activation time',()=>{
  const state={newMultiplierEffectiveTimestamp:100,multiplier:'1',newMultiplier:'1.12'}
  const info={isInitialized:true,decimals:8,extensions:[{extension:'scaledUiAmountConfig',state}]}
  const mint={owner:'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',data:{parsed:{info}}}
  assert.equal(scaledAmount(mint,99),10n**18n)
  assert.equal(scaledAmount(mint,100),ratio)
  assert.throws(()=>scaledAmount({...mint,owner:'unexpected'},100))
})
const snapshot={inkRatio:ratio,solRatio:ratio,raw:100000000n,proceeds:99800000n,asOf:100,clock:105}
test('two-sided quote is in USDC per wrapper and restricted to display',()=>{
  const q=normalizeSpot(snapshot)
  assert.deepEqual([q.bid,q.ask,q.price,q.expires,q.viewOnly],[99.8,100,99.9,160,true])
  assert.equal(normalizeSpot({...snapshot,inkRatio:ratio*10001n/10000n}).ask,100.01)
})
test('stale, future, mismatched, illiquid and crossed snapshots are refused',()=>{
  for(const override of [{clock:160},{clock:96},{solRatio:10n**18n},{proceeds:98000000n},{proceeds:100000001n},{raw:0n}])
    assert.throws(()=>normalizeSpot({...snapshot,...override}))
})
