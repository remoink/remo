// Server-side only. The browser's indicativeQuote and stored stock close are never inputs.
import {setTimeout as delay} from 'node:timers/promises'
import {readFeeds} from '../app/ink-feeds.js'
import {readSpot,rpc} from './ink_spot.mjs'
import assets from './ink_quote_assets.json' with {type:'json'}
import catalog from '../app/private-stock-catalog.json' with {type:'json'}

const check=(ok,why)=>{if(!ok)throw Error(why)}
const seconds=()=>Math.floor(Date.now()/1000)
const pools={
  STRC:'DppCVaAGq5VA9gGK32u21JNqBf5d7jqH7RGDEvj39gQY',
  META:'59qH56HhMXrXiCMWH46NZ5M3SWhyzVzZnvMP2R27aR7Z',
  MSFT:'J1D1y41YHyJ3sTkd3CPXxcQcH3sB9JbexDQifN4djLyT'
}
const usdc='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const address=s=>Buffer.from([...s].reduce((n,c)=>n*58n+BigInt(alphabet.indexOf(c)),0n).toString(16).padStart(64,'0'),'hex')
const u128=(b,i)=>b.readBigUInt64LE(i)+(b.readBigUInt64LE(i+8)<<64n)
const near=(a,b,bps)=>a>0n&&b>0n&&(a>b?a-b:b-a)*10000n<=b*BigInt(bps)

// Pinned, distinct corroboration pools. Only the xStock (8) / USDC (6) mint order is accepted.
// Raydium PoolState and Orca Whirlpool use sqrt(token1/token0) in Q64.64.
export function poolMark(symbol,account,spot){
  const ray=symbol==='STRC'
  check(pools[symbol] && spot.pools.length && !spot.pools.includes(pools[symbol]),'Overlapping liquidity')
  check(account?.owner===(ray?'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK':'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc') &&
    !account.executable && account.data[1]==='base64','Wrong pool program')
  const b=Buffer.from(account.data[0],'base64'),i=ray?73:101,j=ray?105:181
  check(b.length===(ray?1544:653) && b.subarray(0,8).toString('hex')===(ray?'f7ede3f5d7c3de46':'3f95d10ce1806309') &&
    b.subarray(i,i+32).equals(address(assets[symbol].mint)) && b.subarray(j,j+32).equals(address(usdc)) &&
    (!ray || (b[389]&16)===0),'Unreviewed pool')
  const sqrt=u128(b,ray?253:65), liquidity=u128(b,ray?237:49)
  // Virtual USDC depth near the current tick. This is a sanity check, not executable volume.
  check((sqrt*liquidity>>64n)>=10000n*1000000n,'Thin corroborating pool')
  return sqrt*sqrt*100000000n*BigInt(spot.inkRatio)/((1n<<128n)*BigInt(spot.solRatio))
}

async function poolQuote(symbol,spot){
  const sample=async()=>{
    const {context,value}=await rpc('getAccountInfo',[pools[symbol],{encoding:'base64',commitment:'confirmed',minContextSlot:spot.slot}])
    return {slot:context.slot,price:poolMark(symbol,value,spot)}
  }
  const a=await sample()
  await delay(1100)
  const b=await sample()
  check(b.slot>a.slot && b.slot-a.slot<=35 && near(a.price,b.price,25),'Unstable pool observation')
  return {price:(a.price+b.price)/2n,asOf:await rpc('getBlockTime',[a.slot]),source:symbol==='STRC'?3:2}
}

async function kraken(path){
  const res=await fetch('https://api.kraken.com/0/public/'+path,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5200)})
  const asOf=Date.parse(res.headers.get('date'))/1000
  check(res.ok && Math.abs(seconds()-asOf)<=15 && Number(res.headers.get('age')??0)<=15,'Kraken snapshot unavailable or stale')
  const data=await res.json()
  check(!data.error?.length && data.result,'Kraken error')
  return {asOf,data:data.result}
}

export function bookMark(book,ratio,usd){
  const price=side=>{
    // Walk the live book to the $100 level. An order can rest for hours on a freshly queried book.
    let notional=0,previous=0
    for(const level of book[side]){
      const [p,v]=level.map(Number)
      check(p>0 && v>0 && Number.isFinite(v) && Number.isSafeInteger(Math.round(p*1e8)) &&
        (!previous || (side==='bids'?p<=previous:p>=previous)),'Invalid book')
      previous=p
      notional+=p*v
      if(notional>=100)return BigInt(Math.round(p*1e8))*BigInt(ratio)*1000000n/(BigInt(Math.round(usd*1e8))*10n**18n)
    }
    throw Error('Thin book')
  }
  const bid=price('bids'),ask=price('asks')
  check(ask>=bid && near(ask,bid,75),'Wide or crossed book')
  return (bid+ask)/2n
}
async function krakenQuote(symbol,spot,rate){
  const id=assets[symbol].symbol+'USD'
  const [pairs,book]=await Promise.all([kraken('AssetPairs?aclass_base=tokenized_asset'),
    kraken('Depth?pair='+id+'&asset_class=tokenized_asset&count=5')])
  check(pairs.data[id]?.status==='online' && pairs.data[id].wsname===assets[symbol].symbol+'/USD','Inactive xStock book')
  return {source:1,asOf:Math.min(pairs.asOf,book.asOf),price:bookMark(book.data[id],spot.inkRatio,rate.value)}
}

export function agree(symbol,live,spot,cross,now=seconds()){
  const ratio=live.wrappers[symbol]?.ratio,rate=live.rate
  check(rate && rate.value>=0.99 && rate.value<=1.01 && rate.updated<=now && rate.expires>now &&
    Math.abs(now-live.timestamp)<=45,'Ink rate unavailable')
  check(spot.symbol===symbol && spot.inkRatio===ratio && ratio===catalog.markets[symbol].assetsPerShare &&
    spot.currency==='USDC' && spot.source==='Jupiter' && spot.block===live.block,'Unexpected share conversion')
  const observedAt=Math.min(spot.updated,cross.asOf)
  check(Number.isSafeInteger(observedAt) && now-observedAt<=25 && Math.max(spot.updated,cross.asOf)<=now &&
    Math.abs(spot.updated-cross.asOf)<=15,'Stale or asynchronous venues')
  const primary=BigInt(Math.round(spot.price*1e6))
  check(near(primary,cross.price,50),'Venues disagree')
  return {primary,secondary:cross.price,observedAt,cashAt:rate.updated,ratio:BigInt(ratio),source:cross.source}
}

export async function consensus(symbol){
  check(Object.hasOwn(assets,symbol),'Unknown stock')
  const live=readFeeds()
  const [spot,feeds]=await Promise.all([readSpot(symbol,live),live])
  check(feeds.rate,'No USDC feed')
  const cross=pools[symbol]?await poolQuote(symbol,spot):await krakenQuote(symbol,spot,feeds.rate)
  const skew=Math.max(spot.updated,cross.asOf)*1000-Date.now()
  if(skew>0 && skew<=2000)await delay(skew+10)
  return agree(symbol,feeds,spot,cross)
}
