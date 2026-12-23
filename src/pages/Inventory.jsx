import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { PACK_SIZE, TRAY_YIELD, LOG_YIELD, STOCK_ALIAS, loadProductConfig } from '../lib/productConfig'
import { isWholeCake, isSoldOutCake, cakeCode, menuCode, ensureCakes } from '../lib/cakes'
import CakeBuilder from '../components/CakeBuilder'
import { RM_ALIAS, resolveRMName } from '../lib/rawMaterialAlias'

// ── Finished Goods groupings ──────────────────────────────
const FG_GROUPS = [
  { label: 'Muffins',       codes: ['PBB','PCC','KLR','KLRCup','KCC','KVC'] },
  { label: 'Loaves',        codes: ['PVBB','GBL','KPL','CCL'] },
  { label: 'Bread',         codes: ['BAGL','PVFB'] },
  { label: 'Donuts',        codes: ['KSCD','KHD','VPBD'] },
  { label: 'Paleo Cookies', codes: ['HPCo','HPC','POS','PGCo','PVHC','PVHCBu'] },
  { label: 'Keto Cookies',  codes: ['KAB','KWAL','KABIS','KCOC','KSCo','KSCO'] },
  { label: 'Bars',          codes: ['VPB','VPCAN','PNF','PVBR','PVBRG'] },
  { label: 'Slices',        codes: ['HRCS','VSCS','TRFCS','PCrt'] },
  { label: 'Cakes',         codes: ['TRFC','KLRCKE','KCCKE','ACC','AVBC'] },
  { label: 'Mini Cakes',    codes: ['TMC','CMC','LMC','PRMC'] },
  { label: 'Seasonal',      codes: ['CCB','CCBS','SFNL','PRMNTBG','WSBIS','COBIS'] },
  { label: 'Natures',       codes: ['NALCOB','NALCO-S','NALCO-D','NBFB'] },
  { label: 'Cake Cups',     codes: ['LCKCU','TCKCU','CCKCU','CSCC','KSCKCU','ACC','AVBC','CMC2'] },
]

// ── WIP groupings ──────────────────────────────────────────
const WIP_GROUPS = [
  { label: '6 Inch Slabs',  match: (p) => /6in|6 inch|6"/.test(p.name) || /6$/.test(p.code) },
  { label: '9 Inch Slabs',  match: (p) => /9in|9 inch|9"/.test(p.name) || /9$/.test(p.code) },
  { label: 'Tray Slabs',    match: (p) => /tray/i.test(p.name) || /TR$/.test(p.code) },
  { label: 'Frostings, Fillings & Bases', match: (p) => true },
]

// ── RM groupings ───────────────────────────────────────────
const RM_GROUPS = [
  { label: 'Flours',             match: (r) => /flour|starch|cassava/i.test(r.name) },
  { label: 'Sweeteners',         match: (r) => /sugar|syrup|honey|maple|stevia|monk/i.test(r.name) },
  { label: 'Fats & Oils',        match: (r) => /oil|butter|shortening|ghee|lard/i.test(r.name) },
  { label: 'Chocolate',          match: (r) => /chocolate|cocoa|cacao/i.test(r.name) },
  { label: 'Nuts & Proteins',    match: (r) => /hazelnut|almond|walnut|pecan|pistachio|hemp|collagen|protein|egg/i.test(r.name) },
  { label: 'Leavening & Baking', match: (r) => /baking|soda|powder|cream of tartar|psyllium|vinegar/i.test(r.name) },
  { label: 'Flavours & Extracts',match: (r) => /vanilla|extract|flavour|flavor|coffee|espresso|ginger|cinnamon|spice/i.test(r.name) },
  { label: 'Liquids',            match: (r) => /milk|cream|water|juice|coconut milk/i.test(r.name) },
  { label: 'Salts & Spices',     match: (r) => /salt|pepper|turmeric|cardamom/i.test(r.name) },
  { label: 'Packaging',          match: (r) => /box|bag|wrap|film|label|packaging|container|tray|cup|sleeve/i.test(r.name) },
  { label: 'Other',              match: (r) => true },
]

// Frozen stock is shown in the unit the kitchen actually stores it in: trays for
// tray-baked products, logs for biscotti. Yields come from the products table
// (tray_yield / log_yield) via lib/productConfig — this page used to keep its own
// hard-coded tray list, which had no logs at all and was missing newer products
// (e.g. Peppermint Brownie), so those showed in units.
function frozenDisplay(code, units) {
  const u = parseFloat(units) || 0
  if (TRAY_YIELD[code]) return { qty: (u / TRAY_YIELD[code]).toFixed(1), label: 'trays' }
  if (LOG_YIELD[code]) return { qty: (u / LOG_YIELD[code]).toFixed(1), label: 'logs' }
  return { qty: u, label: 'units' }
}
const DATE_RANGES = [
  { label: '3 Months', days: 90 },
  { label: '6 Months', days: 180 },
  { label: '12 Months', days: 365 },
]

// Bulk codes — tracked via freezer_units, excluded from FG inventory cards
const BULK_FG_EXCLUDE = new Set([
  'PBBBu','PCCBu','KLRBu','KABBu','KWALBu','HPCoBu','PVHCBu',
  'VPCANBu','VPBBu','PNFBu','KABISBu','KSCDBu',
  'PVBBSL','PVBBSLF',
  'VPB2P','PNF2P','VPCAN2P', // 2-packs — bagged from loose bars at pack time, no stock of their own
  'CKAC','CKHH',
  'CUPFROST', // Cupcake Frosting — a $1/cupcake labour log, not real stock
])

// Conversion map: rm name (lowercase) → { divisor, unit, label }
const RM_DISPLAY = {
  'eggs':               { divisor: 9000,  unit: 'cases', detail: '180 eggs/case' },
  'coconut milk':       { divisor: 2400,  unit: 'cases', detail: '6 cans × 400g' },
  'almond butter jar':  { divisor: 750,   unit: 'jars',  detail: '750g/jar' },
  'almond butter tub':  { divisor: 10000, unit: 'tubs',  detail: '10kg/tub' },
  'bananas':            { divisor: 900,   unit: 'bunches', detail: '~900g/bunch' },
}

function displayStock(name, stock) {
  const conv = RM_DISPLAY[name?.toLowerCase()]
  if (!conv || !stock) return null
  const converted = stock / conv.divisor
  return { value: converted % 1 === 0 ? converted : converted.toFixed(2), unit: conv.unit, detail: conv.detail, raw: stock }
}

// Convert a BOM quantity (recorded in the BOM line's own unit, e.g. "gms"/"ml"/"ea") into
// whatever unit the raw material's stock is tracked in (raw_materials.unit, e.g. "g"/"kg"/"L") —
// same mass/volume conversion as Production.jsx's deduction logic, so the "used in" total shown
// here matches what was actually deducted for that batch. Returns null for a genuine measurement
// -type mismatch (mass recipe vs. volume-tracked stock, etc.) that can't be safely converted.
function convertToRMUnit(qty, bomUnit, rmUnit) {
  const bu = (bomUnit || '').trim().toLowerCase()
  const ru = (rmUnit || '').trim().toLowerCase()
  const MASS = { g: 1, gm: 1, gms: 1, gram: 1, grams: 1, kg: 1000, kgs: 1000, kilogram: 1000, kilograms: 1000 }
  const VOL  = { ml: 1, mls: 1, millilitre: 1, millilitres: 1, milliliter: 1, milliliters: 1, l: 1000, lt: 1000, litre: 1000, litres: 1000, liter: 1000, liters: 1000 }
  if (bu === 'ea' || ru === 'ea' || !bu || !ru) return qty
  if (bu in MASS && ru in MASS) return qty * MASS[bu] / MASS[ru]
  if (bu in VOL && ru in VOL) return qty * VOL[bu] / VOL[ru]
  return null
}

// The most recent Monday (or today, if today IS Monday) as an ISO date
// string — the anchor for the "This Week" summary below. That summary works
// backward from today's live stock (current − produced-since-Monday +
// dispatched-since-Monday) rather than from a stored snapshot, so it stays
// correct no matter when anyone actually opens the app.
function getMondayISO(d = new Date()) {
  const day = d.getDay() // 0=Sun, 1=Mon, ... 6=Sat
  const diff = (day === 0 ? -6 : 1) - day
  const monday = new Date(d)
  monday.setDate(d.getDate() + diff)
  monday.setHours(0, 0, 0, 0)
  return monday.toISOString().split('T')[0]
}

// The most recent Friday (or today, if today IS Friday) as a local ISO date —
// the anchor for the raw-material "This Week" box. Raw materials are counted on
// Friday morning, so everything dated Friday or later counts as "since the count".
function getFridayISO(d = new Date()) {
  const diff = (d.getDay() - 5 + 7) % 7 // days since Friday
  const fri = new Date(d)
  fri.setDate(d.getDate() - diff)
  fri.setHours(0, 0, 0, 0)
  return fri.toLocaleDateString('en-CA')
}

// Local midnight at the start of this Monday, as a Date. The This Week box counts
// stock movements by when they were ENTERED (created_at), because that is when
// products.units actually changed — not by the date typed on the slip/batch.
function getMondayStart(d = new Date()) {
  const day = d.getDay()
  const m = new Date(d)
  m.setDate(d.getDate() + ((day === 0 ? -6 : 1) - day))
  m.setHours(0, 0, 0, 0)
  return m
}

// Date label for a dispatch line: the slip date, plus the day it was uploaded
// when that differs (stock moves on upload day). e.g. "slip 12-07 · uploaded 12-05"
function dispDateLabel(d) {
  const slip = d.dispatches?.date || '—'
  const up = d.created_at ? new Date(d.created_at).toLocaleDateString('en-CA') : null
  return up && up !== slip ? `slip ${slip} · uploaded ${up}` : slip
}

// Latest date we accept as real: today + 14 days (local ISO).
function maxDateISO() {
  const d = new Date(); d.setDate(d.getDate() + 14)
  return d.toLocaleDateString('en-CA')
}

// Codes whose stock comes out of `code` (e.g. VPCAN -> VPCAN2P, VPCANBu).
function aliasCodesOf(code) {
  return Object.keys(STOCK_ALIAS).filter(c => STOCK_ALIAS[c].base === code)
}

export default function Inventory() {
  const { isAdmin, isKitchen } = useAuth()
  const [tab, setTab] = useState('fg')
  const isCakes = tab === 'cakes' // Whole Cakes tab: same list as Finished Goods, simpler columns
  const isFG = tab === 'fg' || isCakes
  const [showSoldOut, setShowSoldOut] = useState(false)
  const [addCake, setAddCake] = useState(null) // { code, qty } while "Add cakes" is open
  const [products, setProducts] = useState([])
  const [rms, setRMs] = useState([])
  const [catFilter, setCatFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [editItem, setEditItem] = useState(null)
  const [editVal, setEditVal] = useState('')
  const [editReason, setEditReason] = useState('')
  const [editFreezerVal, setEditFreezerVal] = useState('')
  const [editPackedVal, setEditPackedVal] = useState('')
  const [alertFilter, setAlertFilter] = useState(null) // null | 'low' | 'out'
  const [selectedProduct, setSelectedProduct] = useState(null)
  const [selectedRM, setSelectedRM] = useState(null)
  const [selectedWIP, setSelectedWIP] = useState(null)
  const [wipHistory, setWIPHistory] = useState({ productions: [], usedIn: [], consumed: [] })
  const [dateRange, setDateRange] = useState(90)
  const [productHistory, setProductHistory] = useState({ productions: [], dispatches: [], packed: [], adjustments: [] })
  const [rmHistory, setRMHistory] = useState({ sourcing: [], used: [], adjustments: [] })
  const [historyLoading, setHistoryLoading] = useState(false)

  const [packForm, setPackForm] = useState({ product_code: '', packs: '', date: new Date().toISOString().split('T')[0], notes: '' })
  const [packSaving, setPackSaving] = useState(false)
  const [packLog, setPackLog] = useState([])
  const [packingRuns, setPackingRuns] = useState([])
  const [packPreview, setPackPreview] = useState(null)

  const location = useLocation()

  useEffect(() => { loadData() }, [])
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const tabParam = params.get('tab')
    const filterParam = params.get('filter')
    if (tabParam === 'rm') setTab('rm')
    if (tabParam === 'fg') setTab('fg')
    if (tabParam === 'pack') setTab('pack')
    if (tabParam === 'wip') setTab('wip')
    if (tabParam === 'cakes') setTab('cakes')
    if (filterParam === 'alerts') setAlertFilter('low')
  }, [location.search])
  useEffect(() => { if (selectedProduct) loadProductHistory(selectedProduct, dateRange) }, [selectedProduct, dateRange])
  useEffect(() => { if (selectedRM) loadRMHistory(selectedRM, dateRange) }, [selectedRM, dateRange])
  useEffect(() => { if (selectedWIP) loadWIPHistory(selectedWIP, dateRange) }, [selectedWIP, dateRange])
  useEffect(() => { if (tab === 'pack') loadPackingRuns() }, [tab])
  useEffect(() => {
    if (packForm.product_code && packForm.packs) {
      const p = products.find(x => x.code === packForm.product_code)
      if (!p) return setPackPreview(null)
      const ps = PACK_SIZE[packForm.product_code] || 1
      const packs = parseInt(packForm.packs) || 0
      const units = packs * ps
      setPackPreview({ ps, units, freezer: p.freezer_units || 0, packed: p.packed_units || 0, canPack: (p.freezer_units || 0) >= units })
    } else setPackPreview(null)
  }, [packForm.product_code, packForm.packs, products])

  async function loadData() {
    setLoading(true)
    await loadProductConfig()
    const [p, r] = await Promise.all([
      supabase.from('products').select('*').order('category').order('code'),
      supabase.from('raw_materials').select('*').order('category').order('name'),
    ])
    setProducts(p.data || [])
    setRMs(r.data || [])
    setLoading(false)
  }

  async function loadPackingRuns() {
    const { data } = await supabase.from('packing_runs').select('*').order('created_at', { ascending: false }).limit(50)
    setPackingRuns(data || [])
  }

  async function loadProductHistory(code, days) {
    setHistoryLoading(true)
    const since = new Date(); since.setDate(since.getDate() - days)
    const sinceStr = since.toISOString().split('T')[0]
    // Upper bound = today + 14 days (local). Dispatches are sometimes entered
    // ahead of delivery (stock is deducted at save), so near-future rows must
    // still count. Anything further out (e.g. 2028 instead of 2026) is a typo
    // and must not leak into the history lists or the This Week totals.
    const todayStr = maxDateISO()
    const [prod, disp, packed] = await Promise.all([
      supabase.from('productions').select('*').eq('product_code', code).gte('date', sinceStr).lte('date', todayStr).order('date', { ascending: false }),
      // Include codes that are made from this product's stock (2-packs, bulk,
      // slices — e.g. VPCAN2P and VPCANBu both come out of VPCAN), otherwise
      // those dispatches move the stock but never show up in this history.
      supabase.from('dispatch_items').select('*, dispatches(date, customer_name, invoice_number)').in('product_code', [code, ...aliasCodesOf(code)]),
      supabase.from('packing_runs').select('*').eq('product_code', code).gte('date', sinceStr).lte('date', todayStr).order('date', { ascending: false }),
    ])
    const filteredDisp = (disp.data || [])
      .filter(d => d.dispatches?.date >= sinceStr && d.dispatches?.date <= todayStr)
      .map(d => {
        // Show aliased lines in THIS product's units (12 VPCAN2P two-packs =
        // 24 VPCAN bars), the same conversion Dispatch uses to move the stock.
        const alias = d.product_code !== code ? STOCK_ALIAS[d.product_code] : null
        if (!alias) return d
        const units = Math.round((parseFloat(d.units_dispatched) || 0) / alias.unitsPerBase * 100) / 100
        return { ...d, units_dispatched: units, viaCode: d.product_code }
      })
    // Sort by the actual dispatch date (not row insert time) so the list reads
    // latest-date-on-top like Productions does — a slip entered late (e.g. from
    // a backlog of packing slips) used to jump to the top out of date order.
    filteredDisp.sort((a, b) => (b.dispatches?.date || '').localeCompare(a.dispatches?.date || ''))
    // Manual stock EDITs (Inventory page) since Monday — they move stock too.
    const adj = await supabase.from('stock_adjustments').select('old_value,new_value,reason,created_at')
      .eq('type', 'fg').eq('item_code', code).gte('created_at', getMondayStart().toISOString())
    setProductHistory({ productions: prod.data || [], dispatches: filteredDisp, packed: packed.data || [], adjustments: adj.error ? [] : (adj.data || []) })
    setHistoryLoading(false)
  }

  async function loadRMHistory(name, days) {
    setHistoryLoading(true)
    const since = new Date(); since.setDate(since.getDate() - days)
    const sinceStr = since.toISOString().split('T')[0]
    // Manual stock corrections since Friday morning (local midnight) — they move
    // stock too, so the Friday-morning opening balance has to account for them.
    const fridayStart = new Date(getFridayISO() + 'T00:00:00').toISOString()
    const [src, bom, adj] = await Promise.all([
      supabase.from('sourcing').select('*').eq('rm_name', name).gte('date', sinceStr).order('date', { ascending: false }),
      // Match the RM itself AND any BOM names that alias to it (e.g. PNF's
      // "Hazelnut Flour"/"Hazelnut" lines deduct from Hazelnuts in
      // saveProduction via RM_ALIAS) — an exact .eq() missed those, so Notella
      // Fudge runs never showed under Hazelnuts.
      supabase.from('bom').select('product_code,rm_name,qty_per_unit,unit').or(
        [name, ...Object.keys(RM_ALIAS).filter(k => RM_ALIAS[k] === name)]
          .map(n => 'rm_name.ilike."' + n.replace(/"/g, '') + '"').join(',')
      ),
      supabase.from('stock_adjustments').select('old_value,new_value,reason,created_at').eq('type', 'rm').eq('item_code', name).gte('created_at', fridayStart),
    ])
    let usedInProd = []
    // Keep only rows that really resolve to this RM (ilike also treats _ / % as wildcards)
    const bomRows = (bom.data || []).filter(b => (resolveRMName(b.rm_name) || '').trim().toLowerCase() === name.trim().toLowerCase())
    if (bomRows.length) {
      // A product can have SEVERAL rows resolving to this RM (PNF: Hazelnut
      // Flour 5g + Hazelnut 6g) — keep them all and sum, don't overwrite.
      const bomByCode = {}
      bomRows.forEach(b => { (bomByCode[b.product_code] = bomByCode[b.product_code] || []).push(b) })
      const codes = Object.keys(bomByCode)
      const { data: prods } = await supabase.from('productions').select('*').in('product_code', codes).gte('date', sinceStr).order('date', { ascending: false })
      const rm = rms.find(r => r.name === name)
      // RM is deducted for the FULL batch (good + rejected units), same as saveProduction in Production.jsx
      usedInProd = (prods || []).map(p => {
        const rows = bomByCode[p.product_code]
        if (!rows) return p
        const totalOutput = (parseFloat(p.output_units) || 0) + (parseFloat(p.rejected_units) || 0)
        let sum = 0, allConverted = true
        rows.forEach(b => {
          const rawQty = (parseFloat(b.qty_per_unit) || 0) * totalOutput
          const converted = rm ? convertToRMUnit(rawQty, b.unit, rm.unit) : null
          if (converted == null) allConverted = false
          sum += converted != null ? converted : rawQty
        })
        return { ...p, rmQty: sum, rmUnit: allConverted && rm ? rm.unit : (rows[0].unit || '') }
      })
    }
    setRMHistory({ sourcing: src.data || [], used: usedInProd, adjustments: adj.error ? [] : (adj.data || []) })
    setHistoryLoading(false)
  }

  async function loadWIPHistory(code, days) {
    setHistoryLoading(true)
    const since = new Date(); since.setDate(since.getDate() - days)
    const sinceStr = since.toISOString().split('T')[0]
    const [prod, bom] = await Promise.all([
      supabase.from('productions').select('*').eq('product_code', code).gte('date', sinceStr).order('date', { ascending: false }),
      // WIP can sit on a BOM row via wip_code (slabs) or rm_name (frosting/jam) — match both
      supabase.from('bom').select('product_code,qty_per_unit,unit').or('wip_code.eq.' + code + ',rm_name.eq.' + code),
    ])
    let usedIn = []
    let consumed = []
    if (bom.data?.length) {
      const codes = [...new Set(bom.data.map(b => b.product_code))]
      const { data: prods } = await supabase.from('products').select('code,name').in('code', codes)
      const qtyByCode = {}
      bom.data.forEach(b => { qtyByCode[b.product_code] = b }) // 1 wip-consuming row assumed per FG for display purposes
      usedIn = (prods || []).map(p => ({ code: p.code, name: p.name, qty: qtyByCode[p.code]?.qty_per_unit, unit: qtyByCode[p.code]?.unit }))
      // Consumption: every production of a parent product in the period deducted
      // (good + rejected) × qty_per_unit of this WIP — mirrors saveProduction.
      const { data: parentRuns } = await supabase.from('productions')
        .select('date,product_code,output_units,rejected_units')
        .in('product_code', codes).gte('date', sinceStr).order('date', { ascending: false })
      consumed = (parentRuns || []).map(r => {
        const made = (parseFloat(r.output_units) || 0) + (parseFloat(r.rejected_units) || 0)
        const per = parseFloat(qtyByCode[r.product_code]?.qty_per_unit) || 0
        return { date: r.date, code: r.product_code, made, qty: made * per }
      }).filter(c => c.qty > 0)
    }
    setWIPHistory({ productions: prod.data || [], usedIn, consumed })
    setHistoryLoading(false)
  }

  async function savePacking() {
    if (!packForm.product_code || !packForm.packs) return
    const p = products.find(x => x.code === packForm.product_code)
    if (!p) return
    const ps = PACK_SIZE[packForm.product_code] || 1
    const packs = parseInt(packForm.packs)
    const units = packs * ps
    if ((p.freezer_units || 0) < units) {
      alert('Not enough freezer stock. Need ' + units + ' units, have ' + (p.freezer_units || 0) + '.')
      return
    }
    setPackSaving(true)
    try {
      await supabase.from('packing_runs').insert({
        date: packForm.date, product_code: packForm.product_code, product_name: p.name,
        units_packed: units, packs_produced: packs, units_per_pack: ps, notes: packForm.notes || null,
      })
      const newFreezer = (p.freezer_units || 0) - units
      const newPacked = (p.packed_units || 0) + packs
      const newTotal = newFreezer + (newPacked * ps)
      await supabase.from('products').update({ freezer_units: newFreezer, packed_units: newPacked, units: newTotal }).eq('code', packForm.product_code)
      const { data: bomItems } = await supabase.from('packaging_bom').select('*').eq('product_code', packForm.product_code)
      if (bomItems?.length) {
        for (const item of bomItems) {
          const { data: rm } = await supabase.from('raw_materials').select('stock').eq('name', item.material_name).single()
          if (rm) {
            const newStock = Math.max(0, (rm.stock || 0) - (item.qty_per_pack * packs))
            await supabase.from('raw_materials').update({ stock: newStock }).eq('name', item.material_name)
          }
        }
      }
      await supabase.from('activity').insert({ type: 'production', title: 'Packed: ' + p.name, description: packs + ' packs (' + units + ' units) · ' + packForm.date })
      setPackLog(l => ['✓ Packed ' + packs + ' packs (' + units + ' units) of ' + p.name, ...l])
      setPackForm(f => ({ ...f, product_code: '', packs: '', notes: '' }))
      setPackPreview(null)
      await loadData(); await loadPackingRuns()
    } catch(err) { alert('Error: ' + err.message) }
    setPackSaving(false)
  }

  // Whole cakes already in the freezer that were never logged in Production.
  // Sets the count for that exact cake; slabs and frosting are not deducted.
  async function saveAddCake() {
    const code = menuCode(addCake.code)
    const qty = parseInt(addCake.qty)
    if (!(qty >= 0)) { alert('Enter how many you have.'); return }
    try { await ensureCakes([code]) } catch (err) { alert('Not saved. ' + err.message); return }
    const { data: p } = await supabase.from('products').select('name,units').eq('code', code).single()
    const { error } = await supabase.from('products').update({ units: qty, freezer_units: qty, packed_units: 0 }).eq('code', code)
    if (error) { alert('Not saved. ' + error.message); return }
    await supabase.from('stock_adjustments').insert({ type: 'fg', item_code: code, item_name: p?.name || code, old_value: p?.units || 0, new_value: qty, reason: 'Counted in freezer' })
    await supabase.from('activity').insert({ type: 'stock', title: code + ' counted', description: (p?.units || 0) + ' -> ' + qty })
    setAddCake(null)
    loadData()
  }

  async function saveEdit() {
    const newVal = parseFloat(editVal)
    if (isNaN(newVal)) return
    const oldVal = (isFG || tab === 'wip') ? editItem.units : editItem.stock
    if (isCakes) {
      await supabase.from('products').update({ units: newVal, freezer_units: newVal, packed_units: 0 }).eq('code', editItem.code)
    } else if (tab === 'fg') {
      const freezerVal = parseFloat(editFreezerVal)
      const packedVal = parseFloat(editPackedVal)
      const update = { units: newVal }
      if (!isNaN(freezerVal)) update.freezer_units = freezerVal
      if (!isNaN(packedVal)) update.packed_units = packedVal
      await supabase.from('products').update(update).eq('code', editItem.code)
    } else if (tab === 'wip') {
      await supabase.from('products').update({ units: newVal }).eq('code', editItem.code)
    } else {
      await supabase.from('raw_materials').update({ stock: newVal }).eq('name', editItem.name)
    }
    await supabase.from('stock_adjustments').insert({ type: isFG ? 'fg' : tab, item_code: editItem.code || editItem.name, item_name: editItem.name || editItem.code, old_value: oldVal, new_value: newVal, reason: editReason || 'Manual correction' })
    await supabase.from('activity').insert({ type: 'stock', title: (editItem.code || editItem.name) + ' corrected', description: oldVal + ' -> ' + newVal + ' — ' + (editReason || 'Manual correction') })
    setEditItem(null); setEditVal(''); setEditReason(''); setEditFreezerVal(''); setEditPackedVal('')
    loadData()
  }

  const inFGTab = p => isWholeCake(p.code) === isCakes
  const fgCategories = ['all', ...new Set(
    products.filter(p => inFGTab(p) && !BULK_FG_EXCLUDE.has(p.code) && p.category !== 'WIP').map(p => p.category)
  )]
  const rmCategories = ['all', ...new Set(rms.map(r => r.category))]
  const wipCategories = ['all', ...new Set(products.filter(p => p.category === 'WIP').map(p => p.wip_unit === 'ea' ? 'Cake Slab (ea)' : 'Batch (g)'))]

  const filteredFG = products.filter(p => {
    if (BULK_FG_EXCLUDE.has(p.code) || p.category === 'WIP') return false
    if (p.active === false || !inFGTab(p)) return false
    if (isSoldOutCake(p) && !showSoldOut) return false
    if (alertFilter && p.units > p.min_stock) return false
    if (catFilter !== 'all' && p.category !== catFilter) return false
    if (search && !p.code.toLowerCase().includes(search.toLowerCase()) && !p.name.toLowerCase().includes(search.toLowerCase())) return false
    return true
  })

  const filteredWIP = products.filter(p => {
    if (p.category !== 'WIP') return false
    const kind = p.wip_unit === 'ea' ? 'Cake Slab (ea)' : 'Batch (g)'
    if (alertFilter && p.units > p.min_stock) return false
    if (catFilter !== 'all' && kind !== catFilter) return false
    if (search && !p.code.toLowerCase().includes(search.toLowerCase()) && !p.name.toLowerCase().includes(search.toLowerCase())) return false
    return true
  })

  const filteredRM = rms.filter(r => {
    if ((r.category || '').toUpperCase() === 'WIP') return false
    if (alertFilter && r.stock > r.min_stock) return false
    if (catFilter !== 'all' && r.category !== catFilter) return false
    if (search && !r.name.toLowerCase().includes(search.toLowerCase())) return false
    return true
  })

  const fgStats = {
    total: products.filter(p => inFGTab(p) && !isSoldOutCake(p) && p.active !== false && !BULK_FG_EXCLUDE.has(p.code) && p.category !== 'WIP').reduce((s,p)=>s+Math.max(0,p.units),0),
    low: products.filter(p => inFGTab(p) && !isSoldOutCake(p) && p.active !== false && !BULK_FG_EXCLUDE.has(p.code) && p.category !== 'WIP' && p.units>0 && p.units<=p.min_stock).length,
    out: products.filter(p => inFGTab(p) && !isSoldOutCake(p) && p.active !== false && !BULK_FG_EXCLUDE.has(p.code) && p.category !== 'WIP' && p.units<=0).length
  }
  const rmStats = { total: rms.length, low: rms.filter(r=>r.stock>0&&r.stock<=r.min_stock).length, out: rms.filter(r=>r.stock<=0).length }
  const wipProducts = products.filter(p => p.category === 'WIP')
  const wipStats = {
    items: wipProducts.length,
    low: wipProducts.filter(p => p.units>0 && p.units<=p.min_stock).length,
    out: wipProducts.filter(p => p.units<=0).length,
  }

  const btnStyle = (active) => ({
    padding: '5px 12px', border: '1px solid var(--border)', borderRadius: 3,
    background: active ? 'var(--kk-green)' : 'var(--surface)',
    color: active ? '#fff' : 'var(--ink3)',
    cursor: 'pointer', fontSize: 11, fontFamily: 'var(--mono)'
  })
  const sel = { width: '100%', padding: '10px 14px', border: '1.5px solid var(--border)', borderRadius: 'var(--radius)', fontFamily: 'var(--body)', fontSize: 13, background: 'var(--surface)', color: 'var(--ink)', outline: 'none' }

  const selectedProductData = selectedProduct ? products.find(p => p.code === selectedProduct) : null
  const selectedRMData = selectedRM ? rms.find(r => r.name === selectedRM) : null

  // "This Week" summary: works backward from the CURRENT live stock number —
  // Monday's opening balance = current − (produced since Monday) + (dispatched
  // since Monday). This is deliberately not a stored snapshot: a snapshot's
  // value depends on whoever happens to open the app first that week, which
  // Neil didn't want. Computing it backward from whatever `units` is showing
  // right now means it's always consistent no matter when it's viewed, and
  // needs no new table. Also carries the actual per-entry rows (with customer
  // names on dispatches) so the week can be broken down, not just totalled.
  // Opening = current − (made since Mon 00:00) + (dispatched since Mon 00:00)
  // − (manual corrections since Mon 00:00), where "since" means ENTERED since
  // Monday midnight. Counting by the typed date was wrong: a dispatch entered
  // on Saturday but dated Monday had already left Monday's stock, yet was
  // counted again as "this week" (HPCo, Dec 7: −360 → opening showed 995, real 635).
  const weekMonday = getMondayISO()
  const mondayStart = getMondayStart()
  const enteredThisWeek = (row, fallbackDate) => row.created_at
    ? new Date(row.created_at) >= mondayStart
    : (fallbackDate || '') >= weekMonday
  const weekSummary = selectedProduct ? (() => {
    const current = selectedProductData?.units ?? 0
    const producedRows = productHistory.productions.filter(p => enteredThisWeek(p, p.date))
    const dispatchRows = productHistory.dispatches.filter(d => enteredThisWeek(d, d.dispatches?.date))
    // Dated this week but entered before Monday — shown for reference only,
    // already out of Monday's stock so NOT counted.
    const preEnteredRows = productHistory.dispatches.filter(d =>
      !enteredThisWeek(d, d.dispatches?.date) && (d.dispatches?.date || '') >= weekMonday)
    const produced = producedRows.reduce((s, p) => s + (parseFloat(p.output_units) || 0), 0)
    const dispatched = dispatchRows.reduce((s, d) => s + (parseFloat(d.units_dispatched) || 0), 0)
    const adjustments = productHistory.adjustments || []
    const adjNet = adjustments.reduce((s, a) => s + ((parseFloat(a.new_value) || 0) - (parseFloat(a.old_value) || 0)), 0)
    const opening = Math.round((current - produced + dispatched - adjNet) * 100) / 100
    return { monday: weekMonday, opening, produced, dispatched, adjNet, adjCount: adjustments.length, current, producedRows, dispatchRows, preEnteredRows }
  })() : null

  // Raw-material "This Week" box, anchored on Friday morning. Same idea as the
  // finished-goods box above: worked backward from live stock, not a stored
  // snapshot — opening = current − received since Friday + used since Friday
  // − net manual corrections since Friday.
  const rmFriday = getFridayISO()
  const rmWeekSummary = selectedRM && selectedRMData ? (() => {
    const current = selectedRMData.stock ?? 0
    const receivedRows = rmHistory.sourcing.filter(s => (s.date || '') >= rmFriday)
    const usedRows = rmHistory.used.filter(p => (p.date || '') >= rmFriday)
    const received = receivedRows.reduce((s, r) => s + (parseFloat(r.qty_received) || 0), 0)
    const used = usedRows.reduce((s, p) => s + (p.rmQty != null ? p.rmQty : 0), 0)
    const adjustments = rmHistory.adjustments || []
    const adjNet = adjustments.reduce((s, a) => s + ((parseFloat(a.new_value) || 0) - (parseFloat(a.old_value) || 0)), 0)
    const opening = current - received + used - adjNet
    return { friday: rmFriday, opening, received, used, adjNet, adjCount: adjustments.length, current, receivedRows, usedRows }
  })() : null
  const showRMAmt = (v) => {
    const disp = v ? displayStock(selectedRM, Math.abs(v)) : null
    const sign = v < 0 ? '−' : ''
    if (disp) return sign + disp.value + ' ' + disp.unit
    return sign + Number(Math.abs(v).toFixed(2)).toLocaleString() + ' ' + (selectedRMData?.unit || '')
  }

  return (
    <>
      <link href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;600;800&display=swap" rel="stylesheet" />
      <div className="page-header">
        <div><h2>INVENTORY</h2><p>Finished goods & raw materials</p></div>
        <button className="btn btn-secondary btn-sm" onClick={loadData}>↻ Refresh</button>
      </div>

      <div className="page-body">
        <div style={{ display: 'flex', gap: 0, marginBottom: 20, borderBottom: '1px solid var(--border)' }}>
          {[
            { key: 'fg', label: '📦 Finished Goods' },
            { key: 'cakes', label: '🎂 Whole Cakes' },
            { key: 'wip', label: '🧁 Cake Slabs' },
            { key: 'pack', label: '📦 Packing' },
            { key: 'rm', label: '🌿 Raw Materials' },
          ].map(t => (
            <button key={t.key} onClick={() => { setTab(t.key); setCatFilter('all'); setSearch(''); setSelectedProduct(null); setSelectedRM(null); setSelectedWIP(null); }}
              style={{ padding: '12px 24px', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'var(--mono)', fontSize: 11, letterSpacing: '2px', textTransform: 'uppercase', color: tab===t.key ? 'var(--ink)' : 'var(--ink3)', borderBottom: tab===t.key ? '2px solid var(--ink)' : '2px solid transparent', marginBottom: -1 }}>
              {t.label}
            </button>
          ))}
        </div>

        {tab === 'pack' && (
          <div className="grid2" style={{ alignItems: 'start' }}>
            <div>
              <div className="card">
                <div className="card-title">📦 Log Packing Run</div>
                <div className="field">
                  <label>Product</label>
                  <select style={sel} value={packForm.product_code} onChange={e => setPackForm(f => ({ ...f, product_code: e.target.value, packs: '' }))}>
                    <option value="">Select product...</option>
                    {products.filter(p => !p.code.startsWith('WIP') && !BULK_FG_EXCLUDE.has(p.code) && !isWholeCake(p.code)).map(p => (
                      <option key={p.code} value={p.code}>{p.code} — {p.name}</option>
                    ))}
                  </select>
                </div>
                {packForm.product_code && (
                  <div style={{ background: 'var(--surface2)', borderRadius: 6, padding: '10px 14px', marginBottom: 14, fontSize: 12 }}>
                    <div style={{ display: 'flex', gap: 24 }}>
                      <div>
                        <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Freezer</div>
                        <div style={{ fontSize: 22, fontWeight: 800, fontFamily: 'var(--display)', color: 'var(--kk-green)' }}>
                          {products.find(p => p.code === packForm.product_code)?.freezer_units || 0}
                          <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--ink3)', marginLeft: 4 }}>units</span>
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Already Packed</div>
                        <div style={{ fontSize: 22, fontWeight: 800, fontFamily: 'var(--display)', color: 'var(--blue)' }}>
                          {products.find(p => p.code === packForm.product_code)?.packed_units || 0}
                          <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--ink3)', marginLeft: 4 }}>packs</span>
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Pack Size</div>
                        <div style={{ fontSize: 22, fontWeight: 800, fontFamily: 'var(--display)', color: 'var(--ink2)' }}>
                          {PACK_SIZE[packForm.product_code] || 1}
                          <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--ink3)', marginLeft: 4 }}>units/pk</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
                <div className="field-row">
                  <div className="field" style={{ margin: 0 }}>
                    <label>Number of Packs</label>
                    <input type="number" style={sel} value={packForm.packs} onChange={e => setPackForm(f => ({ ...f, packs: e.target.value }))} placeholder="e.g. 50" min="1" />
                  </div>
                  <div className="field" style={{ margin: 0 }}>
                    <label>Date</label>
                    <input type="date" style={sel} value={packForm.date} onChange={e => setPackForm(f => ({ ...f, date: e.target.value }))} />
                  </div>
                </div>
                {packPreview && (
                  <div style={{ background: packPreview.canPack ? 'var(--green-l)' : 'var(--red-l)', border: '1px solid ' + (packPreview.canPack ? 'var(--green)' : 'var(--red)'), borderRadius: 6, padding: '10px 14px', margin: '12px 0', fontSize: 12 }}>
                    {packPreview.canPack ? (
                      <>
                        <div style={{ fontWeight: 600, color: 'var(--kk-green)', marginBottom: 4 }}>✓ Ready to pack</div>
                        <div style={{ color: 'var(--ink2)' }}>Will use <strong>{packPreview.units} freezer units</strong> → produce <strong>{packForm.packs} packs</strong></div>
                        <div style={{ color: 'var(--ink3)', marginTop: 2 }}>Freezer after: {packPreview.freezer - packPreview.units} units · Packed after: {packPreview.packed + parseInt(packForm.packs)} packs</div>
                      </>
                    ) : (
                      <div style={{ color: 'var(--red)', fontWeight: 600 }}>✗ Not enough freezer stock. Need {packPreview.units} units, have {packPreview.freezer}.</div>
                    )}
                  </div>
                )}
                <div className="field">
                  <label>Notes (optional)</label>
                  <input type="text" style={sel} value={packForm.notes} onChange={e => setPackForm(f => ({ ...f, notes: e.target.value }))} placeholder="e.g. Saturday batch" />
                </div>
                <button className="btn btn-green btn-full" onClick={savePacking} disabled={packSaving || !packForm.product_code || !packForm.packs || (packPreview && !packPreview.canPack)}>
                  {packSaving ? 'Saving...' : '📦 Log Packing Run'}
                </button>
                {packLog.length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    {packLog.map((l, i) => <div key={i} style={{ fontSize: 11, color: 'var(--kk-green)', padding: '4px 0', borderBottom: '1px solid var(--border)' }}>✓ {l}</div>)}
                  </div>
                )}
              </div>
              {packForm.product_code && packForm.packs && packPreview?.canPack && (
                <PackagingPreview productCode={packForm.product_code} packs={parseInt(packForm.packs)} rms={rms} />
              )}
            </div>
            <div className="card">
              <div className="card-title">Recent Packing Runs</div>
              {packingRuns.length === 0
                ? <div style={{ fontSize: 12, color: 'var(--ink3)', textAlign: 'center', padding: 24 }}>No packing runs yet</div>
                : <div style={{ overflowY: 'auto', maxHeight: 600 }}>
                    {packingRuns.map((run, i) => (
                      <div key={i} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>{run.product_name || run.product_code}</div>
                          <div style={{ fontSize: 11, color: 'var(--ink3)', marginTop: 2 }}>{run.packs_produced} packs · {run.units_packed} units · {run.date}</div>
                          {run.notes && <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{run.notes}</div>}
                        </div>
                        <span className="code-tag">{run.product_code}</span>
                      </div>
                    ))}
                  </div>
              }
            </div>
          </div>
        )}

        {tab !== 'pack' && (
          <>
            {isFG ? (
              <div className="grid4" style={{ marginBottom: 16 }}>
                <div className="stat green"><div className="stat-label">{isCakes ? 'Total Cakes' : 'Total Units'}</div><div className="stat-value">{fgStats.total.toLocaleString()}</div></div>
                <div className="stat"><div className="stat-label">{isCakes ? 'Kinds' : 'SKUs'}</div><div className="stat-value">{filteredFG.length}</div></div>
                <div className="stat amber" style={{cursor:'pointer'}} onClick={() => setAlertFilter(alertFilter === 'low' ? null : 'low')}><div className="stat-label">Low Stock</div><div className="stat-value">{fgStats.low}</div></div>
                <div className="stat red" style={{cursor:'pointer'}} onClick={() => setAlertFilter(alertFilter === 'out' ? null : 'out')}><div className="stat-label">Out of Stock</div><div className="stat-value">{fgStats.out}</div></div>
              </div>
            ) : tab === 'wip' ? (
              <div className="grid4" style={{ marginBottom: 16 }}>
                <div className="stat blue"><div className="stat-label">Items</div><div className="stat-value">{wipStats.items}</div></div>
                <div className="stat green"><div className="stat-label">Showing</div><div className="stat-value">{filteredWIP.length}</div></div>
                <div className="stat amber" style={{cursor:'pointer'}} onClick={() => setAlertFilter(alertFilter === 'low' ? null : 'low')}><div className="stat-label">Low Stock</div><div className="stat-value">{wipStats.low}</div></div>
                <div className="stat red" style={{cursor:'pointer'}} onClick={() => setAlertFilter(alertFilter === 'out' ? null : 'out')}><div className="stat-label">Out of Stock</div><div className="stat-value">{wipStats.out}</div></div>
              </div>
            ) : (
              <div className="grid4" style={{ marginBottom: 16 }}>
                <div className="stat blue"><div className="stat-label">Total RMs</div><div className="stat-value">{rmStats.total}</div></div>
                <div className="stat green"><div className="stat-label">In Stock</div><div className="stat-value">{rmStats.total - rmStats.out - rmStats.low}</div></div>
                <div className="stat amber" style={{cursor:'pointer'}} onClick={() => setAlertFilter(alertFilter === 'low' ? null : 'low')}><div className="stat-label">Low Stock</div><div className="stat-value">{rmStats.low}</div></div>
                <div className="stat red" style={{cursor:'pointer'}} onClick={() => setAlertFilter(alertFilter === 'out' ? null : 'out')}><div className="stat-label">Zero Stock</div><div className="stat-value">{rmStats.out}</div></div>
              </div>
            )}

            {alertFilter && (
              <div style={{ display:'flex', alignItems:'center', gap:10, padding:'8px 14px', background:'var(--amber-l)', borderRadius:6, marginBottom:12, fontSize:12, color:'var(--amber)' }}>
                <span>⚠️ Showing low stock & out of stock only</span>
                <button onClick={() => setAlertFilter(null)} style={{ marginLeft:'auto', background:'none', border:'1px solid var(--amber)', color:'var(--amber)', borderRadius:4, padding:'2px 10px', fontSize:11, cursor:'pointer' }}>Show all</button>
              </div>
            )}

            <div className="filter-bar">
              {isCakes && <>
                {(isAdmin || isKitchen) && <button className="btn btn-green btn-sm" onClick={() => setAddCake({ code: cakeCode({ key: 'VS' }), qty: '' })}>+ Add cakes in stock</button>}
                <button className="btn btn-secondary btn-sm" onClick={() => setShowSoldOut(v => !v)}>{showSoldOut ? 'Hide sold out' : 'Show sold out'}</button>
              </>}
              {(isCakes ? [] : tab === 'fg' ? fgCategories : tab === 'wip' ? wipCategories : rmCategories).map(cat => (
                <button key={cat} className={'filter-btn ' + (catFilter===cat?'active':'')} onClick={() => setCatFilter(cat)}>{cat === 'all' ? 'All' : cat}</button>
              ))}
              <input className="search-input" placeholder={'Search ' + (isCakes?'cake':tab==='fg'?'product':tab==='wip'?'cake slab or frosting':'material') + '...'} value={search} onChange={e => setSearch(e.target.value)} />
            </div>

            {loading ? <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink3)' }}>Loading...</div> : (
              isFG ? (
                <div style={{ display: 'grid', gridTemplateColumns: selectedProduct ? '1fr 420px' : '1fr', gap: 16, alignItems: 'start' }}>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Code</th><th>{isCakes ? 'Cake' : 'Product'}</th>{!isCakes && <><th>Packed</th><th>Frozen</th></>}<th>{isCakes ? 'In stock' : 'Total'}</th><th>Status</th>
                          {(isAdmin || isKitchen) && <th></th>}
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          const grouped = []
                          const usedCodes = new Set()
                          ;(isCakes ? [] : FG_GROUPS).forEach(grp => {
                            const items = filteredFG.filter(p => grp.codes.includes(p.code) && !usedCodes.has(p.code))
                            items.forEach(p => usedCodes.add(p.code))
                            if (items.length > 0) grouped.push({ label: grp.label, items })
                          })
                          const remaining = filteredFG.filter(p => !usedCodes.has(p.code))
                          if (remaining.length > 0) grouped.push({ label: isCakes ? 'Whole Cakes' : 'Other', items: remaining })
                          if (grouped.length === 0) return <tr><td colSpan={7} style={{ textAlign:'center', padding:40, color:'var(--ink3)' }}>{isCakes ? 'No whole cakes in stock. They appear here when production is logged.' : 'No products found'}</td></tr>
                          return grouped.map(grp => [
                            <tr key={grp.label + '-header'}>
                              <td colSpan={7} style={{ background:'var(--surface2)', padding:'10px 14px', fontSize:14, letterSpacing:'1px', textTransform:'uppercase', color:'var(--ink)', fontFamily:"'Hanken Grotesk', var(--display), sans-serif", fontWeight:800, borderTop:'3px solid var(--kk-green)' }}>
                                {grp.label} <span style={{ fontWeight:400 }}>({grp.items.length})</span>
                              </td>
                            </tr>,
                            ...grp.items.map(p => {
                              const cls = p.units <= 0 ? 'red' : p.units <= p.min_stock ? 'amber' : 'green'
                              const label = p.units <= 0 ? '🔴 OUT' : p.units <= p.min_stock ? '⚠️ LOW' : '✅ OK'
                              const isSelected = selectedProduct === p.code
                              const frozenUnits = p.freezer_units ?? p.units
                              const packedPacks = p.packed_units ?? 0
                              const packSize = PACK_SIZE[p.code] || 1
                              return (
                                <tr key={p.code} onClick={() => setSelectedProduct(isSelected ? null : p.code)}
                                  style={{ cursor: 'pointer', background: isSelected ? 'var(--surface2)' : '' }}>
                                  <td><span className="code-tag">{p.code}</span></td>
                                  <td style={{ fontWeight: 500 }}>{p.name}</td>
                                  {!isCakes && <>
                                  <td style={{ color: 'var(--blue)', fontWeight: 600 }}>{packedPacks} <span style={{ fontWeight: 400, color: 'var(--ink3)', fontSize: 11 }}>packs of {packSize} ({packedPacks * packSize} units)</span></td>
                                  <td style={{ color: 'var(--kk-green)', fontWeight: 600 }}>
                                    {(() => { const f = frozenDisplay(p.code, frozenUnits); return <>{f.qty} <span style={{ fontWeight: 400, color: 'var(--ink3)', fontSize: 11 }}>{f.label}{f.label !== 'units' ? ' (' + frozenUnits + ' units)' : ''}</span></> })()}
                                  </td>
                                  </>}
                                  <td style={{ fontWeight: 600, color: 'var(--' + cls + ')' }}>{p.units}{isCakes && <span style={{ fontWeight: 400, color: 'var(--ink3)', fontSize: 11 }}> {p.units === 1 ? 'cake' : 'cakes'}</span>}</td>
                                  <td><span className={'badge badge-' + cls}>{label}</span></td>
                                  {(isAdmin || isKitchen) && <td><button onClick={e => { e.stopPropagation(); setEditItem(p); setEditVal(String(p.units)); setEditFreezerVal(String(p.freezer_units ?? p.units)); setEditPackedVal(String(p.packed_units ?? 0)); }} className="btn btn-secondary btn-sm">edit</button></td>}
                                </tr>
                              )
                            })
                          ])
                        })()}
                      </tbody>
                    </table>
                  </div>

                  {selectedProduct && (
                    <div className="card" style={{ position: 'sticky', top: 16, maxHeight: 'calc(100vh - 120px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12, flexShrink: 0 }}>
                        <div>
                          <div className="card-title" style={{ margin: 0 }}><span className="code-tag">{selectedProduct}</span> History</div>
                          {selectedProductData && (
                            <div style={{ marginTop: 8, display: 'flex', gap: 16 }}>
                              {!isCakes && <>
                              <div>
                                <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Packed</div>
                                <div style={{ fontSize: 24, fontFamily: 'var(--display)', fontWeight: 800, color: 'var(--blue)', lineHeight: 1 }}>{selectedProductData.packed_units ?? 0}</div>
                                <div style={{ fontSize: 10, color: 'var(--ink3)' }}>packs of {PACK_SIZE[selectedProduct] || 1}</div>
                              </div>
                              <div>
                                <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Frozen</div>
                                <div style={{ fontSize: 24, fontFamily: 'var(--display)', fontWeight: 800, color: 'var(--kk-green)', lineHeight: 1 }}>
                                  {frozenDisplay(selectedProduct, selectedProductData.freezer_units).qty}
                                </div>
                                <div style={{ fontSize: 10, color: 'var(--ink3)' }}>{frozenDisplay(selectedProduct, selectedProductData.freezer_units).label}</div>
                              </div>
                              </>}
                              <div>
                                <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Total</div>
                                <div style={{ fontSize: 24, fontFamily: 'var(--display)', fontWeight: 800, color: 'var(--ink2)', lineHeight: 1 }}>{selectedProductData.units}</div>
                                <div style={{ fontSize: 10, color: 'var(--ink3)' }}>units</div>
                              </div>
                            </div>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          {DATE_RANGES.map(r => <button key={r.days} style={btnStyle(dateRange === r.days)} onClick={() => setDateRange(r.days)}>{r.label}</button>)}
                          <button onClick={() => setSelectedProduct(null)} style={{ background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--ink3)' }}>×</button>
                        </div>
                      </div>
                      {weekSummary && (
                        <div style={{ background: 'var(--surface2)', borderRadius: 6, padding: '10px 14px', marginBottom: 12, flexShrink: 0 }}>
                          <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)', marginBottom: 6 }}>This Week (since Mon {weekSummary.monday})</div>
                          <div style={{ fontSize: 12, color: 'var(--ink2)', marginBottom: 8 }}>
                            Started Monday with <strong>{weekSummary.opening}</strong> units
                            {' · '}<span style={{ color: 'var(--kk-green)' }}>+{weekSummary.produced} manufactured</span>
                            {' · '}<span style={{ color: 'var(--red)' }}>−{weekSummary.dispatched} dispatched</span>
                            {weekSummary.adjCount > 0 && <>{' · '}<span style={{ color: 'var(--amber)' }}>{weekSummary.adjNet >= 0 ? '+' : ''}{weekSummary.adjNet} manual corrections</span></>}
                            {' · '}now <strong>{weekSummary.current}</strong>
                            {(() => { const f = frozenDisplay(selectedProduct, weekSummary.current); return f.label !== 'units' ? <> units (<strong>{f.qty}</strong> {f.label})</> : null })()}
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <div>
                              <div style={{ fontSize: 10, color: 'var(--ink3)', marginBottom: 4 }}>🏭 Manufacturing runs this week</div>
                              {weekSummary.producedRows.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None yet</div>
                                : (
                                  <div style={{ maxHeight: 260, overflowY: 'auto', paddingRight: 4 }}>
                                    {weekSummary.producedRows.map((p, i) => (
                                      <div key={i} style={{ fontSize: 11, padding: '3px 0', borderBottom: '1px solid var(--border)' }}>
                                        <span style={{ color: 'var(--kk-green)', fontWeight: 600 }}>+{p.output_units}</span> units · {p.date}
                                      </div>
                                    ))}
                                  </div>
                                )
                              }
                            </div>
                            <div>
                              <div style={{ fontSize: 10, color: 'var(--ink3)', marginBottom: 4 }}>📋 Dispatches this week</div>
                              {weekSummary.dispatchRows.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None yet</div>
                                : (
                                  <div style={{ maxHeight: 260, overflowY: 'auto', paddingRight: 4 }}>
                                    {weekSummary.dispatchRows.map((d, i) => (
                                      <div key={i} style={{ fontSize: 11, padding: '3px 0', borderBottom: '1px solid var(--border)' }}>
                                        <span style={{ color: 'var(--red)', fontWeight: 600 }}>−{d.units_dispatched}</span> units{d.viaCode ? ` (${d.viaCode})` : ''} · {d.dispatches?.customer_name || '—'} · {dispDateLabel(d)}
                                      </div>
                                    ))}
                                  </div>
                                )
                              }
                              {weekSummary.preEnteredRows.length > 0 && (
                                <div style={{ marginTop: 6 }}>
                                  <div style={{ fontSize: 10, color: 'var(--ink3)', marginBottom: 2 }}>Entered before Monday (already out of Monday's stock, not counted)</div>
                                  {weekSummary.preEnteredRows.map((d, i) => (
                                    <div key={i} style={{ fontSize: 11, padding: '3px 0', borderBottom: '1px solid var(--border)', color: 'var(--ink3)' }}>
                                      −{d.units_dispatched} units{d.viaCode ? ` (${d.viaCode})` : ''} · {d.dispatches?.customer_name || '—'} · {dispDateLabel(d)}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                      {historyLoading ? <div style={{ textAlign: 'center', padding: 24, color: 'var(--ink3)' }}>Loading...</div> : (
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12, overflow: 'hidden', flex: 1 }}>
                          <div>
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>🏭 Productions</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 520px)', paddingRight: 4 }}>
                              {productHistory.productions.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : productHistory.productions.map((p, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600, color: 'var(--green)' }}>+{p.output_units} units</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{p.date} · {p.input_qty} {p.input_type}</div>
                                    {p.notes && <div style={{ fontSize: 10, color: 'var(--ink3)' }}>{p.notes}</div>}
                                  </div>
                                ))
                              }
                            </div>
                          </div>
                          <div>
                            {/* Packing runs — lets you see at a glance whether freezer stock
                                actually got packed (e.g. auto-pack during a dispatch can silently
                                skip if there wasn't enough freezer stock to cover it) vs. just
                                assumed. "Auto-packed for dispatch" entries come from Dispatch;
                                anything else was packed manually here in Inventory. */}
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>📦 Packed</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 520px)', paddingRight: 4 }}>
                              {productHistory.packed.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : productHistory.packed.map((r, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600, color: 'var(--blue)' }}>{r.packs_produced} packs ({r.units_packed} units)</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{r.date}{r.notes ? ' · ' + r.notes : ''}</div>
                                  </div>
                                ))
                              }
                            </div>
                          </div>
                          <div>
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>📋 Dispatches</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 520px)', paddingRight: 4 }}>
                              {productHistory.dispatches.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : productHistory.dispatches.map((d, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600, color: 'var(--red)' }}>-{d.units_dispatched} units</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink2)' }}>{d.dispatches?.customer_name}</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{dispDateLabel(d)} · {d.qty} {d.viaCode ? `${d.viaCode} ` : ''}{d.dispatch_type}</div>
                                  </div>
                                ))
                              }
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : tab === 'wip' ? (
                <div style={{ display: 'grid', gridTemplateColumns: selectedWIP ? '1fr 420px' : '1fr', gap: 16, alignItems: 'start' }}>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Code</th><th>Item</th><th>Stock</th><th>Type</th><th>Status</th>
                          {(isAdmin || isKitchen) && <th></th>}
                        </tr>
                      </thead>
                      <tbody>
                        {filteredWIP.length === 0 && (
                          <tr><td colSpan={6} style={{ fontSize: 12, color: 'var(--ink3)', padding: 24, textAlign: 'center' }}>No cake slabs or fillings match this filter.</td></tr>
                        )}
                        {(() => {
                          const usedCodes = new Set()
                          const groups = []
                          WIP_GROUPS.slice(0,-1).forEach(grp => {
                            const items = filteredWIP.filter(p => grp.match(p) && !usedCodes.has(p.code))
                            items.forEach(p => usedCodes.add(p.code))
                            if (items.length > 0) groups.push({ label: grp.label, items })
                          })
                          const others = filteredWIP.filter(p => !usedCodes.has(p.code))
                          if (others.length > 0) groups.push({ label: WIP_GROUPS[WIP_GROUPS.length-1].label, items: others })
                          return groups.map(grp => [
                            <tr key={grp.label + '-header'}>
                              <td colSpan={6} style={{ background:'var(--surface2)', padding:'10px 14px', fontSize:14, letterSpacing:'1px', textTransform:'uppercase', color:'var(--ink)', fontFamily:"'Hanken Grotesk', var(--display), sans-serif", fontWeight:800, borderTop:'3px solid var(--kk-green)' }}>
                                {grp.label} <span style={{ fontWeight:400 }}>({grp.items.length})</span>
                              </td>
                            </tr>,
                            ...grp.items.map(p => {
                              const cls = p.units <= 0 ? 'red' : p.units <= p.min_stock ? 'amber' : 'green'
                              const label = p.units <= 0 ? '🔴 OUT' : p.units <= p.min_stock ? '⚠️ LOW' : '✅ OK'
                              const isSelected = selectedWIP === p.code
                              const unitLabel = p.wip_unit === 'ea' ? 'ea' : 'g'
                              return (
                                <tr key={p.code} onClick={() => setSelectedWIP(isSelected ? null : p.code)}
                                  style={{ cursor: 'pointer', background: isSelected ? 'var(--surface2)' : '' }}>
                                  <td><span className="code-tag">{p.code}</span></td>
                                  <td style={{ fontWeight: 500 }}>{p.name}</td>
                                  <td style={{ fontWeight: 600, color: 'var(--' + cls + ')' }}>{p.units?.toLocaleString()} <span style={{ fontWeight: 400, color: 'var(--ink3)', fontSize: 11 }}>{unitLabel}</span></td>
                                  <td style={{ fontSize: 11, color: 'var(--ink3)' }}>{p.wip_unit === 'ea' ? 'cake slab' : 'batch component'}</td>
                                  <td><span className={'badge badge-' + cls}>{label}</span></td>
                                  {(isAdmin || isKitchen) && <td><button onClick={e => { e.stopPropagation(); setEditItem(p); setEditVal(String(p.units)); }} className="btn btn-secondary btn-sm">edit</button></td>}
                                </tr>
                              )
                            })
                          ])
                        })()}
                      </tbody>
                    </table>
                  </div>

                  {selectedWIP && (
                    <div className="card" style={{ position: 'sticky', top: 16, maxHeight: 'calc(100vh - 120px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12, flexShrink: 0 }}>
                        <div>
                          <div className="card-title" style={{ margin: 0 }}><span className="code-tag">{selectedWIP}</span></div>
                          <div style={{ marginTop: 8, fontSize: 24, fontFamily: 'var(--display)', fontWeight: 800, color: 'var(--kk-green)' }}>
                            {products.find(p=>p.code===selectedWIP)?.units?.toLocaleString()} <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--ink3)' }}>{products.find(p=>p.code===selectedWIP)?.wip_unit === 'ea' ? 'ea' : 'g'} in stock</span>
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          {DATE_RANGES.map(r => <button key={r.days} style={btnStyle(dateRange === r.days)} onClick={() => setDateRange(r.days)}>{r.label}</button>)}
                          <button onClick={() => setSelectedWIP(null)} style={{ background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--ink3)' }}>×</button>
                        </div>
                      </div>
                      {historyLoading ? <div style={{ textAlign: 'center', padding: 24, color: 'var(--ink3)' }}>Loading...</div> : (
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, overflow: 'hidden', flex: 1 }}>
                          <div>
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>🏭 Produced</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 380px)', paddingRight: 4 }}>
                              {wipHistory.productions.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : wipHistory.productions.map((p, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600, color: 'var(--green)' }}>+{p.output_units} {products.find(x=>x.code===selectedWIP)?.wip_unit === 'ea' ? 'ea' : 'g'}</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{p.date} · {p.input_qty} {p.input_type}</div>
                                    {p.notes && <div style={{ fontSize: 10, color: 'var(--ink3)' }}>{p.notes}</div>}
                                  </div>
                                ))
                              }
                            </div>
                          </div>
                          <div>
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>🧁 Used In</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 380px)', paddingRight: 4 }}>
                              {wipHistory.usedIn.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>Not used in any finished good yet</div>
                                : wipHistory.usedIn.map((u, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600 }}><span className="code-tag" style={{ fontSize: 10 }}>{u.code}</span> {u.name}</div>
                                    {u.qty != null && <div style={{ fontSize: 11, color: 'var(--ink3)' }}>uses {u.qty} {u.unit} per unit</div>}
                                  </div>
                                ))
                              }
                              <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', margin: '14px 0 8px', fontFamily: 'var(--mono)' }}>➖ Consumed</div>
                              {(wipHistory.consumed || []).length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : wipHistory.consumed.map((c, i) => {
                                  const wu = products.find(x=>x.code===selectedWIP)?.wip_unit === 'ea' ? 'ea' : 'g'
                                  const q = wu === 'ea' ? Math.round(c.qty * 100) / 100 : Math.round(c.qty)
                                  return (
                                    <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                      <div style={{ fontWeight: 600, color: 'var(--red, #b3412f)' }}>−{q} {wu}</div>
                                      <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{c.date} · {c.made} {c.code}</div>
                                    </div>
                                  )
                                })
                              }
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: selectedRM ? '1fr 420px' : '1fr', gap: 16, alignItems: 'start' }}>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Raw Material</th><th>Category</th><th>Stock</th><th>Unit</th>
                          <th>Supplier</th><th>Status</th>
                          {isAdmin && <th>$/Unit</th>}
                          {(isAdmin || isKitchen) && <th></th>}
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          const usedNames = new Set()
                          const groups = []
                          RM_GROUPS.slice(0,-1).forEach(grp => {
                            const items = filteredRM.filter(r => grp.match(r) && !usedNames.has(r.name))
                            items.forEach(r => usedNames.add(r.name))
                            if (items.length > 0) groups.push({ label: grp.label, items })
                          })
                          const others = filteredRM.filter(r => !usedNames.has(r.name))
                          if (others.length > 0) groups.push({ label: 'Other', items: others })
                          return groups.map(grp => [
                            <tr key={grp.label + '-header'}>
                              <td colSpan={10} style={{ background:'var(--surface2)', padding:'10px 14px', fontSize:14, letterSpacing:'1px', textTransform:'uppercase', color:'var(--ink)', fontFamily:"'Hanken Grotesk', var(--display), sans-serif", fontWeight:800, borderTop:'3px solid var(--kk-green)' }}>
                                {grp.label} <span style={{ fontWeight:400 }}>({grp.items.length})</span>
                              </td>
                            </tr>,
                            ...grp.items.map(r => {
                          const cls = r.stock <= 0 ? 'red' : r.stock <= r.min_stock ? 'amber' : 'green'
                          const label = r.stock <= 0 ? '🔴 OUT' : r.stock <= r.min_stock ? '⚠️ LOW' : '✅ OK'
                          const isSelected = selectedRM === r.name
                          const disp = displayStock(r.name, r.stock)
                          return (
                            <tr key={r.name} onClick={() => setSelectedRM(isSelected ? null : r.name)}
                              style={{ cursor: 'pointer', background: isSelected ? 'var(--surface2)' : '' }}>
                              <td style={{ fontWeight: 500 }}>{r.name}</td>
                              <td><span style={{ fontSize: 10, color: 'var(--ink3)' }}>{r.category}</span></td>
                              <td style={{ fontWeight: 600, color: 'var(--' + cls + ')' }}>
                                {disp ? (
                                  <span>
                                    {disp.value} <span style={{ fontWeight: 400, color: 'var(--ink3)', fontSize: 11 }}>{disp.unit}</span>
                                    <div style={{ fontSize: 10, color: 'var(--ink3)', fontWeight: 400 }}>{disp.raw.toLocaleString()}g</div>
                                  </span>
                                ) : r.stock?.toFixed(3)}
                              </td>
                              <td style={{ color: 'var(--ink3)' }}>{disp ? disp.unit : r.unit}</td>
                              <td style={{ fontSize: 11 }}>{r.supplier}</td>
                              <td><span className={'badge badge-' + cls}>{label}</span></td>
                              {isAdmin && <td style={{ color: 'var(--ink3)' }}>{r.price_per_unit > 0 ? '$' + r.price_per_unit.toFixed(2) : '—'}</td>}
                              {(isAdmin || isKitchen) && <td><button onClick={e => { e.stopPropagation(); setEditItem(r); setEditVal(String(r.stock)); }} className="btn btn-secondary btn-sm">edit</button></td>}
                            </tr>
                          )
                            })
                          ])
                        })()}
                      </tbody>
                    </table>
                  </div>

                  {selectedRM && (
                    <div className="card" style={{ position: 'sticky', top: 16, maxHeight: 'calc(100vh - 120px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12, flexShrink: 0 }}>
                        <div>
                          <div className="card-title" style={{ margin: 0, fontSize: 12 }}>{selectedRM}</div>
                          {selectedRMData && (() => {
                            const disp = displayStock(selectedRM, selectedRMData.stock)
                            return (
                              <div style={{ marginTop: 8 }}>
                                <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)' }}>Current Stock</div>
                                {disp ? (
                                  <>
                                    <div style={{ fontSize: 32, fontFamily: 'var(--display)', fontWeight: 800, color: selectedRMData.stock <= 0 ? 'var(--red)' : selectedRMData.stock <= selectedRMData.min_stock ? 'var(--amber)' : 'var(--kk-green)', lineHeight: 1 }}>
                                      {disp.value} <span style={{ fontSize: 14, fontWeight: 400, color: 'var(--ink3)' }}>{disp.unit}</span>
                                    </div>
                                    <div style={{ fontSize: 11, color: 'var(--ink3)', marginTop: 2 }}>{disp.raw.toLocaleString()}g · {disp.detail}</div>
                                  </>
                                ) : (
                                  <div style={{ fontSize: 28, fontFamily: 'var(--display)', fontWeight: 800, color: selectedRMData.stock <= 0 ? 'var(--red)' : selectedRMData.stock <= selectedRMData.min_stock ? 'var(--amber)' : 'var(--kk-green)', lineHeight: 1 }}>
                                    {selectedRMData.stock?.toFixed(2)} <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--ink3)' }}>{selectedRMData.unit}</span>
                                  </div>
                                )}
                              </div>
                            )
                          })()}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          {DATE_RANGES.map(r => <button key={r.days} style={btnStyle(dateRange === r.days)} onClick={() => setDateRange(r.days)}>{r.label}</button>)}
                          <button onClick={() => setSelectedRM(null)} style={{ background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--ink3)' }}>×</button>
                        </div>
                      </div>
                      {rmWeekSummary && !historyLoading && (
                        <div style={{ background: 'var(--surface2)', borderRadius: 6, padding: '10px 14px', marginBottom: 12, flexShrink: 0 }}>
                          <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)', marginBottom: 6 }}>This Week (since Fri morning {rmWeekSummary.friday})</div>
                          <div style={{ fontSize: 12, color: 'var(--ink2)', marginBottom: 8 }}>
                            Friday morning: <strong>{showRMAmt(rmWeekSummary.opening)}</strong>
                            {' · '}<span style={{ color: 'var(--kk-green)' }}>+{showRMAmt(rmWeekSummary.received)} received</span>
                            {' · '}<span style={{ color: 'var(--red)' }}>−{showRMAmt(rmWeekSummary.used)} used</span>
                            {rmWeekSummary.adjCount > 0 && <>{' · '}<span style={{ color: 'var(--amber)' }}>{rmWeekSummary.adjNet >= 0 ? '+' : ''}{showRMAmt(rmWeekSummary.adjNet)} corrections</span></>}
                            {' · '}now <strong>{showRMAmt(rmWeekSummary.current)}</strong>
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <div>
                              <div style={{ fontSize: 10, color: 'var(--ink3)', marginBottom: 4 }}>📥 Received this week</div>
                              {rmWeekSummary.receivedRows.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None yet</div>
                                : (
                                  <div style={{ maxHeight: 160, overflowY: 'auto', paddingRight: 4 }}>
                                    {rmWeekSummary.receivedRows.map((s, i) => (
                                      <div key={i} style={{ fontSize: 11, padding: '3px 0', borderBottom: '1px solid var(--border)' }}>
                                        <span style={{ color: 'var(--kk-green)', fontWeight: 600 }}>+{s.qty_received}</span> {s.unit} · {s.supplier || '—'} · {s.date}
                                      </div>
                                    ))}
                                  </div>
                                )
                              }
                            </div>
                            <div>
                              <div style={{ fontSize: 10, color: 'var(--ink3)', marginBottom: 4 }}>🏭 Used in production this week</div>
                              {rmWeekSummary.usedRows.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None yet</div>
                                : (
                                  <div style={{ maxHeight: 160, overflowY: 'auto', paddingRight: 4 }}>
                                    {rmWeekSummary.usedRows.map((p, i) => (
                                      <div key={i} style={{ fontSize: 11, padding: '3px 0', borderBottom: '1px solid var(--border)' }}>
                                        <span style={{ color: 'var(--red)', fontWeight: 600 }}>−{p.rmQty != null ? Number(p.rmQty.toFixed(2)) : '?'}</span> {p.rmUnit} · {p.product_code} · {p.date}
                                      </div>
                                    ))}
                                  </div>
                                )
                              }
                            </div>
                          </div>
                        </div>
                      )}
                      {historyLoading ? <div style={{ textAlign: 'center', padding: 24, color: 'var(--ink3)' }}>Loading...</div> : (
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, overflow: 'hidden', flex: 1 }}>
                          <div>
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>📥 Sourced</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 320px)', paddingRight: 4 }}>
                              {rmHistory.sourcing.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : rmHistory.sourcing.map((s, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600, color: 'var(--green)' }}>+{s.qty_received} {s.unit}</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink2)' }}>{s.supplier}</div>
                                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{s.date}{s.batch_number ? ' · Lot ' + s.batch_number : ''}</div>
                                    {isAdmin && s.cost > 0 && <div style={{ fontSize: 10, color: 'var(--ink3)' }}>${s.cost.toFixed(2)}</div>}
                                  </div>
                                ))
                              }
                            </div>
                          </div>
                          <div>
                            <div style={{ fontSize: 10, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 8, fontFamily: 'var(--mono)' }}>🏭 Used In</div>
                            <div style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 320px)', paddingRight: 4 }}>
                              {rmHistory.used.length === 0
                                ? <div style={{ fontSize: 11, color: 'var(--ink3)' }}>None in period</div>
                                : rmHistory.used.map((p, i) => (
                                  <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                                    <div style={{ fontWeight: 600 }}><span className="code-tag" style={{ fontSize: 10 }}>{p.product_code}</span></div>
                                    <div style={{ fontSize: 11, color: 'var(--green)' }}>+{p.output_units} units{p.rejected_units > 0 ? ' (+' + p.rejected_units + ' rejected)' : ''}</div>
                                    {p.rmQty != null && <div style={{ fontSize: 11, color: 'var(--ink2)' }}>used {Number(p.rmQty.toFixed(2))} {p.rmUnit}</div>}
                                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{p.date}</div>
                                  </div>
                                ))
                              }
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            )}
          </>
        )}
      </div>

      {addCake && (
        <div className="modal-bg" onClick={e => e.target === e.currentTarget && setAddCake(null)}>
          <div className="modal">
            <button className="modal-close" onClick={() => setAddCake(null)}>×</button>
            <div className="modal-title">ADD CAKES IN STOCK</div>
            <div style={{ fontSize: 12, color: 'var(--ink3)', marginBottom: 12 }}>For cakes already in the freezer. Newly made cakes go through Production, which also deducts the slabs, filling and frosting.</div>
            <CakeBuilder pickCake code={addCake.code} onChange={code => setAddCake(a => ({ ...a, code }))} stock={products.find(p => p.code === menuCode(addCake.code))?.units || 0} />
            <div className="field"><label>How many do you have in total?</label>
              <input type="number" min="0" value={addCake.qty} onChange={e => setAddCake(a => ({ ...a, qty: e.target.value }))} style={{ fontSize: 20, textAlign: 'center' }} />
            </div>
            <button className="btn btn-primary btn-full" onClick={saveAddCake}>Save count</button>
          </div>
        </div>
      )}

      {editItem && (
        <div className="modal-bg" onClick={e => e.target === e.currentTarget && setEditItem(null)}>
          <div className="modal">
            <button className="modal-close" onClick={() => setEditItem(null)}>×</button>
            <div className="modal-title">EDIT STOCK</div>
            <div style={{ background: 'var(--surface2)', padding: 14, borderRadius: 3, marginBottom: 16 }}>
              <div style={{ fontSize: 10, color: 'var(--ink3)', letterSpacing: 1, textTransform: 'uppercase' }}>{editItem.code || editItem.name}</div>
              <div style={{ fontSize: 12, color: 'var(--ink2)', marginTop: 2 }}>{editItem.name || editItem.code}</div>
              <div style={{ fontFamily: 'var(--display)', fontSize: 28, marginTop: 4 }}>{(isFG||tab==='wip')?editItem.units:editItem.stock} {tab==='rm'?editItem.unit:(tab==='wip'?(editItem.wip_unit==='ea'?'ea':'g'):isCakes?'cakes':'units')}</div>
            </div>
            {isCakes ? (
              <div className="field"><label>Cakes in stock</label>
                <input type="number" value={editVal} onChange={e => setEditVal(e.target.value)} step="1" style={{ fontSize: 20, textAlign: 'center' }} autoFocus />
              </div>
            ) : tab === 'fg' ? (() => {
              const ps = PACK_SIZE[editItem.code] || 1
              const freezer = parseFloat(editFreezerVal) || 0
              const packed = parseFloat(editPackedVal) || 0
              const total = freezer + (packed * ps)
              return (
                <div>
                  <div className="field-row" style={{ marginBottom: 12 }}>
                    <div className="field" style={{ margin: 0 }}>
                      <label>Freezer Units</label>
                      <input type="number" value={editFreezerVal} onChange={e => { setEditFreezerVal(e.target.value); const f = parseFloat(e.target.value)||0; setEditVal(String(f + (parseFloat(editPackedVal)||0) * ps)) }} style={{ fontSize: 16, textAlign: 'center' }} autoFocus />
                    </div>
                    <div className="field" style={{ margin: 0 }}>
                      <label>Packed Packs</label>
                      <input type="number" value={editPackedVal} onChange={e => { setEditPackedVal(e.target.value); const pk = parseFloat(e.target.value)||0; setEditVal(String((parseFloat(editFreezerVal)||0) + pk * ps)) }} style={{ fontSize: 16, textAlign: 'center' }} />
                    </div>
                  </div>
                  <div style={{ background: 'var(--surface2)', borderRadius: 6, padding: '10px 14px', marginBottom: 12, fontSize: 12 }}>
                    <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)', marginBottom: 4 }}>Total Units (auto-calculated)</div>
                    <div style={{ fontSize: 28, fontFamily: 'var(--display)', fontWeight: 800, color: 'var(--kk-green)' }}>{total}</div>
                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{freezer} freezer + ({packed} packs × {ps} u/pk) = {total}</div>
                  </div>
                </div>
              )
            })() : tab === 'wip' ? (
              <div className="field"><label>New Stock ({editItem.wip_unit === 'ea' ? 'cake slabs' : 'grams'})</label>
                <input type="number" value={editVal} onChange={e => setEditVal(e.target.value)} step={editItem.wip_unit === 'ea' ? '1' : '0.1'} style={{ fontSize: 20, textAlign: 'center' }} autoFocus />
              </div>
            ) : (() => {
              const disp = displayStock(editItem.name, editItem.stock)
              return (
                <div>
                  {disp && (
                    <div style={{ background: 'var(--surface2)', borderRadius: 6, padding: '10px 14px', marginBottom: 12, fontSize: 12 }}>
                      <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--mono)', marginBottom: 4 }}>Enter in grams — displays as {disp.unit}</div>
                      <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{disp.detail}</div>
                    </div>
                  )}
                  <div className="field"><label>New Stock{editItem.unit ? ' (' + editItem.unit + ')' : ''}</label>
                    <input type="number" value={editVal} onChange={e => setEditVal(e.target.value)} step="0.001" style={{ fontSize: 20, textAlign: 'center' }} autoFocus />
                  </div>
                  {disp && editVal && !isNaN(parseFloat(editVal)) && (
                    <div style={{ fontSize: 12, color: 'var(--ink3)', marginBottom: 12 }}>
                      = {(parseFloat(editVal) / disp.divisor).toFixed(2)} {disp.unit}
                    </div>
                  )}
                </div>
              )
            })()}
            <div className="field"><label>Reason</label>
              <input type="text" value={editReason} onChange={e => setEditReason(e.target.value)} placeholder="e.g. Physical count correction" />
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn btn-primary btn-full" onClick={saveEdit}>Save</button>
              <button className="btn btn-secondary" onClick={() => setEditItem(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function PackagingPreview({ productCode, packs, rms }) {
  const [items, setItems] = useState([])
  useEffect(() => {
    async function load() {
      const { data } = await supabase.from('packaging_bom').select('*').eq('product_code', productCode)
      setItems(data || [])
    }
    load()
  }, [productCode])
  if (!items.length) return null
  return (
    <div className="card" style={{ marginTop: 0 }}>
      <div className="card-title">📋 Packaging to be used</div>
      {items.map((item, i) => {
        const qty = item.qty_per_pack * packs
        const rm = rms.find(r => r.name.toLowerCase() === item.material_name.toLowerCase())
        const hasStock = rm ? rm.stock >= qty : null
        return (
          <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
            <div>
              <div style={{ fontWeight: 500 }}>{item.material_name}</div>
              <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{qty} {item.unit} · ${(item.cost_per_unit * qty).toFixed(2)}</div>
            </div>
            {rm !== undefined && (
              <span style={{ fontSize: 11, fontWeight: 600, color: hasStock ? 'var(--kk-green)' : 'var(--red)' }}>
                {hasStock ? '✓ ' + rm.stock + ' in stock' : '✗ Only ' + (rm?.stock || 0) + ' in stock'}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
