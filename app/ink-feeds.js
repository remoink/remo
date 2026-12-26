// Read Ink proxies through Multicall3 as a contract consumer, at one pinned block.
import {Interface,getAddress} from './vendor/ethers-6.17.0.js'
import {chainConfig} from './chain-config.js'
import catalog from './private-stock-catalog.json' with {type:'json'}
const policy=chainConfig.settlementReference
const calls=new Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])'])
const abi=new Interface(['function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)',
  'function decimals() view returns(uint8)','function description() view returns(string)',
  'function convertToAssets(uint256) view returns(uint256)','function asset() view returns(address)'])
const multi='0xcA11bde05977b3631167028862bE2a173976CA11'

export function checkPrice(row,now,maxAge){
  const [round,answer,,ts,answered]=row
  if(round<=0n||answered<round||answer<=0n||answer>2n**128n-1n||ts<=0n||ts>now)throw Error('Invalid oracle round')
  return {value:Number(answer)/1e8,updated:Number(ts),expires:Number(ts)+maxAge,stale:Number(ts)+maxAge<=now}
}
export async function readFeeds({fetcher=fetch,now=()=>Date.now()/1000}={}){
  async function rpc(method,params=[]){
    const response=await fetcher(chainConfig.rpcUrl,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:1,jsonrpc:'2.0',method,params}),signal:AbortSignal.timeout(6500),redirect:'error'})
    const data=await response.json()
    if(!response.ok||data.error||!data.result)throw Error('Ink RPC failed: '+method)
    return data.result
  }
  const [network,head]=await Promise.all([rpc('eth_chainId'),rpc('eth_getBlockByNumber',['latest',false])])
  if(Number(network)!==57073||!Number.isSafeInteger(Number(head.number))||!Number.isSafeInteger(Number(head.timestamp))||
    Math.abs(now()-Number(head.timestamp))>90)throw Error('Unexpected Ink network or stale block')
  const jobs=[]
  let results
  function call(address,method,...args){
    const index=jobs.push([address,true,abi.encodeFunctionData(method,args)])-1
    return ()=>{
      const [ok,data]=results[index]
      if(!ok)throw Error('Unavailable '+method+' on Ink')
      return abi.decodeFunctionResult(method,data)
    }
  }
  const uptime=call(policy.sequencer,'latestRoundData')
  function reader(proxy,expected,ttl){
    const round=call(proxy,'latestRoundData'),dec=call(proxy,'decimals'),name=call(proxy,'description')
    return ()=>{
      if(dec()[0]!==8n||name()[0]!==expected)throw Error('Unexpected Ink price feed')
      return checkPrice(round(),Math.max(Math.floor(now()),Number(head.timestamp)),ttl)
    }
  }
  const cash=reader(policy.usdcUsd,'USDC / USD',policy.usdcMaxAgeSeconds)
  const equities=Object.entries(catalog.markets).map(([symbol,token])=>{
    const address=policy.direct[symbol]
    const price=address ? reader(address,token.tokenSymbol+'-USD (Calculated)',policy.maxReferenceAgeSeconds) : null
    const underlying=call(token.base,'asset'),rate=call(token.base,'convertToAssets',10n**18n)
    return [symbol,()=>{
      const ratio=rate()[0]
      if(underlying()[0]!==getAddress(token.underlying)||ratio<=0n||ratio>10n**30n)throw Error('Invalid wrapper')
      const wrapper={ratio:String(ratio),rateChanged:ratio!==BigInt(token.assetsPerShare)}
      let direct=null
      if(price)try{direct={...price(),...wrapper,proxy:address}}catch{}
      return {wrapper,direct}
    }]
  })
  const data=await rpc('eth_call',[{to:multi,data:calls.encodeFunctionData('aggregate3',[jobs])},head.number])
  ;[results]=calls.decodeFunctionResult('aggregate3',data)
  const [,status,since]=uptime()
  if(status!==0n||since<=0n||Number(since)+policy.sequencerGraceSeconds>=Number(head.timestamp))throw Error('Ink sequencer not ready')
  const quote=cash()
  const rate=quote.stale?null:{...quote,source:'Chainlink · Ink',proxy:policy.usdcUsd}
  const stocks={},wrappers={}
  for(const [symbol,read] of equities){
    try {
      const {direct,wrapper}=read()
      wrappers[symbol]=wrapper
      if(direct)stocks[symbol]=direct
    } catch {wrappers[symbol]=null}
  }
  return {block:Number(head.number),timestamp:Number(head.timestamp),rate,stocks,wrappers}
}
let cache,request
export async function loadFeeds(){
  if(cache && Date.now()-cache.time<30000)return cache.data
  request??=readFeeds().then(data=>{cache={time:Date.now(),data};return data}).finally(()=>{request=null})
  return request
}
