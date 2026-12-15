(() => {
  if (window.__CE_IS_SUBPANEL__ || window.top !== window) return

  const label = /^zh\b/i.test(document.documentElement.lang) ? '记忆库' : 'Memory'
  const unavailable = /^zh\b/i.test(document.documentElement.lang)
    ? '记忆库暂时无法打开' : 'The memory panel is unavailable'
  const action = '[data-aurorix-composer]'
  const hrefPattern = /^http:\/\/127\.0\.0\.1:5210\/aurorix\/#open=[a-f0-9]{64}$/
  let busy = false

  async function openPanel(event) {
    event.preventDefault()
    event.stopPropagation()
    if (!event.isTrusted || busy) return
    busy = true
    const button = event.currentTarget
    button.setAttribute('aria-busy', 'true')
    try {
      const response = await fetch('/api/aurorix/open', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        cache: 'no-store',
        redirect: 'error',
      })
      if (!response.ok) throw new Error('Panel unavailable')
      const { url } = await response.json()
      if (typeof url !== 'string' || !hrefPattern.test(url)) throw new Error('Invalid panel URL')
      const native = window.__CE_HOST_RPC__
      if (typeof native?.openUrl !== 'function') throw new Error('Browser bridge unavailable')
      native.openUrl(url)
    } catch {
      window.dispatchEvent(new CustomEvent('ce:host-event', {
        detail: { __ce_host_event: 'toast', text: unavailable },
      }))
    } finally {
      button.removeAttribute('aria-busy')
      busy = false
    }
  }

  const styles = document.createElement('style')
  styles.textContent = `
    ${action} {
      align-items: center;
      background: transparent;
      border: 0;
      border-radius: 8px;
      color: inherit;
      cursor: pointer;
      display: inline-block;
      flex: none;
      font: inherit;
      font-size: 12px;
      justify-content: center;
      min-height: 36px;
      padding: 0 8px;
      white-space: nowrap;
    }
    ${action}:hover { background: rgba(128,128,128,.12); }
    ${action}:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
    ${action}[aria-busy="true"] { opacity: .65; }
  `
  document.head.append(styles)

  function addComposerAction() {
    for (const controls of document.querySelectorAll('[data-composer-leading-controls]')) {
      if (controls.querySelector(action)) continue
      const workspace = controls.querySelector('.ce-composer-ws-slot')
      if (!workspace?.querySelector('button[data-ce-ws-trigger="1"]')) continue
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute('data-aurorix-composer', '')
      button.textContent = label
      button.addEventListener('pointerdown', event => event.stopPropagation())
      button.addEventListener('click', openPanel)
      workspace.after(button)
    }
  }

  let pending = false
  const observer = new MutationObserver(() => {
    if (pending) return
    pending = true
    setTimeout(() => {
      pending = false
      addComposerAction()
    }, 120)
  })
  observer.observe(document.getElementById('root') || document.body, { childList: true, subtree: true })
  addComposerAction()
})()
