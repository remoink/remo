// Display only. This object must never set the order desk's settlement reference.
export async function indicativeSpot(symbol, signal, fetcher=fetch) {
  const timeout=AbortSignal.timeout(20500)
  const res=await fetcher('/api/ink/quote?symbol='+encodeURIComponent(symbol),{
    signal:signal?AbortSignal.any([signal,timeout]):timeout,cache:'no-store'})
  if(!res.ok)throw Error('No token quote')
  const data=await res.json(), q=data?.spot, now=Date.now()/1000
  if(data?.symbol!==symbol)throw Error('Wrong quote asset')
  if(!q || q.symbol!==symbol || q.currency!=='USDC' || q.viewOnly!==true ||
     ![q.updated,q.expires,q.bid,q.ask,q.price].every(Number.isFinite) ||
     !(q.bid>0 && q.bid<=q.price && q.price<=q.ask && q.ask<=1.01*q.bid &&
       q.updated<=now+3 && q.expires>now && q.expires<=q.updated+60))
    return {...data,spot:null}
  return data
}
