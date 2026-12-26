import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sign,X509Certificate} from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {JsonRpcProvider,Wallet,id} from '../app/vendor/ethers-6.17.0.js'
import {canonicalJson} from './admission.mjs'
import {venueDomain} from '../app/private-hub-scope.js'
import {privateOrderTypes} from './private_agent.mjs'
import {setupInkVenue} from './ink_desk_fixture.mjs'
import {createSpotRelay,relayBudget} from './ink_spot_relay.mjs'
import {consensus} from './ink_consensus.mjs'
import {demandFilename} from './ink_reference_demand.mjs'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import {readFeeds} from '../app/ink-feeds.js'
import {readInkReference} from '../app/ink-reference.js'

const live=process.env.REMO_CHECK_LIVE_SPOT==='1'
const now=()=>Math.floor(Date.now()/1000)

test('14 markets share one receiver and Hub, with matched demand, authenticated pricing, fill and redemption', {timeout:live?240000:50000},async t=>{
  const keys=[Wallet.createRandom(),Wallet.createRandom()]
  const spot={reporter:keys[0].address,witness:keys[1].address}
  const f=await setupInkVenue(t,{spot})
  assert.match(f.rpcUrl,/^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(await f.rpc('eth_chainId'),'0x7a69')
  const provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1,batchStallTime:0})
  const budget=relayBudget(path.join(f.tmp,'budget.db'))
  t.after(()=>{provider.destroy();budget.close()})
  const tls=await fs.readFile(path.join(f.tmp,'operator/operator.key'))
  const operator=new Wallet((await fs.readFile(path.join(f.tmp,'operator/batch-signer.key'),'utf8')).trim())
  const markets={}
  for(const [symbol,{wrapper,underlying}] of Object.entries(f.tokens)){
    markets[symbol]={...f.manifest,marketId:wrapper.address,base:wrapper.address,underlying:underlying.address,
      feedId:catalog.markets[symbol].feedId}
  }
  const rate=live?(await readFeeds()).rate:{value:1,updated:now()-10}
  assert.ok(rate)
  await f.rate.write('set',[Math.round(rate.value*1e8),rate.updated])
  let reads=0,signs=0,delivered=0
  const relay=createSpotRelay({provider,markets,directory:f.referenceDemandDir,chainId:31337,budget,
    read:async symbol=>{
      reads++
      if(live){
        const q=await consensus(symbol)
        assert.equal(q.cashAt,rate.updated,'USDC changed during live run')
        await f.rpc('evm_mine')
        return q
      }
      return {primary:100000000n,secondary:100020000n,ratio:BigInt(catalog.markets[symbol].assetsPerShare),
        source:1,observedAt:Number((await f.head()).timestamp),cashAt:rate.updated}
    },
    attest:async({domain,types,snapshot})=>{
      assert.equal(domain.chainId,31337)
      signs++
      return Promise.all(keys.map(w=>w.signTypedData(domain,types,snapshot)))
    }})
  assert.deepEqual(await relay(),[])
  const capital=1000000000n,unit=10n**18n
  for(const [symbol,release] of Object.entries(markets)){
    const {marketId:stock,market,runtimeHash,certificate}=release
    const {wrapper}=f.tokens[symbol],batchId=id('local-only-'+symbol)
    const [buyer,seller]=f.accounts.slice(2*(delivered%4),2*(delivered%4)+2)
    const bid=Wallet.createRandom(),ask=Wallet.createRandom()
    const expiry=now()+1800
    for(const [token,side,amount,owner,agent,limit] of [
      [f.cash,false,capital,buyer,bid,capital],[wrapper,true,unit,seller,ask,1]
    ]){
      await token.write('faucet',[amount],owner)
      await token.write('approve',[market,amount],owner)
      await f.hub.write('deposit',[stock,side,amount],owner)
      await f.hub.write('setMandate',[stock,agent.address,!side,expiry,limit,limit],owner)
    }
    const requests=[]
    const file=path.join(f.referenceDemandDir,demandFilename(stock))
    async function seal(){
      const ms=Date.now()
      const body={format:'remo-reference-demand-v1',chainId:31337,market,marketId:stock,runtimeHash,
        operator:new X509Certificate(certificate).fingerprint256,settler:operator.address,
        issuedAt:ms,expiresAt:ms+30000,sealedAt:ms,closesAt:ms-1,batchId,requests}
      const signature=sign('sha256',Buffer.from('FOLIO-PRIVATE-OPERATOR/v1\n'+canonicalJson(body)),tls).toString('base64')
      await fs.writeFile(file,JSON.stringify({body,signature}),{mode:0o600})
    }
    for(const [agent,owner,buy] of [[bid,buyer,true],[ask,seller,false]]){
      const order={owner,agent:agent.address,buy,lots:'1',limitPrice:buy?String(capital):'10000000',version:'1',nonce:'1',expiry:String(expiry),batchId}
      const signature=await agent.signTypedData(venueDomain(release),privateOrderTypes,order)
      requests.push({order,signature})
      await seal()
      if(buy){
        assert.deepEqual(await relay(),[])
        assert.equal(reads,delivered,'single-sided demand must not fetch')
      }
    }
    const tasks=(await Promise.all([relay(),relay()])).flat()
    assert.equal(tasks.length,1,symbol)
    const [task]=tasks
    assert.equal(task.chainId,31337)
    assert.equal(task.to,f.receiver.address)
    assert.equal(task.stock,stock)
    assert.ok(task.validUntil>Date.now())
    const receipt=await f.send(f.sponsor,task.data,task.to)
    assert.equal(receipt.status,'0x1',symbol)
    await assert.rejects(provider.call({to:task.to,data:task.data}))
    const ref=await readInkReference({provider,release,chainId:31337})
    assert.ok(ref.priceMicros>0n,symbol)
    assert.deepEqual(await relay(),[],'fresh prices require no update')
    const args=[stock,batchId,requests]
    const [digest]=await f.hub.read('batchAuthorizationHash',args)
    await f.hub.write('executeAuthorizedBatch',[...args,operator.signingKey.sign(digest).serialized],f.sponsor)
    const [base,remaining]=await f.hub.read('balanceOf',[stock,buyer])
    const [,proceeds]=await f.hub.read('balanceOf',[stock,seller])
    assert.equal(base,unit)
    assert.ok(proceeds>0n && remaining+proceeds===capital)
    await f.hub.write('withdraw',[stock,true,unit],buyer)
    await f.hub.write('withdraw',[stock,false,proceeds],seller)
    await f.hub.write('withdraw',[stock,false,remaining],buyer)
    assert.equal((await wrapper.read('balanceOf',[buyer]))[0],unit)
    assert.equal((await f.hub.read('totalQuoteLiability'))[0],0n)
    await fs.unlink(file)
    delivered++
    t.diagnostic(symbol+' '+Number(ref.priceMicros)/1e6+' USDC, '+Number(receipt.gasUsed)+' gas')
  }
  assert.deepEqual([reads,signs,delivered],[14,14,14])
  assert.deepEqual(await relay(),[])
})
