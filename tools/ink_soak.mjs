// Observe a running local preview for one day. No user orders or transactions.
import {setTimeout as delay} from 'node:timers/promises'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import config from '../app/chain-config.json' with {type:'json'}
const {localWebPort}=config
const symbols=Object.keys(catalog.markets)
const origin='http://127.0.0.1:'+localWebPort
const step=15*60*1000,start=Date.now(),end=start+86400000
const get=async path=>{
  const r=await fetch(origin+path,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(18000)})
  if(!r.ok)throw Error('HTTP '+r.status)
  return r.json()
}
let before
for(let slot=0;slot<=96;slot++){
  await delay(Math.max(0,start+slot*step-Date.now()))
  if(Date.now()>end+step)break
  slot=Math.floor((Date.now()-start)/step)
  const symbol=symbols[slot%symbols.length]
  const row={slot,time:new Date().toISOString(),symbol}
  try{
    const cfg=await get('/app/chain-config.json')
    if(cfg.chainId!==57073 || cfg.deployment.ready || cfg.status!=='predeployment')throw Error('Preview inactive')
    const state=await get('/api/ink/demo?symbol='+symbol)
    if(state.chainId!==31337 || state.markets!==14 || state.symbol!==symbol)throw Error('Unexpected demo')
    row.updates=state.updates
    row.fills=state.fills
    row.busy=state.busy
    row.unchanged=before?before.updates===state.updates && before.fills===state.fills:null
    before=state
    const q=await get('/api/ink/quote?symbol='+symbol)
    const now=Date.now()/1000
    row.spot=q.symbol===symbol && q.spot?.expires>now && q.spot?.price>0?q.spot.price:null
    row.rate=q.rate?.expires>now && Math.abs(q.rate.value-1)<=0.01?q.rate.value:null
    row.healthy=Boolean(row.rate && row.spot)
  }catch(e){row.error=e.message.slice(0,90);row.healthy=false}
  console.log(JSON.stringify(row))
}
