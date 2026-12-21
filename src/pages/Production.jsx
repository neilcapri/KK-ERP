import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
// WIP cake-layer "slabs" — inventory (products.units/freezer_units) for these
// is tracked in SLABS (whole count, wip_unit stays 'ea'), same as Custom Cake's
// layer WIPs. The BOM for each is stored per-gram-of-finished-slab (see the
// 2026-09-15 rescale), so grams only enter the picture as a multiplier when
// figuring out how much raw material one batch actually used — never for what
// gets added to stock. Quantity entered in Log Batch = number of slabs/trays
// made, full stop; this map is consulted only inside the RM-deduction math.
// Single shared copy — see lib/wipCosting.js — so Production, Inventory, and
// Costing can never drift out of sync on these weights again.
import { SLAB_WEIGHT_G } from '../lib/wipCosting'
// Raw-material name aliases — e.g. "Hazelnut Flour" isn't its own stocked
// item, it's ground in-house from "Hazelnuts", so lookups here need to
// resolve to the real tracked stock. Single shared copy — see
// lib/rawMaterialAlias.js — so Production and Costing never drift apart.
import { resolveRMName } from '../lib/rawMaterialAlias'
import { PACK_SIZE, TRAY_YIELD, LOG_YIELD, CAKE_YIELD, BATCH_YIELD, loadProductConfig } from '../lib/productConfig'

// Tray / log / cake yields and pack sizes now live in the products table (units_per_pack,
// tray_yield, log_yield, cake_yield) — see lib/productConfig.js. Edit them there, not here.

const REJECTION_REASONS = ['Burnt', 'Undercooked', 'Damaged', 'Packaging Defect', 'Failed QC', 'Other']

// ── Custom Cake configurator ─────────────────────────────────
// "Custom Cake" (product code CSTCK, $60) has no fixed recipe — its WIP mix
// changes with what the customer picked in Orders (slab flavor / size / layer
// count / frosting flavor). Every other cake in the system has one static set
// of `bom` rows for its product_code; CSTCK deliberately has NONE — instead,
// whichever WIP layer + frosting the kitchen actually used gets deducted
// directly here, computed from the same 4 choices captured on the order.
// Layer + frosting codes below are Paleo-line WIP SKUs (confirmed against the
// live products table on 2026-09-12) — the only line with both 6" and 9"
// layer stock. Update these maps here if that ever changes.
const CUSTOM_CAKE_CODE = 'CSTCK'
// "Cupcake Frosting" (product code CUPFROST) — a simple flat-rate labour
// product, $1/cupcake, logged just like any other batch. No BOM/RM check
// needed (no bom rows exist for it) and no per-batch config like Custom
// Cake — the flat rate lives on the product row itself (production_value =
// 1) so the normal valueForEntry()/productionValueFor() lookup already
// prices it correctly with zero extra code. This constant only drives the
// friendly display label below.
const CUPCAKE_FROSTING_CODE = 'CUPFROST'
const CAKE_SLAB_OPTIONS = ['Chocolate', 'Vanilla', 'KLR']
const CAKE_SIZE_OPTIONS = ['6', '9']
const CAKE_LAYER_OPTIONS = ['2', '3', '4']
const CAKE_FROSTING_OPTIONS = ['Chocolate', 'Vanilla Paleo', 'Vanilla Keto', 'Cream Cheese', 'Truffle Cream']
// Display names for frosting values (the stored value stays the same so old
// production tags still parse). 'Vanilla Paleo' is the maple sugar frosting.
const CAKE_FROSTING_LABELS = { Chocolate: 'Chocolate Ganache', 'Vanilla Paleo': 'Maple Sugar (Paleo Frosting)' }
const CAKE_FILLING_OPTIONS = ['None', 'Strawberry Jam', 'Raspberry Jam', 'Hazelnut']
// Named cakes — picking one pre-fills slab / filling / frosting. `frostings`
// lists the allowed frostings; the first is the default.
const CAKE_FLAVOURS = [
  { name: 'Vanilla Strawberry',   slab: 'Vanilla',   filling: 'Strawberry Jam', frostings: ['Vanilla Paleo'] },
  { name: 'Vanilla Raspberry',    slab: 'Vanilla',   filling: 'Raspberry Jam',  frostings: ['Vanilla Paleo'] },
  { name: 'Chocolate Hazelnut',   slab: 'Chocolate', filling: 'Hazelnut',       frostings: ['Chocolate'] },
  { name: 'Chocolate Raspberry',  slab: 'Chocolate', filling: 'Raspberry Jam',  frostings: ['Chocolate', 'Vanilla Paleo'] },
  { name: 'Chocolate Strawberry', slab: 'Chocolate', filling: 'Strawberry Jam', frostings: ['Chocolate', 'Vanilla Paleo'] },
  { name: 'Chocolate Truffle',    slab: 'Chocolate', filling: 'None',           frostings: ['Truffle Cream'] },
]
const DEFAULT_CAKE_CONFIG = { slab: 'Chocolate', size: '6', layers: '2', frosting: 'Chocolate', filling: 'None', flavour: '' }

const CAKE_LAYER_WIP = {
  'Chocolate-6': 'WIPPCCKE6', 'Chocolate-9': 'WIPPCCKE9',
  'Vanilla-6': 'WIPPVCKE6', 'Vanilla-9': 'WIPPVCKE9',
  // KLR only exists as a 6" layer WIP — no 9" code — so 'KLR-9' is deliberately
  // left unmapped; the existing "no WIP code mapped" warning below covers it.
  'KLR-6': 'WIPKLRCKE6',
}
const CAKE_FROSTING_WIP = {
  Chocolate: 'WIPPGANACHE', 'Vanilla Paleo': 'WIPPFROST', 'Vanilla Keto': 'WIPKFROST', 'Cream Cheese': 'WIPCRECHEFR', 'Truffle Cream': 'WIPTRCR',
}
const CAKE_FILLING_WIP = {
  'Strawberry Jam': 'WIPPSJAM', 'Raspberry Jam': 'WIPPRJAM', Hazelnut: 'WIPNotella',
}

// Frosting: 6" 250g, 9" 500g for 2 layers, plus half that per extra layer.
function frostingGramsFor(size, layers) {
  const base = size === '9' ? 500 : 250
  const perExtra = size === '9' ? 250 : 125
  const extraLayers = Math.max(0, (parseInt(layers) || 2) - 2)
  return base + extraLayers * perExtra
}

// Filling (jam / hazelnut): 6" 150g, 9" 250g per cake.
function fillingGramsFor(size) {
  return size === '9' ? 250 : 150
}

// Returns the WIP components (code/qty/unit/label) a batch of `qty` custom
// cakes with this config needs — used both to deduct on save and to restore
// on delete, so the two stay perfectly symmetric.
function customCakeWipNeeds(cfg, qty) {
  const layers = parseInt(cfg.layers) || 2
  const layerCode = CAKE_LAYER_WIP[cfg.slab + '-' + cfg.size]
  const frostingCode = CAKE_FROSTING_WIP[cfg.frosting]
  const needs = []
  // Layer WIP stock is tracked in whole slabs (wip_unit 'ea') — a cake needs
  // `layers` discrete slabs of that code, deducted 1:1 regardless of the
  // slab's gram weight (grams only matter inside that WIP's own RM recipe).
  if (layerCode) needs.push({ code: layerCode, qty: layers * qty, unit: 'ea', label: cfg.slab + ' ' + cfg.size + '" Layer' })
  else needs.push({ code: null, qty: 0, unit: 'ea', label: cfg.slab + ' ' + cfg.size + '" Layer (no WIP code mapped)' })
  if (frostingCode) needs.push({ code: frostingCode, qty: frostingGramsFor(cfg.size, layers) * qty, unit: 'g', label: cfg.frosting + ' Frosting' })
  else needs.push({ code: null, qty: 0, unit: 'g', label: cfg.frosting + ' Frosting (no WIP code mapped)' })
  if (cfg.filling && cfg.filling !== 'None') {
    const fillingCode = CAKE_FILLING_WIP[cfg.filling]
    if (fillingCode) needs.push({ code: fillingCode, qty: fillingGramsFor(cfg.size) * qty, unit: 'g', label: cfg.filling + ' Filling' })
    else needs.push({ code: null, qty: 0, unit: 'g', label: cfg.filling + ' Filling (no WIP code mapped)' })
  }
  return needs
}

// WIP stock (slabs, jams, frostings, fillings) lives in products.units. Every
// WIP stock move also writes the same value to freezer_units — otherwise
// logging a new WIP batch (which rebuilt units from freezer_units) silently
// undid every deduction made since the last batch.
async function setWIPStock(code, newUnits) {
  return supabase.from('products').update({ units: newUnits, freezer_units: newUnits }).eq('code', code)
}

function buildCakeTag(cfg) {
  // filling + flavour were added 2026-11; older tags have only 4 fields and
  // still parse (filling defaults to None).
  return '[CAKE:' + cfg.slab + '|' + cfg.size + '|' + cfg.layers + '|' + cfg.frosting + '|' + (cfg.filling || 'None') + '|' + (cfg.flavour || '') + ']'
}
function parseCakeTag(notes) {
  const m = /^\[CAKE:([^|\]]+)\|([^|\]]+)\|([^|\]]+)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|([^|\]]*))?\]/.exec(notes || '')
  if (!m) return null
  return { slab: m[1], size: m[2], layers: m[3], frosting: m[4], filling: m[5] || 'None', flavour: m[6] || '' }
}

// Case/whitespace-insensitive raw material lookup — BOM.rm_name is free text and can
// drift from raw_materials.name (e.g. "Pecans" vs "Pecan"), which made supabase's exact
// `.eq('name', ...)` matches silently miss and skip the deduction entirely.
function findRM(rmRows, name) {
  if (!name) return null
  // Resolve aliased ingredient names (e.g. "Hazelnut Flour" → "Hazelnuts")
  // before matching, so every deduction/restore/availability-check call
  // site below picks up the real tracked raw material automatically.
  const key = resolveRMName(name).trim().toLowerCase()
  return (rmRows || []).find(r => (r.name || '').trim().toLowerCase() === key) || null
}

// Convert a BOM quantity (recorded in the BOM line's own unit, e.g. "gms"/"ml"/"ea")
// into whatever unit that raw material's stock is actually tracked in (raw_materials.unit,
// e.g. "g"/"kg"/"L"). Previously every RM deduction blindly did qty/1000 assuming
// "recipe qty is grams, stock is kg" — true for most materials, but wrong (by 1000x) for
// any RM whose stock happens to be tracked in grams instead of kg, and meaningless for one
// tracked by volume (L) when the recipe was entered in mass (g).
// Returns null when the recipe unit and stock unit are different *kinds* of measurement
// (mass vs. volume) — that can't be converted without knowing the ingredient's density, so
// callers must treat null as "can't safely deduct, needs a human to fix the unit" rather
// than silently guessing.
function convertBomQty(qty, bomUnit, rmUnit) {
  const bu = (bomUnit || '').trim().toLowerCase()
  const ru = (rmUnit || '').trim().toLowerCase()
  const MASS = { g: 1, gm: 1, gms: 1, gram: 1, grams: 1, kg: 1000, kgs: 1000, kilogram: 1000, kilograms: 1000 }
  const VOL  = { ml: 1, mls: 1, millilitre: 1, millilitres: 1, milliliter: 1, milliliters: 1, l: 1000, lt: 1000, litre: 1000, litres: 1000, liter: 1000, liters: 1000 }
  if (bu === 'ea' || ru === 'ea' || !bu || !ru) return qty
  if (bu in MASS && ru in MASS) return qty * MASS[bu] / MASS[ru]
  if (bu in VOL && ru in VOL) return qty * VOL[bu] / VOL[ru]
  return null
}

function packsDisplay(code, units) {
  if (code === CUSTOM_CAKE_CODE) return units + ' custom cake' + (units === 1 ? '' : 's')
  if (code === CUPCAKE_FROSTING_CODE) return units + ' cupcake' + (units === 1 ? '' : 's') + ' frosted'
  const ps = PACK_SIZE[code]
  if (!ps || !units) return units + ' units'
  const packs = Math.round(units / ps)
  return units + ' units = ' + packs + ' packs'
}

function sellableQty(code, units) {
  const ps = PACK_SIZE[code]
  if (!ps || !units) return units
  return Math.round(units / ps)
}

function productionValueFor(prod) {
  if (!prod) return 0
  return prod.production_value != null ? parseFloat(prod.production_value) : (parseFloat(prod.price_per_pack) || 0)
}

// Custom Cake's price depends on size + layers, not a single fixed price_per_pack
// on the product row — so its per-batch value is stored directly on the
// production entry itself (productions.value_override, set in saveProduction)
// and preferred here over the generic products-table lookup everywhere a
// production entry's dollar value is displayed.
const CAKE_PRICE = { '6-2': 15, '6-3': 20, '6-4': 30, '9-2': 20, '9-3': 30, '9-4': 40 }
function priceForCake(size, layers) {
  return CAKE_PRICE[size + '-' + layers] ?? (size === '9' ? 20 : 15)
}
function valueForEntry(h, prod) {
  if (h.value_override != null) return parseFloat(h.value_override) || 0
  return sellableQty(h.product_code, h.output_units) * productionValueFor(prod)
}

export default function Production() {
  const { profile, isAdmin } = useAuth()
  const [view, setView] = useState('log')
  const [products, setProducts] = useState([])
  const [schedule, setSchedule] = useState([])
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [showScheduleModal, setShowScheduleModal] = useState(false)
  const [showEditModal, setShowEditModal] = useState(false)
  const [editingSchedule, setEditingSchedule] = useState(null)
  const [rmWarnings, setRmWarnings] = useState([])
  const [scheduleRMWarnings, setScheduleRMWarnings] = useState([])
  const [editRMWarnings, setEditRMWarnings] = useState([])
  const [log, setLog] = useState([])
  const [deletingId, setDeletingId] = useState(null)
  const [selectedSchedDates, setSelectedSchedDates] = useState(new Set())
  const [rmList, setRmList] = useState([])
  const [rmUsageForm, setRmUsageForm] = useState({ date: new Date().toISOString().split('T')[0], rm_name: '', quantity: '', unit: 'kg', notes: '' })
  const [rmUsageLog, setRmUsageLog] = useState([])
  const [savingRM, setSavingRM] = useState(false)
  const [historySearchCode, setHistorySearchCode] = useState('')
  const [historySearchResults, setHistorySearchResults] = useState(null)
  const [historySearchLoading, setHistorySearchLoading] = useState(false)
  const [cakeConfig, setCakeConfig] = useState(DEFAULT_CAKE_CONFIG)
  // Running-balance RM/WIP projection across the whole open schedule —
  // { byId: { [scheduleId]: warns[] }, summary: [...] } — see projectSchedule().
  const [schedProjection, setSchedProjection] = useState(null)

  const [form, setForm] = useState({
    date: new Date().toISOString().split('T')[0],
    code: '', inputType: 'units', inputQty: '', outputUnits: '',
    rejectedUnits: '', rejectionReason: '', notes: ''
  })
  const [schedForm, setSchedForm] = useState({ scheduled_date: '', product_code: '', planned_input: '', input_type: 'trays', notes: '' })
  const [editForm, setEditForm] = useState({ scheduled_date: '', product_code: '', planned_input: '', input_type: 'trays', notes: '' })

  useEffect(() => { loadData() }, [])

  async function loadData() {
    setLoading(true)
    await loadProductConfig()
    const [p, s, h, rm] = await Promise.all([
      supabase.from('products').select('code,name,category,price_per_pack,production_value,active').order('code'),
      supabase.from('production_schedule').select('*').order('scheduled_date').limit(50),
      supabase.from('productions').select('*').order('date', { ascending: false }).order('created_at', { ascending: false }).limit(100),
      supabase.from('raw_materials').select('name,stock,unit').order('name'),
    ])
    setProducts(p.data || [])
    setSchedule(s.data || [])
    setHistory(h.data || [])
    setRmList(rm.data || [])
    setLoading(false)
  }

  function calcOutput(code, inputType, qty) {
    const q = parseFloat(qty) || 0
    if (inputType === 'batches' && BATCH_YIELD[code]) return Math.round(q * BATCH_YIELD[code])
    if (inputType === 'trays' && TRAY_YIELD[code]) return Math.round(q * TRAY_YIELD[code])
    if (inputType === 'logs' && LOG_YIELD[code]) return Math.round(q * LOG_YIELD[code])
    if (inputType === 'logs') return Math.round(q * 10)
    if (inputType === 'cakes' && CAKE_YIELD[code]) return Math.round(q * CAKE_YIELD[code])
    if (inputType === '6inch' || inputType === '9inch') return Math.round(q)
    // 'grams' is a straight 1:1 passthrough — used for WIP products (frosting,
    // ganache, jam, etc.) tracked by weight rather than by piece count.
    if (inputType === 'grams') return Math.round(q)
    return Math.round(q)
  }

  // Re-project whenever the schedule changes (add/edit/delete/status) or the
  // Schedule tab is opened, so balances always reflect current stock.
  useEffect(() => { if (view === 'schedule') projectSchedule() }, [schedule, view])

  // ── Schedule RM projection (running balance) ──────────────────
  // Walks every open (planned / in_progress) scheduled batch in date order and
  // deducts its BOM from a running balance — so a later batch sees what earlier
  // batches will already have used, instead of each row being checked against
  // today's full stock in isolation.
  // Mirrors saveProduction exactly: one BOM level only (a WIP line consumes WIP
  // units, a raw line consumes raw_materials.stock), slab codes scaled by
  // SLAB_WEIGHT_G, and a scheduled WIP batch ADDS its output to that WIP's
  // balance for anything scheduled after it. Completed batches are already in
  // stock, cancelled ones never happen — both are skipped.
  async function projectSchedule() {
    const { data: sched } = await supabase.from('production_schedule').select('*')
      .in('status', ['planned', 'in_progress']).order('scheduled_date')
    const open = sched || []
    if (!open.length) { setSchedProjection({ byId: {}, summary: [] }); return }
    const codes = [...new Set(open.map(s => s.product_code))]
    const [{ data: bomRows }, { data: wipProds }, { data: rms }] = await Promise.all([
      supabase.from('bom').select('product_code,rm_name,qty_per_unit,component_type,wip_code,unit').in('product_code', codes),
      supabase.from('products').select('code,name,units').eq('category', 'WIP'),
      supabase.from('raw_materials').select('name,stock,unit'),
    ])
    const wipMap = {}
    ;(wipProds || []).forEach(w => { wipMap[w.code.toLowerCase()] = w })
    const bomBy = {}
    ;(bomRows || []).forEach(b => { (bomBy[b.product_code] = bomBy[b.product_code] || []).push(b) })

    // Same date: WIP batches first, so a WIP made that day is available to
    // the products that use it. Otherwise keep the schedule's own order.
    const ordered = open.map((s, i) => ({ s, i })).sort((a, b) =>
      a.s.scheduled_date.localeCompare(b.s.scheduled_date) ||
      ((wipMap[a.s.product_code.toLowerCase()] ? 0 : 1) - (wipMap[b.s.product_code.toLowerCase()] ? 0 : 1)) ||
      a.i - b.i
    ).map(x => x.s)

    // Balance ledger, keyed 'rm:<name>' / 'wip:<code>'
    const ledger = {}
    function entry(key, label, start, unit, isWip, dec) {
      if (!ledger[key]) ledger[key] = { label, start, bal: start, min: start, unit, isWip, dec, firstShort: null, need: 0, unitUnset: unit == null }
      else if (ledger[key].unitUnset && unit != null) Object.assign(ledger[key], { unit, dec, unitUnset: false })
      return ledger[key]
    }
    function consume(e, need, s) {
      const before = e.bal
      e.bal -= need
      e.need += need
      if (e.bal < e.min) e.min = e.bal
      if (e.bal < -1e-9 && !e.firstShort) e.firstShort = { date: s.scheduled_date, code: s.product_code }
      if (e.bal < -1e-9) {
        const fmt = v => v.toFixed(e.dec) + e.unit
        return {
          rm: e.label + (e.isWip ? ' [WIP]' : ' [RM]'), isWip: e.isWip,
          needed: fmt(need), have: fmt(Math.max(0, before)),
          short: shortBy(need, Math.max(0, before), e.dec, e.unit),
          stockToday: Math.abs(before - e.start) > 1e-9 ? fmt(e.start) : null,
        }
      }
      return null
    }

    const byId = {}
    for (const s of ordered) {
      const warns = []
      const out = parseFloat(s.planned_output) || calcOutput(s.product_code, s.input_type, s.planned_input)
      if (s.product_code === CUSTOM_CAKE_CODE) {
        warns.push({ info: 'Custom cake — WIP checked at Run (depends on cake config)' })
      } else {
        const rmMultiplier = SLAB_WEIGHT_G[s.product_code] ? out * SLAB_WEIGHT_G[s.product_code] : out
        for (const item of (bomBy[s.product_code] || [])) {
          if (!item.rm_name) continue
          const wipProduct = wipMap[item.rm_name.toLowerCase()]
          const wipCode = item.component_type === 'wip' ? item.wip_code : (wipProduct ? wipProduct.code : null)
          const need = (parseFloat(item.qty_per_unit) || 0) * rmMultiplier
          if (wipCode) {
            const wip = wipProduct || (wipProds || []).find(w => w.code === wipCode)
            if (!wip) continue
            const ea = item.unit === 'ea'
            const e = entry('wip:' + wip.code, wip.name || wip.code, parseFloat(wip.units) || 0, ea ? ' ea' : 'g', true, ea ? 2 : 0)
            const w = consume(e, need, s)
            if (w) warns.push(w)
          } else {
            const rm = findRM(rms, item.rm_name)
            if (!rm) { warns.push({ rm: item.rm_name + ' [RM]', needed: need.toFixed(3) + ' ' + (item.unit || ''), have: 'no match in Raw Materials', isWip: false }); continue }
            const qty = convertBomQty(need, item.unit, rm.unit)
            if (qty == null) { warns.push({ rm: item.rm_name + ' [RM]', needed: need + ' ' + (item.unit || '?'), have: (rm.stock ?? 0) + ' ' + (rm.unit || '?') + ' — units mismatch', isWip: false }); continue }
            const e = entry('rm:' + rm.name, rm.name, parseFloat(rm.stock) || 0, ' ' + (rm.unit || ''), false, 3)
            const w = consume(e, qty, s)
            if (w) warns.push(w)
          }
        }
      }
      // A scheduled WIP batch tops up that WIP for later batches.
      const selfWip = wipMap[s.product_code.toLowerCase()]
      if (selfWip) {
        // Unit label is filled in by whichever later batch consumes it.
        const e = entry('wip:' + selfWip.code, selfWip.name || selfWip.code, parseFloat(selfWip.units) || 0, null, true, 0)
        e.bal += out
      }
      byId[s.id] = warns
    }

    const summary = Object.values(ledger).filter(e => e.firstShort).map(e => ({
      label: e.label + (e.isWip ? ' [WIP]' : ''),
      stock: e.start.toFixed(e.dec) + e.unit,
      need: e.need.toFixed(e.dec) + e.unit,
      short: (-e.min).toFixed(e.dec) + e.unit,
      date: e.firstShort.date, code: e.firstShort.code,
    })).sort((a, b) => a.date.localeCompare(b.date) || a.label.localeCompare(b.label))

    setSchedProjection({ byId, summary })
  }

  async function searchProductHistory(code) {
    setHistorySearchCode(code)
    if (!code) { setHistorySearchResults(null); return }
    setHistorySearchLoading(true)
    const { data } = await supabase.from('productions').select('*')
      .eq('product_code', code)
      .order('date', { ascending: false })
      .order('created_at', { ascending: false })
    setHistorySearchResults(data || [])
    setHistorySearchLoading(false)
  }

  async function getWIPCodes() {
    const { data } = await supabase.from('products').select('code,name,units').eq('category', 'WIP')
    return data || []
  }

  async function flattenToRM(productCode, multiplier, wipCodes, visited = new Set()) {
    if (visited.has(productCode)) return {}
    visited.add(productCode)
    const { data: bom } = await supabase.from('bom').select('rm_name,qty_per_unit,unit').eq('product_code', productCode)
    if (!bom?.length) return {}
    const rmNeeds = {}
    for (const item of bom) {
      if (!item.rm_name) continue
      const wipProduct = wipCodes.find(w => w.code.toLowerCase() === item.rm_name.toLowerCase())
      if (wipProduct) {
        let wipMultiplier = multiplier
        if (item.unit === 'ea') {
          wipMultiplier = multiplier * item.qty_per_unit
        } else {
          const { data: wipBom } = await supabase.from('bom').select('qty_per_unit,unit').eq('product_code', wipProduct.code)
          const wipYield = (wipBom || []).reduce((s, i) => s + (i.unit === 'ml' ? 0 : (parseFloat(i.qty_per_unit) || 0)), 0)
          wipMultiplier = wipYield > 0 ? multiplier * (item.qty_per_unit / wipYield) : multiplier
        }
        const subNeeds = await flattenToRM(wipProduct.code, wipMultiplier, wipCodes, visited)
        for (const [name, need] of Object.entries(subNeeds)) {
          if (!rmNeeds[name]) rmNeeds[name] = { qty: 0, unit: need.unit }
          rmNeeds[name].qty += need.qty
        }
      } else {
        const qty = item.qty_per_unit * multiplier
        if (!rmNeeds[item.rm_name]) rmNeeds[item.rm_name] = { qty: 0, unit: item.unit }
        rmNeeds[item.rm_name].qty += qty
      }
    }
    return rmNeeds
  }

  async function checkRM(code, outputUnits, cakeConfigOverride) {
    if (code === CUSTOM_CAKE_CODE) {
      const cfg = cakeConfigOverride || cakeConfig
      const needs = customCakeWipNeeds(cfg, outputUnits)
      const wipCodes = await getWIPCodes()
      const warns = []
      for (const need of needs) {
        if (!need.code) { warns.push({ rm: need.label, needed: '—', have: 'no WIP code mapped — check CAKE_LAYER_WIP/CAKE_FROSTING_WIP', isWip: true }); continue }
        const wip = wipCodes.find(w => w.code === need.code)
        const have = wip?.units || 0
        const unitLabel = need.unit === 'ea' ? ' ea' : 'g'
        if (!wip || have < need.qty) {
          warns.push({ rm: (wip?.name || need.label) + ' [WIP]', needed: need.qty.toFixed(0) + unitLabel, have: (wip ? have.toFixed(0) + unitLabel : 'code ' + need.code + ' not found'), short: wip ? shortBy(need.qty, have, 0, unitLabel) : null, isWip: true })
        }
      }
      return warns
    }
    const wipCodes = await getWIPCodes()
    // These 12 WIP "slab" codes have quantity entered = number of slabs/trays,
    // but their own BOM is stored per-gram-of-finished-slab — so raw-material
    // math needs grams (qty × slab weight), even though outputUnits itself
    // (used further down for stock) stays as the plain slab count.
    const rmMultiplier = SLAB_WEIGHT_G[code] ? outputUnits * SLAB_WEIGHT_G[code] : outputUnits
    const { data: bom } = await supabase.from('bom').select('rm_name,qty_per_unit,component_type,wip_code,unit').eq('product_code', code)
    if (!bom?.length) return []
    const warns = []
    for (const item of bom) {
      if (!item.rm_name) continue
      const wipProduct = wipCodes.find(w => w.code.toLowerCase() === item.rm_name.toLowerCase())
      if (wipProduct || item.component_type === 'wip') {
        const wip = wipProduct || wipCodes.find(w => w.code === item.wip_code)
        if (!wip) continue
        const needed = item.qty_per_unit * rmMultiplier
        const have = wip.units || 0
        const unitLabel = item.unit === 'ea' ? ' ea' : 'g'
        if (have < needed) {
          warns.push({ rm: (wip.name || item.rm_name) + ' [WIP]', needed: needed.toFixed(item.unit === 'ea' ? 2 : 0) + unitLabel, have: have.toFixed(item.unit === 'ea' ? 2 : 0) + unitLabel, short: shortBy(needed, have, item.unit === 'ea' ? 2 : 0, unitLabel), isWip: true })
        }
      }
    }
    const rmNeeds = await flattenToRM(code, rmMultiplier, wipCodes)
    const rmNames = Object.keys(rmNeeds)
    if (rmNames.length > 0) {
      const { data: stocks } = await supabase.from('raw_materials').select('name,stock,unit')
      for (const [rmName, need] of Object.entries(rmNeeds)) {
        const rm = findRM(stocks, rmName)
        if (!rm) {
          warns.push({ rm: rmName + ' [RM]', needed: need.qty.toFixed(3) + ' ' + (need.unit || ''), have: 'no match in Raw Materials — check name spelling', isWip: false })
          continue
        }
        const neededInRMUnit = convertBomQty(need.qty, need.unit, rm.unit)
        if (neededInRMUnit == null) {
          warns.push({ rm: rmName + ' [RM]', needed: need.qty.toFixed(3) + ' ' + (need.unit || '?'), have: (rm.stock ?? 0) + ' ' + (rm.unit || '?') + ' — units don\'t match, needs review', isWip: false })
        } else if (rm.stock < neededInRMUnit) {
          warns.push({ rm: rmName + ' [RM]', needed: neededInRMUnit.toFixed(3) + ' ' + (rm.unit || ''), have: (rm.stock || 0).toFixed(3) + ' ' + (rm.unit || ''), short: shortBy(neededInRMUnit, rm.stock, 3, ' ' + (rm.unit || '')), isWip: false })
        }
      }
    }
    return warns
  }

  async function handleCodeChange(code) {
    // Custom Cake's "input" is just a headcount, not trays/loaves/etc.
    const forcedType = code === CUSTOM_CAKE_CODE ? 'units' : form.inputType
    setForm(f => ({ ...f, code, inputType: forcedType }))
    if (code === CUSTOM_CAKE_CODE) setCakeConfig(DEFAULT_CAKE_CONFIG)
    if (code && form.inputQty) {
      const out = calcOutput(code, forcedType, form.inputQty)
      setForm(f => ({ ...f, outputUnits: String(out) }))
      const warns = await checkRM(code, out, code === CUSTOM_CAKE_CODE ? DEFAULT_CAKE_CONFIG : undefined)
      setRmWarnings(warns)
    }
  }

  // Recalculate output with the NEW type — the old onChange re-used the
  // previous inputType from state, so switching type kept the old output.
  async function handleInputTypeChange(inputType) {
    setForm(f => ({ ...f, inputType }))
    if (form.code && form.inputQty) {
      const out = calcOutput(form.code, inputType, form.inputQty)
      setForm(f => ({ ...f, outputUnits: String(out) }))
      if (out > 0) setRmWarnings(await checkRM(form.code, out))
    }
  }

  async function handleQtyChange(qty) {
    setForm(f => ({ ...f, inputQty: qty }))
    if (form.code) {
      const out = calcOutput(form.code, form.inputType, qty)
      setForm(f => ({ ...f, outputUnits: String(out) }))
      if (out > 0) {
        const warns = await checkRM(form.code, out)
        setRmWarnings(warns)
      }
    }
  }

  // Updates one cake-config dropdown and immediately re-checks WIP stock
  // against the merged selection (not the stale pre-update state).
  function applyCakeFlavour(name) {
    const f = CAKE_FLAVOURS.find(x => x.name === name)
    const merged = f
      ? { ...cakeConfig, flavour: f.name, slab: f.slab, filling: f.filling, frosting: f.frostings[0] }
      : { ...cakeConfig, flavour: '' }
    setCakeConfig(merged)
    if (form.code === CUSTOM_CAKE_CODE && form.outputUnits) {
      checkRM(form.code, parseInt(form.outputUnits) || 0, merged).then(setRmWarnings)
    }
  }

  function updateCakeConfig(field, val) {
    const merged = { ...cakeConfig, [field]: val }
    setCakeConfig(merged)
    if (form.code === CUSTOM_CAKE_CODE && form.outputUnits) {
      checkRM(form.code, parseInt(form.outputUnits) || 0, merged).then(setRmWarnings)
    }
  }

  // Products made by the mixer batch (BATCH_YIELD) default to 'batches';
  // switching away from one drops back to trays.
  function defaultInputType(code, current) {
    if (BATCH_YIELD[code]) return 'batches'
    return current === 'batches' ? 'trays' : current
  }

  async function handleSchedProductChange(code) {
    const input_type = defaultInputType(code, schedForm.input_type)
    setSchedForm(f => ({ ...f, product_code: code, input_type }))
    if (code && schedForm.planned_input) {
      const out = calcOutput(code, input_type, schedForm.planned_input)
      const warns = await checkRM(code, out)
      setScheduleRMWarnings(warns)
    }
  }

  async function handleSchedQtyChange(qty) {
    setSchedForm(f => ({ ...f, planned_input: qty }))
    if (schedForm.product_code) {
      const out = calcOutput(schedForm.product_code, schedForm.input_type, qty)
      if (out > 0) {
        const warns = await checkRM(schedForm.product_code, out)
        setScheduleRMWarnings(warns)
      }
    }
  }

  async function handleEditProductChange(code) {
    const input_type = defaultInputType(code, editForm.input_type)
    setEditForm(f => ({ ...f, product_code: code, input_type }))
    if (code && editForm.planned_input) {
      const out = calcOutput(code, input_type, editForm.planned_input)
      const warns = await checkRM(code, out)
      setEditRMWarnings(warns)
    }
  }

  async function handleEditQtyChange(qty) {
    setEditForm(f => ({ ...f, planned_input: qty }))
    if (editForm.product_code) {
      const out = calcOutput(editForm.product_code, editForm.input_type, qty)
      if (out > 0) {
        const warns = await checkRM(editForm.product_code, out)
        setEditRMWarnings(warns)
      }
    }
  }

  function openEditModal(s) {
    setEditingSchedule(s)
    setEditForm({ scheduled_date: s.scheduled_date, product_code: s.product_code, planned_input: String(s.planned_input), input_type: s.input_type, notes: s.notes || '' })
    setEditRMWarnings([])
    setShowEditModal(true)
  }

  async function saveEdit() {
    const { scheduled_date, product_code, planned_input, input_type, notes } = editForm
    if (!scheduled_date || !product_code) { alert('Please fill in date and product.'); return }
    const { data: p } = await supabase.from('products').select('name').eq('code', product_code).single()
    const planned_output = calcOutput(product_code, input_type, planned_input)
    const { error } = await supabase.from('production_schedule').update({
      scheduled_date, product_code, product_name: p?.name || product_code,
      planned_input: parseFloat(planned_input) || 0, input_type, planned_output, notes,
    }).eq('id', editingSchedule.id)
    if (error) { alert('Update failed: ' + error.message); return }
    setShowEditModal(false); setEditingSchedule(null); setEditRMWarnings([])
    loadData()
  }

  function addLog(msg, type = '') {
    setLog(l => [...l, { msg, type, time: new Date().toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }])
  }

  async function saveProduction() {
    const { code, date, inputType, inputQty, outputUnits, rejectedUnits, rejectionReason, notes } = form
    if (!code || !inputQty || !outputUnits) { alert('Please fill in all fields.'); return }
    const totalOutput = parseInt(outputUnits)
    const rejected = parseInt(rejectedUnits) || 0
    const goodUnits = totalOutput - rejected

    if (rejected > totalOutput) { alert('Rejected units cannot exceed total output.'); return }
    if (rejected > 0 && !rejectionReason) { alert('Please select a rejection reason.'); return }

    addLog('Saving ' + code + ': ' + totalOutput + ' total, ' + rejected + ' rejected, ' + goodUnits + ' good...')

    // ── RM deducted for TOTAL output (you used those ingredients) ──
    const { data: prod } = await supabase.from('products')
      .select('units,name,freezer_units,packed_units,category').eq('code', code).single()
    const ps = PACK_SIZE[code] || 1
    const isWipProduct = prod?.category === 'WIP'
    const currentFreezer = isWipProduct ? (prod?.units ?? 0) : (prod?.freezer_units ?? prod?.units ?? 0)
    const currentPacked = prod?.packed_units ?? 0

    // ── Freezer gets GOOD units only ──
    const newFreezer = currentFreezer + goodUnits
    const newTotal = isWipProduct ? newFreezer : newFreezer + (currentPacked * ps)
    await supabase.from('products').update({ freezer_units: newFreezer, units: newTotal }).eq('code', code)
    addLog('✓ Freezer updated: +' + goodUnits + ' good units' + (rejected > 0 ? ' (' + rejected + ' rejected)' : '') + ' → ' + newFreezer + ' frozen', 'ok')

    // ── Deduct BOM for TOTAL output ──
    // Custom Cake has no static bom rows — deduct the WIP layer + frosting
    // that matches whatever slab/size/layers/frosting was actually configured.
    if (code === CUSTOM_CAKE_CODE) {
      const needs = customCakeWipNeeds(cakeConfig, totalOutput)
      const wipCodes = await getWIPCodes()
      let wipCount = 0
      const missedWip = []
      for (const need of needs) {
        if (!need.code) { missedWip.push(need.label); continue }
        const wip = wipCodes.find(w => w.code === need.code)
        if (!wip) { missedWip.push(need.label + ' (code ' + need.code + ' not found)'); continue }
        // No floor at 0 — if stock is insufficient, this goes negative on purpose
        // so shortages are visible instead of silently hidden.
        await setWIPStock(need.code, (wip.units || 0) - need.qty)
        wipCount++
      }
      addLog('✓ ' + wipCount + ' WIP component(s) deducted for ' + totalOutput + ' custom cake(s) — ' + cakeConfig.slab + ' ' + cakeConfig.size + '" · ' + cakeConfig.layers + ' layers · ' + cakeConfig.frosting + ' frosting' + (cakeConfig.filling && cakeConfig.filling !== 'None' ? ' · ' + cakeConfig.filling + ' filling' : ''), 'ok')
      if (missedWip.length) addLog('⚠️ Could not deduct: ' + missedWip.join(', ') + ' — check CAKE_LAYER_WIP/CAKE_FROSTING_WIP against the products table.', 'warn')
    } else {
      // Same grams-for-RM-only split as checkRM above: these 12 slab codes get
      // their raw-material deduction scaled by slab weight, but the stock
      // update above (freezer_units/units) already used totalOutput as the
      // plain slab count, which is correct and untouched.
      const rmMultiplier = SLAB_WEIGHT_G[code] ? totalOutput * SLAB_WEIGHT_G[code] : totalOutput
      const { data: bom } = await supabase.from('bom').select('rm_name,qty_per_unit,component_type,wip_code,unit').eq('product_code', code)
      if (bom?.length) {
        const { data: wipProds } = await supabase.from('products').select('code,name,units').eq('category', 'WIP')
        const wipMap = {}
        ;(wipProds || []).forEach(w => { wipMap[w.code.toLowerCase()] = w })
        const { data: allRMs } = await supabase.from('raw_materials').select('name,stock,unit')
        let rmCount = 0, wipCount = 0
        const missedRM = []
        const unitMismatchRM = []
        for (const item of bom) {
          if (!item.rm_name) continue
          const wipProduct = wipMap[item.rm_name.toLowerCase()]
          const wipCode = item.component_type === 'wip' ? item.wip_code : (wipProduct ? wipProduct.code : null)
          if (wipCode) {
            const wip = wipProduct || (wipProds || []).find(w => w.code === wipCode)
            if (wip) {
              const deductQty = item.qty_per_unit * rmMultiplier
              // No floor at 0 — a shortage should show as a negative balance, not vanish.
              await setWIPStock(wipCode, (wip.units || 0) - deductQty)
              wipCount++
            }
          } else {
            const rm = findRM(allRMs, item.rm_name)
            if (!rm) { missedRM.push(item.rm_name); continue }
            const deductQty = convertBomQty(item.qty_per_unit * rmMultiplier, item.unit, rm.unit)
            if (deductQty == null) {
              unitMismatchRM.push(item.rm_name + ' (recipe: ' + (item.unit || '?') + ' vs stock: ' + (rm.unit || '?') + ')')
              continue
            }
            // No floor at 0 — a shortage should show as a negative balance, not vanish.
            await supabase.from('raw_materials').update({ stock: rm.stock - deductQty }).eq('name', rm.name)
            rmCount++
          }
        }
        addLog('✓ ' + rmCount + ' RMs' + (wipCount ? ' + ' + wipCount + ' WIP' : '') + ' deducted for ' + totalOutput + ' units (full batch)', 'ok')
        if (missedRM.length) {
          addLog('⚠️ No Raw Materials match for: ' + missedRM.join(', ') + ' — stock NOT deducted. Check spelling against the Raw Materials list.', 'warn')
        }
        if (unitMismatchRM.length) {
          addLog('⚠️ Unit mismatch, stock NOT deducted for: ' + unitMismatchRM.join(', ') + ' — fix the recipe unit or the Raw Material\'s tracked unit in Supabase.', 'warn')
        }
      }
    }

    // Custom Cake's config gets folded into notes as a parseable tag (no schema
    // change needed) so deleteProduction can reverse the exact same WIP amounts.
    const finalNotes = code === CUSTOM_CAKE_CODE ? (buildCakeTag(cakeConfig) + (notes ? ' ' + notes : '')) : notes
    // Custom Cake's price depends on size + layers (see CAKE_PRICE), not a single
    // fixed price_per_pack on the product — store the real dollar value for THIS
    // batch directly on the entry so History/Dashboard show the correct amount
    // instead of a flat per-unit guess. Needs `alter table productions add column
    // value_override numeric;` run once in Supabase — see chat for the exact SQL.
    const valueOverride = code === CUSTOM_CAKE_CODE ? priceForCake(cakeConfig.size, cakeConfig.layers) * goodUnits : null

    await supabase.from('productions').insert({
      date, product_code: code, product_name: prod?.name || code,
      input_qty: parseFloat(inputQty), input_type: inputType,
      output_units: goodUnits,
      rejected_units: rejected || 0,
      rejection_reason: rejected > 0 ? rejectionReason : null,
      notes: finalNotes, created_by_name: profile?.name,
      value_override: valueOverride
    })
    await supabase.from('activity').insert({
      type: 'production',
      title: code + ': +' + goodUnits + ' units frozen' + (rejected > 0 ? ' (' + rejected + ' rejected)' : ''),
      description: inputQty + ' ' + inputType + ' · ' + (prod?.name) + (rejected > 0 ? ' · ' + rejectionReason : ''),
      created_by_name: profile?.name
    })
    addLog('✓ Production saved!', 'ok')
    setForm({ date: new Date().toISOString().split('T')[0], code: '', inputType: 'units', inputQty: '', outputUnits: '', rejectedUnits: '', rejectionReason: '', notes: '' })
    setCakeConfig(DEFAULT_CAKE_CONFIG)
    setRmWarnings([])
    loadData()
  }

  async function deleteProduction(h) {
    if (!window.confirm('Delete production entry for ' + h.product_code + ' (+' + h.output_units + ' units) on ' + h.date + '?\n\nThis will reverse the stock change.')) return
    setDeletingId(h.id)
    try {
      const { data: prod } = await supabase.from('products')
        .select('units,freezer_units,packed_units,category').eq('code', h.product_code).single()
      if (prod) {
        const ps = PACK_SIZE[h.product_code] || 1
        const isWipProduct = prod.category === 'WIP'
        // Reverse good units only (output_units already excludes rejected)
        const newFreezer = isWipProduct
          ? (prod.units ?? 0) - h.output_units
          : Math.max(0, (prod.freezer_units ?? prod.units ?? 0) - h.output_units)
        const packedUnits = isWipProduct ? 0 : (prod.packed_units ?? 0)
        const newTotal = newFreezer + (packedUnits * ps)
        await supabase.from('products').update({ freezer_units: newFreezer, units: newTotal }).eq('code', h.product_code)
      }
      const totalForRM = (h.output_units || 0) + (h.rejected_units || 0)
      // Mirror saveProduction's rmMultiplier exactly — for the 12 slab/tray WIP
      // codes, totalForRM is a slab COUNT but the BOM is stored per gram, so the
      // restore has to scale up by the slab weight the same way the original
      // deduction did. Without this, deleting a production entry for one of
      // these codes restores only a tiny fraction of what was actually taken.
      const rmMultiplier = SLAB_WEIGHT_G[h.product_code] ? totalForRM * SLAB_WEIGHT_G[h.product_code] : totalForRM
      if (h.product_code === CUSTOM_CAKE_CODE) {
        // No static bom rows for Custom Cake — recover the config from the
        // [CAKE:...] tag saveProduction wrote into notes, and restore the
        // exact same WIP amounts that same config would deduct.
        const cfg = parseCakeTag(h.notes)
        if (cfg) {
          const needs = customCakeWipNeeds(cfg, totalForRM)
          const wipCodes = await getWIPCodes()
          for (const need of needs) {
            if (!need.code) continue
            const wip = wipCodes.find(w => w.code === need.code)
            if (wip) await setWIPStock(need.code, (wip.units || 0) + need.qty)
          }
        }
      } else {
        const { data: bom } = await supabase.from('bom').select('rm_name,qty_per_unit,component_type,wip_code,unit').eq('product_code', h.product_code)
        if (bom?.length) {
          const { data: wipProds } = await supabase.from('products').select('code,units').eq('category', 'WIP')
          const wipMap = {}
          ;(wipProds || []).forEach(w => { wipMap[w.code.toLowerCase()] = w })
          const { data: allRMs } = await supabase.from('raw_materials').select('name,stock,unit')
          for (const item of bom) {
            if (!item.rm_name) continue
            const wipProduct = wipMap[item.rm_name.toLowerCase()]
            const wipCode = item.component_type === 'wip' ? item.wip_code : (wipProduct ? wipProduct.code : null)
            if (wipCode) {
              const wip = wipProduct || (wipProds || []).find(w => w.code === wipCode)
              if (wip) {
                const restoreQty = item.qty_per_unit * rmMultiplier
                await setWIPStock(wipCode, (wip.units || 0) + restoreQty)
              }
            } else {
              const rm = findRM(allRMs, item.rm_name)
              if (!rm) continue
              // Mirror saveProduction's convertBomQty — if the original deduction couldn't
              // convert the units, nothing was deducted, so there's nothing to restore here either.
              const restoreQty = convertBomQty(item.qty_per_unit * rmMultiplier, item.unit, rm.unit)
              if (restoreQty != null) await supabase.from('raw_materials').update({ stock: rm.stock + restoreQty }).eq('name', rm.name)
            }
          }
        }
      }
      await supabase.from('productions').delete().eq('id', h.id)
      await supabase.from('activity').insert({
        type: 'production', title: 'Production Deleted: ' + h.product_code,
        description: h.output_units + ' units reversed · ' + h.date,
        created_by_name: profile?.name || 'admin'
      })
      loadData()
    } catch(err) { alert('Delete failed: ' + err.message) }
    setDeletingId(null)
  }

  async function saveRMUsage() {
    const { date, rm_name, quantity, unit, notes } = rmUsageForm
    if (!rm_name || !quantity) { alert('Please select a raw material and enter quantity.'); return }
    const qty = parseFloat(quantity)
    if (isNaN(qty) || qty <= 0) { alert('Please enter a valid quantity.'); return }
    setSavingRM(true)
    setRmUsageLog([])

    const deductKg = unit === 'g' ? qty / 1000 : unit === 'kg' ? qty : qty / 1000
    const { data: rm } = await supabase.from('raw_materials').select('stock,name').eq('name', rm_name).single()
    if (!rm) { alert('Raw material not found.'); setSavingRM(false); return }
    const newStock = Math.max(0, rm.stock - deductKg)
    await supabase.from('raw_materials').update({ stock: newStock }).eq('name', rm_name)
    setRmUsageLog(l => [...l, { msg: rm_name + ': ' + rm.stock.toFixed(3) + 'kg → ' + newStock.toFixed(3) + 'kg', type: 'ok' }])

    await supabase.from('activity').insert({
      type: 'stock',
      title: 'RM Usage: ' + rm_name,
      description: qty + unit + ' used for ' + (notes || 'lining/general') + ' · ' + date,
      created_by_name: profile?.name
    })
    setRmUsageLog(l => [...l, { msg: 'Saved successfully', type: 'ok' }])
    setRmUsageForm({ date: new Date().toISOString().split('T')[0], rm_name: '', quantity: '', unit: 'kg', notes: '' })
    setSavingRM(false)
    loadData()
  }

  async function saveSchedule() {
    const { scheduled_date, product_code, planned_input, input_type, notes } = schedForm
    if (!scheduled_date || !product_code) { alert('Please fill in date and product.'); return }
    const { data: p } = await supabase.from('products').select('name').eq('code', product_code).single()
    const planned_output = calcOutput(product_code, input_type, planned_input)
    const { error } = await supabase.from('production_schedule').insert({
      scheduled_date, product_code, product_name: p?.name || product_code,
      planned_input: parseFloat(planned_input) || 0, input_type, planned_output,
      notes, status: 'planned', created_by_name: profile?.name
    }).select()
    if (error) { alert('Schedule save error: ' + error.message); return }
    setShowScheduleModal(false)
    setSchedForm({ scheduled_date: '', product_code: '', planned_input: '', input_type: 'trays', notes: '' })
    setScheduleRMWarnings([])
    loadData()
  }

  async function updateScheduleStatus(id, status) {
    await supabase.from('production_schedule').update({ status }).eq('id', id)
    loadData()
  }

  function startFromSchedule(s) {
    const plannedOut = s.planned_output || calcOutput(s.product_code, s.input_type, s.planned_input)
    // 'batches' is a schedule-only input type — the actual run is logged at
    // its real input, so a batch-scheduled run opens with the product picked
    // and input/output left blank for the kitchen to fill in.
    const byBatch = s.input_type === 'batches'
    setForm({ date: new Date().toISOString().split('T')[0], code: s.product_code, inputType: byBatch ? 'units' : (s.input_type || 'trays'), inputQty: byBatch ? '' : String(s.planned_input), outputUnits: byBatch ? '' : String(plannedOut), rejectedUnits: '', rejectionReason: '', notes: s.notes || '' })
    setView('log')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  async function deleteSchedule(id, productCode) {
    if (!window.confirm('Delete this scheduled production for ' + productCode + '?')) return
    await supabase.from('production_schedule').delete().eq('id', id)
    loadData()
  }

  function sendScheduleEmail() {
    const byDate = {}
    schedule.forEach(s => { if (!byDate[s.scheduled_date]) byDate[s.scheduled_date] = []; byDate[s.scheduled_date].push(s) })
    const dates = Object.keys(byDate).sort()
    const selected = selectedSchedDates.size > 0 ? dates.filter(d => selectedSchedDates.has(d)) : dates
    let body = 'KK PRODUCTION SCHEDULE%0A%0A'
    selected.forEach(date => {
      const rows = byDate[date] || []
      const label = new Date(date + 'T12:00:00').toLocaleDateString('en-CA', { weekday:'long', month:'long', day:'numeric' }).toUpperCase()
      body += label + '%0A'
      rows.forEach(s => { body += '  ' + s.product_code + ' - ' + s.product_name + ': ' + s.planned_input + ' ' + s.input_type + ' -> ' + (s.planned_output || 0) + ' units (' + s.status + ')%0A' })
      body += '%0A'
    })
    window.location.href = 'mailto:?subject=KK Production Schedule&body=' + body
  }

  const historyByDate = {}
  history.forEach(h => {
    const d = h.date || h.created_at?.split('T')[0] || 'Unknown'
    if (!historyByDate[d]) historyByDate[d] = []
    historyByDate[d].push(h)
  })

  const statusColors = { planned: 'blue', in_progress: 'amber', completed: 'green', cancelled: 'red' }
  const selectStyle = { width: '100%', padding: '12px 14px', fontSize: '14px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--ink)', fontFamily: 'var(--mono)', cursor: 'pointer', height: '48px' }
  const btnToggle = (active) => ({ padding: '4px 10px', borderRadius: 20, border: '1px solid var(--border)', cursor: 'pointer', fontSize: 11, fontFamily: 'var(--display)', background: active ? 'var(--kk-green)' : 'var(--surface)', color: active ? 'var(--kk-cream)' : 'var(--ink3)', fontWeight: active ? 600 : 400 })

  const rejected = parseInt(form.rejectedUnits) || 0
  const totalOut = parseInt(form.outputUnits) || 0
  const goodUnits = totalOut - rejected

  return (
    <>
      <div className="page-header">
        <div><h2>PRODUCTION</h2><p>Log batches & manage schedule</p></div>
        <div style={{ display: 'flex', gap: 10 }}>
          {isAdmin && <button className="btn btn-red btn-sm" onClick={async () => {
            if (!window.confirm('Delete ALL entries from the production schedule? This cannot be undone.')) return
            await supabase.from('production_schedule').delete().neq('id', '00000000-0000-0000-0000-000000000000')
            setSchedule([])
          }}>🗑 Clear Schedule</button>}
          <button className="btn btn-secondary btn-sm" onClick={() => setShowScheduleModal(true)}>+ Schedule</button>
          <button className="btn btn-green" onClick={() => setView('log')}>+ Log Batch</button>
        </div>
      </div>

      <div className="page-body">
        <div style={{ display: 'flex', gap: 0, marginBottom: 20, borderBottom: '1px solid var(--border)' }}>
          {['log','schedule','rmusage','history'].map(v => (
            <button key={v} onClick={() => setView(v)}
              style={{ padding: '10px 20px', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'var(--mono)', fontSize: 11, letterSpacing: '2px', textTransform: 'uppercase', color: view===v?'var(--ink)':'var(--ink3)', borderBottom: view===v?'2px solid var(--ink)':'2px solid transparent', marginBottom: -1 }}>
              {v === 'log' ? '📝 Log Batch' : v === 'schedule' ? '📅 Schedule' : v === 'rmusage' ? '🧴 RM Usage' : '📜 History'}
            </button>
          ))}
        </div>

        {view === 'log' && (
          <div className="grid2">
            <div className="card">
              <div className="card-title">Log Production Batch</div>
              <div style={{ background: 'var(--blue-l)', padding: '8px 12px', borderRadius: 6, marginBottom: 14, fontSize: 11, color: 'var(--blue)' }}>
                📦 Production goes to <strong>freezer stock</strong>. RMs deducted for full batch. Only good units added to freezer.
              </div>
              <div className="field"><label>Date</label><input type="date" value={form.date} onChange={e => setForm(f=>({...f,date:e.target.value}))} /></div>
              <div className="field">
                <label>Product</label>
                <select style={selectStyle} value={form.code} onChange={e => handleCodeChange(e.target.value)}>
                  <option value="">Select product...</option>
                  {products.filter(p => p.active !== false).map(p => <option key={p.code} value={p.code}>{p.category==='WIP' ? '🧁 ' : ''}{p.code} — {p.name}</option>)}
                </select>
              </div>
              {form.code === CUSTOM_CAKE_CODE ? (
                <>
                  <div className="field">
                    <label>How many custom cakes?</label>
                    <input type="number" value={form.inputQty} onChange={e => handleQtyChange(e.target.value)} placeholder="0" />
                  </div>
                  <div style={{ background: '#fff', border: '1px dashed var(--kk-peach)', borderRadius: 6, padding: 10, marginBottom: 14 }}>
                    <div style={{ fontSize: 10, letterSpacing: 1.5, textTransform: 'uppercase', color: 'var(--ink3)', marginBottom: 8 }}>What was actually baked</div>
                    <div className="field" style={{ marginBottom: 8 }}>
                      <label>Cake</label>
                      <select style={selectStyle} value={cakeConfig.flavour || ''} onChange={e => applyCakeFlavour(e.target.value)}>
                        <option value="">Custom (pick below)</option>
                        {CAKE_FLAVOURS.map(f => <option key={f.name} value={f.name}>{f.name}</option>)}
                      </select>
                    </div>
                    <div className="field-row" style={{ marginBottom: 8 }}>
                      <div className="field" style={{margin:0}}>
                        <label>Slab</label>
                        <select style={selectStyle} value={cakeConfig.slab} onChange={e => updateCakeConfig('slab', e.target.value)}>
                          {CAKE_SLAB_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
                        </select>
                      </div>
                      <div className="field" style={{margin:0}}>
                        <label>Size</label>
                        <select style={selectStyle} value={cakeConfig.size} onChange={e => updateCakeConfig('size', e.target.value)}>
                          {CAKE_SIZE_OPTIONS.map(o => <option key={o} value={o}>{o}"</option>)}
                        </select>
                      </div>
                    </div>
                    <div className="field-row" style={{ marginBottom: 0 }}>
                      <div className="field" style={{margin:0}}>
                        <label>Layers</label>
                        <select style={selectStyle} value={cakeConfig.layers} onChange={e => updateCakeConfig('layers', e.target.value)}>
                          {CAKE_LAYER_OPTIONS.map(o => <option key={o} value={o}>{o} layers</option>)}
                        </select>
                      </div>
                      <div className="field" style={{margin:0}}>
                        <label>Frosting</label>
                        <select style={selectStyle} value={cakeConfig.frosting} onChange={e => updateCakeConfig('frosting', e.target.value)}>
                          {(CAKE_FLAVOURS.find(f => f.name === cakeConfig.flavour)?.frostings || CAKE_FROSTING_OPTIONS).map(o => <option key={o} value={o}>{CAKE_FROSTING_LABELS[o] || o}</option>)}
                        </select>
                      </div>
                    </div>
                    <div className="field" style={{ margin: '8px 0 0' }}>
                      <label>Filling</label>
                      <select style={selectStyle} value={cakeConfig.filling || 'None'} onChange={e => updateCakeConfig('filling', e.target.value)}>
                        {CAKE_FILLING_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    {form.outputUnits > 0 && (() => {
                      const needs = customCakeWipNeeds(cakeConfig, parseInt(form.outputUnits) || 0)
                      const unitPrice = priceForCake(cakeConfig.size, cakeConfig.layers)
                      return (
                        <div style={{ marginTop: 10, fontSize: 11, color: 'var(--ink3)' }}>
                          <div>Will deduct: {needs.map(n => (n.code || '⚠️ unmapped') + ' — ' + n.qty + (n.unit === 'ea' ? ' ea' : 'g')).join('  ·  ')}</div>
                          <div style={{ marginTop: 4, fontWeight: 700, color: 'var(--kk-peach)' }}>Value: ${unitPrice}/cake × {form.outputUnits} = ${(unitPrice * (parseInt(form.outputUnits) || 0)).toFixed(0)}</div>
                        </div>
                      )
                    })()}
                  </div>
                </>
              ) : (
                <div className="field-row">
                  <div className="field" style={{margin:0}}>
                    <label>Input Type</label>
                    <select style={selectStyle} value={form.inputType} onChange={e => handleInputTypeChange(e.target.value)}>
                      <option value="units">Units</option>
                      <option value="grams">Grams (g)</option>
                      <option value="trays">Trays</option>
                      <option value="loaves">Loaves</option>
                      <option value="logs">Logs (Biscotti)</option>
                      <option value="cakes">Cakes (9 inch)</option>
                      <option value="6inch">6 inch Frosting Cake ($15 each)</option>
                      <option value="9inch">9 inch Frosting Cake ($25 each)</option>
                    </select>
                  </div>
                  <div className="field" style={{margin:0}}>
                    <label>Quantity</label>
                    <input type="number" value={form.inputQty} onChange={e => handleQtyChange(e.target.value)} placeholder="0" />
                  </div>
                </div>
              )}

              {/* Output preview */}
              {form.outputUnits && (
                <div style={{ background: 'var(--green-l)', padding: 12, borderRadius: 3, marginBottom: 10, fontSize: 12, color: 'var(--green)' }}>
                  <strong>Total output: {packsDisplay(form.code, totalOut)}</strong>
                </div>
              )}

              {/* Rejection section */}
              {form.outputUnits && (
                <div style={{ background: 'var(--surface2)', padding: 12, borderRadius: 6, marginBottom: 14, border: '1px solid var(--border)' }}>
                  <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--ink3)', marginBottom: 8 }}>Rejected / Damaged (optional)</div>
                  <div className="field-row" style={{ marginBottom: 0 }}>
                    <div className="field" style={{margin:0}}>
                      <label>Rejected Units</label>
                      <input type="number" min="0" max={totalOut} value={form.rejectedUnits}
                        onChange={e => setForm(f=>({...f, rejectedUnits: e.target.value}))}
                        placeholder="0" style={{ borderColor: rejected > 0 ? 'var(--red)' : '' }} />
                    </div>
                    <div className="field" style={{margin:0}}>
                      <label>Reason</label>
                      <select style={selectStyle} value={form.rejectionReason}
                        onChange={e => setForm(f=>({...f, rejectionReason: e.target.value}))}>
                        <option value="">Select reason...</option>
                        {REJECTION_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
                      </select>
                    </div>
                  </div>
                  {rejected > 0 && rejected <= totalOut && (
                    <div style={{ marginTop: 8, display: 'flex', gap: 16, fontSize: 12 }}>
                      <div style={{ color: 'var(--red)' }}>🗑 {rejected} units rejected</div>
                      <div style={{ color: 'var(--green)', fontWeight: 600 }}>✓ {goodUnits} units → freezer</div>
                    </div>
                  )}
                  {rejected > totalOut && (
                    <div style={{ marginTop: 8, fontSize: 12, color: 'var(--red)' }}>⚠️ Rejected cannot exceed total output</div>
                  )}
                </div>
              )}

              {rmWarnings.length > 0 && (
                <div className="alert alert-red" style={{ flexDirection: 'column', gap: 4 }}>
                  <strong>⚠️ Insufficient RM stock:</strong>
                  {rmWarnings.map((w,i) => <div key={i} style={{fontSize:11}}>{w.rm}: need {w.needed}, have {w.have}{w.short && <strong>, short {w.short}</strong>}</div>)}
                </div>
              )}
              <div className="field"><label>Notes</label><textarea value={form.notes} onChange={e => setForm(f=>({...f,notes:e.target.value}))} placeholder="Batch notes..." rows={2} /></div>
              <button className="btn btn-green btn-full" onClick={saveProduction}>✓ Save & Update Freezer Stock</button>
              {log.length > 0 && (
                <div className="log" style={{ marginTop: 12 }}>
                  {log.map((l,i) => <div key={i} className={l.type}>{l.time} — {l.msg}</div>)}
                </div>
              )}
            </div>
            <div className="card">
              <div className="card-title">Yields Reference</div>
              <div className="table-wrap">
                <div style={{ fontSize:10, letterSpacing:'1.5px', textTransform:'uppercase', color:'var(--ink3)', fontFamily:'var(--display)', marginBottom:6 }}>Tray Yields</div>
                <table>
                  <thead><tr><th>Code</th><th>Product</th><th>Units/Tray</th></tr></thead>
                  <tbody>
                    {Object.entries(TRAY_YIELD).map(([code, y]) => (
                      <tr key={code}>
                        <td><span className="code-tag">{code}</span></td>
                        <td style={{fontSize:11}}>{products.find(p=>p.code===code)?.name||code}</td>
                        <td style={{fontWeight:500,color:'var(--green)'}}>{y}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ fontSize:10, letterSpacing:'1.5px', textTransform:'uppercase', color:'var(--ink3)', fontFamily:'var(--display)', margin:'14px 0 6px' }}>Batch Yields</div>
                <table>
                  <thead><tr><th>Code</th><th>Product</th><th>Units/Batch</th></tr></thead>
                  <tbody>
                    {Object.entries(BATCH_YIELD).map(([code, y]) => (
                      <tr key={code}>
                        <td><span className="code-tag">{code}</span></td>
                        <td style={{fontSize:11}}>{products.find(p=>p.code===code)?.name||code}</td>
                        <td style={{fontWeight:500,color:'var(--green)'}}>{y}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ fontSize:10, letterSpacing:'1.5px', textTransform:'uppercase', color:'var(--ink3)', fontFamily:'var(--display)', margin:'14px 0 6px' }}>Log Yields (Biscotti)</div>
                <table>
                  <thead><tr><th>Code</th><th>Product</th><th>Units/Log</th></tr></thead>
                  <tbody>
                    {Object.entries(LOG_YIELD).map(([code, y]) => (
                      <tr key={code}>
                        <td><span className="code-tag">{code}</span></td>
                        <td style={{fontSize:11}}>{products.find(p=>p.code===code)?.name||code}</td>
                        <td style={{fontWeight:500,color:'var(--blue)'}}>{y}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ fontSize:10, letterSpacing:'1.5px', textTransform:'uppercase', color:'var(--ink3)', fontFamily:'var(--display)', margin:'14px 0 6px' }}>Cake Yields (per 9" cake)</div>
                <table>
                  <thead><tr><th>Code</th><th>Product</th><th>Units/Cake</th></tr></thead>
                  <tbody>
                    {Object.entries(CAKE_YIELD).map(([code, y]) => (
                      <tr key={code}>
                        <td><span className="code-tag">{code}</span></td>
                        <td style={{fontSize:11}}>{products.find(p=>p.code===code)?.name||code}</td>
                        <td style={{fontWeight:500,color:'var(--purple)'}}>{y}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {view === 'rmusage' && (
          <div className="grid2">
            <div className="card">
              <div className="card-title">Log Raw Material Usage</div>
              <div style={{ background: 'var(--blue-l)', padding: '8px 12px', borderRadius: 6, marginBottom: 14, fontSize: 11, color: 'var(--blue)' }}>
                🧴 Use this to log RM consumption not covered by a BOM — e.g. coconut oil for lining trays, cleaning supplies, samples.
              </div>
              <div className="field"><label>Date</label>
                <input type="date" value={rmUsageForm.date} onChange={e => setRmUsageForm(f=>({...f,date:e.target.value}))} />
              </div>
              <div className="field">
                <label>Raw Material</label>
                <select style={selectStyle} value={rmUsageForm.rm_name} onChange={e => setRmUsageForm(f=>({...f,rm_name:e.target.value}))}>
                  <option value="">Select raw material...</option>
                  {rmList.map(r => (
                    <option key={r.name} value={r.name}>{r.name} (stock: {parseFloat(r.stock||0).toFixed(2)}{r.unit || 'kg'})</option>
                  ))}
                </select>
              </div>
              <div className="field-row">
                <div className="field" style={{margin:0}}>
                  <label>Quantity</label>
                  <input type="number" min="0" step="0.001" value={rmUsageForm.quantity}
                    onChange={e => setRmUsageForm(f=>({...f,quantity:e.target.value}))} placeholder="0" />
                </div>
                <div className="field" style={{margin:0}}>
                  <label>Unit</label>
                  <select style={selectStyle} value={rmUsageForm.unit} onChange={e => setRmUsageForm(f=>({...f,unit:e.target.value}))}>
                    <option value="g">Grams (g)</option>
                    <option value="kg">Kilograms (kg)</option>
                    <option value="ml">Millilitres (ml)</option>
                    <option value="L">Litres (L)</option>
                  </select>
                </div>
              </div>
              {rmUsageForm.rm_name && rmUsageForm.quantity && (() => {
                const rm = rmList.find(r => r.name === rmUsageForm.rm_name)
                const qty = parseFloat(rmUsageForm.quantity) || 0
                const deductKg = rmUsageForm.unit === 'g' ? qty/1000 : rmUsageForm.unit === 'kg' ? qty : qty/1000
                const remaining = ((rm?.stock || 0) - deductKg)
                return (
                  <div style={{ background: remaining >= 0 ? 'var(--green-l)' : 'var(--red-l)', padding: 10, borderRadius: 4, marginBottom: 12, fontSize: 12, color: remaining >= 0 ? 'var(--green)' : 'var(--red)' }}>
                    {remaining >= 0
                      ? 'Stock after: ' + remaining.toFixed(3) + 'kg'
                      : 'Warning: insufficient stock (have ' + (rm?.stock||0).toFixed(3) + 'kg)'}
                  </div>
                )
              })()}
              <div className="field"><label>Notes (optional)</label>
                <input type="text" value={rmUsageForm.notes}
                  onChange={e => setRmUsageForm(f=>({...f,notes:e.target.value}))}
                  placeholder="e.g. tray lining, samples, cleaning..." />
              </div>
              <button className="btn btn-green btn-full" onClick={saveRMUsage} disabled={savingRM}>
                {savingRM ? 'Saving...' : '✓ Log RM Usage & Deduct Stock'}
              </button>
              {rmUsageLog.length > 0 && (
                <div className="log" style={{ marginTop: 12 }}>
                  {rmUsageLog.map((l,i) => <div key={i} className={l.type}>{l.msg}</div>)}
                </div>
              )}
            </div>
            <div className="card">
              <div className="card-title">Common Uses</div>
              <div style={{ fontSize: 12, color: 'var(--ink2)', lineHeight: 2 }}>
                <div>🫙 <strong>Coconut Oil</strong> — tray lining before baking</div>
                <div>🧂 <strong>Salt</strong> — finishing/seasoning adjustments</div>
                <div>🥥 <strong>Coconut Flour</strong> — dusting surfaces</div>
                <div>🍁 <strong>Maple Syrup</strong> — glazing/brushing</div>
              </div>
              <div style={{ marginTop: 16, padding: '10px 12px', background: 'var(--surface2)', borderRadius: 6, fontSize: 11, color: 'var(--ink3)' }}>
                💡 Log this at the end of each production day. Each entry deducts from RM inventory and appears in the Activity log.
              </div>
            </div>
          </div>
        )}

        {view === 'schedule' && (
          <div className="card">
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:16, flexWrap:'wrap', gap:10 }}>
              <div className="card-title" style={{ margin:0 }}>Production Schedule</div>
              <div style={{ display:'flex', gap:8, alignItems:'center', flexWrap:'wrap' }}>
                {(() => {
                  const dates = [...new Set(schedule.map(s => s.scheduled_date))].sort()
                  return dates.map(date => {
                    const label = new Date(date + 'T12:00:00').toLocaleDateString('en-CA', { month:'short', day:'numeric' })
                    const active = selectedSchedDates.has(date)
                    return (
                      <button key={date} onClick={() => setSelectedSchedDates(prev => { const next = new Set(prev); next.has(date) ? next.delete(date) : next.add(date); return next })} style={btnToggle(active)}>{label}</button>
                    )
                  })
                })()}
                {schedule.length > 0 && (
                  <button onClick={() => setSelectedSchedDates(selectedSchedDates.size > 0 ? new Set() : new Set(schedule.map(s => s.scheduled_date)))} style={btnToggle(selectedSchedDates.size > 0)}>
                    {selectedSchedDates.size > 0 ? 'Clear' : 'All'}
                  </button>
                )}
                <button onClick={sendScheduleEmail} style={{ padding:'6px 14px', borderRadius:6, border:'none', cursor:'pointer', fontSize:12, fontFamily:'var(--display)', letterSpacing:1, background:'var(--kk-green)', color:'var(--kk-cream)' }}>
                  ✉️ Send Schedule
                </button>
                <button className="btn btn-secondary btn-sm" onClick={() => setShowScheduleModal(true)}>+ Add</button>
              </div>
            </div>
            {schedProjection?.summary?.length > 0 && (
              <div style={{ marginBottom: 20, padding: '12px 14px', border: '1px solid var(--red)', borderRadius: 6, background: 'rgba(200,60,60,0.05)' }}>
                <div style={{ fontFamily: 'var(--display)', fontSize: 13, letterSpacing: 1, color: 'var(--red)', marginBottom: 8 }}>
                  ⚠️ SHORTFALLS ACROSS OPEN SCHEDULE
                </div>
                <table style={{ fontSize: 12 }}>
                  <thead>
                    <tr><th>Material</th><th>In stock</th><th>Scheduled need</th><th>Runs short on</th><th>Total short</th></tr>
                  </thead>
                  <tbody>
                    {schedProjection.summary.map(r => (
                      <tr key={r.label}>
                        <td>{r.label}</td>
                        <td>{r.stock}</td>
                        <td>{r.need}</td>
                        <td>{new Date(r.date + 'T12:00:00').toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' })} <span className="code-tag">{r.code}</span></td>
                        <td style={{ color: 'var(--red)', fontWeight: 600 }}>{r.short}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {schedule.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 32, color: 'var(--ink3)' }}>No scheduled production. Click "+ Schedule" to add.</div>
            ) : (() => {
              const byDate = {}
              schedule.forEach(s => { if (!byDate[s.scheduled_date]) byDate[s.scheduled_date] = []; byDate[s.scheduled_date].push(s) })
              const datesToShow = selectedSchedDates.size > 0 ? Object.entries(byDate).filter(([d]) => selectedSchedDates.has(d)) : Object.entries(byDate)
              return (
                <div>
                  {datesToShow.sort(([a],[b]) => a.localeCompare(b)).map(([date, rows]) => (
                    <div key={date} style={{ marginBottom: 24 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: 'var(--kk-green)', borderRadius: '6px 6px 0 0' }}>
                        <div style={{ fontFamily: 'var(--display)', fontSize: 14, letterSpacing: 2, color: 'var(--kk-cream)' }}>
                          {new Date(date + 'T12:00:00').toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric' }).toUpperCase()}
                        </div>
                        <DailyTotal rows={rows} products={products} isAdmin={isAdmin} />
                      </div>
                      <div className="table-wrap" style={{ border: '1px solid var(--border)', borderTop: 'none', borderRadius: '0 0 6px 6px', overflow: 'hidden' }}>
                        <table>
                          <thead>
                            <tr><th>Product</th><th>Planned Input</th><th>Planned Output</th>{isAdmin && <th>Batch Value</th>}<th>RM Check</th><th>Status</th><th></th><th style={{width:100}}></th></tr>
                          </thead>
                          <tbody>
                            {rows.map(s => (
                              <ScheduleRow key={s.id} s={s} statusColors={statusColors}
                                rmStatus={schedProjection === null ? null : (s.status === 'planned' || s.status === 'in_progress') ? (schedProjection.byId[s.id] || []) : 'na'}
                                onStatusChange={updateScheduleStatus} onDelete={deleteSchedule}
                                onEdit={openEditModal} calcOutput={calcOutput} onStart={startFromSchedule} />
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}
                </div>
              )
            })()}
          </div>
        )}

        {view === 'history' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
              <div style={{ flex: '0 0 320px' }}>
                <select style={selectStyle} value={historySearchCode} onChange={e => searchProductHistory(e.target.value)}>
                  <option value="">🔍 Search a product's history...</option>
                  {products.filter(p => p.active !== false).map(p => <option key={p.code} value={p.code}>{p.category==='WIP' ? '🧁 ' : ''}{p.code} — {p.name}</option>)}
                </select>
              </div>
              {historySearchCode && (
                <button className="btn btn-secondary btn-sm" onClick={() => searchProductHistory('')}>✕ Clear search</button>
              )}
            </div>

            {historySearchCode ? (
              historySearchLoading ? (
                <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink3)' }}>Searching...</div>
              ) : !historySearchResults || historySearchResults.length === 0 ? (
                <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink3)' }}>
                  No production runs found for <span className="code-tag">{historySearchCode}</span>.
                </div>
              ) : (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 16px', background: 'var(--kk-green)', borderRadius: '6px 6px 0 0' }}>
                    <div style={{ fontFamily: 'var(--display)', fontSize: 13, letterSpacing: 2, color: 'var(--kk-cream)', textTransform: 'uppercase' }}>
                      {historySearchCode} — {products.find(p => p.code === historySearchCode)?.name || ''} ({historySearchResults.length} run{historySearchResults.length === 1 ? '' : 's'})
                    </div>
                  </div>
                  <div style={{ border: '1px solid var(--border)', borderTop: 'none', borderRadius: '0 0 6px 6px', overflow: 'hidden' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead>
                        <tr>
                          {['Date','Input','Good Units','Rejected','Value','By','Notes',''].map((h,i) => (
                            <th key={i} style={{ background: 'var(--surface2)', padding: '8px 14px', textAlign: 'left', fontSize: 9, letterSpacing: 2, textTransform: 'uppercase', color: 'var(--ink3)', borderBottom: '1px solid var(--border)' }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {historySearchResults.map(h => {
                          const prod = products.find(p => p.code === h.product_code)
                          const batchVal = valueForEntry(h, prod)
                          return (
                            <tr key={h.id} style={{ borderBottom: '1px solid var(--border)' }}>
                              <td style={{ padding: '10px 14px', color: 'var(--ink3)' }}>{new Date((h.date || h.created_at) + 'T12:00:00').toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</td>
                              <td style={{ padding: '10px 14px', color: 'var(--ink3)' }}>{h.input_qty} {h.input_type}</td>
                              <td style={{ padding: '10px 14px', fontWeight: 600, color: 'var(--green)' }}>+{h.output_units}</td>
                              <td style={{ padding: '10px 14px' }}>
                                {h.rejected_units > 0 ? (
                                  <div>
                                    <span style={{ fontWeight: 600, color: 'var(--red)' }}>{h.rejected_units}</span>
                                    {h.rejection_reason && <div style={{ fontSize: 10, color: 'var(--ink3)' }}>{h.rejection_reason}</div>}
                                  </div>
                                ) : <span style={{ color: 'var(--ink3)' }}>—</span>}
                              </td>
                              <td style={{ padding: '10px 14px', fontWeight: 600, color: 'var(--kk-brown)' }}>
                                {isAdmin && (batchVal > 0 ? '$' + batchVal.toFixed(0) : <span style={{ color: 'var(--ink3)' }}>—</span>)}
                              </td>
                              <td style={{ padding: '10px 14px', fontSize: 11, color: 'var(--ink3)' }}>{h.created_by_name}</td>
                              <td style={{ padding: '10px 14px', fontSize: 11, color: 'var(--ink3)' }}>{h.notes}</td>
                              <td style={{ padding: '10px 14px' }}>
                                <button onClick={() => deleteProduction(h)} disabled={deletingId === h.id}
                                  style={{ background: 'none', border: '1px solid var(--red)', color: 'var(--red)', borderRadius: 3, padding: '3px 8px', fontSize: 11, cursor: 'pointer', fontFamily: 'var(--mono)', opacity: deletingId === h.id ? 0.5 : 1 }}>
                                  {deletingId === h.id ? '...' : 'Del'}
                                </button>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            ) : Object.keys(historyByDate).length === 0 ? (
              <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink3)' }}>No production history yet.</div>
            ) : Object.entries(historyByDate).map(([date, entries]) => {
              const dayValue = entries.reduce((sum, h) => {
                const prod = products.find(p => p.code === h.product_code)
                return sum + valueForEntry(h, prod)
              }, 0)
              const dayUnits = entries.reduce((sum, h) => sum + (h.output_units || 0), 0)
              const dayRejected = entries.reduce((sum, h) => sum + (h.rejected_units || 0), 0)
              return (
                <div key={date} style={{ marginBottom: 24 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 16px', background: 'var(--kk-green)', borderRadius: '6px 6px 0 0' }}>
                    <div style={{ fontFamily: 'var(--display)', fontSize: 13, letterSpacing: 2, color: 'var(--kk-cream)', textTransform: 'uppercase' }}>
                      {new Date(date + 'T12:00:00').toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                    </div>
                    <div style={{ display: 'flex', gap: 20, alignItems: 'center' }}>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: 9, letterSpacing: 1, color: 'rgba(227,221,209,.5)', fontFamily: 'var(--display)', textTransform: 'uppercase' }}>Good Units</div>
                        <div style={{ fontFamily: 'var(--display)', fontSize: 16, color: 'var(--kk-cream)', letterSpacing: 1 }}>{dayUnits.toLocaleString()}</div>
                      </div>
                      {dayRejected > 0 && (
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 9, letterSpacing: 1, color: 'rgba(227,221,209,.5)', fontFamily: 'var(--display)', textTransform: 'uppercase' }}>Rejected</div>
                          <div style={{ fontFamily: 'var(--display)', fontSize: 16, color: '#E79B81', letterSpacing: 1 }}>{dayRejected}</div>
                        </div>
                      )}
                      {isAdmin && dayValue > 0 && (
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 9, letterSpacing: 1, color: 'rgba(227,221,209,.5)', fontFamily: 'var(--display)', textTransform: 'uppercase' }}>Retail Value</div>
                          <div style={{ fontFamily: 'var(--display)', fontSize: 16, color: 'var(--kk-peach)', letterSpacing: 1 }}>${dayValue.toFixed(0)}</div>
                        </div>
                      )}
                    </div>
                  </div>
                  <div style={{ border: '1px solid var(--border)', borderTop: 'none', borderRadius: '0 0 6px 6px', overflow: 'hidden' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead>
                        <tr>
                          {['Product','Input','Good Units','Rejected','Value','By','Notes',''].map((h,i) => (
                            <th key={i} style={{ background: 'var(--surface2)', padding: '8px 14px', textAlign: 'left', fontSize: 9, letterSpacing: 2, textTransform: 'uppercase', color: 'var(--ink3)', borderBottom: '1px solid var(--border)' }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {entries.map(h => {
                          const prod = products.find(p => p.code === h.product_code)
                          const batchVal = valueForEntry(h, prod)
                          return (
                            <tr key={h.id} style={{ borderBottom: '1px solid var(--border)' }}>
                              <td style={{ padding: '10px 14px' }}><span className="code-tag">{h.product_code}</span></td>
                              <td style={{ padding: '10px 14px', color: 'var(--ink3)' }}>{h.input_qty} {h.input_type}</td>
                              <td style={{ padding: '10px 14px', fontWeight: 600, color: 'var(--green)' }}>+{h.output_units}</td>
                              <td style={{ padding: '10px 14px' }}>
                                {h.rejected_units > 0 ? (
                                  <div>
                                    <span style={{ fontWeight: 600, color: 'var(--red)' }}>{h.rejected_units}</span>
                                    {h.rejection_reason && <div style={{ fontSize: 10, color: 'var(--ink3)' }}>{h.rejection_reason}</div>}
                                  </div>
                                ) : <span style={{ color: 'var(--ink3)' }}>—</span>}
                              </td>
                              <td style={{ padding: '10px 14px', fontWeight: 600, color: 'var(--kk-brown)' }}>
                                {isAdmin && (batchVal > 0 ? '$' + batchVal.toFixed(0) : <span style={{ color: 'var(--ink3)' }}>—</span>)}
                              </td>
                              <td style={{ padding: '10px 14px', fontSize: 11, color: 'var(--ink3)' }}>{h.created_by_name}</td>
                              <td style={{ padding: '10px 14px', fontSize: 11, color: 'var(--ink3)' }}>{h.notes}</td>
                              <td style={{ padding: '10px 14px' }}>
                                <button onClick={() => deleteProduction(h)} disabled={deletingId === h.id}
                                  style={{ background: 'none', border: '1px solid var(--red)', color: 'var(--red)', borderRadius: 3, padding: '3px 8px', fontSize: 11, cursor: 'pointer', fontFamily: 'var(--mono)', opacity: deletingId === h.id ? 0.5 : 1 }}>
                                  {deletingId === h.id ? '...' : 'Del'}
                                </button>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* ADD SCHEDULE MODAL */}
      {showScheduleModal && (
        <div className="modal-bg" onClick={e => e.target===e.currentTarget && setShowScheduleModal(false)}>
          <div className="modal">
            <button className="modal-close" onClick={() => setShowScheduleModal(false)}>×</button>
            <div className="modal-title">SCHEDULE PRODUCTION</div>
            <div className="field"><label>Date</label><input type="date" value={schedForm.scheduled_date} onChange={e => setSchedForm(f=>({...f,scheduled_date:e.target.value}))} /></div>
            <div className="field">
              <label>Product</label>
              <select style={selectStyle} value={schedForm.product_code} onChange={e => handleSchedProductChange(e.target.value)}>
                <option value="">Select...</option>
                {products.filter(p => p.active !== false).map(p => <option key={p.code} value={p.code}>{p.category==='WIP' ? '🧁 ' : ''}{p.code} — {p.name}</option>)}
              </select>
            </div>
            <div className="field-row">
              <div className="field" style={{margin:0}}>
                <label>Input Type</label>
                <select style={selectStyle} value={schedForm.input_type} onChange={e => setSchedForm(f=>({...f,input_type:e.target.value}))}>
                  <option value="trays">Trays</option>
                  <option value="batches">Batches (PBB/PCC 140 · KSCD 230)</option>
                  <option value="units">Units</option>
                  <option value="grams">Grams (g)</option>
                  <option value="loaves">Loaves</option>
                  <option value="logs">Logs (Biscotti)</option>
                  <option value="cakes">Cakes (9 inch)</option>
                  <option value="6inch">6 inch Frosting Cake</option>
                  <option value="9inch">9 inch Frosting Cake</option>
                </select>
              </div>
              <div className="field" style={{margin:0}}><label>Planned Qty</label>
                <input type="number" value={schedForm.planned_input} onChange={e => handleSchedQtyChange(e.target.value)} />
              </div>
            </div>
            {schedForm.product_code && schedForm.planned_input && (
              <div style={{ background: 'var(--green-l)', padding: 10, borderRadius: 3, marginBottom: 12, fontSize: 12, color: 'var(--green)' }}>
                <strong>Expected output: {packsDisplay(schedForm.product_code, calcOutput(schedForm.product_code, schedForm.input_type, schedForm.planned_input))}</strong>
              </div>
            )}
            {scheduleRMWarnings.length > 0 && (
              <div className="alert alert-red" style={{ flexDirection: 'column', gap: 4, marginBottom: 12 }}>
                <strong>⚠️ Insufficient RM stock:</strong>
                {scheduleRMWarnings.map((w,i) => <div key={i} style={{fontSize:11}}>{w.rm}: need {w.needed}, have {w.have}{w.short && <strong>, short {w.short}</strong>}</div>)}
              </div>
            )}
            {scheduleRMWarnings.length === 0 && schedForm.product_code && schedForm.planned_input && (
              <div style={{ background: 'var(--green-l)', padding: 8, borderRadius: 3, marginBottom: 12, fontSize: 11, color: 'var(--green)' }}>✅ RM stock sufficient</div>
            )}
            <div className="field"><label>Notes</label><textarea value={schedForm.notes} onChange={e => setSchedForm(f=>({...f,notes:e.target.value}))} rows={2} /></div>
            <div style={{display:'flex',gap:10}}>
              <button className="btn btn-primary btn-full" onClick={saveSchedule}>Save Schedule</button>
              <button className="btn btn-secondary" onClick={() => setShowScheduleModal(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* EDIT SCHEDULE MODAL */}
      {showEditModal && editingSchedule && (
        <div className="modal-bg" onClick={e => e.target===e.currentTarget && setShowEditModal(false)}>
          <div className="modal">
            <button className="modal-close" onClick={() => setShowEditModal(false)}>×</button>
            <div className="modal-title">EDIT SCHEDULE</div>
            <div className="field"><label>Date</label>
              <input type="date" value={editForm.scheduled_date} onChange={e => setEditForm(f=>({...f,scheduled_date:e.target.value}))} />
            </div>
            <div className="field">
              <label>Product</label>
              <select style={selectStyle} value={editForm.product_code} onChange={e => handleEditProductChange(e.target.value)}>
                <option value="">Select...</option>
                {products.filter(p => p.active !== false).map(p => <option key={p.code} value={p.code}>{p.category==='WIP' ? '🧁 ' : ''}{p.code} — {p.name}</option>)}
              </select>
            </div>
            <div className="field-row">
              <div className="field" style={{margin:0}}>
                <label>Input Type</label>
                <select style={selectStyle} value={editForm.input_type} onChange={e => setEditForm(f=>({...f,input_type:e.target.value}))}>
                  <option value="trays">Trays</option>
                  <option value="batches">Batches (PBB/PCC 140 · KSCD 230)</option>
                  <option value="units">Units</option>
                  <option value="grams">Grams (g)</option>
                  <option value="loaves">Loaves</option>
                  <option value="logs">Logs (Biscotti)</option>
                  <option value="cakes">Cakes (9 inch)</option>
                  <option value="6inch">6 inch Frosting Cake</option>
                  <option value="9inch">9 inch Frosting Cake</option>
                </select>
              </div>
              <div className="field" style={{margin:0}}><label>Planned Qty</label>
                <input type="number" value={editForm.planned_input} onChange={e => handleEditQtyChange(e.target.value)} />
              </div>
            </div>
            {editForm.product_code && editForm.planned_input && (
              <div style={{ background: 'var(--green-l)', padding: 10, borderRadius: 3, marginBottom: 12, fontSize: 12, color: 'var(--green)' }}>
                <strong>Expected output: {packsDisplay(editForm.product_code, calcOutput(editForm.product_code, editForm.input_type, editForm.planned_input))}</strong>
              </div>
            )}
            {editRMWarnings.length > 0 && (
              <div className="alert alert-red" style={{ flexDirection: 'column', gap: 4, marginBottom: 12 }}>
                <strong>⚠️ Insufficient RM stock:</strong>
                {editRMWarnings.map((w,i) => <div key={i} style={{fontSize:11}}>{w.rm}: need {w.needed}, have {w.have}{w.short && <strong>, short {w.short}</strong>}</div>)}
              </div>
            )}
            {editRMWarnings.length === 0 && editForm.product_code && editForm.planned_input && (
              <div style={{ background: 'var(--green-l)', padding: 8, borderRadius: 3, marginBottom: 12, fontSize: 11, color: 'var(--green)' }}>✅ RM stock sufficient</div>
            )}
            <div className="field"><label>Notes</label>
              <textarea value={editForm.notes} onChange={e => setEditForm(f=>({...f,notes:e.target.value}))} rows={2} />
            </div>
            <div style={{display:'flex',gap:10}}>
              <button className="btn btn-primary btn-full" onClick={saveEdit}>Save Changes</button>
              <button className="btn btn-secondary" onClick={() => setShowEditModal(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function DailyTotal({ rows, products, isAdmin }) {
  const [total, setTotal] = useState(null)
  useEffect(() => {
    async function calc() {
      let sum = 0
      for (const s of rows) {
        const { data: p } = await supabase.from('products').select('price_per_pack,production_value').eq('code', s.product_code).single()
        if (p) { const pv = p.production_value != null ? parseFloat(p.production_value) : (parseFloat(p.price_per_pack) || 0); sum += sellableQty(s.product_code, s.planned_output || 0) * pv }
      }
      setTotal(sum)
    }
    calc()
  }, [rows.map(r => r.id).join(',')])
  if (total === null) return <span style={{ fontSize: 12, color: 'rgba(227,221,209,.5)' }}>...</span>
  return (
    <div style={{ textAlign: 'right' }}>
      <div style={{ fontSize: 10, letterSpacing: 1, color: 'rgba(227,221,209,.5)', fontFamily: 'var(--display)' }}>DAY TOTAL</div>
      {isAdmin && <div style={{ fontFamily: 'var(--display)', fontSize: 20, color: 'var(--kk-peach)', letterSpacing: 1 }}>${total.toFixed(2)}</div>}
    </div>
  )
}

// How much is missing for an RM/WIP warning: need − have, formatted like the
// need/have values (same decimals and unit). Returns null when nothing is short.
function shortBy(needed, have, decimals, unitLabel) {
  const gap = (parseFloat(needed) || 0) - (parseFloat(have) || 0)
  return gap > 0 ? gap.toFixed(decimals) + unitLabel : null
}

function ScheduleRow({ s, rmStatus, statusColors, onStatusChange, onDelete, onEdit, calcOutput, onStart }) {
  const { isAdmin } = useAuth()
  const [batchValue, setBatchValue] = useState(null)

  // RM status now comes from the parent's running-balance projection
  // (projectSchedule) — this row only looks up its own batch value.
  useEffect(() => {
    async function check() {
      const out = s.planned_output || calcOutput(s.product_code, s.input_type, s.planned_input)
      const { data: p } = await supabase.from('products').select('price_per_pack,production_value').eq('code', s.product_code).single()
      if (p) { const pv = p.production_value != null ? parseFloat(p.production_value) : (parseFloat(p.price_per_pack) || 0); setBatchValue(sellableQty(s.product_code, out) * pv) } else setBatchValue(0)
    }
    check()
  }, [s.id, s.planned_output, s.product_code])

  return (
    <tr>
      <td><span className="code-tag">{s.product_code}</span> <span style={{fontSize:11,color:'var(--ink2)'}}>{s.product_name}</span></td>
      <td style={{fontSize:12}}>{s.planned_input} {s.input_type}</td>
      <td style={{fontWeight:500,color:'var(--green)'}}>{packsDisplay(s.product_code, s.planned_output)}</td>
      {isAdmin && <td style={{fontWeight:600,color:'var(--kk-brown)'}}>
        {batchValue === null ? '...' : batchValue > 0 ? '$' + batchValue.toFixed(2) : <span style={{color:'var(--ink3)'}}>—</span>}
      </td>}
      <td>
        {rmStatus === null ? <span style={{fontSize:11,color:'var(--ink3)'}}>...</span>
          : rmStatus === 'na' ? <span style={{fontSize:11,color:'var(--ink3)'}}>—</span>
          : rmStatus.length === 0 ? <span style={{fontSize:11,color:'var(--green)'}}>✅ All OK</span>
          : rmStatus.map((w,i) => w.info ? (
            <div key={i} style={{fontSize:10,color:'var(--ink3)',lineHeight:1.6}}>ℹ️ {w.info}</div>
          ) : (
            <div key={i} style={{fontSize:10,color:'var(--red)',lineHeight:1.6}}>
              ⚠️ {w.rm}: need {w.needed}, have {w.have}{w.stockToday && <span style={{color:'var(--ink3)'}}> (after earlier batches; {w.stockToday} today)</span>}{w.short && <strong>, short {w.short}</strong>}
            </div>
          ))
        }
      </td>
      <td><span className={'badge badge-' + statusColors[s.status]}>{s.status}</span></td>
      <td>
        <select value={s.status} onChange={e => onStatusChange(s.id, e.target.value)}
          style={{ fontSize:10, padding:'3px 6px', border:'1px solid var(--border)', borderRadius:2, fontFamily:'var(--display)', background:'var(--surface)' }}>
          <option value="planned">Planned</option>
          <option value="in_progress">In Progress</option>
          <option value="completed">Completed</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </td>
      <td>
        <div style={{ display:'flex', gap:4, flexWrap:'wrap' }}>
          {(s.status === 'planned' || s.status === 'in_progress') && (
            <button onClick={() => onStart(s)} style={{ background:'#E79B81', border:'none', color:'#fff', borderRadius:3, padding:'3px 8px', fontSize:11, cursor:'pointer', fontFamily:'var(--display)', fontWeight:700 }}>▶ Run</button>
          )}
          <button onClick={() => onEdit(s)} style={{ background:'var(--kk-green)', border:'none', color:'#fff', borderRadius:3, padding:'3px 8px', fontSize:11, cursor:'pointer', fontFamily:'var(--display)' }}>Edit</button>
          <button onClick={() => onDelete(s.id, s.product_code)} style={{ background:'none', border:'1px solid var(--red)', color:'var(--red)', borderRadius:3, padding:'3px 8px', fontSize:11, cursor:'pointer', fontFamily:'var(--display)' }}>Del</button>
        </div>
      </td>
    </tr>
  )
}
