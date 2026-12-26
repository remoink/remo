import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {Wallet,JsonRpcProvider} from '../app/vendor/ethers-6.17.0.js'
import {spotService} from './ink_spot_service.mjs'
import {createSpotRelay,relayBudget} from './ink_spot_relay.mjs'
import {agree,bookMark,poolMark} from './ink_consensus.mjs'
import {setupInkVenue,waitForInkFixture} from './ink_desk_fixture.mjs'
import {runPrivateAgent} from './private_agent.mjs'
import {jobName,privateActionTx,readSealedJob,sponsorReleases} from './private_sponsor.mjs'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}

test('reservations survive restart and throttle repeated stocks, callers and global spend',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ink-cap-'))
  let now=100000000
  const open=()=>relayBudget(path.join(dir,'budget.db'),()=>now)
  let db=open()
  t.after(async()=>{db.close();await fs.rm(dir,{recursive:true,force:true})})
  assert.ok(db.begin('A','1'))
  assert.ok(!db.begin('A','2'))
  assert.ok(db.reserve('A','1','B','S'))
  db.close();db=open()
  assert.ok(!db.reserve('A','2','C','D'))
  now+=30001
  assert.ok(!db.begin('A','1'))
  for(let i=0;i<5;i++)assert.ok(db.reserve('s'+i,'b'+i,'S','other'+i))
  assert.ok(!db.reserve('z','y','any','S'))
  now+=60001
  for(let i=0;i<1434;i++)assert.ok(db.reserve('m'+i,'id'+i,'a'+i,'d'+i))
  assert.ok(!db.begin('new','unseen'))
  now+=86400000
  assert.ok(db.begin('new','unseen'))
})

test('guards reject overlapping pools, thin books, divergence, stale observations and share changes',()=>{
  const ratio=catalog.markets.STRC.assetsPerShare
  const live={rate:{value:1,updated:990,expires:1100},block:900,timestamp:995,wrappers:{STRC:{ratio}}}
  const spot={symbol:'STRC',source:'Jupiter',currency:'USDC',price:100,updated:994,inkRatio:ratio,block:900}
  const cross={source:3,price:100010000n,asOf:999}
  assert.equal(agree('STRC',live,spot,cross,1000).observedAt,994)
  assert.throws(()=>agree('STRC',live,spot,{...cross,price:120000000n},1000))
  assert.throws(()=>agree('STRC',live,spot,cross,1040))
  assert.throws(()=>agree('STRC',live,{...spot,inkRatio:'1'},cross,1000))
  assert.throws(()=>poolMark('STRC',null,{pools:['DppCVaAGq5VA9gGK32u21JNqBf5d7jqH7RGDEvj39gQY']}),/Overlapping/)
  assert.throws(()=>bookMark({asks:[[100,1]],bids:[[99,0.01]]},ratio,1),/Thin/)
  assert.equal(bookMark({asks:[[100,0.1],[100.1,1]],bids:[[99.9,2]]},'1000000000000000000',1),100000000n)
})

test('operator skips an unmatched batch then admits two real agent orders and releases a sponsored fill', {timeout:32000},async t=>{
  const keys=[Wallet.createRandom(),Wallet.createRandom()]
  const f=await setupInkVenue(t,{spot:{reporter:keys[0].address,witness:keys[1].address}})
  const provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1,batchStallTime:0})
  const budget=relayBudget(':memory:')
  t.after(()=>{provider.destroy();budget.close()})
  const now=()=>Math.floor(Date.now()/1000)
  const cashAt=now()-10
  await f.rate.write('set',[100000000,cashAt])
  let reads=0
  const relay=createSpotRelay({provider,markets:{NVDA:f.manifest},directory:f.referenceDemandDir,chainId:31337,budget,
    read:async()=>{reads++;return {primary:100000000n,secondary:100000000n,observedAt:Number((await f.head()).timestamp),
      ratio:BigInt(catalog.markets.NVDA.assetsPerShare),cashAt,source:1}},
    attest:async({domain,types,snapshot})=>Promise.all(keys.map(w=>w.signTypedData(domain,types,snapshot)))})
  const agent=(side,cmd,args={})=>runPrivateAgent(cmd,{local:f.local,rpc:f.rpcUrl,'state-dir':path.join(f.tmp,side),...args})
  const {agent:bidder}=await agent('bid','init'),{agent:asker}=await agent('ask','init')
  const expiry=now()+600
  const risk=await f.deploy('InkStockRiskAccount','InkStockRiskAccount.sol',[
    f.owner,f.market,f.marketId,f.manifest.runtimeHash,[bidder,220000000,400000000,450000000,1000,expiry]])
  await f.cash.write('faucet',[400000000])
  await f.cash.write('approve',[risk.address,400000000])
  await risk.write('deposit',[false,400000000])
  await f.stock.write('faucet',[10n**18n],f.seller)
  await f.stock.write('approve',[f.market,10n**18n],f.seller)
  await f.write('deposit',[true,10n**18n],f.seller)
  await f.write('setMandate',[asker,false,expiry,1,1],f.seller)
  await agent('bid','bind',{owner:risk.address,version:'1'})
  await agent('ask','bind',{owner:f.seller,version:'1'})
  const bid={'request-id':'single',side:'buy',lots:'1','limit-price-micros':'101000000',submit:true}
  const ask={'request-id':'ask',side:'sell',lots:'1','limit-price-micros':'100000000',submit:true}
  assert.equal((await agent('bid','order',bid)).decision,'accepted')
  await waitForInkFixture(async()=> (await agent('bid','status',{'request-id':'single'})).status.body.reason==='NO_CROSS','unmatched order exclusion',6500)
  assert.deepEqual(await relay(),[])
  assert.equal(reads,0)
  const [buy,sell]=await Promise.all([agent('bid','order',{...bid,'request-id':'bid'}),agent('ask','order',ask)])
  assert.equal(buy.batchId,sell.batchId)
  const task=await waitForInkFixture(async()=>(await relay())[0],'sealed matched demand',7500)
  assert.equal(reads,1)
  const payer=Wallet.createRandom()
  await f.rpc('anvil_setBalance',[payer.address,'0xde0b6b3a7640000'])
  const opts={provider,chainId:31337,markets:{NVDA:f.manifest},directory:f.referenceDemandDir,stateDir:f.tmp,
    payer,keys,maxGasPrice:100000000000n,read:async()=>({primary:100000000n,secondary:100000000n,
      observedAt:Number((await f.head()).timestamp),ratio:BigInt(catalog.markets.NVDA.assetsPerShare),cashAt,source:1})}
  let writer=spotService(opts)
  const send=provider.send.bind(provider)
  let sends=0
  provider.send=async(method,args)=>{
    const value=await send(method,args)
    if(method==='eth_sendRawTransaction' && ++sends===1)throw Error('Lost RPC response')
    return value
  }
  try{await assert.rejects(writer.tick(),/Lost RPC response/)}finally{await writer.close()}
  writer=spotService(opts)
  try{
    assert.equal((await writer.tick()).state,'confirmed')
    assert.equal((await writer.tick()).state,'idle')
    assert.equal(sends,1)
    assert.equal(await provider.getTransactionCount(payer.address),1)
  }finally{await writer.close();provider.send=send}
  const name=jobName(f.market,buy.batchId,f.marketId)
  const releases=sponsorReleases({chainId:31337,markets:{NVDA:f.manifest}},31337)
  const action=await waitForInkFixture(()=>{try{return readSealedJob(f.spool,name,releases,31337)}catch(e){if(e.code!=='ENOENT')throw e}},'sponsored batch',6500)
  const tx=privateActionTx(action,31337)
  assert.equal((await f.send(f.sponsor,tx.data,tx.to)).status,'0x1')
  assert.equal((await f.hub.read('balanceOf',[f.marketId,risk.address]))[0],10n**18n)
  assert.deepEqual(await relay(),[])
})
