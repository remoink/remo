import {chainId as targetChainId, deploymentReady, quoteAddress, chainConfig} from './chain-config.js'
import {getAddress,ZeroAddress} from './vendor/ethers-6.17.0.js'

export const privateStockSymbol = /^[A-Z][A-Z0-9.-]{0,11}$/

// A reviewed production release uses one Hub and one authenticated reference path for the whole catalog.
export function validateSharedInkMarkets(markets,catalog) {
  const symbols=Object.keys(markets), expected=chainConfig.deployment.approvedMarkets??[]
  if (!symbols.length) return
  if (symbols.length!==expected.length || new Set(expected).size!==symbols.length || expected.some(symbol=>!Object.hasOwn(markets,symbol)))
    throw Error('The Ink release must contain the exact set of approved settlement markets.')
  let identity
  for (const symbol of symbols) {
    const row=markets[symbol], token=catalog.markets[symbol]
    if(row?.spot){
      const {reporter,witness}=chainConfig.deployment.contracts
      if(!chainConfig.deployment.spotReady || !reporter || !witness || getAddress(reporter)===getAddress(witness) ||
         [reporter,witness].some(v=>getAddress(v)===ZeroAddress) || getAddress(row.spot.reporter)!==getAddress(reporter) ||
         getAddress(row.spot.witness)!==getAddress(witness) || row.referenceMaxAge!==60)
        throw Error('Unreviewed spot relay configuration.')
    }else if(chainConfig.deployment.spotReady || (!Object.hasOwn(chainConfig.settlementReference.direct,symbol) && !chainConfig.deployment.streamsReady))
      throw Error('No authenticated equity report access for '+symbol+'.')
    if (!privateStockSymbol.test(symbol) || !row || !token || row.referenceType!=='ink-hybrid-v1' ||
        !/^0x[0-9a-f]{64}$/.test(row.runtimeHash) || token.decimals!==18 || row.feedId!==token.feedId || getAddress(row.underlying)!==getAddress(token.underlying))
      throw Error('Invalid shared Ink release for '+symbol+'.')
    const values=[row.market,row.referenceOracle].map(value=>getAddress(value))
    if (values[0]!==getAddress(chainConfig.deployment.contracts.hub) || values[1]!==getAddress(chainConfig.deployment.contracts.receiver) || values.some(value=>value===ZeroAddress) || getAddress(row.marketId)!==getAddress(token.base) ||
        getAddress(row.base)!==getAddress(token.base) || getAddress(row.quote)!==getAddress(catalog.quote) ||
        getAddress(row.operator)===ZeroAddress || getAddress(row.operator)!==getAddress(token.operator))
      throw Error('Shared Ink release differs from the reviewed asset or operator for '+symbol+'.')
    const current=values.join(':')+':'+row.runtimeHash
    identity??=current
    if (identity!==current) throw Error('All Ink stock markets must share one Hub, runtime, and receiver.')
  }
}

// The stock catalog is pinned independently of the list of active deployments.
export function activePrivateMarkets(manifest, chainId, catalog) {
  if (manifest?.chainId !== chainId || !manifest.markets || ![31337,31338,targetChainId].includes(chainId))
    throw Error('Unexpected network in private market configuration.')
  const mainnet = chainId === targetChainId
  if (mainnet && (catalog?.chainId !== chainId || !catalog.markets || getAddress(catalog.quote) !== getAddress(quoteAddress)))
    throw Error('Invalid private stock catalog.')
  if (mainnet && !deploymentReady && Object.keys(manifest.markets).length)
    throw Error('Ink trading is not enabled until its feeds, asset controls and releases are reviewed.')
  if (mainnet) validateSharedInkMarkets(manifest.markets,catalog)
  const active = new Map()
  for (const [symbol,entry] of Object.entries(manifest.markets)) {
    if (!privateStockSymbol.test(symbol) || !entry?.market || (mainnet && !Object.hasOwn(catalog.markets,symbol))) continue
    if (getAddress(entry.market) === ZeroAddress || getAddress(entry.operator) === ZeroAddress ||
        !/^0x[0-9a-f]{64}$/.test(entry.runtimeHash)) throw Error('Invalid private market release for '+symbol+'.')
    if (Object.hasOwn(entry,'marketId') && (getAddress(entry.marketId) === ZeroAddress ||
        getAddress(entry.marketId) !== getAddress(entry.base))) throw Error('Invalid stock market ID for '+symbol+'.')
    if (entry.referenceType==='ink-hybrid-v1' && (!entry.marketId || !entry.referenceOracle ||
        getAddress(entry.referenceOracle)===ZeroAddress))
      throw Error('Incomplete authenticated Ink reference profile for '+symbol+'.')
    if (mainnet && entry.referenceType!=='ink-hybrid-v1') throw Error('Unsupported Ink settlement reference.')
    if (mainnet) {
      const token = catalog.markets[symbol]
      if (getAddress(entry.base) === ZeroAddress || getAddress(entry.base) !== getAddress(token.base) ||
          getAddress(entry.quote) !== getAddress(catalog.quote) || getAddress(entry.operator) !== getAddress(token.operator))
        throw Error('Private release differs from the reviewed stock, USDC or operator for '+symbol+'.')
    }
    active.set(symbol,entry.marketId ? {...entry,marketId:getAddress(entry.marketId)} : entry)
  }
  return active
}
