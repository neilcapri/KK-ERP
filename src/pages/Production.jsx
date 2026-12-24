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
import { CUSTOM_CAKE_CODE, isBuiltCake, cakeRecipe, cakePrice, ensureCakes, menuCode, codeFromSelect } from '../lib/cakes'
import { CakeForm, ONE_CAKE_VALUE, oneCakeSelectValue } from '../components/CakeBuilder'
import LotPicker, { LotsModal, lotRows, isMissingTable, LOTS_SQL_MSG } from '../components/LotPicker'
import SlipBuilder from '../components/SlipBuilder'

// Tray / log / cake yields and pack sizes now live in the products table (units_per_pack,
// tray_yield, log_yield, cake_yield) — see lib/productConfig.js. Edit them there, not here.

const REJECTION_REASONS = ['Burnt', 'Undercooked', 'Damaged', 'Packaging Defect', 'Failed QC', 'Other']

// ── Custom Cake configurator ─────────────────────────────────
// Whole cakes are ordinary products now (see lib/cakes.js) and deduct their slabs, filling and frosting through their
// recipe like everything else. What's left here is for OLD entries logged under
// the shared "Custom Cake" code (CSTCK): deleting one still has to put back
// exactly the WIP it took, worked out from the [CAKE:...] tag in its notes.
// "Cupcake Frosting" (product code CUPFROST) — a simple flat-rate labour
// product, $1/cupcake, logged just like any other batch. No BOM/RM check
// needed (no bom rows exist for it) and no per-batch config like Custom
// Cake — the flat rate lives on the product row itself (production_value =
// 1) so the normal valueForEntry()/productionValueFor() lookup already
// prices it correctly with zero extra code. This constant only drives the
// friendly display label below.
const CUPCAKE_FROSTING_CODE = 'CUPFROST'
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
// cakes with this config used — to put it back when an old entry is deleted.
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
// Recipe rows as this page needs them.
// - bom.rm_name may only hold names from raw_materials, so a row for a slab,
//   filling or frosting has rm_name empty and just wip_code. Copy the code over:
//   the loops below skip rows without rm_name, and the item was never deducted.
// - Slabs are counted in pieces. A recipe that lists one in grams (60 g of a tray
//   slab) becomes a fraction of a slab, not 60 slabs.
function normBom(rows) {
  return (rows || []).map(b => {
    const slabG = SLAB_WEIGHT_G[b.wip_code || b.rm_name]
    const grams = /^(g|gm|gms|grams?)$/i.test((b.unit || '').trim())
    return {
      ...b, rm_name: b.rm_name || b.wip_code || null,
      ...(slabG && grams ? { qty_per_unit: (parseFloat(b.qty_per_unit) || 0) / slabG, unit: 'ea' } : {}),
    }
  })
}

// The WIP item a recipe line uses. Exact code first: two WIP codes can differ
// only by upper/lower case (WIPkVCKE6 / WIPKVCKE6), and matching without case
// alone could read one item's stock and write it to the other.
function wipForLine(item, wips) {
  const list = wips || []
  const name = (item.rm_name || '').toLowerCase()
  return list.find(w => w.code === item.wip_code) || list.find(w => w.code === item.rm_name) || list.find(w => w.code.toLowerCase() === name) || null
}

async function setWIPStock(code, newUnits) {
  return supabase.from('products').update({ units: newUnits, freezer_units: newUnits }).eq('code', code)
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
  if (code === CUSTOM_CAKE_CODE || isBuiltCake(code)) return units + ' cake' + (units === 1 ? '' : 's')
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
  // Running-balance RM/WIP projection across the whole open schedule —
  // { byId: { [scheduleId]: warns[] }, summary: [...] } — see projectSchedule().
  const [schedProjection, setSchedProjection] = useState(null)

  // Ingredient lots picked for the batch being logged, the saved batches that have
  // some, and the saved batch whose lots are being edited (see components/LotPicker.jsx).
  const [lots, setLots] = useState({})
  const [withLots, setWithLots] = useState(new Set())
  const [lotsBatch, setLotsBatch] = useState(null)
  const [slip, setSlip] = useState(null) // the production slip being checked in Log Batch
  const [savedSlip, setSavedSlip] = useState(null) // id of the last one saved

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
      supabase.from('products').select('code,name,category,price_per_pack,production_value,active,units').order('code'),
      supabase.from('production_schedule').select('*').order('scheduled_date').limit(50),
      supabase.from('productions').select('*').order('date', { ascending: false }).order('created_at', { ascending: false }).limit(100),
      supabase.from('raw_materials').select('name,stock,unit').order('name'),
    ])
    setProducts(p.data || [])
    setSchedule(s.data || [])
    setHistory(h.data || [])
    markLots(h.data || [])
    setRmList(rm.data || [])
    setLoading(false)
  }

  // Which of these batches have any lots recorded, for the buttons in History
  async function markLots(batches) {
    const ids = batches.map(b => b.id)
    const has = new Set()
    for (let i = 0; i < ids.length; i += 50) {
      const { data, error } = await supabase.from('production_lots').select('production_id').in('production_id', ids.slice(i, i + 50))
      if (error) return
      ;(data || []).forEach(r => has.add(r.production_id))
    }
    setWithLots(prev => new Set([...[...prev].filter(id => !ids.includes(id)), ...has]))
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
    normBom(bomRows).forEach(b => { (bomBy[b.product_code] = bomBy[b.product_code] || []).push(b) })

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
        warns.push({ info: 'Click Edit and pick which cake this is, so its stock can be checked' })
      } else {
        const rmMultiplier = SLAB_WEIGHT_G[s.product_code] ? out * SLAB_WEIGHT_G[s.product_code] : out
        for (const item of (bomBy[s.product_code] || [])) {
          if (!item.rm_name) continue
          const wipProduct = wipForLine(item, wipProds)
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
    markLots(data || [])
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

  async function checkRM(code, outputUnits) {
    const wipCodes = await getWIPCodes()
    // These 12 WIP "slab" codes have quantity entered = number of slabs/trays,
    // but their own BOM is stored per-gram-of-finished-slab — so raw-material
    // math needs grams (qty × slab weight), even though outputUnits itself
    // (used further down for stock) stays as the plain slab count.
    const rmMultiplier = SLAB_WEIGHT_G[code] ? outputUnits * SLAB_WEIGHT_G[code] : outputUnits
    const { data: bomRows } = await supabase.from('bom').select('rm_name,qty_per_unit,component_type,wip_code,unit').eq('product_code', code)
      const bom = normBom(bomRows)
    // A cake made for the first time isn't in the database yet — use its standard recipe
    const lines = bom?.length ? bom : cakeRecipe(code)
    if (!lines.length) return []
    const warns = []
    for (const item of lines) {
      if (!item.rm_name) continue
      const wipProduct = wipForLine(item, wipCodes)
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
    // Cakes are assembled from slabs, filling and frosting already made — only
    // those matter here, not the flour and eggs that went into them.
    if (isBuiltCake(code)) return warns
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
    // A cake's "input" is just a headcount, not trays/loaves/etc.
    const forcedType = isBuiltCake(code) ? 'units' : form.inputType
    setForm(f => ({ ...f, code, inputType: forcedType }))
    setLots({}) // lots belong to the product that was picked
    setSlip(null)
    if (code && form.inputQty) {
      const out = calcOutput(code, forcedType, form.inputQty)
      setForm(f => ({ ...f, outputUnits: String(out) }))
      const warns = await checkRM(code, out)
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

  // Products made by the mixer batch (BATCH_YIELD) default to 'batches';
  // switching away from one drops back to trays.
  function defaultInputType(code, current) {
    if (BATCH_YIELD[code]) return 'batches'
    if (isBuiltCake(code)) return 'units'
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
    const { scheduled_date, planned_input, input_type, notes } = editForm
    const product_code = menuCode(editForm.product_code)
    if (!scheduled_date || !product_code) { alert('Please fill in date and product.'); return }
    try { await ensureCakes([product_code]) } catch (err) { alert('Not saved — could not add this cake. ' + err.message); return }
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
    const code = menuCode(form.code)
    const { date, inputType, inputQty, outputUnits, rejectedUnits, rejectionReason, notes } = form
    if (!code || !inputQty || !outputUnits) { alert('Please fill in all fields.'); return }
    if (code === CUSTOM_CAKE_CODE) { alert('Please pick which cake this is — choose 🎂 Custom Cake in the product list.'); return }
    const totalOutput = parseInt(outputUnits)
    const rejected = parseInt(rejectedUnits) || 0
    const goodUnits = totalOutput - rejected

    if (rejected > totalOutput) { alert('Rejected units cannot exceed total output.'); return }
    if (rejected > 0 && !rejectionReason) { alert('Please select a rejection reason.'); return }

    // First time this combination is made: give it its own stock line and recipe
    try { await ensureCakes([code]) } catch (err) { alert('Not saved — could not add this cake. ' + err.message); return }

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
    {
      // Same grams-for-RM-only split as checkRM above: these 12 slab codes get
      // their raw-material deduction scaled by slab weight, but the stock
      // update above (freezer_units/units) already used totalOutput as the
      // plain slab count, which is correct and untouched.
      const rmMultiplier = SLAB_WEIGHT_G[code] ? totalOutput * SLAB_WEIGHT_G[code] : totalOutput
      const { data: bomRows } = await supabase.from('bom').select('rm_name,qty_per_unit,component_type,wip_code,unit').eq('product_code', code)
      const bom = normBom(bomRows)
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
          const wipProduct = wipForLine(item, wipProds)
          const wipCode = item.component_type === 'wip' ? item.wip_code : (wipProduct ? wipProduct.code : null)
          if (wipCode) {
            const wip = wipProduct || (wipProds || []).find(w => w.code === wipCode)
            if (wip) {
              const deductQty = item.qty_per_unit * rmMultiplier
              // No floor at 0 — a shortage should show as a negative balance, not vanish.
              await setWIPStock(wipCode, (wip.units || 0) - deductQty)
              wipCount++
            } else missedRM.push(wipCode)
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
      } else if (isBuiltCake(code)) {
        addLog('⚠️ ' + code + ' has no recipe — slabs, filling and frosting were NOT deducted. Add it on the Recipes page.', 'warn')
      }
    }

    const { data: saved, error: saveError } = await supabase.from('productions').insert({
      date, product_code: code, product_name: prod?.name || code,
      input_qty: parseFloat(inputQty), input_type: inputType,
      output_units: goodUnits,
      rejected_units: rejected || 0,
      rejection_reason: rejected > 0 ? rejectionReason : null,
      notes, created_by_name: profile?.name
    }).select('id').single()
    if (saveError) {
      addLog('❌ Stock was updated but the batch entry was NOT saved: ' + saveError.message, 'err')
      alert('Stock was updated, but the batch entry was not saved.\n\nDo not press Save again, or the stock will change twice. Tell an admin.\n\n' + saveError.message)
      return
    }
    // ── Ingredient lots, for the Trace page ──
    const lotsToSave = lotRows(lots, saved.id, profile?.name)
    if (lotsToSave.length) {
      const { error: lotError } = await supabase.from('production_lots').insert(lotsToSave)
      if (lotError) addLog('⚠️ Batch saved, but its lots were not: ' + (isMissingTable(lotError) ? LOTS_SQL_MSG : lotError.message) + ' Add them in History.', 'warn')
      else addLog('✓ ' + lotsToSave.length + ' lot' + (lotsToSave.length === 1 ? '' : 's') + ' recorded', 'ok')
    } else addLog('⚠️ No ingredient lots recorded for this batch. Add them in History.', 'warn')
    await supabase.from('activity').insert({
      type: 'production',
      title: code + ': +' + goodUnits + ' units frozen' + (rejected > 0 ? ' (' + rejected + ' rejected)' : ''),
      description: inputQty + ' ' + inputType + ' · ' + (prod?.name) + (rejected > 0 ? ' · ' + rejectionReason : ''),
      created_by_name: profile?.name
    })
    addLog('✓ Production saved!', 'ok')
    setForm({ date: new Date().toISOString().split('T')[0], code: '', inputType: 'units', inputQty: '', outputUnits: '', rejectedUnits: '', rejectionReason: '', notes: '' })
    setRmWarnings([])
    setLots({})
    if (slip) { setSavedSlip(slip.id); setSlip({ saved: true }) }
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
        const { data: bomRows } = await supabase.from('bom').select('rm_name,qty_per_unit,component_type,wip_code,unit').eq('product_code', h.product_code)
        const bom = normBom(bomRows)
        if (bom?.length) {
          const { data: wipProds } = await supabase.from('products').select('code,units').eq('category', 'WIP')
          const wipMap = {}
          ;(wipProds || []).forEach(w => { wipMap[w.code.toLowerCase()] = w })
          const { data: allRMs } = await supabase.from('raw_materials').select('name,stock,unit')
          for (const item of bom) {
            if (!item.rm_name) continue
            const wipProduct = wipForLine(item, wipProds)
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
    const { scheduled_date, planned_input, input_type, notes } = schedForm
    const product_code = menuCode(schedForm.product_code)
    if (!scheduled_date || !product_code) { alert('Please fill in date and product.'); return }
    try { await ensureCakes([product_code]) } catch (err) { alert('Not saved — could not add this cake. ' + err.message); return }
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
    // Scheduled under the old shared cake code: open with the product blank so
    // the kitchen picks the actual cake.
    const code = s.product_code === CUSTOM_CAKE_CODE ? '' : s.product_code
    setForm({ date: new Date().toISOString().split('T')[0], code, inputType: byBatch ? 'units' : (s.input_type || 'trays'), inputQty: byBatch ? '' : String(s.planned_input), outputUnits: byBatch ? '' : String(plannedOut), rejectedUnits: '', rejectionReason: '', notes: s.notes || '' })
    setLots({})
    setSlip(null)
    setView('log')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // From the Production Slip tab, filled online or read from a photo: open Log
  // Batch with it filled in, to check and save. Batches are logged in units.
  function logFromSlip(r) {
    const asUnits = r.inputType === 'batches'
    setForm({ date: r.date, code: r.code, inputType: asUnits ? 'units' : r.inputType, inputQty: String(asUnits ? r.output : r.input), outputUnits: String(r.output), rejectedUnits: r.rejected ? String(r.rejected) : '', rejectionReason: '', notes: r.notes || '' })
    setLots(r.lots || {})
    setSlip({ id: r.id, code: r.code, flags: r.flags || [] })
    setLog([])
    checkRM(r.code, r.output).then(setRmWarnings)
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
  const cakeProduct = products.find(p => p.code === menuCode(form.code))
  const cakeValue = cakeProduct ? productionValueFor(cakeProduct) : cakePrice(menuCode(form.code))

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
        <div style={{ display: 'flex', gap: 0, marginBottom: 20, borderBottom: '1px solid var(--border)', overflowX: 'auto', overflowY: 'hidden' }}>
          {['log','slip','schedule','rmusage','history'].map(v => (
            <button key={v} onClick={() => setView(v)}
              style={{ padding: '10px 20px', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'var(--mono)', fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0, letterSpacing: '2px', textTransform: 'uppercase', color: view===v?'var(--ink)':'var(--ink3)', borderBottom: view===v?'2px solid var(--ink)':'2px solid transparent', marginBottom: -1 }}>
              {v === 'log' ? '📝 Log Batch' : v === 'slip' ? '🖨 Production Slip' : v === 'schedule' ? '📅 Schedule' : v === 'rmusage' ? '🧴 RM Usage' : '📜 History'}
            </button>
          ))}
        </div>

        {view === 'log' && (
          <div className="grid2">
            <div className="card">
              <div className="card-title">Log Production Batch</div>
              {slip && (
                <div className={'alert ' + (slip.saved ? 'alert-green' : slip.flags.length ? 'alert-amber' : 'alert-green')} style={{ flexDirection: 'column', gap: 6 }}>
                  <strong>{slip.saved ? 'Slip saved.' : 'Production slip for ' + slip.code + '. Check it, then save below.'}</strong>
                  {!slip.saved && slip.flags.map((f, i) => <div key={i} style={{ fontSize: 13 }}>• {f}</div>)}
                  <button className="btn btn-secondary btn-sm" onClick={() => setView('slip')}>← Back to slips</button>
                </div>
              )}
              <div style={{ background: 'var(--blue-l)', padding: '8px 12px', borderRadius: 6, marginBottom: 14, fontSize: 11, color: 'var(--blue)' }}>
                📦 Production goes to <strong>freezer stock</strong>. RMs deducted for full batch. Only good units added to freezer.
              </div>
              <div className="field"><label>Date</label><input type="date" value={form.date} onChange={e => { setForm(f=>({...f,date:e.target.value})); setLots({}) }} /></div>
              <div className="field">
                <label>Product</label>
                <select style={selectStyle} value={oneCakeSelectValue(form.code)} onChange={e => handleCodeChange(codeFromSelect(e.target.value, form.code))}>
                  <option value="">Select product...</option>
                  <ProductOptions products={products} />
                </select>
              </div>
              {isBuiltCake(form.code) ? (
                <>
                  <div className="field">
                    <label>How many custom cakes?</label>
                    <input type="number" value={form.inputQty} onChange={e => handleQtyChange(e.target.value)} placeholder="0" />
                  </div>
                  <CakeForm code={form.code} onChange={handleCodeChange} stock={cakeProduct?.units || 0}>
                    {totalOut > 0 && <>
                      <div style={{ marginTop: 4 }}>Will deduct: {cakeRecipe(menuCode(form.code)).map(r => (products.find(p => p.code === r.wip_code)?.name || r.wip_code) + ' — ' + r.qty_per_unit * totalOut + (r.unit === 'ea' ? ' ea' : 'g')).join('  ·  ')}</div>
                      {isAdmin && <div style={{ marginTop: 4, fontWeight: 700, color: 'var(--kk-peach)' }}>Value: ${cakeValue}/cake × {totalOut} = ${(cakeValue * totalOut).toFixed(0)}</div>}
                    </>}
                  </CakeForm>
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
              {form.code && <LotPicker code={menuCode(form.code)} date={form.date} output={totalOut} value={lots} onChange={setLots} />}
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

        {/* Kept on the page while another tab is open, so a photo being read isn't lost */}
        <div style={{ display: view === 'slip' ? 'block' : 'none' }}>
          <SlipBuilder products={products} calcOutput={calcOutput} packsDisplay={packsDisplay} onLog={logFromSlip} savedId={savedSlip}>
            <ProductOptions products={products} />
          </SlipBuilder>
        </div>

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
                                <button onClick={() => setLotsBatch(h)}
                                  style={{ background: withLots.has(h.id) ? 'var(--green-l)' : 'none', border: '1px solid var(--green)', color: 'var(--green)', borderRadius: 3, padding: '3px 8px', marginRight: 6, fontSize: 11, cursor: 'pointer', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>
                                  {withLots.has(h.id) ? '✓ Lots' : '+ Lots'}
                                </button>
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
                                <button onClick={() => setLotsBatch(h)}
                                  style={{ background: withLots.has(h.id) ? 'var(--green-l)' : 'none', border: '1px solid var(--green)', color: 'var(--green)', borderRadius: 3, padding: '3px 8px', marginRight: 6, fontSize: 11, cursor: 'pointer', fontFamily: 'var(--mono)', whiteSpace: 'nowrap' }}>
                                  {withLots.has(h.id) ? '✓ Lots' : '+ Lots'}
                                </button>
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

      {lotsBatch && <LotsModal batch={lotsBatch} by={profile?.name} onClose={() => setLotsBatch(null)}
        onSaved={() => { markLots([lotsBatch]); setLotsBatch(null) }} />}

      {/* ADD SCHEDULE MODAL */}
      {showScheduleModal && (
        <div className="modal-bg" onClick={e => e.target===e.currentTarget && setShowScheduleModal(false)}>
          <div className="modal">
            <button className="modal-close" onClick={() => setShowScheduleModal(false)}>×</button>
            <div className="modal-title">SCHEDULE PRODUCTION</div>
            <div className="field"><label>Date</label><input type="date" value={schedForm.scheduled_date} onChange={e => setSchedForm(f=>({...f,scheduled_date:e.target.value}))} /></div>
            <div className="field">
              <label>Product</label>
              <select style={selectStyle} value={oneCakeSelectValue(schedForm.product_code)} onChange={e => handleSchedProductChange(codeFromSelect(e.target.value, schedForm.product_code))}>
                <option value="">Select...</option>
                <ProductOptions products={products} />
              </select>
            </div>
            <CakeForm code={schedForm.product_code} onChange={handleSchedProductChange} />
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
              <select style={selectStyle} value={oneCakeSelectValue(editForm.product_code)} onChange={e => handleEditProductChange(codeFromSelect(e.target.value, editForm.product_code))}>
                <option value="">Select...</option>
                <ProductOptions products={products} />
              </select>
            </div>
            <CakeForm code={editForm.product_code} onChange={handleEditProductChange} />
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

// Product dropdown: one Custom Cake entry on top (see CakeForm), then products.
function ProductOptions({ products }) {
  return (<>
    <option value={ONE_CAKE_VALUE}>🎂 Custom Cake</option>
    {products.filter(p => p.active !== false && p.code !== CUSTOM_CAKE_CODE && !isBuiltCake(p.code)).map(p => <option key={p.code} value={p.code}>{p.category==='WIP' ? '🧁 ' : ''}{p.code} — {p.name}</option>)}
  </>)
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
