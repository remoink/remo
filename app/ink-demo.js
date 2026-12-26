// Explicitly opt in via the loopback preview. The browser never handles a key.
export async function mountDemo({$,symbol,signal,text}){
  const url='/api/ink/demo?symbol='+encodeURIComponent(symbol)
  const request=async order=>{
    const res=await fetch(url,{signal,cache:'no-store',...order && {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(order)}})
    if(!res.ok)throw Error('Demo unavailable')
    const data=await res.json()
    if(data.chainId!==31337 || data.symbol!==symbol)throw Error('Wrong demo')
    return data
  }
  const initial=await request()
  signal.throwIfAborted()
  const ticket=$('ticket'),send=$('send-order'),status=$('ticket-state'),use=$('use-reference')
  const cancel=document.createElement('button')
  cancel.type='button'
  cancel.className='secondary'
  cancel.textContent='Cancel waiting order'
  status.after(cancel)
  text('Local Ink demo · Test funds only · Buy as A and sell the same quantity as B.')
  $('ticket-holder').hidden=true
  let expiry
  signal.addEventListener('abort',()=>clearTimeout(expiry),{once:true})
  $('ticket-lots').value=initial.pending?.lots || '1'
  if(initial.pending)$('ticket-price').value=initial.pending.price
  use.textContent='Use midpoint'
  use.disabled=$('quote-details').hidden
  const label=()=>{send.textContent='Place test '+ticket.elements.side.value}
  const refresh=$('history-refresh')
  const history=({last,pending})=>{
    const list=$('order-list')
    list.replaceChildren()
    const row=(summary,details)=>{
      const entry=document.createElement('details')
      entry.className='order-entry'
      const title=document.createElement('summary'),content=document.createElement('p')
      title.textContent=summary
      content.textContent=details
      content.style.overflowWrap='anywhere'
      entry.append(title,content)
      list.append(entry)
    }
    if(pending && pending.expires>Date.now())row('Waiting · '+pending.side+' '+pending.lots+' '+symbol+' at '+pending.price+' USDC',
      'Expires '+new Date(pending.expires).toLocaleString())
    if(last)row('Latest fill · '+last.lots+' '+symbol+' at '+last.price+' USDC','Local transaction · '+last.txHash)
    $('history-state').textContent=list.childElementCount?'':'No local orders for '+symbol+'.'
  }
  let revision=0
  refresh.disabled=false
  refresh.addEventListener('click',async()=>{
    const id=++revision
    refresh.disabled=true
    try{
      const latest=await request()
      if(!signal.aborted && id===revision)history(latest)
    }catch{if(!signal.aborted && id===revision)$('history-state').textContent='Local activity unavailable.'}
    finally{if(!signal.aborted)refresh.disabled=false}
  },{signal})
  const render=data=>{
    revision++
    history(data)
    const p=data.pending,f=data.last
    clearTimeout(expiry)
    if(p)expiry=setTimeout(()=>{
      if(signal.aborted)return
      cancel.hidden=true
      history({last:f})
      status.textContent='Test order expired. Place a new order.'
    },Math.max(0,p.expires-Date.now()))
    const info=p?'Waiting up to 5 min · '+p.side+' '+p.lots+' '+symbol+' at '+p.price+' USDC':
      f?'Last test fill · '+f.lots+' '+symbol+' at '+f.price+' USDC':''
    status.dataset.error=String(Boolean(data.error))
    status.textContent=[data.error,info].filter(Boolean).join(' ')
    cancel.hidden=!p
    if(p && !data.error)ticket.elements.side.value=p.side==='buy'?'sell':'buy'
    ticket.dispatchEvent(new Event('input'))
    label()
  }
  const submit=async order=>{
    if(send.disabled)return
    clearTimeout(expiry)
    const controls=[...ticket.querySelectorAll('input,button'),cancel]
    for(const el of controls)el.disabled=true
    status.dataset.error='false'
    status.textContent=order.side==='cancel'?'Cancelling…':'Checking local orders and prices…'
    try{const result=await request(order);if(!signal.aborted)render(result)}
    catch{if(!signal.aborted)status.textContent='Local service unavailable. Reload to check the last fill.'}
    finally{
      if(!signal.aborted){
        for(const el of controls)el.disabled=false
        use.disabled=$('quote-details').hidden
      }
    }
  }
  use.addEventListener('click',()=>{
    $('ticket-price').value=$('quote-number').textContent
    ticket.dispatchEvent(new Event('input'))
  },{signal})
  ticket.addEventListener('change',label,{signal})
  ticket.addEventListener('submit',event=>{
    event.preventDefault()
    void submit(Object.fromEntries(new FormData(ticket)))
  },{signal})
  cancel.addEventListener('click',()=>submit({side:'cancel'}),{signal})
  send.disabled=false
  render(initial)
}
