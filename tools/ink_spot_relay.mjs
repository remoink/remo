// No transaction signer or broadcaster. A candidate is returned only after two checks of the sealed orders.
import {DatabaseSync} from 'node:sqlite'
import {Interface,getAddress,verifyTypedData} from '../app/vendor/ethers-6.17.0.js'
import {readInkReference} from '../app/ink-reference.js'
import artifacts from '../app/ink-contracts.json' with {type:'json'}
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import {createOrderDemand} from './ink_reference_demand.mjs'
import {consensus} from './ink_consensus.mjs'

const check=(ok,msg)=>{if(!ok)throw Error(msg)}
const abi=new Interface(artifacts.spotReceiver)
export const types={Snapshot:['stock address','primary uint64','secondary uint64','observedAt uint64',
  'cashAt uint64','ratio uint128','source uint8'].map(s=>{const [name,type]=s.split(' ');return {name,type}})}
const domain=(chainId,verifyingContract)=>({name:'REMO Ink Spot',version:'1',chainId,verifyingContract})

// Reservations survive crashes. A failed/suppressed delivery consumes a reservation, never extra ETH.
export function relayBudget(file,clock=Date.now){
  const db=new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS reservations(batch TEXT PRIMARY KEY,stock TEXT,buyer TEXT,seller TEXT,ms INTEGER);
    CREATE INDEX IF NOT EXISTS recent ON reservations(ms);
    CREATE TABLE IF NOT EXISTS attempts(stock TEXT PRIMARY KEY,ms INTEGER)`)
  function atomic(fn){
    db.exec('BEGIN IMMEDIATE')
    try{const ok=fn();db.exec('COMMIT');return ok}catch(e){db.exec('ROLLBACK');throw e}
  }
  const count=(where,...args)=>db.prepare('SELECT count(*) n FROM reservations WHERE '+where).get(...args).n
  return {
    close:()=>db.close(),
    begin:(stock,batch)=>atomic(()=>{
      const ms=clock()
      if(count('batch=? OR (stock=? AND ms>?)',batch,stock,ms-30000) ||
        count('ms>?',ms-86400000)>=1440 ||
        db.prepare('SELECT count(*) n FROM attempts WHERE stock=? AND ms>?').get(stock,ms-4000).n>=1)return false
      db.prepare('INSERT OR REPLACE INTO attempts VALUES (?,?)').run(stock,ms)
      return true
    }),
    reserve:(stock,batch,buyer,seller)=>atomic(()=>{
      const ms=clock()
      db.prepare('DELETE FROM reservations WHERE ms<=?').run(ms-86400000)
      if(count('1')>=1440 || count('batch=? OR (stock=? AND ms>?)',batch,stock,ms-30000) ||
        [buyer,seller].some(w=>count('ms>? AND (buyer=? OR seller=?)',ms-60000,w,w)>=6))return false
      db.prepare('INSERT INTO reservations VALUES (?,?,?,?,?)').run(batch,stock,buyer,seller,ms)
      return true
    })
  }
}

export function createSpotRelay({provider,markets,directory,chainId,budget,attest,read=consensus}){
  check(chainId===31337 || chainId===57073,'Unsupported network')
  const releases=new Map()
  for(const [symbol,release] of Object.entries(markets)){
    const stock=getAddress(release.marketId),profile=catalog.markets[symbol]
    check(profile && release.spot && release.feedId===profile.feedId && !releases.has(stock) &&
      getAddress(release.base)===stock && getAddress(release.quote)===getAddress(catalog.quote) &&
      stock===getAddress(profile.base) && getAddress(release.underlying)===getAddress(profile.underlying),'Unexpected relay market')
    releases.set(stock,{symbol,release})
  }
  const orders=createOrderDemand({provider,directory,markets:Object.values(markets),chainId,artifacts,matched:true})
  let inFlight
  async function tick(){
    for(const need of await orders()){
      const {marketId:stock,batchId}=need
      const {symbol,release}=releases.get(stock)
      const ref=await readInkReference({provider,release,chainId})
      if(ref.priceMicros || !budget.begin(stock,batchId))continue
      const sample=await read(symbol)
      const q={...sample,stock}
      // A fresh venue snapshot can be ahead of the latest Ink block. Never backdate a report.
      const tip=await provider.getBlock('latest')
      if(!tip || q.observedAt>tip.timestamp || q.observedAt*1000+25000<=Date.now())continue
      const price=(q.primary+q.secondary)/2n
      const pairFor=proof=>proof?.pairs.find(p=>p.expiresAt>Date.now()+1500 &&
        BigInt(p.buy.limitPrice)>=(price*9900n+9999n)/10000n &&
        BigInt(p.sell.limitPrice)<=price*10100n/10000n)
      if(!pairFor(need))continue
      const to=getAddress(release.referenceOracle),d=domain(chainId,to)
      const sigs=await attest({domain:d,types,snapshot:q,symbol})
      check(sigs.length===2 && sigs.every((s,i)=>verifyTypedData(d,types,q,s)===
        getAddress(i?release.spot.witness:release.spot.reporter)),'Invalid report signatures')
      const data=abi.encodeFunctionData('submitSpot',[q,...sigs])
      await provider.call({to,data})
      const latest=(await orders()).find(p=>p.marketId===stock && p.batchId===batchId)
      const pair=pairFor(latest)
      if(!pair || q.observedAt*1000+25000<=Date.now() ||
        !budget.reserve(stock,batchId,pair.buy.owner,pair.sell.owner))continue
      return [{chainId,stock,to,data,batchId,validUntil:Math.min(pair.expiresAt,q.observedAt*1000+25000)}]
    }
    return []
  }
  // Concurrent polls cannot hand two copies to different senders.
  return async()=>{
    if(inFlight)return []
    inFlight=tick()
    try{return await inFlight}finally{inFlight=null}
  }
}
