// Public, read-only venue quotes. No wallet, route execution or transaction construction.
import {setTimeout as wait} from 'node:timers/promises'
import assets from './ink_quote_assets.json' with {type:'json'}
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import {loadFeeds} from '../app/ink-feeds.js'

const cash='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const sol='https://api.mainnet-beta.solana.com'
const solToken='TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const lot=100000000n // $100 USDC notional, 6 decimals
const scale=10n**18n
const assert=(ok,reason)=>{if(!ok)throw Error(reason)}
const now=()=>Math.floor(Date.now()/1000)
async function json(url,opts={}){
  const r=await fetch(url,{...opts,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5200)})
  assert(r.ok,'Venue HTTP '+r.status)
  return r.json()
}
async function readRpc(method,params){
  const v=await json(sol,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:1,jsonrpc:'2.0',method,params})})
  assert(v.result!=null,'Missing Solana observation: '+method)
  return v.result
}

export async function rpc(method,params){
  try {return await readRpc(method,params)}
  catch (error) {
    if(/^Venue HTTP 4/.test(error.message))throw error
    await wait(650)
    return readRpc(method,params)
  }
}

// Keyless access is shared by all local pages. Fail fast rather than accumulate stale requests.
let next=0
async function swapQuote(inputMint,outputMint,amount){
  const delay=Math.max(0,next-Date.now())
  assert(delay<6500,'Quote capacity busy')
  next=Date.now()+delay+2100
  if(delay)await wait(delay)
  const params=new URLSearchParams({inputMint,outputMint,amount:String(amount),swapMode:'ExactIn',slippageBps:'50'})
  const q=await json('https://api.jup.ag/swap/v1/quote?'+params)
  assert(q.inputMint===inputMint && q.outputMint===outputMint && q.inAmount===String(amount) &&
    q.swapMode==='ExactIn' && /^[1-9][0-9]{0,18}$/.test(q.outAmount) && q.routePlan?.length>0 &&
    Number.isSafeInteger(q.contextSlot) && q.contextSlot>0,'Unexpected swap route')
  const pools=q.routePlan.map(h=>h.swapInfo?.ammKey)
  assert(pools.every(id=>/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)),'Missing pool identity')
  return {out:BigInt(q.outAmount),slot:q.contextSlot,pools}
}

export function scaledAmount(account,ts){
  const info=account?.data?.parsed?.info
  assert(account?.owner===solToken && info?.decimals===8 && info.isInitialized,'Invalid xStock mint')
  const state=info.extensions.find(e=>e.extension==='scaledUiAmountConfig')?.state
  const activate=Number(state?.newMultiplierEffectiveTimestamp)
  assert(Number.isSafeInteger(activate),'Missing effective multiplier')
  const value=String(ts>=activate?state.newMultiplier:state.multiplier)
  assert(/^\d{1,6}(?:\.\d{1,18})?$/.test(value),'Bad scale')
  const [whole,fraction='']=value.split('.')
  const units=BigInt(whole)*scale+BigInt(fraction.padEnd(18,'0'))
  assert(units>0n,'Zero multiplier')
  return units
}

export function normalizeSpot({inkRatio,solRatio,raw,proceeds,asOf,clock}){
  assert(Number.isSafeInteger(asOf)&&asOf<=clock+3&&clock-asOf<60,'Expired spot quote')
  assert(raw>0n&&proceeds>0n&&inkRatio>0n&&solRatio>0n,'Missing amount')
  const diff=inkRatio>solRatio?inkRatio-solRatio:solRatio-inkRatio
  assert(diff*10000n<=solRatio*5n,'Corporate action or cross-chain scale mismatch')
  // One Ink share represents inkRatio underlying units. One raw Solana token represents solRatio.
  const shares=raw*solRatio, factor=10n**8n*inkRatio
  const bid=proceeds*factor/shares,ask=(lot*factor+shares-1n)/shares
  assert(bid>0n&&ask>=bid&&ask<=10n**14n&&(ask-bid)*10000n<=bid*100n,'Unreliable two-sided quote')
  return {bid:Number(bid)/1e6,ask:Number(ask)/1e6,price:Number((bid+ask)/2n)/1e6,
    updated:asOf,expires:asOf+60,viewOnly:true,source:'Jupiter',venue:'Solana',currency:'USDC'}
}

export async function readSpot(symbol,feeds=loadFeeds()){
  const a=Object.hasOwn(assets,symbol)&&assets[symbol]
  assert(a&&a.ink===catalog.markets[symbol].base&&'w'+a.symbol===catalog.markets[symbol].tokenSymbol,'Unknown route')
  const [[buy,sell],snapshot]=await Promise.all([
    swapQuote(cash,a.mint,lot).then(async q=>[q,await swapQuote(a.mint,cash,q.out)]),feeds
  ])
  const first=Math.min(sell.slot,buy.slot),last=Math.max(sell.slot,buy.slot)
  const [mint,asOf]=await Promise.all([
    rpc('getAccountInfo',[a.mint,{encoding:'jsonParsed',commitment:'confirmed'}]),rpc('getBlockTime',[first])
  ])
  const head=mint.context.slot,clock=now()
  assert(Number.isSafeInteger(head)&&last-first<=50&&last-head<=15&&head-first<=120,'Bad quote slots')
  assert(Math.abs(snapshot.timestamp-clock)<=75,'Old Ink block')
  const solRatio=scaledAmount(mint.value,asOf)
  assert(solRatio===scaledAmount(mint.value,clock),'Multiplier changed during snapshot')
  const inkRatio=BigInt(snapshot.wrappers[symbol].ratio)
  return {...normalizeSpot({inkRatio,solRatio,raw:buy.out,proceeds:sell.out,asOf,clock}),
    pools:[...new Set([...buy.pools,...sell.pools])],symbol,block:snapshot.block,slot:first,inkRatio:String(inkRatio),solRatio:String(solRatio)}
}
