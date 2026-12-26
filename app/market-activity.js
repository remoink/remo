import {rpcUrl} from './network.js'
import {matchesMarketActivity, readInkActivity} from './market-activity-core.js'

let publishedRequest
let latestSnapshot

function readPublishedSnapshot() {
  publishedRequest ??= fetch(new URL('./market-activity.json', import.meta.url), {
    cache: 'no-cache', signal: AbortSignal.timeout(4500),
  }).then(response => {
    if (!response.ok) throw Error('Market activity snapshot unavailable.')
    return response.json()
  }).catch(() => null).finally(() => { publishedRequest = undefined })
  return publishedRequest
}

function directoryView(snapshot, stale) {
  const markets = new Map(Object.entries(snapshot.markets).map(([symbol, row]) => [symbol, {
    lastPrice: row.lastPriceMicros === null ? null : BigInt(row.lastPriceMicros),
    lastTrade: row.lastBatch?.timestamp ?? null,
    volume24h: BigInt(row.volume24hMicros),
  }]))
  return {asOf: snapshot.asOf, markets, stale}
}

// The packaged checkpoint lets a static host show the directory immediately.
// Each refresh reads only subsequent settlements and ages out the previous day.
export async function loadMarketActivity({release, onSnapshot}) {
  const [active, published] = await Promise.all([release, readPublishedSnapshot()])
  if (!active.size) return {asOf:null, markets:new Map(), stale:false}
  const manifest = {chainId: 57073, markets: Object.fromEntries(active)}
  const seed = matchesMarketActivity(published, manifest) ? published : null
  const cached = matchesMarketActivity(latestSnapshot, manifest) ? latestSnapshot : null
  if (!cached && seed) onSnapshot?.(directoryView(seed, true))

  const previous = cached && (!seed || cached.blockNumber>=seed.blockNumber) ? cached : seed
  try {
    const next = await readInkActivity({manifest, previous, primary:rpcUrl})
    if (!latestSnapshot || latestSnapshot.blockNumber<=next.blockNumber) latestSnapshot = next
    return directoryView(latestSnapshot, false)
  } catch (error) {
    if (previous) return directoryView(previous, true)
    throw error
  }
}
