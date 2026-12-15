// ── Stale-tab protection ────────────────────────────────────────────────────
// A browser tab keeps running the app version it was opened with — Vercel
// deploys don't reach tabs that are already open. On 2026-12-14 a tab opened
// before the double-save fix was deployed saved a dispatch twice anyway.
//
// This compares the app bundle the tab is running against the one the site
// is serving now (checked every minute and whenever the tab comes back into
// view). When a newer version is live:
//   • a tab that's in the background reloads itself straight away
//   • a tab in use shows a "new version — reload" banner (see Layout.jsx)
//   • saves that change stock call ensureLatest() and refuse to run on old code
const BUNDLE_RE = /\/static\/js\/main\.[a-f0-9]+\.js/

let running = null
let outdated = false
const listeners = new Set()

export const OUTDATED_MSG =
  'KK ERP has been updated since this page was opened.\n\nNothing was saved. Reload the page (Cmd + Shift + R), then save again.'

function markOutdated() {
  if (outdated) return
  outdated = true
  listeners.forEach(fn => { try { fn(true) } catch { /* ignore */ } })
}

async function check() {
  if (!running) return !outdated
  try {
    const res = await fetch('/?_v=' + Date.now(), { cache: 'no-store' })
    const html = await res.text()
    const live = (html.match(BUNDLE_RE) || [])[0]
    if (live && live !== running) {
      markOutdated()
      if (document.hidden) window.location.reload()
    }
  } catch { /* offline — don't block on a failed check */ }
  return !outdated
}

export function startVersionCheck() {
  const src = Array.from(document.scripts).map(s => s.src || '').find(s => BUNDLE_RE.test(s))
  running = src ? src.match(BUNDLE_RE)[0] : null
  if (!running) return // local dev build — nothing to compare
  setInterval(check, 60 * 1000)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (outdated) window.location.reload() }
    else check()
  })
}

// Resolves true if this tab is running the latest version.
export function ensureLatest() {
  return check()
}

export function isOutdated() { return outdated }

export function onOutdated(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
