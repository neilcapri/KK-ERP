import React, { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { PACK_SIZE, STOCK_ALIAS, loadProductConfig } from '../lib/productConfig'
import { AI_MODEL, replyJSON } from '../lib/aiModel'
import { BULK_CODES } from './Orders'

// Pack sizes (PACK_SIZE) and the "made from another product's stock" links
// (STOCK_ALIAS) used to be hard-coded here and kept manually in sync with Orders.jsx.
// They now come from the products table (units_per_pack, stock_base_code,
// stock_units_per_base) via lib/productConfig.js — one copy for every page.
//
// What STOCK_ALIAS means: some codes a customer's dispatch line shows don't carry
// their own separate freezer stock — dispatching them actually has to move a
// DIFFERENT product's stock:
//  - "...Bu" bulk variants (VPCANBu, PBBBu, PCCBu, KLRBu, KABBu, KWALBu,
//    HPCoBu, PVHCBu, VPBBu, PNFBu, KABISBu, KSCDBu) are the exact same
//    product sold loose instead of packed — 1:1 with the base retail product.
//  - PVBBSL / PVBBSLF (Banana Bread Slices, no-frosting and frosted) are cut
//    from PVBB loaves at 3 slices per loaf.
//  - KLRCup (KLR Cupcake) is made from KLR muffin batter, 1:1 — it has no
//    stock of its own, dispatching a cupcake deducts a KLR muffin.
//  - VPB2P / PNF2P / VPCAN2P ("2 pack" bundles) are ordinary retail packs —
//    NOT bulk, dispatched with no "(BULK)" label like any other pack product
//    — they just have no bake/pack run or freezer stock of their own: each
//    one is 2 loose bars pulled from the base bar's freezer stock and bagged
//    together at dispatch time. unitsPerBase is 0.5 (the inverse of the
//    usual 1) because each 2-pack SOLD consumes 2 base units, not 1 — see
//    resolveStockTarget below: units = unitsDispatched / unitsPerBase, so 1
//    two-pack dispatched -> 1 / 0.5 = 2 base bars deducted.

// Given a dispatch line's own code and its own units_dispatched, returns the
// product code whose stock actually moves and how many of THAT product's
// units the dispatch consumes (e.g. 6 banana bread slices -> 2 PVBB loaves).
// Codes with no alias pass through unchanged.
function resolveStockTarget(code, unitsDispatched) {
  const alias = STOCK_ALIAS[code]
  if (!alias) return { code, units: unitsDispatched }
  // Stock is kept to 2 decimals (products.units / freezer_units are
  // numeric(12,2)), so 50 slices / 3 = 16.67 loaves is stored exactly.
  // Delete/edit restore through this same function, so they stay symmetric.
  return { code: alias.base, units: Math.round((unitsDispatched / alias.unitsPerBase) * 100) / 100 }
}

// Deducts a dispatched (non-pack) quantity from freezer stock, resolving
// through STOCK_ALIAS first so bulk/slice codes hit the right product.
async function deductFromFreezerAliased(code, unitsDispatched) {
  const target = resolveStockTarget(code, unitsDispatched)
  const { data: prod, error: readErr } = await supabase.from('products').select('units,freezer_units,packed_units').eq('code', target.code).single()
  if (readErr || !prod) return `${code}: stock NOT deducted — product ${target.code} not found${readErr ? ' (' + readErr.message + ')' : ''}`
  // Use the known PACK_SIZE constant directly instead of reverse-engineering
  // it from (units - freezer_units) / packed_units — that derivation quietly
  // returns a wrong pack size the moment those three stock fields drift out
  // of sync with each other (as happened once already with TRFCS), and there
  // is no reason to guess at a number that's already known.
  const ps = PACK_SIZE[target.code] || 1
  // `??` not `||` — a freezer count of exactly 0 is real, and must not fall
  // back to total units (which includes packed stock).
  const freezer = parseFloat(prod.freezer_units ?? prod.units ?? 0) || 0
  const packed = parseFloat(prod.packed_units) || 0
  const newFreezer = Math.max(0, Math.round((freezer - target.units) * 100) / 100)
  const newTotal = Math.round((newFreezer + packed * ps) * 100) / 100
  const { error } = await supabase.from('products').update({ units: Math.max(0, newTotal), freezer_units: newFreezer }).eq('code', target.code)
  if (error) return `${code}: stock NOT deducted from ${target.code} (${error.message})`
  return null
}

// Reverses a dispatched quantity back onto freezer stock (delete/edit), same
// alias resolution as the deduction path.
async function restoreToFreezerAliased(code, unitsDispatched) {
  const target = resolveStockTarget(code, unitsDispatched)
  const { data: prod, error: readErr } = await supabase.from('products').select('units,freezer_units,packed_units').eq('code', target.code).single()
  if (readErr || !prod) return `${code}: stock NOT restored — product ${target.code} not found${readErr ? ' (' + readErr.message + ')' : ''}`
  const newFreezer = Math.round(((parseFloat(prod.freezer_units) || 0) + target.units) * 100) / 100
  const newUnits = Math.round(((parseFloat(prod.units) || 0) + target.units) * 100) / 100
  const { error } = await supabase.from('products').update({ units: newUnits, freezer_units: newFreezer }).eq('code', target.code)
  if (error) return `${code}: stock NOT restored to ${target.code} (${error.message})`
  return null
}

// The slips are printed by the Orders page (Print Packing Slips): one box per
// customer with the customer name, the dispatch date (YYYY-MM-DD) and a blank
// "Inv #" line at the top, then rows of
//   Product name (CODE) | Packs / Units (printed number) | Prod. Date(s) (handwritten)
// The product code in brackets is printed, so it is copied, not guessed. The
// list of valid codes comes from the products table at read time, so new
// products work without touching this file.
function buildSlipPrompt(products) {
  const codeList = (products || []).map(p => `${p.code} = ${p.name}`).join('\n')
  return `You are reading Konscious Kitchen packing slips from a phone photo.

LAYOUT OF EACH SLIP (printed by our system, then filled in by hand):
- Top of the box: the customer name (printed, bold), the dispatch date (printed, format YYYY-MM-DD), and "Inv #:" followed by a HANDWRITTEN invoice number (usually 4 digits). Read the invoice number digit by digit.
- Then a table with three columns: PRODUCT | PACKS / UNITS | PROD. DATE(S)
  - PRODUCT: a printed product name followed by the printed product code in brackets, e.g. "Protein Choco Muffins (PCC)". Copy the code inside the brackets EXACTLY, including upper/lower case (e.g. HPCo, PVBRGBu, VPCAN2P). Never replace it with a different code.
  - PACKS / UNITS: a printed number. This is qty. A circle drawn around it does not change it. If a different number is handwritten beside or over it, use the handwritten number and add a flag.
  - PROD. DATE(S): handwritten production date like "22 NOV" or "16 oct". Return it as YYYY-MM-DD using the year of the slip's dispatch date (if that would put the production date after the dispatch date, use the year before).

WHICH SLIPS TO READ:
- A photo often shows several slips side by side, or a binder with other pages behind. Only extract a slip if its header (customer name and Inv #) AND its product rows are fully visible in the photo.
- Ignore slips cut off at the edge of the photo, faint text showing through from pages underneath, and anything outside the slip boxes.
- Each separate slip box is a separate slip.

READING THE ROWS:
- Extract every row of a slip that is fully visible, top to bottom, in order. Tick marks and check marks next to rows mean "packed" — ignore them, they do not remove the row.
- A row that is crossed out with a line through the product = skip it.
- Several production dates in one row, e.g. "24 - 30 NOV" and "6 - 3 OCT": that means 24 from 30 Nov and 6 from 3 Oct. Return ONE ITEM PER DATE with its own qty. If those quantities don't add up to the printed qty, add a flag.
- Several dates with no quantities, e.g. "13 NOV / 16 NOV": return one item with the first date and flag the row.
- A digit that is scribbled out and rewritten: use the rewritten value. If you cannot tell which value is meant, use your best reading and add a flag naming the product.
- No readable date in the Prod. Date cell (blank, or words like "done"): production_date = null and add a flag naming the product.

VALID PRODUCT CODES (code = name):
${codeList}
If a printed code is not in this list, still copy it exactly and add a flag.

FLAGS are short plain sentences for a person checking the slip, e.g. "PGCo: two production dates, 24 + 6 = 30". Only flag real doubts.

Return ONLY valid JSON, no other text:
{"slips":[{"date":"2026-12-02","customer":"Foodland Thornbury","invoice":"5507","items":[{"code":"PBB","qty":6,"production_date":"2026-11-06","note":""}],"flags":[]}]}`
}

// Codes that are always sold as slices (count = slices, not packs).
const SLICE_CODES = new Set(['PVBBSL', 'PVBBSLF'])

// Turn whatever code the AI returned into the exact code in the products
// table (case-insensitive), so "HPCO" or "pvbrgbu" still match.
function canonicalCode(code, products) {
  if (!code) return code
  const c = String(code).trim().replace(/[()]/g, '')
  const alias = { HPC: 'HPCo', HPCO: 'HPCo' }[c.toUpperCase()]
  if (alias) return alias
  const hit = (products || []).find(p => p.code.toLowerCase() === c.toLowerCase())
  return hit ? hit.code : c
}

// Pack vs bulk vs slice is decided here from the code — the same rule the
// Orders page used when it printed the slip — never by the AI's guess.
function lineType(code) {
  if (SLICE_CODES.has(code)) return 'slice'
  if (code.endsWith('Bu') || BULK_CODES.has(code)) return 'bulk'
  return 'pack'
}

// Clean up every slip the AI returned: exact codes, pack/bulk/slice from the
// code, whole-number quantities, and flags for anything a person should check.
function normalizeSlips(slips, products) {
  const known = new Set((products || []).map(p => p.code))
  return (slips || []).map(slip => {
    const flags = [...(slip.flags || [])]
    if (!slip.invoice) flags.push(`${slip.customer || 'Slip'}: invoice number not read — fill it in before saving`)
    const items = (slip.items || []).map(item => {
      const code = canonicalCode(item.code, products)
      if (known.size && !known.has(code)) flags.push(`${code}: not a product code in the system — fix before saving`)
      const qty = Math.round(Number(item.qty) || 0)
      if (!qty) flags.push(`${code}: quantity not read`)
      if (!item.production_date) flags.push(`${code}: no production date`)
      return { ...item, code, qty, type: lineType(code) }
    })
    return { ...slip, invoice: slip.invoice ? String(slip.invoice).replace(/\D/g, '') : '', items, flags: [...new Set(flags)] }
  })
}

// Latest dispatch date we accept: today + 14 days (local ISO). Dispatches are
// sometimes entered ahead of delivery, but anything further out is a typo.
function maxDispatchDate() {
  const d = new Date(); d.setDate(d.getDate() + 14)
  return d.toLocaleDateString('en-CA')
}

// The AI slip reader sometimes returns a full ISO date with a misread year
// (e.g. 2028-10-28 for 2026-10-28) — those used to be saved as-is and showed up
// as "this week" in Inventory. Force the year to this year; if that lands more
// than 14 days ahead (e.g. "Dec 30" read on Jan 2), use last year.
function fixSlipYear(iso) {
  const [, m, d] = iso.split('-')
  const y = new Date().getFullYear()
  const out = `${y}-${m}-${d}`
  return out > maxDispatchDate() ? `${y - 1}-${m}-${d}` : out
}

const MONTHS = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12 }

// Reads "2026-11-22", "22 NOV", "Nov 22", "22-Nov" etc. Returns YYYY-MM-DD or
// null. Doesn't rely on new Date("22 NOV 2026"), which iPhone Safari can't parse.
function readDate(dateStr) {
  if (!dateStr) return null
  const s = String(dateStr).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const y = parseInt(s.slice(0, 4))
    const curY = new Date().getFullYear()
    if (s <= maxDispatchDate() && (y === curY || y === curY - 1)) return s
    return fixSlipYear(s)
  }
  let m = s.match(/(\d{1,2})[\s\-\/.]*([A-Za-z]{3})/) // 22 NOV
  let day, mon
  if (m) { day = +m[1]; mon = MONTHS[m[2].toLowerCase()] }
  else if ((m = s.match(/([A-Za-z]{3})[a-z]*[\s\-\/.]*(\d{1,2})/))) { mon = MONTHS[m[1].toLowerCase()]; day = +m[2] } // Nov 22
  if (!mon || !day || day > 31) return null
  const iso = `${new Date().getFullYear()}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  return fixSlipYear(iso)
}

// Dispatch date: falls back to today if unreadable (the review table shows it).
function parseSlipDate(dateStr) {
  return readDate(dateStr) || new Date().toLocaleDateString('en-CA')
}

// Production date: null if unreadable — never silently today.
function parseProdDate(dateStr) {
  return readDate(dateStr)
}

// ── Auto-packing logic ──────────────────────────────────────
async function autoPackIfNeeded(productCode, packsNeeded, dispatchDate, createdByName, addLog) {
  if (!productCode || !packsNeeded) return

  const { data: prod } = await supabase
    .from('products')
    .select('code, name, units, freezer_units, packed_units')
    .eq('code', productCode)
    .single()

  if (!prod) return

  const packedAvailable = prod.packed_units || 0
  if (packedAvailable >= packsNeeded) return

  const shortfallPacks = packsNeeded - packedAvailable
  const ps = PACK_SIZE[productCode] || 1
  const shortfallUnits = shortfallPacks * ps

  const freezerAvailable = prod.freezer_units || 0
  if (freezerAvailable < shortfallUnits) {
    if (addLog) addLog(`⚠ ${productCode}: not enough freezer stock for auto-pack (need ${shortfallUnits}, have ${freezerAvailable})`, 'warn')
    return
  }

  if (addLog) addLog(`📦 Auto-packing ${shortfallPacks} packs (${shortfallUnits} units) of ${productCode}...`, '')

  await supabase.from('packing_runs').insert({
    date: dispatchDate,
    product_code: productCode,
    product_name: prod.name,
    units_packed: shortfallUnits,
    packs_produced: shortfallPacks,
    units_per_pack: ps,
    notes: 'Auto-packed for dispatch',
    created_by_name: createdByName || 'auto',
  })

  const newFreezer = freezerAvailable - shortfallUnits
  const newPacked = packedAvailable + shortfallPacks
  const newTotal = newFreezer + (newPacked * ps)
  await supabase.from('products').update({
    freezer_units: newFreezer,
    packed_units: newPacked,
    units: newTotal,
  }).eq('code', productCode)

  const { data: bomItems } = await supabase
    .from('packaging_bom')
    .select('*')
    .eq('product_code', productCode)

  if (bomItems?.length) {
    for (const item of bomItems) {
      const { data: rm } = await supabase
        .from('raw_materials')
        .select('stock')
        .eq('name', item.material_name)
        .single()
      if (rm) {
        const newStock = Math.max(0, (rm.stock || 0) - (item.qty_per_pack * shortfallPacks))
        await supabase.from('raw_materials').update({ stock: newStock }).eq('name', item.material_name)
      }
    }
    if (addLog) addLog(`✓ Auto-packed ${productCode}: ${shortfallPacks} packs, packaging deducted`, 'ok')
  }
}

async function deductFromPacked(productCode, packsDispatched) {
  const { data: prod } = await supabase
    .from('products')
    .select('units, freezer_units, packed_units')
    .eq('code', productCode)
    .single()
  if (!prod) return

  const ps = PACK_SIZE[productCode] || 1
  const unitsDispatched = packsDispatched * ps

  let fromPacked = Math.min(prod.packed_units || 0, packsDispatched)
  let fromFreezer = packsDispatched - fromPacked

  const newPacked = (prod.packed_units || 0) - fromPacked
  const newFreezer = (prod.freezer_units || 0) - (fromFreezer * ps)
  const newTotal = Math.max(0, (prod.units || 0) - unitsDispatched)

  await supabase.from('products').update({
    packed_units: Math.max(0, newPacked),
    freezer_units: Math.max(0, newFreezer),
    units: newTotal,
  }).eq('code', productCode)
}

export default function Dispatch() {
  const { profile } = useAuth()
  const [view, setView] = useState('ai')
  const [files, setFiles] = useState([])
  const [processing, setProcessing] = useState(false)
  const [extracted, setExtracted] = useState([])
  const [editingExtracted, setEditingExtracted] = useState(false)
  const [verifiedItems, setVerifiedItems] = useState({})
  const [duplicateFlags, setDuplicateFlags] = useState({}) // slipIndex -> {existing info}
  const [log, setLog] = useState([])
  const [products, setProducts] = useState([])
  const [dispatches, setDispatches] = useState([])
  const [expandedId, setExpandedId] = useState(null)
  const [deletingId, setDeletingId] = useState(null)
  const [manForm, setManForm] = useState({ date: new Date().toISOString().split('T')[0], customer: '', invoice: '' })
  const [manLines, setManLines] = useState([])
  const [manCode, setManCode] = useState('')
  const [manQty, setManQty] = useState('')
  const [manType, setManType] = useState('pack')

  const [editingDispatch, setEditingDispatch] = useState(null)
  const [editForm, setEditForm] = useState({ date: '', customer_name: '', invoice_number: '' })
  const [editItems, setEditItems] = useState([])
  const [editSaving, setEditSaving] = useState(false)
  // One save at a time. A double-click on "Save All" used to run two saves in
  // parallel (Kupfert & Kim Yorkville, 2026-12-14): both read the same stock,
  // so one deduction was lost, and deleting the duplicate then restored the
  // other — net, stock never went down. A ref (not just state) blocks the
  // second click even before React re-renders the disabled button.
  const savingRef = useRef(false)
  const [savingDispatch, setSavingDispatch] = useState(false)
  async function runOnce(fn) {
    if (savingRef.current) return
    savingRef.current = true
    setSavingDispatch(true)
    try { await fn() } finally { savingRef.current = false; setSavingDispatch(false) }
  }

  // History search: customer name or invoice #. Searches the database, not just
  // the 100 most recent dispatches loaded above, so older dispatches are found too.
  const [search, setSearch] = useState('')
  const [searchResults, setSearchResults] = useState(null) // null = not searching
  const [searching, setSearching] = useState(false)

  useEffect(() => { loadData() }, [])

  // Re-runs when the text changes (after a short pause) and whenever the
  // dispatch list reloads, so an edit or delete shows up in the results too.
  useEffect(() => {
    // Characters that would break Supabase's .or() filter syntax are dropped.
    const q = search.trim().replace(/[,()%*\\]/g, ' ').trim()
    if (!q) { setSearchResults(null); setSearching(false); return }
    let cancelled = false
    setSearching(true)
    const t = setTimeout(async () => {
      const { data, error } = await supabase
        .from('dispatches')
        .select('*,dispatch_items(*)')
        .or(`customer_name.ilike.%${q}%,invoice_number.ilike.%${q}%`)
        .order('date', { ascending: false })
        .limit(200)
      if (cancelled) return
      setSearchResults(error ? [] : (data || []))
      setSearching(false)
    }, 300)
    return () => { cancelled = true; clearTimeout(t) }
  }, [search, dispatches])

  async function loadData() {
    await loadProductConfig()
    const [p, d] = await Promise.all([
      supabase.from('products').select('code,name').order('code'),
      supabase.from('dispatches').select('*,dispatch_items(*)').order('created_at', { ascending: false }).limit(100),
    ])
    setProducts(p.data || [])
    setDispatches(d.data || [])
  }

  function calcUnits(code, qty, type) {
    // 'slice' now reports the real slice count dispatched (matches what's on
    // the packing slip) — the 3-slices-per-loaf conversion happens only when
    // stock actually gets deducted, via STOCK_ALIAS/resolveStockTarget.
    if (type === 'slice') return qty
    if (type === 'bulk') return qty
    return qty * (PACK_SIZE[code] || 1)
  }

  function addLog(msg, type = '') {
    setLog(l => [...l, { msg, type, time: new Date().toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }])
  }

  async function fileToB64(f) {
    return new Promise((res, rej) => {
      const r = new FileReader()
      r.onload = () => res(r.result.split(',')[1])
      r.onerror = rej
      r.readAsDataURL(f)
    })
  }

  // Phone camera photos of packing slips often come in at 3000-4000px wide —
  // far more resolution than the model needs to read printed text, but every
  // extra pixel still has to be base64-encoded, uploaded, and processed.
  // Downscaling to 1600px on the long edge before sending cuts payload size
  // (and upload + processing time) substantially with no loss in read
  // accuracy. PDFs skip this and go through fileToB64 unchanged.
  async function resizeImageB64(file, maxDim = 1600, quality = 0.85) {
    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader()
      r.onload = () => res(r.result)
      r.onerror = rej
      r.readAsDataURL(file)
    })
    const img = await new Promise((res, rej) => {
      const im = new Image()
      im.onload = () => res(im)
      im.onerror = rej
      im.src = dataUrl
    })
    if (img.width <= maxDim && img.height <= maxDim) return dataUrl.split(',')[1]
    const scale = maxDim / Math.max(img.width, img.height)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.width * scale)
    canvas.height = Math.round(img.height * scale)
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', quality).split(',')[1]
  }

  async function verifyProductionDates(slips) {
    const verified = {}
    // One query covering every (code, date) needed instead of one query per
    // line item — a slip batch with 40 line items used to mean 40 sequential
    // round-trips here alone.
    const items = []
    slips.forEach(slip => (slip.items || []).forEach(item => {
      const dateStr = parseProdDate(item.production_date)
      if (dateStr) items.push({ code: item.code, dateStr })
    }))
    if (!items.length) return verified
    const codes = [...new Set(items.map(i => i.code))]
    const dates = [...new Set(items.map(i => i.dateStr))]
    const { data } = await supabase.from('productions')
      .select('product_code,date').in('product_code', codes).in('date', dates)
    const found = new Set((data || []).map(r => `${r.product_code}_${r.date}`))
    items.forEach(({ code, dateStr }) => { verified[`${code}_${dateStr}`] = found.has(`${code}_${dateStr}`) })
    return verified
  }

  // ── Compare each slip with the order it was printed from ──
  // Slips are printed from Orders, so the order lists every product that
  // should be on the slip. Lines the reader missed (or invented) get reported
  // in the log before anyone saves. Nothing is changed automatically: what was
  // actually packed can differ from the order.
  async function checkAgainstOrders(slips) {
    const dates = [...new Set(slips.map(s => parseSlipDate(s.date)))]
    const { data } = await supabase.from('orders')
      .select('customer_name,dispatch_date,order_items(product_code)')
      .in('dispatch_date', dates)
    const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    slips.forEach(slip => {
      const date = parseSlipDate(slip.date)
      const order = (data || []).find(o => o.dispatch_date === date && norm(o.customer_name) === norm(slip.customer))
      const label = `${slip.customer} (Inv #${slip.invoice || '?'})`
      if (!order) { addLog(`⚠ ${label}: no order found for ${date} — check the customer name and lines by hand`, 'warn'); return }
      const ordered = new Set((order.order_items || []).map(i => i.product_code))
      const read = new Set((slip.items || []).map(i => i.code))
      const missing = [...ordered].filter(c => !read.has(c))
      const extra = [...read].filter(c => !ordered.has(c))
      if (missing.length) addLog(`⚠ ${label}: on the order but not read from the slip: ${missing.join(', ')} — add them or confirm they weren't sent`, 'warn')
      if (extra.length) addLog(`⚠ ${label}: read from the slip but not on the order: ${extra.join(', ')}`, 'warn')
      if (!missing.length && !extra.length) addLog(`✓ ${label}: all ${ordered.size} order lines found`, 'ok')
    })
  }

  // ── Check each extracted slip against existing dispatches for duplicate invoice numbers ──
  async function checkDuplicateInvoices(slips) {
    const flags = {}
    // One query for every invoice number instead of one query per slip.
    const invoices = [...new Set(slips.map(s => s.invoice).filter(Boolean))]
    if (!invoices.length) return flags
    const { data: existingRows } = await supabase
      .from('dispatches')
      .select('id, date, customer_name, invoice_number')
      .in('invoice_number', invoices)
    const byInvoice = {}
    ;(existingRows || []).forEach(r => {
      if (!byInvoice[r.invoice_number]) byInvoice[r.invoice_number] = []
      byInvoice[r.invoice_number].push(r)
    })
    slips.forEach((slip, i) => {
      if (!slip.invoice) return
      const existing = byInvoice[slip.invoice]
      if (existing?.length) flags[i] = existing[0]
    })
    return flags
  }

  async function processSlips() {
    if (!files.length) return
    setProcessing(true); setLog([]); setExtracted([]); setVerifiedItems({}); setDuplicateFlags({})
    addLog(`Processing ${files.length} file(s)...`)
    const batches = []
    // One photo per request: with 4 photos in one request the reader mixed up
    // lines between slips. Requests still run in parallel, so it's no slower.
    for (let i = 0; i < files.length; i += 1) batches.push(files.slice(i, i + 1))
    if (batches.length > 1) addLog(`Reading ${batches.length} photos in parallel...`)
    // Batches used to run one at a time (await inside the loop) — each batch
    // is its own independent Claude API call, so there's no reason the 2nd
    // batch has to wait for the 1st to finish before it even starts. Running
    // them together cuts total wait time roughly by the number of batches.
    const results = await Promise.all(batches.map(async (batch) => {
      try {
        const content = []
        for (const f of batch) {
          const isPDF = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
          const b64 = isPDF ? await fileToB64(f) : await resizeImageB64(f)
          content.push(isPDF
            ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } }
            : { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }
          )
        }
        content.push({ type: 'text', text: 'Extract every fully visible packing slip in this photo. Return JSON only.' })
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.REACT_APP_ANTHROPIC_KEY,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true'
          },
          body: JSON.stringify({ model: AI_MODEL, max_tokens: 8000, system: buildSlipPrompt(products), messages: [{ role: 'user', content }] })
        })
        const data = await res.json()
        if (data.error) return { error: data.error.message }
        return { slips: normalizeSlips(replyJSON(data).slips, products) }
      } catch (err) { return { error: err.message } }
    }))
    const allSlips = []
    results.forEach(r => {
      if (r.error) { addLog(`Error: ${r.error}`, 'err'); return }
      r.slips.forEach(slip => {
        allSlips.push(slip)
        addLog(`✓ ${slip.customer} — Inv #${slip.invoice || '?'} — ${slip.items?.length || 0} lines`, 'ok')
        ;(slip.flags || []).forEach(f => addLog(`⚠ ${f}`, 'warn'))
      })
    })
    setExtracted(allSlips)
    if (allSlips.length > 0) {
      addLog('Verifying production dates...', '')
      const verified = await verifyProductionDates(allSlips)
      setVerifiedItems(verified)
      const found = Object.values(verified).filter(Boolean).length
      const total = Object.keys(verified).length
      addLog(`✓ Production date check: ${found}/${total} verified`, 'ok')

      addLog('Checking for duplicate invoice numbers...', '')
      const dupFlags = await checkDuplicateInvoices(allSlips)
      setDuplicateFlags(dupFlags)
      const dupCount = Object.keys(dupFlags).length
      if (dupCount > 0) {
        addLog(`⛔ ${dupCount} slip(s) flagged as DUPLICATE — already exist in the system. Remove or skip before saving.`, 'err')
      } else {
        addLog(`✓ No duplicate invoices found`, 'ok')
      }

      addLog('Comparing with orders...', '')
      await checkAgainstOrders(allSlips)
    }
    addLog('Done!', 'ok')
    setProcessing(false)
  }

  async function saveExtracted() {
    let savedSlips = 0
    let savedLines = 0
    let skippedDupes = 0

    for (let si = 0; si < extracted.length; si++) {
      const slip = extracted[si]
      const dateStr = parseSlipDate(slip.date)

      // ── Duplicate check: same invoice number already exists ──
      if (slip.invoice) {
        const { data: existing } = await supabase
          .from('dispatches')
          .select('id, date, customer_name')
          .eq('invoice_number', slip.invoice)
          .limit(1)
        if (existing?.length) {
          addLog(`⛔ SKIPPED: Invoice #${slip.invoice} (${slip.customer}) already exists — saved as ${existing[0].customer_name} on ${existing[0].date}. Not re-saved.`, 'err')
          skippedDupes++
          continue
        }
      }

      addLog(`Saving: ${slip.customer} — date: ${dateStr}`)

      const { data: dispatch, error: dispatchErr } = await supabase
        .from('dispatches').insert({
          date: dateStr, customer_name: slip.customer,
          invoice_number: slip.invoice || '',
          created_by_name: profile?.name || 'admin'
        }).select().single()
      if (dispatchErr) { addLog(`❌ Dispatch save error: ${dispatchErr.message}`, 'err'); continue }
      savedSlips++

      for (const item of slip.items || []) {
        const units = calcUnits(item.code, item.qty, item.type)
        const packs = item.type === 'pack' ? item.qty : null
        const prodDateStr = parseProdDate(item.production_date)
        const key = `${item.code}_${prodDateStr}`
        const prodVerified = prodDateStr ? verifiedItems[key] : null

        // Aliased codes (KLRCup, banana bread slices, ...Bu bulk variants)
        // have no "packed" stock of their own — no matter how the slip marks
        // the line (pack/bulk/slice), it always comes straight out of the
        // base product's freezer.
        const isAliased = !!STOCK_ALIAS[item.code]

        if (item.type === 'pack' && packs && !isAliased) {
          await autoPackIfNeeded(item.code, packs, dateStr, profile?.name, addLog)
        }

        const { error: itemErr } = await supabase.from('dispatch_items').insert({
          dispatch_id: dispatch.id,
          product_code: item.code,
          product_name: products.find(p => p.code === item.code)?.name || item.code,
          qty: item.qty, dispatch_type: item.type, units_dispatched: units,
          production_date: prodDateStr,
          production_verified: prodVerified
        })
        if (itemErr) { addLog(`❌ Item error (${item.code}): ${itemErr.message}`, 'err'); continue }

        if (item.type === 'pack' && packs && !isAliased) {
          await deductFromPacked(item.code, packs)
        } else {
          const warn = await deductFromFreezerAliased(item.code, units)
          if (warn) addLog('❌ ' + warn, 'err')
        }

        savedLines++
      }

      await supabase.from('activity').insert({
        type: 'dispatch', title: `Dispatch: ${slip.customer}`,
        description: `${slip.items?.length} lines · Inv #${slip.invoice || '—'}`,
        created_by_name: profile?.name || 'admin'
      })
    }

    addLog(`✓ Saved ${savedSlips} slip(s), ${savedLines} lines. ${skippedDupes > 0 ? skippedDupes + ' duplicate(s) skipped.' : ''} Stock updated.`, 'ok')
    setExtracted([]); setFiles([]); setVerifiedItems({}); setDuplicateFlags({}); loadData()
  }

  async function saveManual() {
    if (!manForm.customer || !manLines.length) { alert('Add customer and at least one line.'); return }
    if (manForm.date > maxDispatchDate()) { alert(`Dispatch date ${manForm.date} is more than 14 days ahead — check the year.`); return }

    // ── Duplicate check for manual entry too ──
    if (manForm.invoice) {
      const { data: existing } = await supabase
        .from('dispatches')
        .select('id, date, customer_name')
        .eq('invoice_number', manForm.invoice)
        .limit(1)
      if (existing?.length) {
        alert(`Invoice #${manForm.invoice} already exists for ${existing[0].customer_name} on ${existing[0].date}. Not saved — please check before re-entering.`)
        return
      }
    }

    const { data: dispatch, error: err } = await supabase
      .from('dispatches').insert({ date: manForm.date, customer_name: manForm.customer, invoice_number: manForm.invoice, created_by_name: profile?.name || 'admin' })
      .select().single()
    if (err) { alert('Save error: ' + err.message); return }

    const stockWarnings = []
    for (const line of manLines) {
      const units = calcUnits(line.code, line.qty, line.type)
      const packs = line.type === 'pack' ? line.qty : null
      const isAliased = !!STOCK_ALIAS[line.code]

      if (line.type === 'pack' && packs && !isAliased) {
        await autoPackIfNeeded(line.code, packs, manForm.date, profile?.name, null)
      }

      await supabase.from('dispatch_items').insert({
        dispatch_id: dispatch.id, product_code: line.code,
        product_name: products.find(p => p.code === line.code)?.name || line.code,
        qty: line.qty, dispatch_type: line.type, units_dispatched: units
      })

      if (line.type === 'pack' && packs && !isAliased) {
        await deductFromPacked(line.code, packs)
      } else {
        const warn = await deductFromFreezerAliased(line.code, units)
        if (warn) stockWarnings.push(warn)
      }
    }
    if (stockWarnings.length) alert('Dispatch saved, but stock was NOT updated for:\n\n' + stockWarnings.join('\n'))

    await supabase.from('activity').insert({
      type: 'dispatch', title: `Dispatch: ${manForm.customer}`,
      description: `${manLines.length} lines · Inv #${manForm.invoice || '—'}`,
      created_by_name: profile?.name || 'admin'
    })
    setManLines([]); setManForm({ date: new Date().toISOString().split('T')[0], customer: '', invoice: '' }); loadData()
  }

  async function deleteDispatch(dispatch) {
    if (!window.confirm(`Delete dispatch for ${dispatch.customer_name || 'unknown'} (Inv #${dispatch.invoice_number || '—'})?\n\nThis will restore stock levels.`)) return
    setDeletingId(dispatch.id)
    try {
      const stockWarnings = []
      for (const item of dispatch.dispatch_items || []) {
        const warn = await restoreToFreezerAliased(item.product_code, item.units_dispatched)
        if (warn) stockWarnings.push(warn)
      }
      if (stockWarnings.length) alert('Dispatch deleted, but stock was NOT restored for:\n\n' + stockWarnings.join('\n'))
      await supabase.from('dispatch_items').delete().eq('dispatch_id', dispatch.id)
      await supabase.from('dispatches').delete().eq('id', dispatch.id)
      await supabase.from('activity').insert({
        type: 'dispatch', title: `Dispatch Deleted: ${dispatch.customer_name}`,
        description: `Inv #${dispatch.invoice_number || '—'} — stock restored`,
        created_by_name: profile?.name || 'admin'
      })
      loadData()
    } catch(err) { alert('Delete failed: ' + err.message) }
    setDeletingId(null)
  }

  function openEdit(dispatch) {
    setEditingDispatch(dispatch)
    setEditForm({ date: dispatch.date, customer_name: dispatch.customer_name, invoice_number: dispatch.invoice_number || '' })
    setEditItems((dispatch.dispatch_items || []).map(i => ({ ...i })))
  }

  function updateEditItem(idx, field, val) {
    setEditItems(prev => prev.map((item, i) => {
      if (i !== idx) return item
      const updated = { ...item, [field]: val }
      if (field === 'qty' || field === 'dispatch_type') {
        updated.units_dispatched = calcUnits(updated.product_code, parseFloat(field === 'qty' ? val : updated.qty) || 0, field === 'dispatch_type' ? val : updated.dispatch_type)
      }
      return updated
    }))
  }

  function removeEditItem(idx) { setEditItems(prev => prev.filter((_, i) => i !== idx)) }
  function addEditItem() { setEditItems(prev => [...prev, { product_code: '', product_name: '', qty: 1, dispatch_type: 'pack', units_dispatched: 0, production_date: '', isNew: true }]) }

  async function saveEdit() {
    if (!editForm.customer_name) { alert('Customer name required'); return }
    if (editForm.date > maxDispatchDate()) { alert(`Dispatch date ${editForm.date} is more than 14 days ahead — check the year.`); return }

    // ── Duplicate check on edit — only if invoice number changed ──
    if (editForm.invoice_number && editForm.invoice_number !== editingDispatch.invoice_number) {
      const { data: existing } = await supabase
        .from('dispatches')
        .select('id, date, customer_name')
        .eq('invoice_number', editForm.invoice_number)
        .neq('id', editingDispatch.id)
        .limit(1)
      if (existing?.length) {
        alert(`Invoice #${editForm.invoice_number} already exists for ${existing[0].customer_name} on ${existing[0].date}. Choose a different invoice number.`)
        return
      }
    }

    setEditSaving(true)
    try {
      const stockWarnings = []
      for (const item of editingDispatch.dispatch_items || []) {
        const warn = await restoreToFreezerAliased(item.product_code, item.units_dispatched)
        if (warn) stockWarnings.push(warn)
      }
      await supabase.from('dispatches').update({ date: editForm.date, customer_name: editForm.customer_name, invoice_number: editForm.invoice_number }).eq('id', editingDispatch.id)
      await supabase.from('dispatch_items').delete().eq('dispatch_id', editingDispatch.id)
      for (const item of editItems) {
        if (!item.product_code) continue
        const units = calcUnits(item.product_code, parseFloat(item.qty) || 0, item.dispatch_type)
        await supabase.from('dispatch_items').insert({
          dispatch_id: editingDispatch.id, product_code: item.product_code,
          product_name: products.find(p => p.code === item.product_code)?.name || item.product_code,
          qty: parseFloat(item.qty) || 0, dispatch_type: item.dispatch_type, units_dispatched: units,
          production_date: item.production_date || null, production_verified: item.production_verified || null,
        })
        const warn = await deductFromFreezerAliased(item.product_code, units)
        if (warn) stockWarnings.push(warn)
      }
      if (stockWarnings.length) alert('Dispatch updated, but stock was NOT adjusted for:\n\n' + stockWarnings.join('\n'))
      await supabase.from('activity').insert({ type: 'dispatch', title: `Dispatch Updated: ${editForm.customer_name}`, description: `Inv #${editForm.invoice_number || '—'} — edited`, created_by_name: profile?.name || 'admin' })
      setEditingDispatch(null); setEditItems([]); loadData()
    } catch(err) { alert('Update failed: ' + err.message) }
    setEditSaving(false)
  }

  const prodBadge = (verified) => {
    if (verified === null || verified === undefined) return null
    return verified
      ? <span style={{ fontSize: 10, background: 'var(--green-l)', color: 'var(--green)', padding: '1px 5px', borderRadius: 2, fontFamily: 'var(--mono)' }}>✓ prod</span>
      : <span style={{ fontSize: 10, background: 'var(--red-l)', color: 'var(--red)', padding: '1px 5px', borderRadius: 2, fontFamily: 'var(--mono)' }}>✗ prod</span>
  }

  const sel = { width: '100%', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--surface)', color: 'var(--ink)', fontSize: 12 }

  const hasDuplicates = Object.keys(duplicateFlags).length > 0

  return (
    <>
      <div className="page-header">
        <div><h2>DISPATCH</h2><p>Process orders & packing slips</p></div>
      </div>
      <div className="page-body">
        <div style={{ display: 'flex', gap: 0, marginBottom: 20, borderBottom: '1px solid var(--border)' }}>
          {['ai','manual','history'].map(v => (
            <button key={v} onClick={() => setView(v)} style={{ padding: '10px 20px', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'var(--mono)', fontSize: 11, letterSpacing: '2px', textTransform: 'uppercase', color: view===v?'var(--ink)':'var(--ink3)', borderBottom: view===v?'2px solid var(--ink)':'2px solid transparent', marginBottom: -1 }}>
              {v === 'ai' ? '📸 AI Reader' : v === 'manual' ? '✏️ Manual' : '📜 History'}
            </button>
          ))}
        </div>

        {view === 'ai' && (
          <div className="grid2">
            <div>
              <div className="card">
                <div className="card-title">Upload Packing Slips</div>
                <div className="upload-zone">
                  <input type="file" accept="image/*,.pdf,application/pdf" multiple onChange={e => setFiles(Array.from(e.target.files))} />
                  <div className="upload-icon" style={{fontSize:32}}>📋</div>
                  <div style={{fontSize:12,color:'var(--ink2)',lineHeight:1.8}}>
                    <strong>Tap to upload packing slips</strong><br/>
                    📷 Camera · 🖼 Gallery · 📄 PDF · Multiple OK
                  </div>
                </div>
                {files.length > 0 && (
                  <div className="thumb-row">
                    {files.map((f, i) => (
                      <div key={i} className="thumb-wrap">
                        {f.type === 'application/pdf' || f.name.endsWith('.pdf')
                          ? <div style={{width:64,height:64,background:'var(--red-l)',border:'1px solid var(--red)',borderRadius:3,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:2}}><span style={{fontSize:20}}>📄</span><span style={{fontSize:8,color:'var(--red)'}}>PDF</span></div>
                          : <img src={URL.createObjectURL(f)} alt="" style={{width:64,height:64,objectFit:'cover',border:'1px solid var(--border)',borderRadius:3}} />
                        }
                        <button className="thumb-x" onClick={() => setFiles(files.filter((_,j)=>j!==i))}>×</button>
                      </div>
                    ))}
                  </div>
                )}
                <button className="btn btn-primary btn-full" style={{marginTop:12}} onClick={processSlips} disabled={!files.length || processing}>
                  {processing ? <><span className="spinner" style={{borderTopColor:'#fff',borderColor:'rgba(255,255,255,.3)'}} /> Reading...</> : 'Read Slips with AI'}
                </button>
              </div>
              <div className="log">
                {log.length === 0
                  ? <span style={{color:'var(--ink3)'}}>Ready — upload images to begin</span>
                  : log.map((l,i) => <div key={i} className={l.type}>{l.time} — {l.msg}</div>)
                }
              </div>
            </div>
            <div>
              {extracted.length > 0 && (
                <div className="card">
                  <div className="card-title">✅ Review Extracted Data</div>
                  {hasDuplicates && (
                    <div style={{ background:'var(--red-l)', border:'1px solid var(--red)', borderRadius:6, padding:'10px 14px', marginBottom:12, fontSize:12, color:'var(--red)' }}>
                      <strong>⛔ {Object.keys(duplicateFlags).length} duplicate slip(s) detected.</strong> These invoice numbers already exist in the system and will be SKIPPED automatically on save. Remove them from this list if you don't want to see this warning, or verify them first in History.
                    </div>
                  )}
                  <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:8}}>
                    <span style={{fontSize:12,color:'var(--ink3)'}}>Review and correct before saving</span>
                    <button className="btn btn-secondary btn-sm" onClick={() => setEditingExtracted(e => !e)}>
                      {editingExtracted ? '✓ Done Editing' : '✏️ Edit'}
                    </button>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead><tr><th>Customer</th><th>Inv #</th><th>Code</th><th>Qty</th><th>Type</th><th>Units</th><th>Prod Date</th>{editingExtracted && <th></th>}</tr></thead>
                      <tbody>
                        {extracted.map((slip, si) => {
                          const isDupe = !!duplicateFlags[si]
                          return (slip.items || []).map((item, ii) => {
                            const prodDateStr = parseProdDate(item.production_date)
                            const key = `${item.code}_${prodDateStr}`
                            const verified = prodDateStr ? verifiedItems[key] : undefined
                            return (
                              <tr key={`${si}-${ii}`} style={{ background: isDupe ? 'var(--red-l)' : '' }}>
                                <td style={{fontSize:11}}>{ii === 0 ? (
                                  <>
                                    {isDupe && <span style={{ marginRight:4 }}>⛔</span>}
                                    {editingExtracted
                                      ? <input defaultValue={slip.customer} onChange={e => { const s = [...extracted]; s[si].customer = e.target.value; setExtracted(s) }} style={{width:'100%',fontSize:11,padding:'2px 4px',border:'1px solid var(--border)',borderRadius:3}} />
                                      : slip.customer}
                                  </>
                                ) : ''}</td>
                                <td style={{fontSize:11,color: isDupe ? 'var(--red)' : 'var(--ink3)', fontWeight: isDupe ? 700 : 400}}>{ii === 0 ? (editingExtracted
                                  ? <input defaultValue={slip.invoice} onChange={e => { const s = [...extracted]; s[si].invoice = e.target.value; setExtracted(s) }} style={{width:60,fontSize:11,padding:'2px 4px',border:'1px solid var(--border)',borderRadius:3}} />
                                  : (slip.invoice || '—')) : ''}</td>
                                <td>{editingExtracted
                                  ? <input defaultValue={item.code} onChange={e => { const s = [...extracted]; const code = canonicalCode(e.target.value, products); s[si].items[ii].code = code; s[si].items[ii].type = lineType(code); setExtracted(s) }} style={{width:70,fontSize:11,padding:'2px 4px',border:'1px solid var(--border)',borderRadius:3,fontFamily:'var(--mono)'}} />
                                  : <span className="code-tag">{item.code}</span>}</td>
                                <td>{editingExtracted
                                  ? <input type="number" defaultValue={item.qty} onChange={e => { const s = [...extracted]; s[si].items[ii].qty = parseInt(e.target.value)||0; setExtracted(s) }} style={{width:50,fontSize:11,padding:'2px 4px',border:'1px solid var(--border)',borderRadius:3}} />
                                  : item.qty}</td>
                                <td>{editingExtracted
                                  ? <select defaultValue={item.type} onChange={e => { const s = [...extracted]; s[si].items[ii].type = e.target.value; setExtracted(s) }} style={{fontSize:11,padding:'2px 4px',border:'1px solid var(--border)',borderRadius:3}}>
                                      <option value="pack">pack</option><option value="bulk">bulk</option><option value="slice">slice</option>
                                    </select>
                                  : <span className={`badge badge-${item.type==='pack'?'amber':'blue'}`}>{item.type}</span>}</td>
                                <td style={{color:'var(--green)',fontWeight:500}}>{calcUnits(item.code,item.qty,item.type)}</td>
                                <td style={{fontSize:11}}>{editingExtracted
                                  ? <input defaultValue={item.production_date} onChange={e => { const s = [...extracted]; s[si].items[ii].production_date = e.target.value; setExtracted(s) }} style={{width:80,fontSize:11,padding:'2px 4px',border:'1px solid var(--border)',borderRadius:3}} />
                                  : <>{item.production_date || '—'}{prodDateStr && verified !== undefined && <span style={{marginLeft:4}}>{prodBadge(verified)}</span>}</>}</td>
                                {editingExtracted && <td>
                                  <button onClick={() => { const s = [...extracted]; s[si].items.splice(ii,1); setExtracted([...s]) }} style={{background:'none',border:'none',color:'var(--red)',cursor:'pointer',fontSize:14}}>×</button>
                                </td>}
                              </tr>
                            )
                          })
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div style={{display:'flex',gap:10,marginTop:12}}>
                    <button className="btn btn-primary btn-full" onClick={() => runOnce(saveExtracted)} disabled={savingDispatch}>
                      {savingDispatch ? 'Saving…' : hasDuplicates ? `Save All (${Object.keys(duplicateFlags).length} duplicate will be skipped)` : 'Save All to Inventory'}
                    </button>
                    <button className="btn btn-secondary" onClick={() => { setExtracted([]); setVerifiedItems({}); setDuplicateFlags({}); setEditingExtracted(false) }}>Discard</button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {view === 'manual' && (
          <div className="grid2">
            <div className="card">
              <div className="card-title">Manual Dispatch Entry</div>
              <div className="field"><label>Customer</label><input type="text" value={manForm.customer} onChange={e=>setManForm(f=>({...f,customer:e.target.value}))} placeholder="Customer name" /></div>
              <div className="field-row">
                <div className="field" style={{margin:0}}><label>Date</label><input type="date" max={maxDispatchDate()} value={manForm.date} onChange={e=>setManForm(f=>({...f,date:e.target.value}))} /></div>
                <div className="field" style={{margin:0}}><label>Invoice #</label><input type="text" value={manForm.invoice} onChange={e=>setManForm(f=>({...f,invoice:e.target.value}))} placeholder="4601" /></div>
              </div>
              <div style={{display:'grid',gridTemplateColumns:'1fr 1fr 1fr auto',gap:8,marginBottom:12,alignItems:'flex-end'}}>
                <div className="field" style={{margin:0}}><label>Product</label><select value={manCode} onChange={e=>setManCode(e.target.value)}><option value="">Select...</option>{products.map(p=><option key={p.code} value={p.code}>{p.code}</option>)}</select></div>
                <div className="field" style={{margin:0}}><label>Qty</label><input type="number" value={manQty} onChange={e=>setManQty(e.target.value)} placeholder="0" /></div>
                <div className="field" style={{margin:0}}><label>Type</label><select value={manType} onChange={e=>setManType(e.target.value)}><option value="pack">Pack</option><option value="bulk">Bulk</option><option value="slice">Slice</option></select></div>
                <button className="btn btn-secondary btn-sm" style={{marginBottom:0}} onClick={() => { if(manCode&&manQty){setManLines(l=>[...l,{code:manCode,qty:parseInt(manQty),type:manType}]);setManCode('');setManQty('')} }}>+</button>
              </div>
              {manLines.map((l,i) => (
                <div key={i} style={{display:'flex',alignItems:'center',gap:8,padding:'8px 10px',background:'var(--surface2)',borderRadius:3,marginBottom:6,fontSize:12}}>
                  <span className="code-tag">{l.code}</span>
                  <span style={{flex:1}}>{l.qty} {l.type}</span>
                  <span style={{color:'var(--green)',fontWeight:500}}>={calcUnits(l.code,l.qty,l.type)}u</span>
                  <button onClick={()=>setManLines(manLines.filter((_,j)=>j!==i))} style={{background:'none',border:'none',color:'var(--red)',cursor:'pointer',fontSize:16}}>×</button>
                </div>
              ))}
              {manLines.length > 0 && <button className="btn btn-primary btn-full" style={{marginTop:8}} onClick={() => runOnce(saveManual)} disabled={savingDispatch}>{savingDispatch ? 'Saving…' : 'Save Dispatch'}</button>}
            </div>
          </div>
        )}

        {view === 'history' && (
          <div className="card">
            <div className="card-title">{searchResults ? 'Search Results' : 'Recent Dispatches'}</div>
            <div style={{ display:'flex', gap:8, alignItems:'center', marginBottom:12 }}>
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="🔍 Search customer or invoice #"
                style={{ ...sel, flex:1, fontSize:13 }}
              />
              {search && (
                <button className="btn btn-secondary btn-sm" onClick={() => setSearch('')}>Clear</button>
              )}
            </div>
            {search.trim() && (
              <div style={{ fontSize:11, color:'var(--ink3)', marginBottom:8, fontFamily:'var(--mono)' }}>
                {searching ? 'Searching...' : `${searchResults?.length || 0} dispatch(es) found${searchResults?.length === 200 ? ' (showing first 200)' : ''}`}
              </div>
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{width:20}}></th>
                    <th>Date</th><th>Customer</th><th>Invoice</th><th>Lines</th><th>By</th>
                    <th style={{width:120}}></th>
                  </tr>
                </thead>
                <tbody>
                  {searchResults && !searching && searchResults.length === 0 && (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:20, color:'var(--ink3)', fontSize:12 }}>No dispatches match "{search.trim()}"</td></tr>
                  )}
                  {(searchResults || dispatches).map(d => (
                    <React.Fragment key={d.id}>
                      <tr style={{ background: expandedId === d.id ? 'var(--surface2)' : '' }}>
                        <td style={{fontSize:11,color:'var(--ink3)',cursor:'pointer'}} onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}>{expandedId === d.id ? '▼' : '▶'}</td>
                        <td style={{fontSize:12,cursor:'pointer'}} onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}>{d.date}</td>
                        <td style={{fontWeight:500,cursor:'pointer'}} onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}>{d.customer_name}</td>
                        <td style={{fontSize:11,color:'var(--ink3)',cursor:'pointer'}} onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}>{d.invoice_number || '—'}</td>
                        <td style={{cursor:'pointer'}} onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}>{d.dispatch_items?.length || 0}</td>
                        <td style={{fontSize:11,color:'var(--ink3)',cursor:'pointer'}} onClick={() => setExpandedId(expandedId === d.id ? null : d.id)}>{d.created_by_name}</td>
                        <td>
                          <div style={{ display:'flex', gap:4 }}>
                            <button onClick={() => openEdit(d)} style={{ background: 'var(--kk-green)', border: 'none', color: '#fff', borderRadius: 3, padding: '3px 8px', fontSize: 11, cursor: 'pointer', fontFamily: 'var(--mono)' }}>Edit</button>
                            <button onClick={() => deleteDispatch(d)} disabled={deletingId === d.id} style={{ background: 'none', border: '1px solid var(--red)', color: 'var(--red)', borderRadius: 3, padding: '3px 8px', fontSize: 11, cursor: 'pointer', fontFamily: 'var(--mono)', opacity: deletingId === d.id ? 0.5 : 1 }}>
                              {deletingId === d.id ? '...' : 'Del'}
                            </button>
                          </div>
                        </td>
                      </tr>
                      {expandedId === d.id && (
                        <tr>
                          <td colSpan={7} style={{padding:'0 0 12px 32px',background:'var(--surface2)'}}>
                            <table style={{width:'100%',fontSize:12}}>
                              <thead>
                                <tr>
                                  <th style={{textAlign:'left',padding:'6px 8px',color:'var(--ink3)',fontWeight:500}}>Code</th>
                                  <th style={{textAlign:'left',padding:'6px 8px',color:'var(--ink3)',fontWeight:500}}>Product</th>
                                  <th style={{textAlign:'left',padding:'6px 8px',color:'var(--ink3)',fontWeight:500}}>Qty</th>
                                  <th style={{textAlign:'left',padding:'6px 8px',color:'var(--ink3)',fontWeight:500}}>Type</th>
                                  <th style={{textAlign:'left',padding:'6px 8px',color:'var(--ink3)',fontWeight:500}}>Units</th>
                                  <th style={{textAlign:'left',padding:'6px 8px',color:'var(--ink3)',fontWeight:500}}>Prod Date</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(d.dispatch_items || []).map((item, i) => (
                                  <tr key={i} style={{borderTop:'1px solid var(--border)'}}>
                                    <td style={{padding:'6px 8px'}}><span className="code-tag">{item.product_code}</span></td>
                                    <td style={{padding:'6px 8px',color:'var(--ink2)'}}>{item.product_name}</td>
                                    <td style={{padding:'6px 8px'}}>{item.qty}</td>
                                    <td style={{padding:'6px 8px'}}><span className={`badge badge-${item.dispatch_type==='pack'?'amber':'blue'}`}>{item.dispatch_type}</span></td>
                                    <td style={{padding:'6px 8px',color:'var(--green)',fontWeight:500}}>{item.units_dispatched}</td>
                                    <td style={{padding:'6px 8px',fontSize:11}}>
                                      {item.production_date || '—'}
                                      {item.production_date && item.production_verified !== null && item.production_verified !== undefined && (
                                        <span style={{marginLeft:4}}>
                                          {item.production_verified ? <span style={{color:'var(--green)'}}>✓</span> : <span style={{color:'var(--red)'}}>✗</span>}
                                        </span>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {editingDispatch && (
        <div className="modal-bg" onClick={e => e.target === e.currentTarget && setEditingDispatch(null)}>
          <div className="modal" style={{ maxWidth: 680 }}>
            <button className="modal-close" onClick={() => setEditingDispatch(null)}>×</button>
            <div className="modal-title">EDIT DISPATCH</div>
            <div style={{ fontSize:13, color:'var(--ink3)', marginBottom:16 }}>
              Original: {editingDispatch.customer_name} · Inv #{editingDispatch.invoice_number || '—'}
            </div>
            <div className="field-row">
              <div className="field" style={{margin:0}}><label>Date</label><input type="date" max={maxDispatchDate()} value={editForm.date} onChange={e => setEditForm(f => ({...f, date: e.target.value}))} /></div>
              <div className="field" style={{margin:0}}><label>Invoice #</label><input type="text" value={editForm.invoice_number} onChange={e => setEditForm(f => ({...f, invoice_number: e.target.value}))} placeholder="e.g. 4664" /></div>
            </div>
            <div className="field"><label>Customer</label><input type="text" value={editForm.customer_name} onChange={e => setEditForm(f => ({...f, customer_name: e.target.value}))} /></div>
            <div style={{ fontSize:11, letterSpacing:2, textTransform:'uppercase', color:'var(--ink3)', marginBottom:8, fontFamily:'var(--display)' }}>Line Items ({editItems.length})</div>
            {editItems.map((item, idx) => (
              <div key={idx} style={{ display:'flex', gap:6, alignItems:'center', marginBottom:6, background:'var(--surface2)', padding:'8px 10px', borderRadius:6, flexWrap:'wrap' }}>
                <select style={{...sel, flex:2, minWidth:120}} value={item.product_code}
                  onChange={e => { const p = products.find(p => p.code === e.target.value); setEditItems(prev => prev.map((it, i) => i === idx ? { ...it, product_code: e.target.value, product_name: p?.name || e.target.value } : it)) }}>
                  <option value="">Select...</option>
                  {products.map(p => <option key={p.code} value={p.code}>{p.code} — {p.name}</option>)}
                </select>
                <input type="number" value={item.qty} onChange={e => updateEditItem(idx, 'qty', e.target.value)} style={{...sel, width:64}} placeholder="Qty" />
                <select style={{...sel, width:90}} value={item.dispatch_type} onChange={e => updateEditItem(idx, 'dispatch_type', e.target.value)}>
                  <option value="pack">Pack</option><option value="bulk">Bulk</option><option value="slice">Slice</option>
                </select>
                <input type="date" value={item.production_date || ''} onChange={e => updateEditItem(idx, 'production_date', e.target.value)} style={{...sel, flex:1, minWidth:120}} />
                <span style={{ fontSize:11, color:'var(--kk-green)', fontWeight:600, whiteSpace:'nowrap' }}>= {calcUnits(item.product_code, parseFloat(item.qty)||0, item.dispatch_type)} u</span>
                <button onClick={() => removeEditItem(idx)} style={{ background:'none', border:'none', color:'var(--red)', cursor:'pointer', fontSize:18 }}>×</button>
              </div>
            ))}
            <button className="btn btn-secondary btn-sm" onClick={addEditItem} style={{ marginBottom:16 }}>+ Add Line</button>
            <div style={{ display:'flex', gap:10 }}>
              <button className="btn btn-green btn-full" onClick={() => runOnce(saveEdit)} disabled={editSaving || savingDispatch}>{editSaving ? 'Saving...' : 'Save Changes'}</button>
              <button className="btn btn-secondary" onClick={() => setEditingDispatch(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
