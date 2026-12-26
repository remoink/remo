// In-process demo for the loopback preview. No public signer, RPC override or wallet.
import {randomUUID} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Wallet,JsonRpcProvider,parseUnits,formatUnits} from '../app/vendor/ethers-6.17.0.js'
import {readFeeds} from '../app/ink-feeds.js'
import {setupInkVenue} from './ink_desk_fixture.mjs'
import {consensus} from './ink_consensus.mjs'
import {readOperatorDemand} from './ink_reference_demand.mjs'
import {createRadarData} from './holder_radar_data.mjs'
import {spotService} from './ink_spot_service.mjs'
import {runPrivateAgent} from './private_agent.mjs'
import {jobName,privateActionTx,readSealedJob,sponsorReleases,verifyPrivateTarget} from './private_sponsor.mjs'

const chainId=31337
const ensure=(ok,msg)=>{if(!ok)throw Error(msg)}
export async function startLocalDesk(){
  const keys=[Wallet.createRandom(),Wallet.createRandom()]
  const f=await setupInkVenue(undefined,{spot:{reporter:keys[0].address,witness:keys[1].address},allMarkets:true})
  const provider=new JsonRpcProvider(f.rpcUrl,undefined,{cacheTimeout:-1,batchStallTime:0})
  const payer=Wallet.createRandom()
  await f.rpc('anvil_setBalance',[payer.address,'0xde0b6b3a7640000'])
  const service=spotService({provider,chainId,markets:f.markets,directory:f.referenceDemandDir,stateDir:f.tmp,
    keys,payer,maxGasPrice:100000000000n,
    read:async s=>{const q=await consensus(s);await f.rpc('evm_mine');return q}})
  const accounts=new Map()
  const releases=sponsorReleases({chainId,markets:f.markets},chainId)
  const initialized=new Set(),pending=new Map(),last=new Map()
  let busy=false,updates=0,fills=0,nextTry=0

  async function settle(symbol,orders){
    const release=f.markets[symbol],stock=release.marketId
    const live=await readFeeds()
    ensure(live.rate && Math.abs(live.rate.value-1)<=0.01 && live.wrappers[symbol]?.rateChanged===false,'Invalid rate')
    await f.rate.write('set',[Math.round(live.rate.value*1e8),live.rate.updated])
    const direct=live.stocks[symbol]
    if(f.direct[symbol]) await f.direct[symbol].write('set',direct && !direct.stale ?
      [Math.round(direct.value*1e8),direct.updated]:[100000000,1])
    const agent=(side,cmd,args={})=>runPrivateAgent(cmd,{stock:symbol,local:f.local,rpc:f.rpcUrl,'state-dir':join(f.tmp,side),...args})
    for(const side of ['buy','sell']){
      if(initialized.has(symbol+side))continue
      const buy=side==='buy', owner=buy?f.owner:f.seller, asset=buy?f.cash:f.tokens[symbol].wrapper
      const cap=buy?100000000000000n:100000n, amount=buy?cap:cap*10n**18n
      const {agent:address}=await agent(side,'init')
      await asset.write('faucet',[amount],owner)
      const limit=100000000000000n
      const risk=await f.deploy('InkStockRiskAccount','InkStockRiskAccount.sol',[
        owner,f.market,stock,release.runtimeHash,[address,limit,limit,limit,1000,Math.floor(Date.now()/1000)+31536000]])
      await asset.write('approve',[risk.address,amount],owner)
      await risk.write('deposit',[!buy,amount],owner)
      await agent(side,'bind',{owner:risk.address,version:'1'})
      accounts.set(symbol+side,risk)
      initialized.add(symbol+side)
    }
    const [a,b]=await Promise.all(orders.map(({side,lots,price})=>agent(side,'order',{
      'request-id':randomUUID(),side,lots,'limit-price-micros':String(parseUnits(price,6)),submit:true})))
    ensure(a.decision==='accepted' && b.decision==='accepted' && a.batchId===b.batchId,'Orders not admitted together')
    const batchId=a.batchId, name=jobName(f.market,batchId,stock)
    const until=Date.now()+27000
    let posted=false,action
    while(Date.now()<until){
      await delay(220)
      try{action=readSealedJob(f.spool,name,releases,chainId);break}
      catch(e){if(e.code!=='ENOENT')throw e}
      if(posted)continue
      const [need]=readOperatorDemand({directory:f.referenceDemandDir,markets:[release],chainId,proofs:true})
      if(need?.batchId!==batchId)continue
      const report=await service.tick()
      if(report.state==='pending' || report.state==='idle')continue
      ensure(report.state==='confirmed' && report.batchId===batchId,'No confirmed update')
      posted=true
      updates++
    }
    ensure(action,'No eligible batch')
    await f.rpc('evm_mine')
    await verifyPrivateTarget(action,releases,(await f.head()).number,f.rpc)
    const tx=privateActionTx(action,chainId)
    ensure(tx.to===f.market,'Unexpected venue')
    const receipt=await f.send(f.sponsor,tx.data,tx.to)
    const txHash=receipt.transactionHash
    await writeFile(join(f.spool,'results',name),JSON.stringify({format:'folio-sponsor-result-v1',chainId,
      market:f.market,marketId:stock,batchId,state:receipt.status==='0x1'?'included':'reverted',txHash,hashes:[txHash]}),{mode:0o600})
    const event=receipt.logs.filter(l=>l.address.toLowerCase()===f.market.toLowerCase()).map(l=>f.hub.abi.parseLog(l))
      .find(e=>e?.name==='PrivateBatch' && e.args.batchId===batchId && e.args.stock===stock)
    ensure(event?.args.matchedLots>0n,'No fill')
    for(const side of ['buy','sell']){
      const risk=accounts.get(symbol+side)
      const [used]=await risk.read('lifetimeUsed')
      const [base,cash]=await f.hub.read('balanceOf',[stock,risk.address])
      ensure(used>0n && (side==='buy'?base:cash)>0n,'Unconfirmed risk-account fill')
    }
    fills++
    last.set(symbol,{price:formatUnits(event.args.price,6),lots:String(event.args.matchedLots),txHash})
  }
  function state(symbol,error){
    if(pending.get(symbol)?.expires<=Date.now())pending.delete(symbol)
    return {symbol,chainId,markets:releases.length,busy,updates,fills,pending:pending.get(symbol)??null,last:last.get(symbol)??null,error}
  }
  async function submit(symbol,order){
    const prev=state(symbol).pending
    if(busy)return state(symbol,'A local batch is settling. Try again shortly.')
    if(order?.side==='cancel'){pending.delete(symbol);return state(symbol)}
    const {side,lots,price}=order??{}
    if(!['buy','sell'].includes(side)||typeof lots!=='string'||!/^[1-9]\d{0,2}$/.test(lots)||
      typeof price!=='string'||!/^\d{1,5}(\.\d{1,6})?$/.test(price)||parseUnits(price,6)<=0n)
      return state(symbol,'Use 1–999 whole lots and a positive price below 100,000 with up to six decimals.')
    const ticket={side,lots,price,expires:Date.now()+300000}
    if(!prev || prev.side===side){pending.set(symbol,ticket);return state(symbol)}
    if(prev.lots!==lots)return state(symbol,'Match the waiting quantity or cancel it first.')
    if(side==='buy'?parseUnits(price,6)<parseUnits(prev.price,6):parseUnits(price,6)>parseUnits(prev.price,6))
      return state(symbol,'Buy limit must meet or exceed the sell limit.')
    if(Date.now()<nextTry)return state(symbol,'Please wait a few seconds before retrying.')
    busy=true
    nextTry=Date.now()+5000
    pending.delete(symbol)
    let error
    try{await settle(symbol,[prev,ticket])}
    catch(e){
      console.warn('Local batch stopped',symbol,e.code||e.message.slice(0,90),e.stack?.split('\n')[1])
      error='No confirmed fill. Check the latest price and retry both sides after 30 seconds.'
    }finally{busy=false}
    return state(symbol,error)
  }
  // Local acceptance runner only. Never expose this method over HTTP.
  async function redeem(symbol){
    ensure(!busy && last.has(symbol),'No completed local fill')
    const stock=f.markets[symbol].marketId
    for(const side of ['buy','sell']){
      const owner=side==='buy'?f.owner:f.seller
      const risk=accounts.get(symbol+side)
      const [b,q]=await f.hub.read('balanceOf',[stock,risk.address])
      for(const [asset,base,amount] of [[f.tokens[symbol].wrapper,true,b],[f.cash,false,q]]){
        if(!amount)continue
        const [prior]=await asset.read('balanceOf',[owner])
        await risk.write('withdraw',[base,amount],owner)
        ensure((await asset.read('balanceOf',[owner]))[0]===prior+amount,'Withdrawal mismatch')
      }
      ensure((await f.hub.read('balanceOf',[stock,risk.address])).every(n=>n===0n),'Residual escrow')
      initialized.delete(symbol+side)
    }
    ensure((await service.tick()).state==='idle','Unexpected idle update')
  }
  const data=await createRadarData({local:true,provider,manifest:{chainId,markets:f.markets}})
  const radarData={...data,async snapshot(){
    if(Date.now()/1000-Number(BigInt((await f.head()).timestamp))>60)await f.rpc('evm_mine')
    return data.snapshot()
  }}
  return {state,submit,redeem,radarData,async close(){data.close();await service.close();provider.destroy();await f.close()}}
}
