import {indicativeSpot} from './ink-indicative.js'
import {stocks} from './network.js'
import {mountStockPicker} from './stock-picker.js'
import {loadUnderlyingQuotes, loadSavedUnderlyingQuotes, readUnderlyingQuotes} from './underlying-quotes.js'

const usd = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'})
const usdc = new Intl.NumberFormat('en-US', {minimumFractionDigits:2, maximumFractionDigits:6})
const percent = new Intl.NumberFormat('en-US', {style:'percent', signDisplay:'exceptZero', minimumFractionDigits:2, maximumFractionDigits:2})
const date = timeZone => new Intl.DateTimeFormat('en-US', {
  year:'numeric', month:'short', day:'numeric', hour:'numeric', minute:'2-digit', timeZone, timeZoneName:'short'
})
const eastern = date('America/New_York')
const utc = date('UTC')
const symbols = stocks.map(stock => stock.symbol)
const refreshInterval = 45000

function timestamp(label, seconds, format = utc) {
  const value = new Date(seconds * 1000)
  const time = document.createElement('time')
  time.dateTime = value.toISOString()
  time.textContent = format.format(value)
  const line = document.createElement('span')
  line.append(label, time)
  return line
}

export function mountSpreadRadar(root, {select, release}) {
  const refreshButton = root.querySelector('#radar-refresh')
  const announcer = root.querySelector('#radar-progress')
  const note = root.querySelector('#radar-rate')
  const sources = new Map([...root.querySelectorAll('[data-source]')].map(el => [el.dataset.source, {
    price:el.querySelector('[data-price]'), status:el.querySelector('[data-status]'), time:el.querySelector('[data-time]')
  }]))
  const comparisons = new Map([...root.querySelectorAll('[data-spread]')].map(el => [el.dataset.spread, el]))
  let symbol, picker, revision = 0, repeating, expiry, busy = false
  let underlying = readUnderlyingQuotes()
  let activity, activityRequest, settlement

  function showSource(key, {price, status, dates = [], warning = false}) {
    const fields = sources.get(key)
    fields.price.textContent = price ?? '—'
    fields.status.textContent = status
    fields.status.toggleAttribute('data-warning', warning)
    fields.time.replaceChildren(...dates)
  }

  function render() {
    clearTimeout(expiry)
    if (!picker || document.hidden) return
    const now = Date.now()/1000
    const quote = underlying.quotes[symbol]
    const fill = activity?.markets.get(symbol)
    const fillPrice = fill?.lastPrice > 0n ? Number(fill.lastPrice) / 1e6 : null
    root.querySelector('[data-source="settlement"] dt').textContent=settlement?.preview?'Token quote':'Settlement reference'
    const referencePrice = settlement?.priceMicros && settlement.expires > now ? Number(settlement.priceMicros) / 1e6 : null
    const rate = settlement?.rate?.expires > now ? settlement.rate : null

    showSource('underlying', quote ? {
      price:usd.format(quote.price),
      status:(quote.cached ? 'Saved quote' : 'Regular session') + ' · ' + quote.source,
      dates:[timestamp('', quote.asOf, eastern)]
    } : {status:busy ? 'Checking stock quotes…' : 'Underlying quote unavailable', warning:!busy})

    const fillStatus = fillPrice !== null
      ? activity.stale ? 'Saved settlement data' : now - fill.lastTrade > 86400 ? 'Historical fill' : 'Settled on Ink'
      : fill ? activity.stale ? 'No fills in the saved snapshot' : 'No fills recorded'
      : activity ? 'No REMO market' : busy ? 'Checking settlements…' : 'Trade activity unavailable'
    showSource('fill', {
      price:fillPrice === null ? null : usdc.format(fillPrice) + ' USDC',
      status:fillStatus,
      dates:fill?.lastTrade ? [timestamp('', fill.lastTrade)] : activity?.asOf ? [timestamp('Checked through ', activity.asOf)] : [],
      warning:(!busy && !activity) || Boolean(activity?.stale)
    })

    showSource('settlement', {
      price:settlement?.spot ? (settlement.expires>now ? usdc.format(settlement.spot.price)+' USDC' : null) :
        settlement?.previewPrice ? usd.format(settlement.previewPrice) :
        referencePrice === null ? null : usdc.format(referencePrice) + ' USDC',
      status:settlement?.spot ? (settlement.expires>now?'Jupiter · Solana · indicative midpoint':'Spot quote expired') :
        settlement?.preview ? settlement.status + (settlement.stockUpdated ?
        (settlement.expires<=now?' · last published':' · view only'):'') :
        referencePrice !== null ? 'Verified at block ' + settlement.block.toLocaleString('en-US')
        : settlement?.status ?? (settlement?.expires ? 'Reference needs a fresh check' : busy ? 'Checking the contract…' : 'Reference unavailable'),
      dates:(settlement?.spot ? [['Quote observed ',settlement.stockUpdated]] : settlement?.source==='Ink xStock' ? [['Ink observation ',settlement.observedAt]] : [['Stock feed ', settlement?.stockUpdated], ['USDC feed ', settlement?.cashUpdated]])
        .filter(([, seconds]) => seconds).map(([label, seconds]) => timestamp(label, seconds)),
      warning:referencePrice === null && Boolean(settlement) && !(settlement?.spot && settlement.expires>now)
    })

    if (rate) {
      note.replaceChildren('USDC conversion'+(rate.source?' · '+rate.source:'')+' · ', '1 USDC = ' + usdc.format(rate.value) + ' USD · ',
        timestamp('', rate.updated).firstElementChild)
    } else {
      note.textContent = busy && !settlement ? 'Checking USDC/USD conversion…' : 'Spreads require a current USDC/USD conversion.'
    }

    const spreads = [fillPrice, referencePrice].map(value => {
      if (!rate || referencePrice === null || !(quote?.asOf >= now - 900 && quote.asOf <= now + 30)) return null
      const ratio = settlement.assetsPerShare
      if (![value, rate.value, quote.price, ratio].every(v => Number.isFinite(v) && v > 0)) return null
      const spread = value * rate.value / (quote.price * ratio) - 1
      return Math.abs(spread) < .00005 ? 0 : spread
    })
    const limit = Math.max(.01, ...spreads.map(value => Math.abs(value ?? 0)))
    for (const [index, comparison] of [...comparisons.values()].entries()) {
      const value = spreads[index]
      comparison.querySelector('strong').textContent = value === null ? '—' : percent.format(value)
      comparison.querySelector('.radar-track').style.setProperty('--spread-width', (50 * Math.abs(value ?? 0) / limit) + '%')
      comparison.dataset.direction = value > 0 ? 'up' : value < 0 ? 'down' : 'flat'
    }
    const deadline = Math.min(settlement?.preview && settlement.expires>now?settlement.expires:Infinity,quote?.asOf + 900 > now ? quote.asOf + 900 : Infinity, referencePrice !== null ? settlement.expires : Infinity, rate?.expires ?? Infinity)
    if (Number.isFinite(deadline)) expiry = setTimeout(render, Math.max(1, Math.ceil((deadline - now) * 1000)))
  }

  function readActivity(manifest) {
    if (!activityRequest) {
      activityRequest = import('./market-activity.js').then(({loadMarketActivity}) =>
        loadMarketActivity({release:manifest, onSnapshot(saved) {
          activity = saved
          render()
        }})).then(value => { activity = value }, () => {
        if (activity) activity = {...activity, stale:true}
      }).finally(() => {
        activityRequest = undefined
        render()
      })
    }
    return activityRequest
  }

  async function refresh() {
    if (!picker || document.hidden || busy) return
    const current = revision
    const selected = symbol
    busy = refreshButton.disabled = true
    announcer.textContent = 'Updating prices for ' + selected
    render()

    const manifest = release()
    const quotes = loadUnderlyingQuotes().then(value => {
      if (current !== revision) return
      underlying = value
      render()
    })
    const reference = manifest.then(async markets => {
      const entry = markets.get(selected)
      let currentReference
      if(entry){
        const {readSettlementReference}=await import('./settlement-reference.js')
        currentReference=await readSettlementReference(entry)
        if(!entry.spot || currentReference.priceMicros!==undefined)return currentReference
      }
      {
        const info=await indicativeSpot(selected).catch(()=>null)
        if(!info)return currentReference??{status:'No token quote available'}
        if(info.spot?.symbol===selected && info.spot.expires>Date.now()/1000)
          return {preview:true,spot:info.spot,stockUpdated:info.spot.updated,rate:info.rate,expires:info.spot.expires}
        if(currentReference)return currentReference
        const stock=info.direct
        return {preview:true,rate:info.rate,stockUpdated:stock?.updated,
          previewPrice:stock?.value??info.indicative?.quote,expires:stock?.expires,
          status:stock ? 'Chainlink · w'+selected+'x / USD' :
            info.indicative?'Unwrapped · '+info.indicative.token+' / USD · indicative only':'No verified wrapper feed'}
      }
    }).catch(() => ({status:'Could not verify the settlement price onchain'})).then(value => {
      if (current !== revision) return
      settlement = value
      render()
    })
    await Promise.allSettled([quotes, readActivity(manifest), reference])
    if (current !== revision) return
    busy = refreshButton.disabled = false
    announcer.textContent = 'Price check complete for ' + selected
    render()
  }

  function hide() {
    revision++
    picker?.abort()
    picker = undefined
    busy = refreshButton.disabled = false
    clearInterval(repeating)
    clearTimeout(expiry)
  }

  function show(requested) {
    const next = symbols.includes(requested) ? requested : 'NVDA'
    if (picker && symbol === next) return
    hide()
    picker = new AbortController()
    symbol = next
    settlement = undefined
    mountStockPicker({root, symbol, symbols, signal:picker.signal, changeStock:select,
      identity:root.querySelector('#radar-stock'), trigger:root.querySelector('#radar-change')})
    const current = revision
    void loadSavedUnderlyingQuotes().then(saved => {
      if (current !== revision || Object.keys(underlying.quotes).length) return
      underlying = saved
      render()
    })
    void refresh()
    repeating = setInterval(refresh, refreshInterval)
  }

  document.addEventListener('visibilitychange', () => {
    if (picker && !document.hidden) {
      render()
      void refresh()
    }
  })
  refreshButton.addEventListener('click', refresh)
  return {show, hide}
}
