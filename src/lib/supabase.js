import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = process.env.REACT_APP_SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.REACT_APP_SUPABASE_ANON_KEY

// ── Stock fields always arrive as real numbers ──────────────────────────────
// products.units / freezer_units are numeric(12,2) (2-decimal stock, e.g.
// 58.33 banana bread loaves after a slice dispatch). Postgres `numeric` can
// come back from the API as a STRING ("58.33"), and every page does stock
// maths like `prod.freezer_units + goodUnits` — with a string that silently
// becomes text joining ("58.33" + 17 = "58.3317") instead of addition.
// Rather than wrap ~45 call sites in parseFloat, every API response passes
// through here once and these fields are converted to numbers. If the API
// already sends numbers this changes nothing.
const NUMERIC_STOCK_FIELDS = new Set(['units', 'freezer_units', 'packed_units'])

function numberifyStock(value) {
  if (Array.isArray(value)) { value.forEach(numberifyStock); return value }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const v = value[key]
      if (NUMERIC_STOCK_FIELDS.has(key) && typeof v === 'string' && v.trim() !== '' && !isNaN(v)) {
        value[key] = Number(v)
      } else if (v && typeof v === 'object') {
        numberifyStock(v) // embedded rows, e.g. dispatch_items(products(...))
      }
    }
  }
  return value
}

async function stockSafeFetch(input, init) {
  const res = await fetch(input, init)
  const url = typeof input === 'string' ? input : (input && input.url) || ''
  const type = res.headers.get('content-type') || ''
  if (!url.includes('/rest/v1/') || !type.includes('json') || res.status === 204) return res
  const text = await res.text()
  let body = text
  try { body = JSON.stringify(numberifyStock(JSON.parse(text))) } catch { /* not JSON — pass through untouched */ }
  const headers = new Headers(res.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  global: { fetch: stockSafeFetch },
})

export const ANTHROPIC_KEY = process.env.REACT_APP_ANTHROPIC_KEY
