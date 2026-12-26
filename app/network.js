import manifest from './private-markets.json' with {type:'json'}
import {activePrivateMarkets} from './private-market-config.js'
import {readInkReference,readInkObservations} from './ink-reference.js'
import {JsonRpcProvider} from './vendor/ethers-6.17.0.js'
import catalog from './private-stock-catalog.json' with {type:'json'}
import {stockLogos} from './stock-logos.js'
import {stockDecimals,underlyingSymbol} from './stock-metadata.js'

import {rpcUrl as configuredRpc, chainId as targetChainId, chainIdHex, quoteAddress} from './chain-config.js'
export const rpcUrl = configuredRpc
const nativeProvider = new JsonRpcProvider(rpcUrl,undefined,{cacheTimeout:-1})
function nativeRelease(symbol){
  const entry=activePrivateMarkets(manifest,targetChainId,catalog).get(symbol)
  return entry?.referenceType==='ink-hybrid-v1'?entry:null
}
const cashAddress = quoteAddress
const addressPattern = /^0x[0-9a-f]{40}$/i
const hashPattern = /^0x[0-9a-f]{64}$/i
const quantityPattern = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i

if (catalog.chainId !== targetChainId || catalog.quote.toLowerCase() !== cashAddress.toLowerCase())
  throw Error('Invalid stock catalog.')
export const stocks = Object.entries(catalog.markets).map(([symbol,{name,base,tokenSymbol,issuer}]) => {
  if (!addressPattern.test(base)) throw Error('Invalid stock contract for ' + symbol)
  return {symbol,name,tokenSymbol,issuer,address:base,decimals:stockDecimals(symbol),underlyingSymbol:underlyingSymbol(symbol),logo:stockLogos.get(symbol)}
})

const invalidResponse = () => new Error('The network returned an incomplete or invalid response. Please try again.')

// JSON-RPC batch responses can arrive in any order.
export async function readMainnet(calls, {allowMissingRounds = false} = {}) {
  const requests = [['eth_chainId', []], ...calls].map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))
  let replies
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requests),
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    replies = await response.json()
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('The request timed out. Please try again.')
    throw new Error('Could not connect to the network. Please try again.')
  }
  if (!Array.isArray(replies) || replies.length !== requests.length) throw invalidResponse()
  const byId = new Map(replies.map(reply => [reply?.id, reply]))
  const [chainId, ...results] = requests.map(({ id }) => {
    const reply = byId.get(id)
    if (reply?.error) {
      if (allowMissingRounds && id > 0 && (reply.error.code === 3 || /revert|no data/i.test(reply.error.message))) return null
      throw new Error('The network could not complete this lookup. Please try again.')
    }
    if (reply?.jsonrpc !== '2.0' || !Object.hasOwn(reply, 'result')) throw invalidResponse()
    return reply.result
  })
  if (chainId !== chainIdHex) throw new Error('The RPC endpoint is connected to the wrong network.')
  return results
}

function decimalBlock(value) {
  if (typeof value !== 'string' || !quantityPattern.test(value)) throw invalidResponse()
  return BigInt(value).toString()
}

function formatUnits(word, decimals) {
  if (typeof word !== 'string' || !hashPattern.test(word)) throw invalidResponse()
  const digits = BigInt(word).toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, -decimals)
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return fraction ? whole + '.' + fraction : whole
}

export async function readBlock() {
  const [block] = await readMainnet([['eth_blockNumber', []]])
  return decimalBlock(block)
}

export async function getPairConfig(symbol = 'NVDA') {
  const asset = catalog.markets[symbol]
  if (!asset) throw Error('Unknown Ink market.')
  return {chainId:targetChainId, stock:asset.base, cash:cashAddress, deployment:null}
}

export function feedRound(data, precision, blockTime, maxAge) {
  if (!/^0x[0-9a-f]{320}$/i.test(data) || !hashPattern.test(precision)) throw invalidResponse()
  const [round,raw,start,updated,answered] = data.slice(2).match(/.{64}/g).map(word => BigInt('0x' + word))
  const answer = BigInt.asIntN(256, raw), decimals = BigInt(precision)
  if (round === 0n || answered < round || answer <= 0n || decimals > 18n || start === 0n ||
      updated < start || updated > blockTime) throw invalidResponse()
  return {round, wad: answer * 10n ** (18n - decimals), updated:Number(updated), expires:Number(updated) + maxAge}
}

export async function readMarketReference(symbol = 'NVDA') {
  const release=nativeRelease(symbol)
  if(release){
    const ref=await readInkReference({provider:nativeProvider,release,chainId:targetChainId})
    return {block:String(ref.block),price:ref.priceMicros===undefined?undefined:String(Number(ref.priceMicros)/1e6),
      updated:ref.observedAt,expires:ref.expires,status:ref.status,source:ref.source}
  }
  if (!Object.hasOwn(catalog.markets,symbol)) throw Error('Unknown Ink market.')
  return {block:catalog.verifiedBlock,status:'Awaiting Ink deployment'}
}

export async function readStockObservations(symbol) {
  const release=nativeRelease(symbol)
  if(release){
    return readInkObservations({provider:nativeProvider,release,chainId:targetChainId})
  }
  return []
}

export async function readBalances(address) {
  if (typeof address !== 'string' || !addressPattern.test(address)) throw new Error('Enter a 42-character wallet address beginning with 0x.')
  const [blockTag] = await readMainnet([['eth_blockNumber', []]])
  const block = decimalBlock(blockTag)
  const data = '0x70a08231' + address.slice(2).toLowerCase().padStart(64, '0')
  const contracts = [cashAddress, ...stocks.map(stock => stock.address)]
  // Keep RPC batches at the size previously used by the six-stock portfolio.
  const batches = []
  for (let offset=0; offset<contracts.length; offset+=7) {
    batches.push(readMainnet(contracts.slice(offset,offset+7).map(to => ['eth_call', [{to,data},blockTag]])))
  }
  const [cash,...holdings] = (await Promise.all(batches)).flat()
  return {
    block,
    usdc: formatUnits(cash, 6),
    balances: Object.fromEntries(stocks.map(({ symbol,decimals }, index) => [symbol, formatUnits(holdings[index], decimals)])),
  }
}

export async function readReceipt(hash) {
  if (typeof hash !== 'string' || !hashPattern.test(hash)) throw new Error('Enter a transaction hash with 64 hexadecimal digits after 0x.')
  const [receipt] = await readMainnet([['eth_getTransactionReceipt', [hash]]])
  if (receipt === null) return null
  if (typeof receipt?.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
    || !hashPattern.test(receipt.blockHash) || !addressPattern.test(receipt.from)
    || (receipt.to !== null && !addressPattern.test(receipt.to)) || !['0x0', '0x1'].includes(receipt.status)) throw invalidResponse()
  if (receipt.contractAddress != null && !addressPattern.test(receipt.contractAddress)) throw invalidResponse()
  const block = decimalBlock(receipt.blockNumber)
  const gasUsed = decimalBlock(receipt.gasUsed)
  const feeWei = receipt.effectiveGasPrice == null ? null : String(BigInt(gasUsed) * BigInt(decimalBlock(receipt.effectiveGasPrice)))
  const [header] = await readMainnet([['eth_getBlockByHash', [receipt.blockHash, false]]]).catch(() => [null])
  let blockTime = null
  if (header?.hash?.toLowerCase() === receipt.blockHash.toLowerCase() && header.number === receipt.blockNumber && quantityPattern.test(header.timestamp)) {
    const seconds = Number(BigInt(header.timestamp))
    if (Number.isSafeInteger(seconds) && seconds <= 8640000000000) blockTime = seconds
  }
  return {
    hash: receipt.transactionHash, block, blockTime, success: receipt.status === '0x1',
    from: receipt.from, to: receipt.to, contractAddress: receipt.contractAddress, gasUsed, feeWei
  }
}
