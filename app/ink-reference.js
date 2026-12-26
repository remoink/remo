// Shared direct-USDC reference reader for the desk, Radar and operator data service.
import {Contract, Interface, id, getAddress, keccak256} from './vendor/ethers-6.17.0.js'

const hubAbi = [
  'function referenceOracle() view returns(address)',
  'function referenceOracleCodehash() view returns(bytes32)',
  'function referenceMaxAge() view returns(uint32)',
  'function referencePrice(address) view returns(uint256)',
  'function base(address) view returns(address)',
  'function quote(address) view returns(address)'
]
import {chainConfig} from './chain-config.js'
import catalog from './private-stock-catalog.json' with {type:'json'}
const receiverAbi = [
  'function reporter() view returns(address)','function witness() view returns(address)',
  'function usdcUsd() view returns(address)',
  'function sequencer() view returns(address)',
  'function directFeed(address) view returns(address)',
  'function quoteToken() view returns(address)',
  'function supportedStock(address) view returns(bool)',
  'function observation(address) view returns(uint64 priceMicros,uint64 sourceTimestamp,uint64 sequence,uint32 expiresAt,uint64 lastUpdateTimestamp,uint128 assetsPerShare)'
]
const same = (a,b) => getAddress(a) === getAddress(b)

export async function readInkReference({provider, release, chainId=57073, now=Date.now()/1000}) {
  if (release.referenceType !== 'ink-hybrid-v1' || !release.marketId || !same(release.marketId, release.base))
    throw Error('Invalid Ink reference profile.')
  const network = await provider.getNetwork()
  if (Number(network.chainId) !== chainId) throw Error('Reference RPC belongs to another chain.')
  const head = await provider.getBlock('latest')
  if (!head || Math.abs(now-head.timestamp)>90) throw Error('Current Ink block unavailable.')
  const effectiveNow=Math.max(now,head.timestamp)
  const at = {blockTag:head.number}
  if (keccak256(await provider.getCode(release.market,head.number)) !== release.runtimeHash)
    throw Error('Settlement code does not match its release.')
  const hub = new Contract(release.market,hubAbi,provider)
  const [oracle,oracleHash,age,base,quote] = await Promise.all([
    hub.referenceOracle(at),hub.referenceOracleCodehash(at),hub.referenceMaxAge(at),
    hub.base(release.marketId,at),hub.quote(release.marketId,at)
  ])
  const maxAge = Number(age)
  if (!(maxAge>0 && maxAge<=3600) || keccak256(await provider.getCode(oracle,head.number)) !== oracleHash ||
      !same(base,release.base) || !same(quote,release.quote))
    throw Error('Ink market or reference configuration changed.')
  if (release.referenceOracle && !same(release.referenceOracle,oracle)) throw Error('Unexpected reference receiver.')
  const receiver = new Contract(oracle,receiverAbi,provider)
  const [cashToken,supported,cash,sequencer,direct,first,second] = await Promise.all([
    receiver.quoteToken(at),receiver.supportedStock(release.marketId,at),receiver.usdcUsd(at),
    receiver.sequencer(at),receiver.directFeed(release.marketId,at),
    release.spot && receiver.reporter(at),release.spot && receiver.witness(at)
  ])
  if (!same(cashToken,release.quote) || !supported)
    throw Error('Unregistered Ink xStock or quote token.')
  const reference=chainConfig.settlementReference
  const symbol=Object.keys(reference.direct).find(s=>same(catalog.markets[s].base,release.marketId))
  if(!same(cash,reference.usdcUsd)||!same(sequencer,reference.sequencer)||
      !same(direct,reference.direct[symbol]??'0x0000000000000000000000000000000000000000'))
    throw Error('Unreviewed Ink oracle binding.')
  if(release.spot){
    if(!same(first,release.spot.reporter)||!same(second,release.spot.witness)||same(first,second)||maxAge!==60)
      throw Error('Unreviewed spot reporters.')
  }
  let row
  try { row=await receiver.observation(release.marketId,at) }
  catch(error) {
    if(!symbol || release.spot)throw error
    return {block:head.number,direct:true,status:'Chainlink feed unavailable or stale. Settlement paused.'}
  }
  const [raw,observed,sequence,deadline,,ratio] = row
  const result = {direct:Boolean(symbol)&&!release.spot,block:head.number,lastPriceMicros:raw>0n?raw:null,observedAt:Number(observed),
    assetsPerShare:Number(ratio)/1e18,sequence:String(sequence),quoteCurrency:'USDC',source:'Ink xStock',rate:null}
  if (ratio<=0n || raw<=0n || observed===0n || sequence===0n) return {...result,status:release.spot?'Waiting for an authenticated spot observation':'Waiting for the first authenticated Chainlink observation'}
  if (observed>BigInt(head.timestamp) || Number(observed)>effectiveNow) throw Error('Reference observation is in the future.')
  const expires = Math.min(Number(deadline),Number(observed)+maxAge,head.timestamp+60)
  if (expires<=effectiveNow) return {...result,expires,status:'Ink xStock reference expired; settlement paused'}
  let checked
  try { checked = await hub.referencePrice(release.marketId,at) }
  catch { return {...result,expires,status:'Settlement contract rejected the asset or reference state'} }
  if (checked!==raw) throw Error('Settlement reference does not match its authenticated observation.')
  return {...result,receiver:oracle,priceMicros:raw,expires,status:''}
}

export async function readInkObservations({provider,release,chainId=57073}) {
    const ref=await readInkReference({provider,release,chainId})
    const latest=ref.lastPriceMicros?[{updated:ref.observedAt,price:String(Number(ref.lastPriceMicros)/1e6)}]:[]
    if(!ref.receiver)return latest
    const event=new Interface(['event ReferenceReceived(address indexed stock,uint64 priceMicros,uint64 sourceTimestamp,uint64 sequence,uint32 expiresAt)'])
    try {
      const logs=await provider.getLogs({address:ref.receiver,fromBlock:Math.max(0,ref.block-2000),toBlock:ref.block,
        topics:[id('ReferenceReceived(address,uint64,uint64,uint64,uint32)'),release.marketId.toLowerCase().replace('0x','0x'+'0'.repeat(24))]})
      const points=[]
      for(const log of logs){
        const row=event.parseLog(log).args
        if(row.priceMicros<=0n || row.sourceTimestamp===0n || Number(row.sourceTimestamp)>ref.observedAt)continue
        const point={updated:Number(row.sourceTimestamp),price:String(Number(row.priceMicros)/1e6)}
        if(points.at(-1)?.updated===point.updated)points.pop()
        points.push(point)
      }
      return points.length?points.slice(-10):latest
    } catch {return latest}
}
