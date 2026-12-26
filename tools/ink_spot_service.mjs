// The only writer for spot reports. The batch keeper uses a different payer.
import {DatabaseSync} from 'node:sqlite'
import {readFileSync,statSync} from 'node:fs'
import {isAbsolute,resolve,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {JsonRpcProvider,Wallet,keccak256,getAddress} from '../app/vendor/ethers-6.17.0.js'
import {chainId as ink,rpcUrl,requireDeploymentReady} from '../app/chain-config.js'
import {activePrivateMarkets} from '../app/private-market-config.js'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import manifest from '../app/private-markets.json' with {type:'json'}
import {createSpotRelay,relayBudget} from './ink_spot_relay.mjs'
import {readOperatorDemand} from './ink_reference_demand.mjs'

const check=(ok,msg)=>{if(!ok)throw Error(msg)}
export function spotService({provider,chainId,markets,directory,stateDir,keys,payer,maxGasPrice,read,mainnet=false}){
  const local=chainId===31337 && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(provider._getConnection().url)
  if(!local){
    check(chainId===ink && mainnet && new URL(provider._getConnection().url).href===new URL(rpcUrl).href && !read,'Wrong network')
    requireDeploymentReady()
    markets=Object.fromEntries(activePrivateMarkets(manifest,ink,catalog))
  }
  check(isAbsolute(stateDir) && !(statSync(stateDir).mode&0o077),'Private state directory required')
  check(keys.length===2 && new Set([...keys,payer].map(k=>k.address)).size===3,'Use distinct signing and gas keys')
  check(typeof maxGasPrice==='bigint' && maxGasPrice>0n,'Set a gas price ceiling')
  const rows=Object.values(markets),to=rows[0]?.referenceOracle
  check(to && rows.every(m=>m.referenceOracle===to && m.spot?.reporter===keys[0].address &&
    m.spot.witness===keys[1].address && m.operator!==payer.address),'Reporter or receiver mismatch')
  const budget=relayBudget(join(stateDir,'budget.sqlite'))
  const db=new DatabaseSync(join(stateDir,'delivery.sqlite'))
  db.exec("CREATE TABLE IF NOT EXISTS sends(hash TEXT PRIMARY KEY, batch TEXT UNIQUE, nonce INTEGER, started INTEGER, state TEXT)")
  const pending=db.prepare("SELECT * FROM sends WHERE state='pending' ORDER BY started LIMIT 1")
  const finish=db.prepare('UPDATE sends SET state=? WHERE hash=?')
  const relay=createSpotRelay({provider,chainId,markets,directory,budget,read,attest:async({domain,types,snapshot})=>{
    check(domain.chainId===chainId && domain.verifyingContract===getAddress(to),'Unexpected signing scope')
    return Promise.all(keys.map(k=>k.signTypedData(domain,types,snapshot)))
  }})
  async function reconcile(row){
    const receipt=await provider.getTransactionReceipt(row.hash)
    if(receipt){
      check(receipt.from===payer.address && receipt.to===getAddress(to),'Wrong delivery receipt')
      const state=receipt.status===1?'confirmed':'reverted'
      finish.run(state,row.hash)
      return {state,hash:row.hash,batchId:row.batch}
    }
    // Never re-sign or blindly replay an uncertain submission.
    if(Date.now()-row.started>90000 && !await provider.getTransaction(row.hash)){
      const tip=await provider.getTransactionCount(payer.address,'latest')
      const queued=await provider.getTransactionCount(payer.address,'pending')
      if(tip===queued){
        finish.run('unconfirmed',row.hash)
        return {state:'unconfirmed',hash:row.hash}
      }
    }
    return {state:'pending',hash:row.hash}
  }
  async function step(){
    const row=pending.get()
    if(row)return reconcile(row)
    const [task]=await relay()
    if(!task)return {state:'idle'}
    check(task.chainId===chainId && task.to===getAddress(to) &&
      BigInt(await provider.send('eth_chainId',[]))===BigInt(chainId),'Wrong report target')
    const tx={from:payer.address,to:task.to,data:task.data,value:0n}
    const [gas,fee,nonce,latest]=await Promise.all([provider.estimateGas(tx),provider.getFeeData(),
      provider.getTransactionCount(payer.address,'pending'),provider.getTransactionCount(payer.address,'latest')])
    const gasLimit=gas*12n/10n+5000n
    check(nonce===latest && gasLimit<=350000n && fee.gasPrice>0n && fee.gasPrice<=maxGasPrice,'Gas or nonce guard')
    const stillWanted=readOperatorDemand({directory,markets:rows,chainId,proofs:true})
      .some(d=>d.batchId===task.batchId && d.marketId===task.stock)
    if(!stillWanted || task.validUntil<=Date.now()+1000)return {state:'expired'}
    const raw=await payer.signTransaction({...tx,type:0,gasLimit,gasPrice:fee.gasPrice,chainId,nonce})
    const hash=keccak256(raw)
    db.prepare("INSERT INTO sends VALUES(?,?,?,?,'pending')").run(hash,task.batchId,nonce,Date.now())
    const sent=await provider.send('eth_sendRawTransaction',[raw])
    check(sent===hash,'Unexpected submission hash')
    return reconcile(pending.get())
  }
  let active
  return {
    tick(){return active??=step().finally(()=>{active=null})},
    async close(){try{await active}finally{budget.close();db.close()}}
  }
}

async function run(){
  if(!process.argv.includes('--broadcast-mainnet'))throw Error('Broadcast disabled')
  requireDeploymentReady()
  const env=process.env
  const stateDir=env.REMO_SPOT_STATE,directory=env.REMO_REFERENCE_DEMAND_DIR
  check(isAbsolute(directory) && isAbsolute(stateDir),'Absolute paths required')
  const readKey=name=>{
    const file=join(stateDir,name+'.key')
    check(!(statSync(file).mode&0o077),'Private key permissions required')
    return new Wallet(readFileSync(file,'utf8').trim())
  }
  const provider=new JsonRpcProvider(rpcUrl,undefined,{cacheTimeout:-1})
  const service=spotService({chainId:ink,provider,stateDir,directory,mainnet:true,
    keys:[readKey('reporter'),readKey('witness')],payer:readKey('payer'),maxGasPrice:BigInt(env.REMO_MAX_GAS_PRICE_WEI)})
  let stop=false
  for(const s of ['SIGTERM','SIGINT'])process.once(s,()=>{stop=true})
  try{
    while(!stop){
      try{
        const result=await service.tick()
        if(!['idle','pending'].includes(result.state))console.log(result.state,result.hash??'')
      }catch(e){console.error('Spot cycle stopped',e.code??'guard')}
      await delay(750)
    }
  }finally{await service.close();provider.destroy()}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  run().catch(e=>{console.error('Spot service unavailable',e.code??'configuration');process.exitCode=1})
}
