import {readSpot} from './ink_spot.mjs'
import catalog from '../app/private-stock-catalog.json' with {type:'json'}
import {loadFeeds} from '../app/ink-feeds.js'
const cache=new Map()
// The public xStocks endpoint returns a quote without an exchange timestamp.
// It is intentionally excluded from risk calculations, trigger checks and settlement.
export async function indicativeQuote(symbol,fetcher=fetch) {
  if(!Object.hasOwn(catalog.markets,symbol))throw Error('Unknown ticker')
  const token=catalog.markets[symbol].tokenSymbol.slice(1)
  const res=await fetcher('https://api.xstocks.fi/api/v2/public/assets/'+encodeURIComponent(token)+'/price-data',
    {redirect:'error',signal:AbortSignal.timeout(5500)})
  const quote=res.ok?(await res.json()).quote:null
  if(!Number.isFinite(quote)||quote<=0)throw Error('xStocks price unavailable')
  return {quote,token,viewOnly:true}
}
export async function publicQuote(symbol){
  if(!Object.hasOwn(catalog.markets,symbol))throw Error('Unknown ticker')
  const old=cache.get(symbol)
  if(old?.until>Date.now())return old.promise
  const live=loadFeeds()
  const promise=Promise.allSettled([live,indicativeQuote(symbol),readSpot(symbol,live)]).then(([onchain,indicative,spot])=>{
    if(spot.status==='rejected' && cache.get(symbol)?.promise===promise){
      cache.get(symbol).until=Date.now()+4000
      console.warn('Spot unavailable',symbol,spot.reason?.message?.slice(0,90))
    }
    const feeds=onchain.value
    return {symbol,block:feeds?.block,rate:feeds?.rate??null,direct:feeds?.stocks[symbol]??null,
      spot:spot.value??null,indicative:indicative.value??null}
  })
  cache.set(symbol,{until:Date.now()+30000,promise})
  return promise
}
