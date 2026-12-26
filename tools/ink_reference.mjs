// No signer here. This process may only prepare and simulate a price update.
import {createHash,createHmac} from 'node:crypto'
import {getAddress,Interface,keccak256} from '../app/vendor/ethers-6.17.0.js'
import {readInkReference} from '../app/ink-reference.js'
import {createSpotRelay} from './ink_spot_relay.mjs'
import {createOrderDemand} from './ink_reference_demand.mjs'
import artifacts from '../app/ink-contracts.json' with {type:'json'}
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import {activePrivateMarkets} from '../app/private-market-config.js'
import manifest from '../app/private-markets.json' with {type:'json'}

// See https://docs.chain.link/data-streams/reference/data-streams-api/authentication
export async function latestReport(feedId,fetcher=fetch,env=process.env) {
  const key=env.REMO_INK_STREAMS_KEY, secret=env.REMO_INK_STREAMS_SECRET
  if(!key || !secret || !/^0x000a[0-9a-f]{60}$/i.test(feedId)) throw Error('Missing Ink Data Streams subscription or invalid feed')
  const path='/api/v1/reports/latest?feedID='+feedId
  const stamp=String(Date.now())
  const bodyHash=createHash('sha256').update('').digest('hex')
  const signature=createHmac('sha256',secret).update(['GET',path,bodyHash,key,stamp].join(' ')).digest('hex')
  const response=await fetcher('https://api.dataengine.chain.link'+path,{redirect:'error',signal:AbortSignal.timeout(5000),
    headers:{Authorization:key,'X-Authorization-Timestamp':stamp,'X-Authorization-Signature-SHA256':signature}})
  if(!response.ok)throw Error('Report service unavailable: '+response.status)
  const {report}=await response.json()
  if(report?.feedID?.toLowerCase()!==feedId.toLowerCase() || !/^0x([a-f0-9]{2}){1,8192}$/i.test(report?.fullReport))
    throw Error('Unexpected Data Streams response')
  return report.fullReport
}

const oracle=new Interface(artifacts.receiver)
export async function prepareUpdate(provider,release,reportLoader=latestReport,chainId=57073){
  if(release.spot)throw Error("Spot updates require matching orders and two reporters")
  const ref=await readInkReference({provider,release,chainId})
  if(ref.direct || ref.priceMicros!==undefined)return null
  const stock=getAddress(release.marketId), to=getAddress(release.referenceOracle)
  const [token,underlying,feedId,decimals]=oracle.decodeFunctionResult('feeds',
    await provider.call({to,data:oracle.encodeFunctionData('feeds',[stock])}))
  if(token!==stock || underlying!==getAddress(release.underlying) || feedId!==release.feedId || decimals!==18n)
    throw Error('Ink feed binding changed')
  const report=await reportLoader(feedId)
  const data=oracle.encodeFunctionData('submitReport',[stock,report])
  await provider.call({to,data})
  return {chainId,to,data,stock,reportHash:keccak256(report)}
}

export function makeDemandCheck({provider,directory,stateFile,budget,attest}){
  const chainId=57073
  const active=activePrivateMarkets(manifest,chainId,catalog)
  const markets=[...active.values()]
  if(!markets.length)return async()=>[]
  if(markets.some(m=>m.spot)){
    if(!budget || !attest)throw Error('Spot budget and reporters required')
    return createSpotRelay({provider,directory,chainId,markets:Object.fromEntries(active),budget,attest})
  }
  const common={chainId,markets,provider,artifacts}
  const orders=createOrderDemand({...common,directory,matched:true})
  return async()=>{
    const needs=new Set((await orders()).map(d=>getAddress(d.marketId)))
    const pending=[]
    for(const release of markets){
      if(!needs.has(getAddress(release.marketId)))continue
      const task=await prepareUpdate(provider,release)
      if(task) pending.push(task)
    }
    return pending
  }
}
