import assert from 'node:assert/strict'
import {test} from 'node:test'
import {makeDemandCheck,latestReport} from './ink_reference.mjs'
import {activePrivateMarkets} from '../app/private-market-config.js'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import manifest from '../app/private-markets.json' with {type:'json'}
import {chainId,quoteAddress} from '../app/chain-config.js'

const tokens=Object.values(catalog.markets)
test('Ink preview uses distinct wrappers and stock streams with native USDC',()=>{
  assert.equal(chainId,57073)
  assert.equal(quoteAddress.toLowerCase(),'0x2d270e6886d130d724215a266106e6832161eaed')
  assert.equal(tokens.length,14)
  for (const key of ['base','underlying','feedId'])
    assert.equal(new Set(tokens.map(t=>t[key].toLowerCase())).size,tokens.length)
  for (const t of tokens) {
    assert.match(t.feedId,/^0x000a[0-9a-f]{60}$/i)
    assert.equal(t.decimals,18)
    assert.ok(BigInt(t.assetsPerShare)>0n)
  }
})

test('undeployed preview cannot start trading or request price updates',async()=>{
  assert.equal(activePrivateMarkets(manifest,chainId,catalog).size,0)
  assert.deepEqual(await makeDemandCheck({})(),[])
  assert.throws(()=>activePrivateMarkets({...manifest,markets:{AAPL:tokens[0]}},chainId,catalog))
})

test('report loader refuses missing access and a mismatched stream',async()=>{
  let calls=0
  const mock=async()=>{calls++;return Response.json({report:{feedID:tokens[1].feedId,fullReport:'0x01'}})}
  await assert.rejects(latestReport(tokens[0].feedId,mock,{}),/subscription/)
  assert.equal(calls,0)
  await assert.rejects(latestReport(tokens[0].feedId,mock,{REMO_INK_STREAMS_KEY:'test',REMO_INK_STREAMS_SECRET:'test'}),/Unexpected/)
  assert.equal(calls,1)
})

import {checkPrice} from '../app/ink-feeds.js'
import {chainConfig} from '../app/chain-config.js'
import {indicativeQuote} from './ink_public_quotes.mjs'
import {readFile} from 'node:fs/promises'

test('mainnet proxy bindings match the compiled receiver sources and catalog',async()=>{
  const policy=chainConfig.settlementReference
  const source=(await readFile(new URL('../protocol/src/InkReferenceReceiver.sol',import.meta.url),'utf8')).toLowerCase()
  assert.deepEqual(Object.keys(policy.direct).sort(),['NVDA','QQQ','SPY'])
  for(const [symbol,feed] of Object.entries(policy.direct)){
    assert.ok(source.includes('stock == '+catalog.markets[symbol].base.toLowerCase()+') return '+feed.toLowerCase()))
  }
  for(const value of [policy.sequencer,policy.usdcUsd])assert.ok(source.includes(value.toLowerCase()))
})

test('USDC uses an independent heartbeat and rejects invalid oracle rounds',()=>{
  const ref=chainConfig.settlementReference, now=60000
  const round=[7n,99983000n,18000n,18001n,7n]
  const cash=checkPrice(round,now,ref.usdcMaxAgeSeconds)
  assert.equal(cash.stale,false)
  assert.equal(cash.value,0.99983)
  assert.equal(checkPrice(round,now,ref.maxReferenceAgeSeconds).stale,true)
  assert.equal(checkPrice(round,cash.expires,ref.usdcMaxAgeSeconds).stale,true)
  for(const [key,value] of [[0,0n],[1,-1n],[3,60001n],[4,6n]]){
    const bad=[...round];bad[key]=value
    assert.throws(()=>checkPrice(bad,now,ref.usdcMaxAgeSeconds))
  }
})
test('issuer prices lack an exchange time and stay view-only for all wrappers',async()=>{
  for (const symbol of Object.keys(catalog.markets)){
    const quote=await indicativeQuote(symbol,async url=>{
      assert.ok(url.endsWith('/'+symbol+'x/price-data'))
      return Response.json({quote:100})
    })
    assert.deepEqual(quote,{quote:100,token:symbol+'x',viewOnly:true})
  }
  await assert.rejects(indicativeQuote('SPY',async()=>Response.json({quote:-1})))
  await assert.rejects(indicativeQuote('UNKNOWN'))
})
