let activeDialog

export function openDetailPanel({title, eyebrow, image, trigger = document.activeElement, variant}) {
  activeDialog?.close()
  const dialog = document.createElement('dialog')
  activeDialog = dialog
  dialog.className = 'ink-detail'
  if (variant === 'stocks') dialog.classList.add('ink-stock-picker')
  if (variant === 'agent') dialog.classList.add('ink-agent-pairing')
  dialog.setAttribute('aria-labelledby', 'ink-detail-title')
  dialog.innerHTML = `
    <header class="ink-detail-head">
      <div class="ink-detail-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><use href="/assets/workspace.svg#receipt-icon"/><use href="/assets/workspace.svg#receipt-icon-detail"/></svg></div>
      <div class="ink-detail-heading"><span></span><h2 id="ink-detail-title"></h2></div>
      <div class="ink-detail-summary"></div>
      <button type="button" class="ink-detail-close" aria-label="Close details" autofocus><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
    </header>
    <div class="ink-detail-body"></div>
    <footer class="ink-detail-actions"></footer>`
  dialog.querySelector('h2').textContent = title
  const closeLabel = {stocks:'stock picker', agent:'agent pairing'}[variant] || 'details'
  dialog.querySelector('button').setAttribute('aria-label', 'Close ' + closeLabel)
  dialog.querySelector('.ink-detail-heading span').textContent = eyebrow || ''
  if (image) {
    const img = new Image()
    img.alt = ''
    img.src = image
    dialog.querySelector('.ink-detail-mark').replaceChildren(img)
  }
  const close = () => { if (dialog.open) dialog.close() }
  dialog.querySelector('button').addEventListener('click', close)
  function outside(event) {
    if (event.target !== dialog) return false
    const box = dialog.getBoundingClientRect()
    return event.clientX < box.left || event.clientX >= box.right ||
      event.clientY < box.top || event.clientY >= box.bottom
  }
  let beganOutside = false
  dialog.addEventListener('pointerdown', event => { beganOutside = outside(event) })
  dialog.addEventListener('click', event => { if (beganOutside && outside(event)) close() })
  window.addEventListener('hashchange', close)
  window.addEventListener('pagehide', close)
  dialog.addEventListener('close', () => {
    window.removeEventListener('hashchange', close)
    window.removeEventListener('pagehide', close)
    dialog.remove()
    if (activeDialog !== dialog) return
    activeDialog = undefined
    if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus({preventScroll:true})
  }, {once:true})
  document.body.append(dialog)
  dialog.showModal()
  return {
    summary: dialog.querySelector('.ink-detail-summary'),
    body: dialog.querySelector('.ink-detail-body'),
    actions: dialog.querySelector('.ink-detail-actions'),
    isOpen: () => dialog.open && activeDialog === dialog,
    close
  }
}
