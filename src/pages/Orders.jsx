import React, { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import * as XLSX from 'xlsx-js-style'
import JSZip from 'jszip'
import { PACK_SIZE, TRAY_YIELD, STOCK_ALIAS, loadProductConfig } from '../lib/productConfig'
import { AI_MODEL, replyText } from '../lib/aiModel'

const STATUS_COLORS = { order_sheet: 'green', archived: 'purple' }
const STATUS_LABELS = { order_sheet: 'Active', archived: 'Archived' }
const DELIVERY_DAYS = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']

const API_HEADERS = {
  'Content-Type': 'application/json',
  'x-api-key': process.env.REACT_APP_ANTHROPIC_KEY,
  'anthropic-version': '2023-06-01',
  'anthropic-dangerous-direct-browser-access': 'true',
}

// ── Case → Pack conversion map ─────────────────────────────
// Default: 1 case = 6 packs
// PVBRG, KCOC: 1 case = 12 packs
// Cakes: 1 case = 4 packs
const PACKS_PER_CASE_MAP = {
  PVBRG: 12, KCOC: 12,
  KLRCKE: 4, KCCKE: 4, KVCKE: 4,
  KCC: 4, KVC: 4, KLRCup: 4,
  PRMC: 4, CMC: 4, LMC: 4, TMC: 4,
}

// Natures Emporium-specific bulk case sizes
const NATURES_BULK_CASE_MAP = {
  KWAL: 12, KAB: 12,       // 12 units per case
  KCC: 6, KVC: 6, KLRCup: 6, // 6 units per case
}

function getPacksPerCase(code) {
  return PACKS_PER_CASE_MAP[code] || 6
}

// ── Convert item to packs (canonical display unit) ──────────
function itemToPacks(item) {
  if (item.item_type === 'bulk') return null // bulk uses units
  if (item.packs) return Math.round(item.packs)
  if (item.cases) return Math.round(parseFloat(item.cases) * (item.packs_per_case || getPacksPerCase(item.product_code) || 6))
  // fallback: quantity / units_per_pack
  const upp = item.units_per_pack || 1
  return Math.round((item.quantity || 0) / upp)
}

const RETAIL_COLS = [
  // MUFFINS (2)
  { code: 'PBB', name: 'Protein Blueberry Muffins' }, { code: 'PCC', name: 'Protein Choco Muffins' },
  // NATURES PRIVATE LABEL (4)
  { code: 'NALCO-S', name: 'Natures Almond Cookie Single' }, { code: 'NALCO-D', name: 'Natures Almond Cookie Double' },
  { code: 'NALCOB', name: "Nature's Almond Coconut Bites" }, { code: 'NBFB', name: "Nature's Breakfast Bites" },
  // WHOLE CAKES (3)
  { code: 'TRFC', name: 'Truffle Cake - 6 Inch' }, { code: 'KLRCKE', name: 'KLR Cake - 6 Inch' }, { code: 'KCCKE', name: 'KCC Cake - 6 Inch' },
  // BREAD & LOAVES (5)
  { code: 'PVFB', name: 'Focaccia' }, { code: 'PVBB', name: 'Banana Bread' }, { code: 'KPL', name: 'Pumpkin Loaf' }, { code: 'GBL', name: 'Ginger Loaf' }, { code: 'BAGL', name: 'Paleo Bagels' },
  // DOUGHNUTS (2)
  { code: 'KSCD', name: 'Keto Cinnamon Donuts' }, { code: 'VPBD', name: 'Vegan PB Donuts' },
  // CAKE SLICES (4)
  { code: 'PCrt', name: 'Carrot Cake' }, { code: 'VSCS', name: 'Vanilla Strawberry Cake Slice' }, { code: 'TRFCS', name: 'Truffle Cake Slice' }, { code: 'HRCS', name: 'Hazelnut Royale Cake Slice' },
  // COOKIES - PALEO (4)
  { code: 'POS', name: 'PO Shortbread Cookies' }, { code: 'PGCo', name: 'Ginger Cookies' }, { code: 'PVHC', name: 'Hemp Vegan Cookies' }, { code: 'HPCo', name: 'Hazelnut Protein Cookies' },
  // COOKIES - KETO (5)
  { code: 'KCOC', name: 'Keto Collagen Cookie Pouch' }, { code: 'KSCo', name: 'Keto Snickerdoodle Cookies' }, { code: 'KAB', name: 'Keto Almond Butter Cookies' }, { code: 'KWAL', name: 'Keto Walnut Cookies' }, { code: 'KABIS', name: 'Keto Almond Biscotti' },
  // BROWNIE & BARS (5)
  { code: 'PVBRG', name: 'Brownie Ganache Pouch' }, { code: 'PVBR', name: 'Paleo Vegan Brownie' }, { code: 'VPCAN', name: 'Pecan Bars' }, { code: 'PNF', name: "No'tella Bars" }, { code: 'VPB', name: 'Pistachio Bars' },
  // MINI CAKES (4)
  { code: 'TMC', name: 'Truffle Mini Cake' }, { code: 'PRMC', name: 'Pistachio Raspberry Mini Cake' }, { code: 'CMC', name: 'Carrot Mini Cake' }, { code: 'LMC', name: 'Lemon Mini Cake' },
  // CAKE CUPS (4)
  { code: 'TCKCU', name: 'Truffle Cake Cup' }, { code: 'KSCKCU', name: 'Keto Strawberry Cheesecake' }, { code: 'LCKCU', name: 'Lemon Cake Cup' }, { code: 'CCKCU', name: 'Carrot Cake Cup' },
  // HOLIDAY EDITION (6)
  { code: 'CCB', name: 'Chocolate Cinnamon Bark' }, { code: 'WSBIS', name: 'Winter Spiced Biscotti' }, { code: 'COBIS', name: 'Choc Orange Biscotti' }, { code: 'SFNL', name: 'Spiced Fruit & Nut Loaf' }, { code: 'CCBS', name: 'Chocolate Coconut Bliss Squares' }, { code: 'PRMNTBG', name: 'Peppermint Brownie 2pk' },
  // 2-PACKS (3) — ordinary retail packs, just pulled from an existing bar's
  // freezer stock and bagged 2 at a time instead of having their own bake/pack
  // run (see STOCK_ALIAS below)
  { code: 'VPB2P', name: 'Pistachio 2 Pack' }, { code: 'PNF2P', name: "No'tella Fudge 2 Pack" }, { code: 'VPCAN2P', name: 'Pecan Pie 2 Pack' },
]

// Retail Packs column widths (Excel width units), set from Neil's pixel widths as
// Mac Excel shows them: width = px / 6. B, C, H, K, L were not specified and keep
// their earlier values.
const RETAIL_REF_WIDTHS = {
  PBB: 19.67, PCC: 16.50, 'NALCO-S': 19.33, 'NALCO-D': 21.00, NALCOB: 18.33, NBFB: 17.17, TRFC: 19.17,
  KLRCKE: 17.00, KCCKE: 14.83, PVFB: 16.67, PVBB: 15.17, KPL: 16.17, GBL: 13.50, BAGL: 14.00,
  KSCD: 19.00, VPBD: 14.83, PCrt: 15.33, VSCS: 20.00, TRFCS: 14.67, HRCS: 17.83, POS: 21.00,
  PGCo: 15.67, PVHC: 16.00, HPCo: 17.83, KCOC: 17.50, KSCo: 26.83, KAB: 16.00, KWAL: 17.33,
  KABIS: 15.67, PVBRG: 17.33, PVBR: 16.83, VPCAN: 17.00, PNF: 15.33, VPB: 16.83, TMC: 13.00,
  PRMC: 20.00, CMC: 13.00, LMC: 14.33, TCKCU: 16.17, KSCKCU: 22.83, LCKCU: 16.50, CCKCU: 16.00,
  CCB: 20.33, WSBIS: 18.17, COBIS: 15.00, SFNL: 13.00, CCBS: 19.83, PRMNTBG: 23.50, VPB2P: 18.00,
  PNF2P: 16.00, VPCAN2P: 22.00,
}


const BULK_COLS = [
  // CUPCAKES
  { code: 'KCC', name: 'Keto Chocolate Cupcake' }, { code: 'KVC', name: 'Keto Vanilla Cupcake' },
  { code: 'KLRCup', name: 'KLR Cupcake' }, { code: 'CKAC', name: 'Keto Almond Chocolate Cupcake' },
  { code: 'CKHH', name: 'Hazelnut Haven Cupcake' },
  // COOKIES
  { code: 'KABBu', name: 'Almond Butter Cookies' }, { code: 'KWALBu', name: 'Keto Walnut Cookies' },
  { code: 'HPCoBu', name: 'Hazelnut Protein Cookies' }, { code: 'PVHCBu', name: 'Vegan Hemp Cookies' },
  { code: 'KABISBu', name: 'Keto Almond Biscotti' },
  // BARS
  { code: 'VPCANBu', name: 'Pecan Bars' }, { code: 'VPBBu', name: 'Pistachio Bars' },
  { code: 'PNFBu', name: "No'tella Bars" }, { code: 'PVBRGBu', name: 'Brownie Ganache Bulk' },
  // MUFFINS
  { code: 'PBBBu', name: 'Protein Blueberry Muffins' }, { code: 'PCCBu', name: 'Protein Choco Muffins' },
  { code: 'KLRBu', name: 'Keto Lemon Rasp Muffins' },
  // DONUTS
  { code: 'KSCDBu', name: 'Sweet Cinnamon Donuts' },
  // GO BANANAS
  { code: 'PVBBSLF', name: 'Banana Bread Slices WITH FROSTING' },
  { code: 'PVBBSL', name: 'Banana Bread Slices — NO FROSTING' },
]

export const BULK_CODES = new Set(BULK_COLS.map(c => c.code))

const BULK_MAP = {
  PBB: 'PBBBu', PCC: 'PCCBu', KLR: 'KLRBu',
  KAB: 'KABBu', KWAL: 'KWALBu', HPCo: 'HPCoBu', PVHC: 'PVHCBu', KABIS: 'KABISBu',
  KSCD: 'KSCDBu', VPCAN: 'VPCANBu', VPB: 'VPBBu', PNF: 'PNFBu',
}

// Some SKUs on the order sheet don't carry their own stock — they're made on
// demand from a different (base) product (bulk "...Bu" variants, banana bread
// slices, KLR cupcake, the VPB/PNF/VPCAN 2-packs). That link now lives in the
// products table (stock_base_code / stock_units_per_base) — see lib/productConfig.js —
// the same single copy Dispatch.jsx reads, so the two can't drift apart.

// ── Custom Cake configurator ─────────────────────────────────
// "Custom Cake" is a single $60 product in the catalog (code CSTCK) — no
// fixed recipe/BOM of its own. When it's picked as an order item these extra
// dropdowns appear so the kitchen knows what to actually bake; the choices
// get folded into that line item's own `notes` field (no schema change
// needed) rather than stored as separate columns.
const CUSTOM_CAKE_CODE = 'CSTCK'
const CAKE_SLAB_OPTIONS = ['Chocolate', 'Vanilla', 'KLR']
const CAKE_SIZE_OPTIONS = ['6', '9']
const CAKE_LAYER_OPTIONS = ['2', '3', '4']
const CAKE_FROSTING_OPTIONS = ['Chocolate', 'Vanilla Paleo', 'Vanilla Keto', 'Cream Cheese', 'Truffle Cream']
// Display names — internal keys stay the same as Production.jsx so its
// [CAKE:...] tags and WIP mappings keep working.
const CAKE_FROSTING_LABELS = { Chocolate: 'Chocolate Ganache', 'Vanilla Paleo': 'Maple Sugar (Paleo Frosting)' }
const frostingLabel = f => CAKE_FROSTING_LABELS[f] || f
const CAKE_FILLING_OPTIONS = ['None', 'Strawberry Jam', 'Raspberry Jam', 'Hazelnut']
// Named cakes — picking one pre-fills slab / filling / frosting. `frostings`
// lists the allowed frostings; the first is the default. Keep in sync with
// CAKE_FLAVOURS in Production.jsx.
const CAKE_FLAVOURS = [
  { name: 'Vanilla Strawberry',   slab: 'Vanilla',   filling: 'Strawberry Jam', frostings: ['Vanilla Paleo'] },
  { name: 'Vanilla Raspberry',    slab: 'Vanilla',   filling: 'Raspberry Jam',  frostings: ['Vanilla Paleo'] },
  { name: 'Chocolate Hazelnut',   slab: 'Chocolate', filling: 'Hazelnut',       frostings: ['Chocolate'] },
  { name: 'Chocolate Raspberry',  slab: 'Chocolate', filling: 'Raspberry Jam',  frostings: ['Chocolate', 'Vanilla Paleo'] },
  { name: 'Chocolate Strawberry', slab: 'Chocolate', filling: 'Strawberry Jam', frostings: ['Chocolate', 'Vanilla Paleo'] },
  { name: 'Chocolate Truffle',    slab: 'Chocolate', filling: 'None',           frostings: ['Truffle Cream'] },
]
// Price depends on size + layers only (not slab/frosting) — kept in sync with
// the same table in Production.jsx (CAKE_PRICE / priceForCake).
const CAKE_PRICE = { '6-2': 15, '6-3': 20, '6-4': 30, '9-2': 20, '9-3': 30, '9-4': 40 }
function priceForCake(size, layers) {
  return CAKE_PRICE[size + '-' + layers] ?? (size === '9' ? 20 : 15)
}

function buildCakeNotes(item) {
  const parts = []
  if (item.cake_slab) parts.push(item.cake_slab + ' slab')
  if (item.cake_size) parts.push(item.cake_size + '" size')
  if (item.cake_layers) parts.push(item.cake_layers + ' layers')
  if (item.cake_filling && item.cake_filling !== 'None') parts.push(item.cake_filling + ' filling')
  if (item.cake_frosting) { const l = frostingLabel(item.cake_frosting); parts.push(/frosting/i.test(l) ? l : l + ' frosting') }
  const head = item.cake_flavour ? item.cake_flavour + ' Cake' : 'Cake'
  const spec = (parts.length || item.cake_flavour) ? head + (parts.length ? ' — ' + parts.join(', ') : '') : ''
  if (!item.cake_extra) return spec
  return spec ? spec + ' | ' + item.cake_extra : item.cake_extra
}

// Reverse of buildCakeNotes — rebuilds the cake_* fields from a saved item's
// notes so the Edit Order dropdowns come back filled in (cake choices are only
// stored inside `notes`). Handles notes saved before flavours/fillings existed.
function parseCakeNotes(notes) {
  const out = {}
  if (!notes) return out
  const m = /^(?:Custom Cake(?: \(([^)]+)\))?|(.*?) ?Cake)(?: — ([^|]*))?(?: \| ([\s\S]*))?$/.exec(notes)
  const flavour = m && (m[1] || m[2])
  if (!m || (m[2] && !CAKE_FLAVOURS.some(f => f.name === m[2]))) { out.cake_extra = notes; return out }
  if (flavour) out.cake_flavour = flavour
  m[1] = m[3]; m[3] = m[4]
  if (m[3]) out.cake_extra = m[3]
  const labelToKey = Object.fromEntries(CAKE_FROSTING_OPTIONS.map(k => [frostingLabel(k), k]))
  ;(m[1] || '').split(',').map(x => x.trim()).filter(Boolean).forEach(part => {
    if (labelToKey[part]) out.cake_frosting = labelToKey[part]
    else if (part.endsWith(' slab')) out.cake_slab = part.slice(0, -5)
    else if (part.endsWith('" size')) out.cake_size = part.slice(0, -6)
    else if (part.endsWith(' layers')) out.cake_layers = part.slice(0, -7)
    else if (part.endsWith(' filling')) out.cake_filling = part.slice(0, -8)
    else if (part.endsWith(' frosting')) { const f = part.slice(0, -9); out.cake_frosting = labelToKey[f] || f }
  })
  if (out.cake_slab && !out.cake_filling) out.cake_filling = 'None'
  return out
}

// Sets one cake-option field on the item, rebuilds its `notes` string from the
// merged selections, and — when size or layers changed — reprices the line
// item to match (price_per_pack is what order totals/value actually use).
// Used by both the New Order and Edit Order modals (they pass their own
// updateItem/updateEditItem as updateFn).
function applyCakeOption(item, idx, field, val, updateFn) {
  let changes = { [field]: val }
  if (field === 'cake_flavour') {
    const f = CAKE_FLAVOURS.find(x => x.name === val)
    if (f) changes = { cake_flavour: f.name, cake_slab: f.slab, cake_filling: f.filling, cake_frosting: f.frostings[0] }
  } else if (field === 'cake_slab' || field === 'cake_filling') {
    // Changing slab/filling by hand means it's no longer the named cake
    const f = CAKE_FLAVOURS.find(x => x.name === item.cake_flavour)
    if (f && f[field === 'cake_slab' ? 'slab' : 'filling'] !== val) changes.cake_flavour = ''
  }
  const merged = { ...item, ...changes }
  Object.entries(changes).forEach(([k, v]) => updateFn(idx, k, v))
  updateFn(idx, 'notes', buildCakeNotes(merged))
  if (('cake_size' in changes || 'cake_layers' in changes) && merged.cake_size && merged.cake_layers) {
    updateFn(idx, 'price_per_pack', priceForCake(merged.cake_size, merged.cake_layers))
  }
}

// Picking one of the named cakes from the product dropdown. Every cake is
// saved under the CSTCK product so Production / inventory / costing are
// unchanged; the cake name goes in product_name and the line's notes.
function pickCake(item, idx, name, updateFn, products) {
  const f = CAKE_FLAVOURS.find(x => x.name === name); if (!f) return
  const p = products.find(x => x.code === CUSTOM_CAKE_CODE)
  const size = item.product_code === CUSTOM_CAKE_CODE && item.cake_size ? item.cake_size : '6'
  const layers = item.product_code === CUSTOM_CAKE_CODE && item.cake_layers ? item.cake_layers : '2'
  const changes = {
    product_code: CUSTOM_CAKE_CODE, product_name: f.name + ' Cake',
    cake_flavour: f.name, cake_slab: f.slab, cake_filling: f.filling,
    cake_frosting: f.frostings.includes(item.cake_frosting) ? item.cake_frosting : f.frostings[0],
    cake_size: size, cake_layers: layers, price_per_pack: priceForCake(size, layers),
    packs_per_case: parseInt(p?.packs_per_case) || 1, units_per_pack: 1,
  }
  Object.entries(changes).forEach(([k, v]) => updateFn(idx, k, v))
  if (item.packs) updateFn(idx, 'quantity', item.packs)
  updateFn(idx, 'notes', buildCakeNotes({ ...item, ...changes }))
}
const CAKE_VALUE = 'CAKE:'
const productSelectValue = item => item.product_code === CUSTOM_CAKE_CODE
  ? (item.cake_flavour ? CAKE_VALUE + item.cake_flavour : CUSTOM_CAKE_CODE)
  : (item.product_code || '')
// Product dropdown options: regular products (Custom Cake hidden) + the cakes.
function ProductOptions({ products, item }) {
  return (<>
    {products.filter(p => p.code !== CUSTOM_CAKE_CODE).map(p => <option key={p.code} value={p.code}>{p.code} — {p.name}</option>)}
    <optgroup label="Cakes">
      {CAKE_FLAVOURS.map(f => <option key={f.name} value={CAKE_VALUE + f.name}>{f.name} Cake</option>)}
    </optgroup>
    {item.product_code === CUSTOM_CAKE_CODE && !item.cake_flavour && <option value={CUSTOM_CAKE_CODE}>{item.product_name || 'Custom Cake'} (older order)</option>}
  </>)
}

// Cake option picker shown under a Custom Cake line (New + Edit Order modals).
function CakeOptions({ item, idx, updateFn, sel }) {
  const s = { ...sel, width:'auto', padding:'6px 8px', fontSize:11 }
  const flav = CAKE_FLAVOURS.find(x => x.name === item.cake_flavour)
  const frostings = flav ? flav.frostings : CAKE_FROSTING_OPTIONS
  const set = (field) => e => applyCakeOption(item, idx, field, e.target.value, updateFn)
  return (
    <div style={{ display:'flex', gap:6, flexWrap:'wrap', width:'100%', marginTop:2, background:'#fff', border:'1px dashed var(--kk-peach)', borderRadius:6, padding:8 }}>
      {flav ? (
        <span style={{ fontSize:11, color:'var(--ink2)', alignSelf:'center', marginRight:4 }}>
          {flav.slab} slab{flav.filling !== 'None' ? ' · ' + flav.filling : ''}
        </span>
      ) : (<>
        <select style={s} value={item.cake_slab || ''} onChange={set('cake_slab')}>
          <option value="">Slab...</option>
          {CAKE_SLAB_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
        </select>
        <select style={s} value={item.cake_filling || ''} onChange={set('cake_filling')}>
          <option value="">Filling...</option>
          {CAKE_FILLING_OPTIONS.map(o => <option key={o} value={o}>{o === 'None' ? 'No filling' : o}</option>)}
        </select>
      </>)}
      <select style={s} value={item.cake_size || ''} onChange={set('cake_size')}>
        <option value="">Size...</option>
        {CAKE_SIZE_OPTIONS.map(o => <option key={o} value={o}>{o}"</option>)}
      </select>
      <select style={s} value={item.cake_layers || ''} onChange={set('cake_layers')}>
        <option value="">Layers...</option>
        {CAKE_LAYER_OPTIONS.map(o => <option key={o} value={o}>{o} layers</option>)}
      </select>
      {frostings.length === 1 && flav
        ? <span style={{ fontSize:11, color:'var(--ink2)', alignSelf:'center' }}>· {frostingLabel(frostings[0])}</span>
        : <select style={s} value={item.cake_frosting || ''} onChange={set('cake_frosting')}>
            <option value="">Frosting...</option>
            {frostings.map(o => <option key={o} value={o}>{frostingLabel(o)}</option>)}
          </select>}
      <input type="text" placeholder="Anything else (message, decoration)..." value={item.cake_extra || ''} onChange={set('cake_extra')} style={{ ...s, flex:1, minWidth:160 }} />
    </div>
  )
}

const S = {
  KK_GREEN: '223824', KK_CREAM: 'E3DDD1', KK_PEACH: 'E79B81', CAT_GREEN: '2D4A35',
  TOTAL_BG: 'C8E6C9', TOTAL_FG: '1B5E20', GRAND_BG: '223824', GRAND_FG: 'E3DDD1',
  DAY_BG: '521B93', DAY_FG: 'F7FFAE', QTY_FG: '1A3A20', VAL_BG: 'E8F5E9',
  STORE_PALETTE: ['F7FFAE','F8C7F1','D4E6FF','C1C985','D19EB9','E8F5E9','FFE4B5','E6E0FF','FFDAB9','C8F5F0'],
}

function cellStyle(bg, fg, bold = false, size = 10, wrap = false, halign = 'center') {
  return {
    font: { name: 'Calibri', sz: size, bold, color: { rgb: fg || '000000' } },
    fill: { fgColor: { rgb: bg || 'FFFFFF' } },
    alignment: { horizontal: halign, vertical: 'center', wrapText: wrap },
    border: {
      top: { style: 'thin', color: { rgb: '000000' } },
      bottom: { style: 'thin', color: { rgb: '000000' } },
      left: { style: 'thin', color: { rgb: '000000' } },
      right: { style: 'thin', color: { rgb: '000000' } },
    }
  }
}

function applyStyles(ws, totalRows, numCols, dayRowIdxs, totalRowIdxs, storeRowIdxs, includePricing, grandTotalIdx, headerRowIdx, notesColIdx, catColorByCol) {
  const encode = (r, c) => XLSX.utils.encode_cell({ r, c })
  const storeArr = [...storeRowIdxs]
  for (let r = 0; r < totalRows; r++) {
    for (let c = 0; c < numCols; c++) {
      const addr = encode(r, c)
      if (!ws[addr]) ws[addr] = { v: '', t: 's' }
      if (r === 0) { ws[addr].s = cellStyle(S.KK_GREEN, S.KK_CREAM, true, 14, false, c === 0 ? 'left' : 'center'); continue }
      if (r === headerRowIdx) {
        if (c === 0) ws[addr].s = cellStyle(S.KK_GREEN, S.KK_CREAM, true, 36, true, 'left')
        else if (notesColIdx !== undefined && c === notesColIdx) ws[addr].s = cellStyle('FBC02D', '3E2723', true, 10, true, 'center')
        else if (includePricing && c === numCols - 1) ws[addr].s = cellStyle(S.KK_PEACH, 'FFFFFF', true, 10, true, 'center')
        else ws[addr].s = cellStyle(S.KK_GREEN, S.KK_CREAM, true, 20, true, 'center')
        continue
      }
      if (r === 1 && headerRowIdx !== 1) {
        const bg = (catColorByCol && catColorByCol[c]) || S.CAT_GREEN
        ws[addr].s = cellStyle(bg, 'FFFFFF', true, 30, false, 'center'); continue
      }
      if (grandTotalIdx !== undefined && r === grandTotalIdx) {
        ws[addr].s = c === 0 ? cellStyle(S.GRAND_BG, S.GRAND_FG, true, 11, false, 'left') : cellStyle(S.GRAND_BG, S.GRAND_FG, true, 20, false, 'center')
        continue
      }
      if (r === grandTotalIdx + 1) {
        // Total Units row
        ws[addr].s = c === 0
          ? cellStyle('1B5E20', 'FFFFFF', true, 11, false, 'left')
          : cellStyle('E8F5E9', '1B5E20', true, 14, false, 'center')
        continue
      }
      if (r === grandTotalIdx + 2) {
        // Trays to Make row
        ws[addr].s = c === 0
          ? cellStyle('4A148C', 'FFFFFF', true, 11, false, 'left')
          : cellStyle('EDE7F6', '4A148C', true, 14, false, 'center')
        continue
      }
      if (dayRowIdxs.has(r)) { ws[addr].s = cellStyle(S.DAY_BG, S.DAY_FG, true, 36, false, c === 0 ? 'left' : 'center'); continue }
      if (totalRowIdxs.has(r)) {
        if (c === 0) ws[addr].s = cellStyle(S.TOTAL_BG, S.TOTAL_FG, true, 20, false, 'left')
        else if (includePricing && c === numCols - 1 && notesColIdx === undefined) ws[addr].s = cellStyle(S.VAL_BG, S.TOTAL_FG, true, 20, false, 'center')
        else ws[addr].s = cellStyle(S.TOTAL_BG, S.TOTAL_FG, true, 20, false, 'center')
        continue
      }
      if (storeRowIdxs.has(r)) {
        const storePos = storeArr.indexOf(r)
        const rowBg = S.STORE_PALETTE[storePos % S.STORE_PALETTE.length]
        if (c === 0) ws[addr].s = cellStyle(rowBg, '111111', true, 36, false, 'left')
        else if (notesColIdx !== undefined && c === notesColIdx) {
          const hasNote = ws[addr].v && ws[addr].v !== ''
          ws[addr].s = hasNote
            ? { font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '3E2723' } }, fill: { fgColor: { rgb: 'FFF9C4' } }, alignment: { horizontal: 'left', vertical: 'center', wrapText: true }, border: { top: { style: 'medium', color: { rgb: 'FBC02D' } }, bottom: { style: 'medium', color: { rgb: 'FBC02D' } }, left: { style: 'medium', color: { rgb: 'FBC02D' } }, right: { style: 'medium', color: { rgb: 'FBC02D' } } } }
            : cellStyle(rowBg, 'BBBBBB', false, 10, false, 'center')
        }
        else if (includePricing && c === numCols - 1 && notesColIdx === undefined) { const hasVal = ws[addr].v && ws[addr].v !== ''; ws[addr].s = cellStyle(S.VAL_BG, S.TOTAL_FG, hasVal, 20, false, 'center') }
        else if (includePricing && notesColIdx !== undefined && c === numCols - 2) { const hasVal = ws[addr].v && ws[addr].v !== ''; ws[addr].s = cellStyle(S.VAL_BG, S.TOTAL_FG, hasVal, 20, false, 'center') }
        else if (c > 0 && ws[addr].v) ws[addr].s = cellStyle(rowBg, S.QTY_FG, true, 20, false, 'center')
        else ws[addr].s = cellStyle(rowBg, 'BBBBBB', false, 10, false, 'center')
        continue
      }
      ws[addr].s = { fill: { fgColor: { rgb: 'FFFFFF' } } }
    }
  }
}

// ── Freeze panes ──────────────────────────────────────────
// xlsx-js-style's writer has no native freeze-pane support, so we write the
// workbook normally, then post-process the raw xlsx (a zip) to inject the
// <pane>/<selection> XML into each target sheet's <sheetView>.
async function addFreezePanes(buffer, freezeConfig) {
  const zip = await JSZip.loadAsync(buffer)
  const wbXml = await zip.file('xl/workbook.xml').async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels').async('string')

  const sheetNameToRid = {}
  const sheetRe = /<sheet name="([^"]+)"[^>]*r:id="(rId\d+)"/g
  let m
  while ((m = sheetRe.exec(wbXml))) sheetNameToRid[m[1]] = m[2]

  const ridToTarget = {}
  const relRe = /<Relationship Id="(rId\d+)"[^>]*Target="([^"]+)"/g
  while ((m = relRe.exec(relsXml))) ridToTarget[m[1]] = m[2]

  for (const [sheetName, freeze] of Object.entries(freezeConfig)) {
    const rid = sheetNameToRid[sheetName]
    if (!rid) continue
    const target = ridToTarget[rid]
    if (!target) continue
    const path = 'xl/' + target
    const file = zip.file(path)
    if (!file) continue
    let xml = await file.async('string')
    const { xSplit, ySplit, topLeftCell } = freeze
    const activePane = xSplit > 0 ? 'bottomRight' : 'bottomLeft'
    const paneXml = (xSplit > 0 ? '<pane xSplit="' + xSplit + '" ySplit="' + ySplit + '" topLeftCell="' + topLeftCell + '" activePane="' + activePane + '" state="frozen"/>' : '<pane ySplit="' + ySplit + '" topLeftCell="' + topLeftCell + '" activePane="' + activePane + '" state="frozen"/>') + '<selection pane="' + activePane + '" activeCell="' + topLeftCell + '" sqref="' + topLeftCell + '"/>'
    if (/<sheetView([^>]*)\/>/.test(xml)) {
      xml = xml.replace(/<sheetView([^>]*)\/>/, '<sheetView$1>' + paneXml + '</sheetView>')
    } else if (/<sheetView([^>]*)>/.test(xml)) {
      xml = xml.replace(/<sheetView([^>]*)>/, '<sheetView$1>' + paneXml)
    }
    zip.file(path, xml)
  }
  return zip.generateAsync({ type: 'blob' })
}

// Writes the workbook with freeze panes applied, falling back to a normal
// write (no freeze) if anything in the post-processing step fails.
async function writeWorkbookWithFreeze(wb, filename, freezeConfig) {
  try {
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' })
    const blob = await addFreezePanes(buf, freezeConfig)
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = filename
    document.body.appendChild(a); a.click(); document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (err) {
    console.error('Freeze-pane post-processing failed, exporting without freeze panes:', err)
    XLSX.writeFile(wb, filename)
  }
}

// ── Helper: get packs from an order_item (always packs, never cases/units) ──
function getItemPacks(item) {
  if (item.packs) return Math.round(item.packs)
  const ppc = item.packs_per_case || getPacksPerCase(item.product_code) || 6
  if (item.cases) return Math.round(parseFloat(item.cases) * ppc)
  const upp = item.units_per_pack || 1
  return Math.round((item.quantity || 0) / Math.max(1, upp))
}

function buildRetailSheet(wb, orders, includePricing, weekLabel) {
  const ws = XLSX.utils.aoa_to_sheet([])
  const title = 'KONSCIOUS KITCHEN — ORDER SHEET' + (weekLabel ? ' — ' + weekLabel : '')
  const numCols = RETAIL_COLS.length + 1 + (includePricing ? 1 : 0) + 1 // +1 store, +1 notes (always)
  const notesColIdx = numCols - 1
  const rows = []
  const titleRow = [title]; for (let i = 1; i < numCols; i++) titleRow.push(''); rows.push(titleRow)
  const catGroups = [[2,'MUFFINS'],[4,'NATURES PRIVATE LABEL'],[3,'WHOLE CAKES'],[5,'BREAD & LOAVES'],[2,'DOUGHNUTS'],[4,'CAKE SLICES'],[4,'COOKIES - PALEO'],[5,'COOKIES - KETO'],[5,'BROWNIE & BARS'],[4,'MINI CAKES'],[4,'CAKE CUPS'],[6,'HOLIDAY EDITION'],[3,'2-PACKS']]
  const catRow = ['']
  for (const [count, label] of catGroups) { catRow.push(label); for (let i = 1; i < count; i++) catRow.push('') }
  if (includePricing) catRow.push('')
  catRow.push(''); rows.push(catRow)
  const headerRow = ['Store']
  for (const col of RETAIL_COLS) headerRow.push(col.name + '\n(' + col.code + ')')
  if (includePricing) headerRow.push('ORDER VALUE ($)')
  headerRow.push('NOTES'); rows.push(headerRow)
  const byDay = {}
  for (const o of orders) { const day = o.delivery_day || 'Unscheduled'; if (!byDay[day]) byDay[day] = []; byDay[day].push(o) }
  const merges = [{ s: { r: 0, c: 0 }, e: { r: 0, c: numCols - 1 } }]
  let catColIdx = 1
  for (const [count] of catGroups) { if (count > 1) merges.push({ s: { r: 1, c: catColIdx }, e: { r: 1, c: catColIdx + count - 1 } }); catColIdx += count }
  const CAT_COLORS = ['4472C4','92D050','FF0000','FF9300','7030A0','DB99F0','375623','70AD47','A0522D','FF6600','4472C4','C00000','E79B81']
  const catColorByCol = {}
  let ccIdx = 1
  catGroups.forEach(([count], gi) => { for (let k = 0; k < count; k++) catColorByCol[ccIdx + k] = CAT_COLORS[gi % CAT_COLORS.length]; ccIdx += count })
  const dayRowIdxs = new Set(), totalRowIdxs = new Set(), storeRowIdxs = new Set()
  const ALL_DAY_GROUPS = [...DELIVERY_DAYS, 'Unscheduled']
  for (const day of ALL_DAY_GROUPS) {
    const dayOrders = byDay[day] || []; if (!dayOrders.length) continue
    const dayLabel = day === 'Unscheduled' ? 'UNSCHEDULED / NO PACKING DAY SET' : day.toUpperCase()
    const dayRow = [dayLabel]; for (let i = 1; i < numCols; i++) dayRow.push('')
    dayRowIdxs.add(rows.length); merges.push({ s: { r: rows.length, c: 0 }, e: { r: rows.length, c: numCols - 1 } }); rows.push(dayRow)
    for (const order of dayOrders) {
      const items = order.order_items || []
      const packsMap = {}, priceMap = {}
      for (const item of items) {
        if (!item.product_code) continue
        const packs = getItemPacks(item)
        packsMap[item.product_code] = (packsMap[item.product_code] || 0) + packs
        priceMap[item.product_code] = item.price_per_pack || 0
      }
      const storeLabel = order.customer_name + (order.po_number ? '  (PO: ' + order.po_number + ')' : '')
      const storeRow = [storeLabel]; let rowTotal = 0
      for (const col of RETAIL_COLS) {
        const packs = packsMap[col.code]
        storeRow.push(packs || null)
        if (packs && priceMap[col.code]) rowTotal += packs * priceMap[col.code]
      }
      // Skip stores with no retail quantities (bulk-only customers)
      const hasRetailItems = storeRow.slice(1).some(v => v !== null && v !== '')
      if (!hasRetailItems) continue
      if (includePricing) storeRow.push(rowTotal > 0 ? Math.round(rowTotal * 100) / 100 : null)
      storeRow.push(order.notes || null)
      storeRowIdxs.add(rows.length); rows.push(storeRow)
    }
    const colTotals = new Array(RETAIL_COLS.length).fill(0); let grandTotal = 0
    for (const order of dayOrders) {
      const packsMap = {}, priceMap = {}
      for (const item of (order.order_items || [])) {
        if (!item.product_code) continue
        const packs = getItemPacks(item)
        packsMap[item.product_code] = (packsMap[item.product_code] || 0) + packs
        priceMap[item.product_code] = item.price_per_pack || 0
      }
      RETAIL_COLS.forEach((col, ci) => {
        const packs = packsMap[col.code] || 0
        colTotals[ci] += packs
        if (packs && priceMap[col.code]) grandTotal += packs * priceMap[col.code]
      })
    }
    const totalRow = ['TOTAL', ...colTotals.map(v => v || null)]
    if (includePricing) totalRow.push(grandTotal > 0 ? Math.round(grandTotal * 100) / 100 : null)
    totalRow.push('')
    totalRowIdxs.add(rows.length); rows.push(totalRow); rows.push([])
  }
  const grandColTotals = new Array(RETAIL_COLS.length).fill(0); let grandOrderTotal = 0
  for (const order of orders) {
    const packsMap = {}, priceMap = {}
    for (const item of (order.order_items || [])) {
      if (!item.product_code) continue
      const packs = getItemPacks(item)
      packsMap[item.product_code] = (packsMap[item.product_code] || 0) + packs
      priceMap[item.product_code] = item.price_per_pack || 0
    }
    RETAIL_COLS.forEach((col, ci) => {
      const packs = packsMap[col.code] || 0
      grandColTotals[ci] += packs
      if (packs && priceMap[col.code]) grandOrderTotal += packs * priceMap[col.code]
    })
  }
  const grandTotalRow = ['GRAND TOTAL', ...grandColTotals.map(v => v || null)]
  if (includePricing) grandTotalRow.push(grandOrderTotal > 0 ? Math.round(grandOrderTotal * 100) / 100 : null)
  grandTotalRow.push('')
  const grandTotalIdx = rows.length; rows.push(grandTotalRow)

  // Row: Total Units (packs × units_per_pack)
  const totalUnitsRow = ['TOTAL UNITS']
  RETAIL_COLS.forEach(col => {
    const packs = grandColTotals[RETAIL_COLS.indexOf(col)] || 0
    const upp = UNITS_PER_PACK_MAP[col.code] || 1
    totalUnitsRow.push(packs > 0 ? packs * upp : null)
  })
  if (includePricing) totalUnitsRow.push(null)
  totalUnitsRow.push('')
  rows.push(totalUnitsRow)

  // Row: Trays to Make (total units / tray_yield, rounded up — only for products with tray yield)
  const traysRow = ['TRAYS TO MAKE']
  RETAIL_COLS.forEach(col => {
    const packs = grandColTotals[RETAIL_COLS.indexOf(col)] || 0
    const upp = UNITS_PER_PACK_MAP[col.code] || 1
    const totalUnits = packs * upp
    const trayYield = TRAY_YIELD_MAP[col.code]
    if (trayYield && totalUnits > 0) {
      traysRow.push(Math.ceil(totalUnits / trayYield))
    } else {
      traysRow.push(null)
    }
  })
  if (includePricing) traysRow.push(null)
  traysRow.push('')
  rows.push(traysRow)
  XLSX.utils.sheet_add_aoa(ws, rows, { origin: 'A1' }); ws['!merges'] = merges
  // Column widths per KK Order Sheet Formatting Reference (exact Excel widths).
  const colWidths = [{ width: 70.83 }]
  const perColWidths = [29,28,27,24,29,13,13,33,28,27,24,25,28,25,25,29,13,28,25,32,28,32,33,32,33,38,25,26,27,22,25,22,27,28,13,13,13,13,34,28,13,28,13,28,13,13,13,13]
  for (let i = 0; i < RETAIL_COLS.length; i++) {
    const ref = RETAIL_REF_WIDTHS[RETAIL_COLS[i].code]
    colWidths.push(ref ? { width: ref } : { wch: perColWidths[i] || 13 })
  }
  if (includePricing) colWidths.push({ width: 14.00 }) // BA — Order Value, 84 px
  colWidths.push({ width: 33.33 }) // BB — Notes, 200 px
  ws['!cols'] = colWidths; ws['!rows'] = [{ hpt: 32 }, { hpt: 70 }, { hpt: 177 }]
  for (let i = 3; i < rows.length; i++) { if (!ws['!rows'][i]) ws['!rows'][i] = {}; ws['!rows'][i].hpt = 61 }
  // Slightly smaller for the summary rows at bottom
  ws['!rows'][grandTotalIdx + 1] = { hpt: 40 }
  ws['!rows'][grandTotalIdx + 2] = { hpt: 40 }
  applyStyles(ws, rows.length, numCols, dayRowIdxs, totalRowIdxs, storeRowIdxs, includePricing, grandTotalIdx, 2, notesColIdx, catColorByCol)
  // Formatting reference overrides (Retail Packs only):
  //   Row 3 headers — Calibri 24 bold · Column A — Calibri 24 · order quantities — 30
  const setFont = (addr, sz, bold) => {
    const c = ws[addr]; if (!c || !c.s) return
    c.s = { ...c.s, font: { ...(c.s.font || {}), name: 'Calibri', sz, ...(bold !== undefined ? { bold } : {}) } }
  }
  const orderValueColIdx = includePricing ? notesColIdx - 1 : -1
  for (let c = 0; c < numCols; c++) setFont(XLSX.utils.encode_cell({ r: 2, c }), 24, true)
  for (let r = 3; r < rows.length; r++) {
    setFont(XLSX.utils.encode_cell({ r, c: 0 }), 24)
    // Day TOTAL rows — product quantities at 30, same as the order rows
    if (totalRowIdxs.has(r)) {
      for (let c = 1; c <= RETAIL_COLS.length; c++) {
        const addr = XLSX.utils.encode_cell({ r, c })
        if (ws[addr] && ws[addr].v) setFont(addr, 30)
      }
      continue
    }
    if (!storeRowIdxs.has(r)) continue
    // Wrap long store names in column A and grow the row to fit (~28 chars per line at 24pt)
    const nameCell = ws[XLSX.utils.encode_cell({ r, c: 0 })]
    if (nameCell && nameCell.s) {
      nameCell.s = { ...nameCell.s, alignment: { ...(nameCell.s.alignment || {}), wrapText: true, vertical: 'center' } }
      const lines = Math.max(1, Math.ceil(String(nameCell.v || '').length / 28))
      ws['!rows'][r] = { hpt: Math.max(61, lines * 31 + 8) }
    }
    for (let c = 1; c <= RETAIL_COLS.length; c++) {
      if (c === orderValueColIdx || c === notesColIdx) continue
      const addr = XLSX.utils.encode_cell({ r, c })
      if (ws[addr] && ws[addr].v) setFont(addr, 30)
    }
  }
  XLSX.utils.book_append_sheet(wb, ws, 'Retail Packs')
}

function buildBulkSheet(wb, orders, weekLabel, includePricing) {
  const ws = XLSX.utils.aoa_to_sheet([])
  const title = 'KONSCIOUS KITCHEN — BULK ORDERS' + (weekLabel ? ' — ' + weekLabel : '')
  const numCols = BULK_COLS.length + 1 + (includePricing ? 1 : 0) + 1 // +1 store, +1 notes (always)
  const notesColIdx = numCols - 1
  const rows = []; const titleRow = [title]; for (let i = 1; i < numCols; i++) titleRow.push(''); rows.push(titleRow)
  // bulkCatGroups defined inline above the headerRow
  // Category groups for bulk sheet
  const bulkCatGroups = [[5,'CUPCAKES'],[5,'COOKIES'],[4,'BARS'],[3,'MUFFINS'],[1,'DONUTS'],[2,'GO BANANAS']]
  const bulkCatRow = ['']
  for (const [count, label] of bulkCatGroups) { bulkCatRow.push(label); for (let i = 1; i < count; i++) bulkCatRow.push('') }
  if (includePricing) bulkCatRow.push(''); bulkCatRow.push(''); rows.push(bulkCatRow)
  const headerRow = ['Store']; for (const col of BULK_COLS) headerRow.push(col.name + '\n(' + col.code + ')\nUNITS')
  if (includePricing) headerRow.push('ORDER VALUE ($)')
  headerRow.push('NOTES'); rows.push(headerRow)
  const byDay = {}; for (const o of orders) { const day = o.delivery_day || 'Unscheduled'; if (!byDay[day]) byDay[day] = []; byDay[day].push(o) }
  // Merges: title row + category row spans
  const merges = [{ s: { r: 0, c: 0 }, e: { r: 0, c: numCols - 1 } }]
  let bulkCatColIdx = 1
  for (const [count] of bulkCatGroups) { if (count > 1) merges.push({ s: { r: 1, c: bulkCatColIdx }, e: { r: 1, c: bulkCatColIdx + count - 1 } }); bulkCatColIdx += count }
  const dayRowIdxs = new Set(), totalRowIdxs = new Set(), storeRowIdxs = new Set()
  const ALL_DAY_GROUPS_BULK = [...DELIVERY_DAYS, 'Unscheduled']
  for (const day of ALL_DAY_GROUPS_BULK) {
    const dayOrders = (byDay[day] || []).filter(o => (o.order_items || []).some(item => BULK_CODES.has(item.product_code))); if (!dayOrders.length) continue
    const dayLabel = day === 'Unscheduled' ? 'UNSCHEDULED / NO PACKING DAY SET' : day.toUpperCase()
    const dayRow = [dayLabel]; for (let i = 1; i < numCols; i++) dayRow.push('')
    dayRowIdxs.add(rows.length); merges.push({ s: { r: rows.length, c: 0 }, e: { r: rows.length, c: numCols - 1 } }); rows.push(dayRow)
    for (const order of dayOrders) {
      const items = order.order_items || []; const qtyMap = {}, priceMap = {}
      for (const item of items) { if (item.product_code) { qtyMap[item.product_code] = (qtyMap[item.product_code] || 0) + (item.quantity || 0); priceMap[item.product_code] = item.price_per_pack || 0 } }
      const storeLabel = order.customer_name + (order.po_number ? '  (PO: ' + order.po_number + ')' : '')
      const storeRow = [storeLabel]; let rowTotal = 0
      for (const col of BULK_COLS) { const qty = qtyMap[col.code] || null; storeRow.push(qty); if (qty && priceMap[col.code]) rowTotal += qty * priceMap[col.code] }
      if (includePricing) storeRow.push(rowTotal > 0 ? Math.round(rowTotal * 100) / 100 : null)
      storeRow.push(order.notes || null)
      storeRowIdxs.add(rows.length); rows.push(storeRow)
    }
    const bulkTotals = new Array(BULK_COLS.length).fill(0); let dayBulkTotal = 0
    for (const order of dayOrders) { const qtyMap = {}, priceMap = {}; for (const item of (order.order_items || [])) { if (item.product_code) { qtyMap[item.product_code] = (qtyMap[item.product_code] || 0) + (item.quantity || 0); priceMap[item.product_code] = item.price_per_pack || 0 } }; BULK_COLS.forEach((col, ci) => { const qty = qtyMap[col.code] || 0; bulkTotals[ci] += qty; if (qty && priceMap[col.code]) dayBulkTotal += qty * priceMap[col.code] }) }
    const totalRow = ['TOTAL', ...bulkTotals.map(v => v || null)]
    if (includePricing) totalRow.push(dayBulkTotal > 0 ? Math.round(dayBulkTotal * 100) / 100 : null)
    totalRow.push('')
    totalRowIdxs.add(rows.length); rows.push(totalRow); rows.push([])
  }
  const grandBulkTotals = new Array(BULK_COLS.length).fill(0); let grandBulkValue = 0
  for (const order of orders) { for (const item of (order.order_items || [])) { if (BULK_CODES.has(item.product_code)) { grandBulkTotals[BULK_COLS.findIndex(c => c.code === item.product_code)] += item.quantity || 0; grandBulkValue += (item.quantity || 0) * (item.price_per_pack || 0) } } }
  const grandTotalRow = ['GRAND TOTAL', ...grandBulkTotals.map(v => v || null)]
  if (includePricing) grandTotalRow.push(grandBulkValue > 0 ? Math.round(grandBulkValue * 100) / 100 : null)
  grandTotalRow.push('')
  const grandTotalIdx = rows.length; rows.push(grandTotalRow)
  XLSX.utils.sheet_add_aoa(ws, rows, { origin: 'A1' }); ws['!merges'] = merges
  const colWidths = [{ wch: 52 }]; for (let i = 0; i < BULK_COLS.length; i++) colWidths.push({ wch: 16 }); if (includePricing) colWidths.push({ wch: 14 })
  colWidths.push({ wch: 32 })
  ws['!cols'] = colWidths; ws['!rows'] = [{ hpt: 24 }, { hpt: 52 }, { hpt: 80 }]
  for (let i = 2; i < rows.length; i++) { if (!ws['!rows'][i]) ws['!rows'][i] = {}; ws['!rows'][i].hpt = 50 }
  const BULK_CAT_COLORS = ['4472C4','375623','A0522D','558B2F','7030A0','E65100']
  const bulkCatColorByCol = {}
  let bccIdx = 1
  bulkCatGroups.forEach(([count], gi) => { for (let k = 0; k < count; k++) bulkCatColorByCol[bccIdx + k] = BULK_CAT_COLORS[gi % BULK_CAT_COLORS.length]; bccIdx += count })
  // PVBBSL (No Frosting) gets bright red for instant recognition
  const pvbbslColIdx = BULK_COLS.findIndex(c => c.code === 'PVBBSL') + 1
  if (pvbbslColIdx > 0) bulkCatColorByCol[pvbbslColIdx] = 'B71C1C'
  applyStyles(ws, rows.length, numCols, dayRowIdxs, totalRowIdxs, storeRowIdxs, includePricing, grandTotalIdx, 2, notesColIdx, bulkCatColorByCol)
  XLSX.utils.book_append_sheet(wb, ws, 'Bulk Orders')
}


// Order week runs Sunday → Saturday
function getWeekBounds(offset = 0) {
  const now = new Date(); const start = new Date(now)
  start.setDate(now.getDate() - now.getDay() + (offset * 7)); start.setHours(0, 0, 0, 0)
  const end = new Date(start); end.setDate(start.getDate() + 6); end.setHours(23, 59, 59, 999)
  return { start, end }
}
function getWeekLabel(offset = 0) {
  const { start, end } = getWeekBounds(offset)
  const fmt = d => d.toLocaleString('en-CA', { month: 'short', day: 'numeric' })
  return fmt(start) + '\u2013' + fmt(end) + ', ' + start.getFullYear()
}
function isWeekOrder(order, offset = 0) {
  if (!order.dispatch_date) return false // undated orders don't auto-appear
  const { start, end } = getWeekBounds(offset)
  const d = new Date(order.dispatch_date + 'T00:00:00'); return d >= start && d <= end
}

// Pack size (UNITS_PER_PACK_MAP) and tray yield (TRAY_YIELD_MAP) used to be hard-coded
// here; they now come from the products table via lib/productConfig.js. The two names
// below are kept as aliases so the lookups further down didn't have to change.
const UNITS_PER_PACK_MAP = PACK_SIZE
const TRAY_YIELD_MAP = TRAY_YIELD

// ── Last 3 production dates per product, for the slip's Prod. Date column ──
// Products with no stock of their own (bulk variants, slices, 2-packs) are
// baked under their base code, so both codes are searched. Only runs on or
// before each order's dispatch date count. Returns orderId -> code -> ['22 NOV', ...]
const SLIP_MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
function slipDate(iso) {
  const [, m, d] = iso.split('-')
  return d + ' ' + SLIP_MONTHS[parseInt(m, 10) - 1]
}
async function recentProductionDates(ordersInput) {
  const today = new Date().toISOString().split('T')[0]
  const codes = new Set()
  ordersInput.forEach(o => (o.order_items || []).forEach(i => {
    if (!i.product_code) return
    codes.add(i.product_code)
    if (STOCK_ALIAS[i.product_code]) codes.add(STOCK_ALIAS[i.product_code].base)
  }))
  if (!codes.size) return {}
  const latest = ordersInput.map(o => o.dispatch_date || today).sort().pop()
  const from = new Date(latest + 'T00:00:00'); from.setDate(from.getDate() - 180)
  const { data, error } = await supabase.from('productions')
    .select('product_code,date,output_units')
    .in('product_code', [...codes])
    .lte('date', latest)
    .gte('date', from.toISOString().split('T')[0])
    .order('date', { ascending: false })
    .limit(5000)
  if (error) { console.error('Recent production dates failed', error); return {} }
  const rows = (data || []).filter(r => parseFloat(r.output_units || 0) > 0)

  const result = {}
  ordersInput.forEach(o => {
    const cutoff = o.dispatch_date || today
    result[o.id] = {}
    ;(o.order_items || []).forEach(i => {
      const code = i.product_code
      if (!code) return
      const base = STOCK_ALIAS[code]?.base
      const dates = [...new Set(rows
        .filter(r => (r.product_code === code || r.product_code === base) && r.date <= cutoff)
        .map(r => r.date))].sort().reverse().slice(0, 3)
      result[o.id][code] = dates.map(slipDate)
    })
  })
  return result
}

// ── Dispatch slip — packs only for pack items, units for bulk ──
async function printDispatchSlip(ordersInput) {
  // Open the tab right away (inside the click) so pop-up blockers allow it,
  // then fill it once the production dates come back.
  const w = window.open('', '_blank')
  if (!w) { alert('Please allow pop-ups to print slips.'); return }
  w.document.open(); w.document.write('<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;padding:40px">Loading recent production dates&hellip;</body></html>'); w.document.close()
  const recentDates = await recentProductionDates(ordersInput)

  // One customer per page (2026-12-02). Two slips side by side meant photos
  // of one slip caught its neighbour too, and the AI slip reader mixed lines
  // between them or read half-visible slips as extra customers. One slip per
  // A4 page also gives the handwriting (Inv # and production dates) much
  // more room, so it survives the photo being shrunk before it's read.
  const pages = ordersInput.map(o => [o])

  // Row height comes from how many lines the order has: few lines = tall rows,
  // many lines = shorter rows, so every slip fits on one page. At full page
  // width product names stay on one line, so this estimate holds.
  const AVAILABLE_ROWS_PX = 780
  const MAX_ROW = 72, MIN_ROW = 30
  const usedScales = new Map() // 'sc72' -> { padV, font }

  function scaleClassFor(numItems) {
    const row = Math.max(MIN_ROW, Math.min(MAX_ROW, Math.floor((AVAILABLE_ROWS_PX - numItems) / Math.max(1, numItems))))
    const font = row >= 50 ? 20 : row >= 38 ? 17 : 15
    const key = 'sc' + row
    if (!usedScales.has(key)) {
      usedScales.set(key, { padV: Math.max(2, (row - font * 1.3) / 2).toFixed(1), font })
    }
    return key
  }

  function renderOrder(order) {
    const items = order.order_items || []
    const orderDates = recentDates[order.id] || {}
    const scaleClass = scaleClassFor(items.length)
    const itemRows = items.map(function(item) {
      const isBulk = item.item_type === 'bulk' || (item.product_code && (item.product_code.endsWith('Bu') || BULK_CODES.has(item.product_code)))
      let displayQty
      if (isBulk) {
        displayQty = String(item.quantity || 0)
      } else {
        const packs = item.packs
          || (item.cases ? Math.round(parseFloat(item.cases) * (item.packs_per_case || getPacksPerCase(item.product_code) || 6)) : null)
          || (item.units_per_pack > 1 ? Math.round((item.quantity || 0) / item.units_per_pack) : (item.quantity || 0))
        displayQty = String(Math.round(packs))
      }
      const colHeader = isBulk ? 'Units' : 'Packs'
      return '<tr>' +
        '<td>' + (item.product_name || '') + ' <span style="font-weight:700">(' + (item.product_code || '') + ')</span></td>' +
        '<td style="text-align:center;font-weight:900">' + displayQty + '</td>' +
        runCells(orderDates[item.product_code]) +
        '<td class="pd other"><div class="olbl"><span>Qty</span><span>Date</span></div><div class="obox"><span class="wbox q"></span><span class="wbox d"></span></div></td>' +
        '</tr>'
    }).join('')

    return '<div class="order-block">' +
      '<div class="order-header">' +
        '<strong>' + (order.customer_name || '') + '</strong>' +
        '<div class="order-meta">' + (order.dispatch_date || order.delivery_day || '&mdash;') + '</div>' +
        '<div class="order-inv">Inv #: <span class="inv-box"></span></div>' +
      '</div>' +
      '<div class="table-wrap"><table style="--pv:' + usedScales.get(scaleClass).padV + 'px;--fs:' + usedScales.get(scaleClass).font + 'px">' +
        '<thead><tr>' +
          '<th>Product</th>' +
          '<th style="width:80px;text-align:center">Packs / Units</th>' +
          '<th colspan="3" class="pdh" style="width:225px">Production run &mdash; write qty from each</th>' +
          '<th class="pdh" style="width:175px">Other run</th>' +
        '</tr></thead>' +
        '<tbody>' + itemRows + '</tbody>' +
      '</table></div>' +
    '</div>'
  }

  // The last 3 production runs, each with a box to write how many packs came
  // from that run. A run that doesn't exist prints as a dash (no box).
  function runCells(dates) {
    const d = dates || []
    return [0, 1, 2].map(i => d[i]
      ? '<td class="pd run"><div class="rlbl">' + d[i] + '</div><span class="wbox q"></span></td>'
      : '<td class="pd run empty">' + (i === 0 ? '<div class="rlbl">none logged</div>' : '') + '</td>'
    ).join('')
  }

  function renderPage(pageOrders, pageNum, total) {
    return '<div class="page">' +
      '<div class="page-header"><span class="logo">KONSCIOUS KITCHEN</span></div>' +
      pageOrders.map(renderOrder).join('') +
    '</div>'
  }

  // Render the body FIRST — renderOrder populates usedScales as a side
  // effect, and the per-scale CSS rules below need that map filled in
  // before the stylesheet is assembled.
  const bodyHtml = pages.map(function(pg, i) { return renderPage(pg, i + 1, pages.length) }).join('')

  const scaleRules = Array.from(usedScales.entries()).map(function(entry) {
    const key = entry[0], v = entry[1]
    return '' // row size now lives on each table as --pv / --fs (see fitToPage)
  }).join('\n')

  const css = [
    '* { box-sizing: border-box; margin: 0; padding: 0; }',
    'body { font-family: Arial, sans-serif; background: #fff; color: #000; }',
    // Page margins come from @page; .page has no fixed height, so a slip can
    // never push an extra blank page out after it.
    // Letter paper (what the office printer uses). The page is also given its
    // printed width on screen, so text wraps on screen exactly as it will on
    // paper — fitToPage measures the screen layout before printing.
    '@page { size: letter; margin: 8mm; }',
    'body { width: 199mm; }',
    '.page { width: 199mm; page-break-after: always; break-after: page; }',
    'td { padding: var(--pv) 10px; font-size: max(14px, var(--fs)); }', // text never below 14px — only the writing boxes shrink further
    '.page:last-child { page-break-after: auto; break-after: auto; }',
    '.page-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #000; padding-bottom: 4px; margin-bottom: 8px; flex-shrink: 0; }',
    '.logo { font-size: 13px; font-weight: 900; letter-spacing: 2px; }',
    // One slip per page, full width, nothing stretched to fill the page (a
    // stretch-to-fill layout caused slips to spill onto extra pages before).
    '.order-block { border: 2px solid #000; break-inside: avoid; page-break-inside: avoid; }',
    '.order-header { border-bottom: 2px solid #000; padding: 10px 14px; background: #f0f0f0; }',
    '.order-header strong { font-size: 26px; font-weight: 900; display: block; line-height: 1.25; }',
    '.order-meta { font-size: 20px; font-weight: 700; margin-top: 4px; }',
    '.order-inv { font-size: 22px; font-weight: 700; margin-top: 10px; display: flex; align-items: flex-end; gap: 10px; }',
    '.inv-box { display: inline-block; width: 70mm; height: 13mm; border: 2px solid #000; background: #fff; }',
    'table { width: 100%; border-collapse: collapse; }',
    'th { background: #e0e0e0; padding: 6px 10px; font-size: 12px; text-transform: uppercase; font-weight: 700; border-bottom: 1.5px solid #000; text-align: left; }',
    // Base td rule carries everything EXCEPT padding/font-size, which come
    // from the per-order scale class below (defaults to the 1.75x cap via
    // the scale-175 rule if, for some reason, a table has no scale class).
    'td { border-bottom: 1px solid #999; vertical-align: middle; word-break: break-word; }',
    'tr:last-child td { border-bottom: none; }',
    // Production-date writing area. Box height follows the row's font size, so
    // fitToPage shrinks the boxes too when a long order has to fit one page.
    'th.pdh { background: #fff3c4; text-align: center; font-size: 11px; }',
    'td.pd { background: #fffde7; border-left: 1px solid #bbb; padding: 3px 6px; text-align: center; vertical-align: middle; }',
    'td.run { width: 75px; }',
    'td.run.empty { background: #f4f4f4; }',
    '.rlbl { font-size: 11px; line-height: 12px; font-weight: 700; color: #555; letter-spacing: .5px; margin-bottom: 1px; white-space: nowrap; }',
    '.run.empty .rlbl { font-weight: 400; font-style: italic; }',
    '.olbl, .obox { display: flex; gap: 6px; }',
    '.olbl span { font-size: 10px; line-height: 12px; margin-bottom: 1px; color: #777; text-transform: uppercase; text-align: left; }',
    '.olbl span:first-child, .wbox.q { width: 46px; flex-shrink: 0; }',
    '.olbl span:last-child, .wbox.d { flex: 1; }',
    '.wbox { display: inline-block; height: max(20px, calc(var(--fs) * 2)); border: 1.5px solid #333; background: #fff; vertical-align: middle; }',
    '.run .wbox.q { width: 52px; }',
    scaleRules,
    '@media print { body { margin: 0; } }',
  ].join('\n')

  const html = '<!DOCTYPE html><html><head><title>KK Dispatch Slips</title><style>' + css + '</style></head><body>' +
    bodyHtml + '</body></html>'
  w.document.open(); w.document.write(html); w.document.close()
  fitToPage(w.document)
  w.print()
}

// Shrinks any slip that would run onto a second page: first the row padding,
// then the font, until the whole slip fits one Letter page. The row-height
// guess above can't see long product names wrapping onto two lines — this
// measures the real thing, so it can't spill over whatever the names are.
function fitToPage(doc) {
  const PX_PER_MM = 96 / 25.4
  const LIMIT = (279.4 - 16 - 6) * PX_PER_MM // Letter height - margins - safety
  doc.querySelectorAll('.page').forEach(page => {
    const table = page.querySelector('table')
    if (!table) return
    let pv = parseFloat(table.style.getPropertyValue('--pv')) || 10
    let fs = parseFloat(table.style.getPropertyValue('--fs')) || 15
    let guard = 0
    while (page.offsetHeight > LIMIT && guard++ < 200) {
      if (pv > 3) pv -= 1
      else if (fs > 10) fs -= 0.5
      else break
      table.style.setProperty('--pv', pv + 'px')
      table.style.setProperty('--fs', fs + 'px')
    }
  })
}

function escapeHtmlPL(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function buildPackingList(ordersInput) {
  const packMap = {} // code -> { name, qty }
  const bulkMap = {} // code -> { name, qty }
  ordersInput.forEach(order => {
    (order.order_items || []).forEach(item => {
      const code = item.product_code
      if (!code) return
      const isBulk = item.item_type === 'bulk' || code.endsWith('Bu') || BULK_CODES.has(code)
      if (isBulk) {
        if (!bulkMap[code]) bulkMap[code] = { name: item.product_name || code, qty: 0 }
        bulkMap[code].qty += item.quantity || 0
      } else {
        if (!packMap[code]) packMap[code] = { name: item.product_name || code, qty: 0 }
        packMap[code].qty += itemToPacks(item) || 0
      }
    })
  })

  // Order by the canonical category order (RETAIL_COLS / BULK_COLS); anything not in
  // those lists (a code that's changed or new) is appended at the end alphabetically.
  function ordered(map, refList) {
    const known = refList.map(c => c.code).filter(code => map[code])
    const extra = Object.keys(map).filter(code => !known.includes(code)).sort()
    return [...known, ...extra].map(code => ({ code, name: map[code].name, qty: map[code].qty })).filter(r => r.qty > 0)
  }

  return { packs: ordered(packMap, RETAIL_COLS), bulk: ordered(bulkMap, BULK_COLS) }
}

// Compares what a set of orders needs against the TWO stock tiers the ERP
// actually tracks per product (see Inventory.jsx / Dispatch.jsx / Production.jsx):
//   - packed_units: already-packed retail packs, ready to ship as-is
//   - freezer_units: baked units sitting in the freezer, NOT yet packed
// (units = freezer_units + packed_units * pack size, kept in sync elsewhere)
// Retail-pack items are checked against packed_units first, then against
// freezer_units (converted to packs) for anything still short — that portion
// just needs PACKING, not baking. Whatever's left after that needs MANUFACTURING.
// Bulk items have no separate "packed" tier — they're sold straight from
// freezer_units — so they're only ever short by an amount that needs manufacturing.
async function stockCheckPackingList(ordersInput) {
  const { packs, bulk } = buildPackingList(ordersInput)
  const rawCodes = [...packs.map(r => r.code), ...bulk.map(r => r.code)]
  // Aliased codes (bulk variants, banana bread slices, KLR cupcake) have no
  // stock of their own — fetch whichever base product actually carries it.
  const codes = [...new Set(rawCodes.map(c => STOCK_ALIAS[c]?.base || c))]
  let stockMap = {}
  if (codes.length) {
    const { data, error } = await supabase.from('products').select('code, units, freezer_units, packed_units').in('code', codes)
    if (!error && data) data.forEach(p => { stockMap[p.code] = p })
  }
  const packsWithStock = packs.map(r => {
    const alias = STOCK_ALIAS[r.code]
    if (alias) {
      // No packed tier of its own — it's made fresh from the base product's
      // freezer stock, same as a bulk item below.
      const prod = stockMap[alias.base] || {}
      const freezerUnits = prod.freezer_units || 0
      const availableInThisSku = Math.floor(freezerUnits * alias.unitsPerBase)
      const ready = Math.min(r.qty, availableInThisSku)
      const toManufacture = Math.max(0, r.qty - availableInThisSku)
      return { ...r, inStock: availableInThisSku, ready, toPack: 0, toManufacture }
    }
    const ps = UNITS_PER_PACK_MAP[r.code] || 1
    const prod = stockMap[r.code] || {}
    const packedStock = prod.packed_units || 0
    const freezerUnits = prod.freezer_units || 0
    const ready = Math.min(r.qty, packedStock)               // already packed, ready to ship as-is
    const shortAfterPacked = Math.max(0, r.qty - packedStock)
    const freezerPacks = Math.floor(freezerUnits / ps)
    const toPack = Math.min(shortAfterPacked, freezerPacks)   // in the freezer — just needs packing
    const toManufacture = Math.max(0, shortAfterPacked - freezerPacks) // needs baking from scratch
    return { ...r, inStock: packedStock + freezerPacks, ready, toPack, toManufacture }
  })
  const bulkWithStock = bulk.map(r => {
    const alias = STOCK_ALIAS[r.code]
    const baseCode = alias ? alias.base : r.code
    const unitsPerBase = alias ? alias.unitsPerBase : 1
    const prod = stockMap[baseCode] || {}
    const freezerUnits = prod.freezer_units || 0
    const availableInThisSku = Math.floor(freezerUnits * unitsPerBase)
    const ready = Math.min(r.qty, availableInThisSku)
    const toManufacture = Math.max(0, r.qty - availableInThisSku)
    return { ...r, inStock: availableInThisSku, ready, toPack: 0, toManufacture }
  })
  return { packs: packsWithStock, bulk: bulkWithStock }
}

async function printPackingListHTML(ordersInput) {
  // Open the tab synchronously (inside the click handler) so pop-up blockers
  // don't kill it while we await the stock lookup — fill it with the real
  // content once that comes back.
  const w = window.open('', '_blank')
  if (!w) { alert('Please allow pop-ups to view the packing list.'); return }
  w.document.open(); w.document.write('<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;padding:40px;color:#223824;background:#E3DDD1">Checking packed &amp; freezer stock&hellip;</body></html>'); w.document.close()

  const { packs, bulk } = await stockCheckPackingList(ordersInput)
  const storeNames = [...new Set(ordersInput.map(o => o.customer_name))]
  const needsAction = [...packs, ...bulk].filter(r => r.toPack > 0 || r.toManufacture > 0)
  const needsManufacture = [...packs, ...bulk].filter(r => r.toManufacture > 0)

  function renderTable(rows, unitLabel, isBulk) {
    if (!rows.length) return ''
    const trs = rows.map(r => {
      let statusHtml
      if (r.toManufacture > 0 && r.toPack > 0) statusHtml = '<span class="status bad">❌ Pack ' + r.toPack + ' + Manufacture ' + r.toManufacture + '</span>'
      else if (r.toManufacture > 0) statusHtml = '<span class="status bad">❌ Manufacture ' + r.toManufacture + '</span>'
      else if (r.toPack > 0) statusHtml = '<span class="status warn">📦 Pack ' + r.toPack + ' from freezer</span>'
      else statusHtml = '<span class="status ok">✅ Ready to ship</span>'
      const rowClass = r.toManufacture > 0 ? ' class="short"' : (r.toPack > 0 ? ' class="topack"' : '')
      return '<tr' + rowClass + '><td class="chk"><input type="checkbox" /></td><td>' + escapeHtmlPL(r.name) + ' <span class="code">(' + escapeHtmlPL(r.code) + ')</span></td>' +
        '<td class="qty">' + r.qty + ' ' + unitLabel + '</td>' +
        '<td class="qty">' + r.inStock + ' ' + unitLabel + '</td>' +
        '<td class="qty">' + r.ready + ' ' + unitLabel + '</td>' +
        '<td class="qty">' + (isBulk ? '&mdash;' : (r.toPack > 0 ? r.toPack + ' ' + unitLabel : '&mdash;')) + '</td>' +
        '<td class="qty">' + (r.toManufacture > 0 ? r.toManufacture + ' ' + unitLabel : '&mdash;') + '</td>' +
        '<td>' + statusHtml + '</td></tr>'
    }).join('')
    return '<table><thead><tr><th class="chk"></th><th>Product</th><th class="qty">Needed</th><th class="qty">In Stock</th><th class="qty">Ready</th><th class="qty">To Pack</th><th class="qty">To Manufacture</th><th>Status</th></tr></thead><tbody>' + trs + '</tbody></table>'
  }

  const banner = needsManufacture.length
    ? '<div class="banner bad">❌ ' + needsManufacture.length + ' item' + (needsManufacture.length === 1 ? '' : 's') + ' need' + (needsManufacture.length === 1 ? 's' : '') + ' to be manufactured before this order can be fully packed.</div>'
    : needsAction.length
    ? '<div class="banner warn">📦 ' + needsAction.length + ' item' + (needsAction.length === 1 ? '' : 's') + ' need packing from the freezer &mdash; nothing needs to be baked.</div>'
    : (packs.length || bulk.length) ? '<div class="banner ok">✅ Everything needed is already packed and ready to ship.</div>' : ''

  const html = '<!DOCTYPE html><html><head><meta charset="utf-8" /><title>KK Packing List</title><style>' + [
    'body { font-family: Arial, sans-serif; background: #E3DDD1; color: #223824; margin: 0; padding: 24px; }',
    'h1 { font-size: 18px; letter-spacing: 1px; margin: 0 0 4px; text-transform: uppercase; }',
    'h2 { font-size: 13px; letter-spacing: 1px; text-transform: uppercase; margin: 24px 0 8px; color: #223824; }',
    '.meta { font-size: 12px; color: #555; margin-bottom: 4px; }',
    '.stores { font-size: 11px; color: #666; margin-bottom: 16px; }',
    '.print-bar { margin-bottom: 16px; }',
    '.print-bar button { background: #223824; color: #E3DDD1; border: none; padding: 8px 16px; border-radius: 6px; font-size: 13px; cursor: pointer; }',
    '.banner { padding: 10px 14px; border-radius: 6px; font-size: 13px; font-weight: 700; margin-bottom: 16px; max-width: 820px; }',
    '.banner.bad { background: #FDECEA; color: #B71C1C; border: 1px solid #F5C6C2; }',
    '.banner.warn { background: #FFF3E0; color: #E65100; border: 1px solid #FFCC80; }',
    '.banner.ok { background: #E8F5E9; color: #1B5E20; border: 1px solid #C8E6C9; }',
    'table { border-collapse: collapse; width: 100%; max-width: 820px; background: #fff; margin-bottom: 8px; }',
    'th, td { border: 1px solid #ccc; padding: 6px 10px; font-size: 13px; text-align: left; }',
    'th { background: #E79B81; color: #223824; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; }',
    'th.chk, td.chk { width: 30px; text-align: center; }',
    'th.qty, td.qty { width: 76px; text-align: center; font-weight: 700; }',
    '.code { color: #888; font-weight: 400; font-size: 11px; }',
    'tr.short td { background: #FDECEA; }',
    'tr.topack td { background: #FFF8E1; }',
    '.status { font-weight: 700; font-size: 12px; white-space: nowrap; }',
    '.status.ok { color: #1B5E20; }',
    '.status.warn { color: #E65100; }',
    '.status.bad { color: #B71C1C; }',
    '@media print { .print-bar { display: none; } body { background: #fff; padding: 0; } }',
  ].join('\n') + '</style></head><body>' +
    '<div class="print-bar"><button onclick="window.print()">🖨️ Print / Save as PDF</button></div>' +
    '<h1>Konscious Kitchen — Packing List</h1>' +
    '<div class="meta">' + new Date().toLocaleDateString('en-CA', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) + ' &middot; ' + ordersInput.length + ' order' + (ordersInput.length === 1 ? '' : 's') + '</div>' +
    '<div class="stores">Stores: ' + storeNames.map(escapeHtmlPL).join(', ') + '</div>' +
    banner +
    (packs.length ? '<h2>Packs to Pack</h2>' + renderTable(packs, 'packs', false) : '') +
    (bulk.length ? '<h2>Bulk to Pack</h2>' + renderTable(bulk, 'units', true) : '') +
    (!packs.length && !bulk.length ? '<div style="padding:20px;color:#888">No items found in the selected orders.</div>' : '') +
    '</body></html>'

  if (w.closed) return
  w.document.open(); w.document.write(html); w.document.close()
}

// ── "View in Browser" HTML versions of the order sheet ──────
// Mirrors buildRetailSheet / buildBulkSheet above, but renders HTML tables
// in a new tab instead of writing an .xlsx file.
function buildRetailHTML(orders, includePricing, weekLabel) {
  const catGroups = [[2,'MUFFINS'],[4,'NATURES PRIVATE LABEL'],[3,'WHOLE CAKES'],[5,'BREAD & LOAVES'],[2,'DOUGHNUTS'],[4,'CAKE SLICES'],[4,'COOKIES - PALEO'],[5,'COOKIES - KETO'],[5,'BROWNIE & BARS'],[4,'MINI CAKES'],[4,'CAKE CUPS'],[6,'HOLIDAY EDITION'],[3,'2-PACKS']]
  const catCells = catGroups.map(([count, label]) => '<th colspan="' + count + '" class="cat">' + escapeHtmlPL(label) + '</th>').join('')
  let colCells = RETAIL_COLS.map(c => '<th>' + escapeHtmlPL(c.name) + '<br><span class="code">(' + escapeHtmlPL(c.code) + ')</span></th>').join('')
  if (includePricing) colCells += '<th>ORDER VALUE ($)</th>'
  colCells += '<th class="notes-head">NOTES</th>'
  const numCols = RETAIL_COLS.length + 1 + (includePricing ? 1 : 0) + 1

  const byDay = {}
  for (const o of orders) { const day = o.delivery_day || 'Unscheduled'; if (!byDay[day]) byDay[day] = []; byDay[day].push(o) }
  const ALL_DAY_GROUPS = [...DELIVERY_DAYS, 'Unscheduled']

  let bodyRows = ''
  for (const day of ALL_DAY_GROUPS) {
    const dayOrders = byDay[day] || []
    if (!dayOrders.length) continue
    const dayLabel = day === 'Unscheduled' ? 'UNSCHEDULED / NO PACKING DAY SET' : day.toUpperCase()
    bodyRows += '<tr class="day-row"><td colspan="' + numCols + '">' + escapeHtmlPL(dayLabel) + '</td></tr>'

    const colTotals = new Array(RETAIL_COLS.length).fill(0)
    let dayValueTotal = 0
    for (const order of dayOrders) {
      const items = order.order_items || []
      const packsMap = {}, priceMap = {}
      for (const item of items) {
        if (!item.product_code) continue
        const packs = getItemPacks(item)
        packsMap[item.product_code] = (packsMap[item.product_code] || 0) + packs
        priceMap[item.product_code] = item.price_per_pack || 0
      }
      const hasRetailItems = RETAIL_COLS.some(col => packsMap[col.code])
      if (!hasRetailItems) continue
      let rowTotal = 0
      let rowCells = '<td class="store">' + escapeHtmlPL(order.customer_name) + (order.po_number ? ' <span class="po">(PO: ' + escapeHtmlPL(order.po_number) + ')</span>' : '') + '</td>'
      RETAIL_COLS.forEach((col, i) => {
        const packs = packsMap[col.code]
        if (packs) { colTotals[i] += packs; if (priceMap[col.code]) rowTotal += packs * priceMap[col.code] }
        rowCells += '<td>' + (packs || '') + '</td>'
      })
      if (includePricing) { rowCells += '<td>' + (rowTotal > 0 ? '$' + rowTotal.toFixed(2) : '') + '</td>'; dayValueTotal += rowTotal }
      rowCells += '<td class="notes">' + (order.notes ? escapeHtmlPL(order.notes) : '') + '</td>'
      bodyRows += '<tr>' + rowCells + '</tr>'
    }
    let totalCells = '<td class="total-label">TOTAL</td>'
    colTotals.forEach(t => { totalCells += '<td>' + (t || '') + '</td>' })
    if (includePricing) totalCells += '<td>' + (dayValueTotal > 0 ? '$' + dayValueTotal.toFixed(2) : '') + '</td>'
    totalCells += '<td></td>'
    bodyRows += '<tr class="total-row">' + totalCells + '</tr>'
    bodyRows += '<tr class="spacer"><td colspan="' + numCols + '"></td></tr>'
  }

  // Grand totals across ALL orders (not just per day)
  const grandColTotals = new Array(RETAIL_COLS.length).fill(0)
  let grandOrderTotal = 0
  for (const order of orders) {
    const packsMap = {}, priceMap = {}
    for (const item of (order.order_items || [])) {
      if (!item.product_code) continue
      const packs = getItemPacks(item)
      packsMap[item.product_code] = (packsMap[item.product_code] || 0) + packs
      priceMap[item.product_code] = item.price_per_pack || 0
    }
    RETAIL_COLS.forEach((col, ci) => {
      const packs = packsMap[col.code] || 0
      grandColTotals[ci] += packs
      if (packs && priceMap[col.code]) grandOrderTotal += packs * priceMap[col.code]
    })
  }
  let grandCells = '<td class="grand-label">GRAND TOTAL</td>'
  grandColTotals.forEach(t => { grandCells += '<td>' + (t || '') + '</td>' })
  if (includePricing) grandCells += '<td>' + (grandOrderTotal > 0 ? '$' + grandOrderTotal.toFixed(2) : '') + '</td>'
  grandCells += '<td></td>'
  bodyRows += '<tr class="grand-row">' + grandCells + '</tr>'

  let unitsCells = '<td class="units-label">TOTAL UNITS</td>'
  RETAIL_COLS.forEach((col, ci) => {
    const packs = grandColTotals[ci] || 0
    const upp = UNITS_PER_PACK_MAP[col.code] || 1
    unitsCells += '<td>' + (packs > 0 ? packs * upp : '') + '</td>'
  })
  if (includePricing) unitsCells += '<td></td>'
  unitsCells += '<td></td>'
  bodyRows += '<tr class="units-row">' + unitsCells + '</tr>'

  let traysCells = '<td class="trays-label">TRAYS TO MAKE</td>'
  RETAIL_COLS.forEach((col, ci) => {
    const packs = grandColTotals[ci] || 0
    const upp = UNITS_PER_PACK_MAP[col.code] || 1
    const totalUnits = packs * upp
    const trayYield = TRAY_YIELD_MAP[col.code]
    traysCells += '<td>' + (trayYield && totalUnits > 0 ? Math.ceil(totalUnits / trayYield) : '') + '</td>'
  })
  if (includePricing) traysCells += '<td></td>'
  traysCells += '<td></td>'
  bodyRows += '<tr class="trays-row">' + traysCells + '</tr>'

  return '<h1>KONSCIOUS KITCHEN — ORDER SHEET' + (weekLabel ? ' — ' + escapeHtmlPL(weekLabel) : '') + '</h1>' +
    '<table class="ordersheet"><thead>' +
    '<tr><th class="store-head"></th>' + catCells + '</tr>' +
    '<tr><th>Store</th>' + colCells + '</tr>' +
    '</thead><tbody>' + bodyRows + '</tbody></table>'
}

function buildBulkHTML(orders, weekLabel, includePricing) {
  const bulkCatGroups = [[5,'CUPCAKES'],[5,'COOKIES'],[4,'BARS'],[3,'MUFFINS'],[1,'DONUTS'],[2,'GO BANANAS']]
  const catCells = bulkCatGroups.map(([count, label]) => '<th colspan="' + count + '" class="cat">' + escapeHtmlPL(label) + '</th>').join('')
  let colCells = BULK_COLS.map(c => '<th>' + escapeHtmlPL(c.name) + '<br><span class="code">(' + escapeHtmlPL(c.code) + ')</span><br>UNITS</th>').join('')
  if (includePricing) colCells += '<th>ORDER VALUE ($)</th>'
  colCells += '<th class="notes-head">NOTES</th>'
  const numCols = BULK_COLS.length + 1 + (includePricing ? 1 : 0) + 1

  const byDay = {}
  for (const o of orders) { const day = o.delivery_day || 'Unscheduled'; if (!byDay[day]) byDay[day] = []; byDay[day].push(o) }
  const ALL_DAY_GROUPS = [...DELIVERY_DAYS, 'Unscheduled']

  let bodyRows = ''
  for (const day of ALL_DAY_GROUPS) {
    const dayOrders = (byDay[day] || []).filter(o => (o.order_items || []).some(item => BULK_CODES.has(item.product_code)))
    if (!dayOrders.length) continue
    const dayLabel = day === 'Unscheduled' ? 'UNSCHEDULED / NO PACKING DAY SET' : day.toUpperCase()
    bodyRows += '<tr class="day-row"><td colspan="' + numCols + '">' + escapeHtmlPL(dayLabel) + '</td></tr>'

    const colTotals = new Array(BULK_COLS.length).fill(0)
    let dayValueTotal = 0
    for (const order of dayOrders) {
      const items = order.order_items || []
      const qtyMap = {}, priceMap = {}
      for (const item of items) { if (item.product_code) { qtyMap[item.product_code] = (qtyMap[item.product_code] || 0) + (item.quantity || 0); priceMap[item.product_code] = item.price_per_pack || 0 } }
      let rowTotal = 0
      let rowCells = '<td class="store">' + escapeHtmlPL(order.customer_name) + (order.po_number ? ' <span class="po">(PO: ' + escapeHtmlPL(order.po_number) + ')</span>' : '') + '</td>'
      BULK_COLS.forEach((col, i) => {
        const qty = qtyMap[col.code] || 0
        if (qty) { colTotals[i] += qty; if (priceMap[col.code]) rowTotal += qty * priceMap[col.code] }
        rowCells += '<td>' + (qty || '') + '</td>'
      })
      if (includePricing) { rowCells += '<td>' + (rowTotal > 0 ? '$' + rowTotal.toFixed(2) : '') + '</td>'; dayValueTotal += rowTotal }
      rowCells += '<td class="notes">' + (order.notes ? escapeHtmlPL(order.notes) : '') + '</td>'
      bodyRows += '<tr>' + rowCells + '</tr>'
    }
    let totalCells = '<td class="total-label">TOTAL</td>'
    colTotals.forEach(t => { totalCells += '<td>' + (t || '') + '</td>' })
    if (includePricing) totalCells += '<td>' + (dayValueTotal > 0 ? '$' + dayValueTotal.toFixed(2) : '') + '</td>'
    totalCells += '<td></td>'
    bodyRows += '<tr class="total-row">' + totalCells + '</tr>'
    bodyRows += '<tr class="spacer"><td colspan="' + numCols + '"></td></tr>'
  }

  const grandBulkTotals = new Array(BULK_COLS.length).fill(0)
  let grandBulkValue = 0
  for (const order of orders) {
    for (const item of (order.order_items || [])) {
      if (BULK_CODES.has(item.product_code)) {
        const idx = BULK_COLS.findIndex(c => c.code === item.product_code)
        if (idx >= 0) grandBulkTotals[idx] += item.quantity || 0
        grandBulkValue += (item.quantity || 0) * (item.price_per_pack || 0)
      }
    }
  }
  let grandCells = '<td class="grand-label">GRAND TOTAL</td>'
  grandBulkTotals.forEach(t => { grandCells += '<td>' + (t || '') + '</td>' })
  if (includePricing) grandCells += '<td>' + (grandBulkValue > 0 ? '$' + grandBulkValue.toFixed(2) : '') + '</td>'
  grandCells += '<td></td>'
  bodyRows += '<tr class="grand-row">' + grandCells + '</tr>'

  return '<h1>KONSCIOUS KITCHEN — BULK ORDERS' + (weekLabel ? ' — ' + escapeHtmlPL(weekLabel) : '') + '</h1>' +
    '<table class="ordersheet"><thead>' +
    '<tr><th class="store-head"></th>' + catCells + '</tr>' +
    '<tr><th>Store</th>' + colCells + '</tr>' +
    '</thead><tbody>' + bodyRows + '</tbody></table>'
}

function buildOrderSheetPage(orders, includePricing, weekLabel) {
  const retailHTML = buildRetailHTML(orders, includePricing, weekLabel)
  const bulkHTML = buildBulkHTML(orders, weekLabel, includePricing)
  const css = [
    'body { font-family: Arial, Helvetica, sans-serif; background: #E3DDD1; margin: 0; padding: 24px; color: #223824; }',
    'h1 { font-size: 16px; letter-spacing: 1px; margin: 24px 0 8px; text-transform: uppercase; }',
    'table.ordersheet { border-collapse: collapse; width: 100%; margin-bottom: 32px; background: #fff; }',
    'table.ordersheet th, table.ordersheet td { border: 1px solid #ccc; padding: 4px 6px; font-size: 11px; text-align: center; white-space: pre-line; }',
    'table.ordersheet th.cat { background: #223824; color: #E3DDD1; text-transform: uppercase; font-size: 10px; letter-spacing: 1px; }',
    'table.ordersheet thead tr:last-child th { background: #E79B81; color: #223824; font-weight: 700; }',
    'table.ordersheet .code { font-size: 9px; color: #666; }',
    'table.ordersheet .po { font-size: 9px; color: #888; font-weight: 400; }',
    'table.ordersheet td.store, table.ordersheet th.store-head { text-align: left; font-weight: 600; min-width: 160px; white-space: normal; }',
    'table.ordersheet td.notes, table.ordersheet th.notes-head { text-align: left; min-width: 140px; white-space: normal; }',
    'table.ordersheet tr.day-row td { background: #223824; color: #fff; font-weight: 700; text-align: left; padding: 6px 8px; letter-spacing: 1px; }',
    'table.ordersheet tr.total-row td { background: #C8E6C9; font-weight: 700; }',
    'table.ordersheet tr.total-row td.total-label { text-align: left; }',
    'table.ordersheet tr.grand-row td { background: #223824; color: #E3DDD1; font-weight: 700; }',
    'table.ordersheet tr.grand-row td.grand-label { text-align: left; }',
    'table.ordersheet tr.units-row td { background: #E8F5E9; color: #1B5E20; font-weight: 700; }',
    'table.ordersheet tr.units-row td.units-label { text-align: left; }',
    'table.ordersheet tr.trays-row td { background: #EDE7F6; color: #4A148C; font-weight: 700; }',
    'table.ordersheet tr.trays-row td.trays-label { text-align: left; }',
    'table.ordersheet tr.spacer td { border: none; padding: 4px; background: transparent; }',
    '.print-bar { margin-bottom: 16px; }',
    '.print-bar button { background: #223824; color: #E3DDD1; border: none; padding: 8px 16px; border-radius: 6px; font-size: 13px; cursor: pointer; }',
    '@media print { .print-bar { display: none; } body { background: #fff; padding: 0; } }',
  ].join('\n')
  return '<!DOCTYPE html><html><head><meta charset="utf-8" /><title>KK Order Sheet — ' + escapeHtmlPL(weekLabel) + '</title><style>' + css + '</style></head><body>' +
    '<div class="print-bar"><button onclick="window.print()">🖨️ Print / Save as PDF</button></div>' +
    retailHTML + bulkHTML +
    '</body></html>'
}

async function readOrderWithAI(content, products, customerName = '', isImage = false, fileType = '', orderMode = 'cases') {
  const productList = products.map(p => p.code + ': ' + p.name).join('\n')
  const isNaturesEmporium = customerName.toLowerCase().includes('natures emporium') || customerName.toLowerCase().includes('nature emporium')
  const neRule = isNaturesEmporium ? '\nSPECIAL RULE FOR THIS CUSTOMER (Natures Emporium):\n- "brownie ganache 90g" or "brownie ganache pouch" = PVBRG (packaged, retail)\n- "brownie ganache" without 90g or pouch = PVBRGBu (bulk order, is_bulk=true)\n' : ''
  const orderModeInstruction = orderMode === 'packs'
    ? 'ORDER MODE: PACKS — every quantity in this order is in PACKS. Set quantity_type="packs" for ALL items.'
    : orderMode === 'bulk'
    ? 'ORDER MODE: BULK/UNITS — all quantities are individual units. Set quantity_type="units" and is_bulk=true for ALL items.'
    : orderMode === 'cases'
    ? 'ORDER MODE: CASES — all quantities are full cases. Set quantity_type="cases" for ALL items.'
    : 'ORDER MODE: MIXED — determine quantity_type (cases/packs/units) per item from context.'
  const prompt = 'You are an order reader for Konscious Kitchen, a premium bakery. Extract all products and quantities from this customer order.\n\n'
    + orderModeInstruction + '\n\n'
    + 'INVOICE FORMAT RULES (critical):\n'
    + '- Lines often follow: PRODUCT NAME  QUANTITY  UNIT_PRICE  EXTENDED_PRICE\n'
    + '- The QUANTITY is the FIRST standalone number after the product name, appearing BEFORE any dollar sign\n'
    + '- Dollar amounts like $8.40 or $84.00 are PRICES — NEVER use them as quantities\n'
    + '- Notations like "4PK", "5 PK", "350G", "90G" in the product name are PACK SIZE DESCRIPTIONS — ignore them for quantity\n'
    + '- If a product spans multiple lines (e.g. "KONKI KETO COOKIE ALMOND BUTTE\\n5 PK\\n4 $8.40"), the quantity is the number on the LAST line before the first dollar sign (4 in this example)\n'
    + '- A line that is only a number followed by a dollar total (e.g. "38 $308.68") is a GRAND TOTAL — skip it\n'
    + '- BOTH CASES AND PACKS MENTIONED: If a customer specifies both cases and packs for the same item (e.g. "2 cases 12 packs" or "blueberry muffins 2 case 12 packs"), ALWAYS return the PACKS number and set quantity_type="packs". The packs figure is the authoritative quantity — ignore the cases figure entirely.\n'
    + '- COLUMN FORMAT ORDERS (e.g. Natures Emporium): Some orders are pasted as separate columns — Item codes, Descriptions, Purch Qty, Units (Case4/Case6/Case12/EA), Rates, Amounts. In this case:\n'
    + '  * Match item codes (like BRWGN, MCC, KWAL) OR descriptions to our product list\n'
    + '  * "Purch Qty" is the number of CASES ordered\n'
    + '  * Case size is in the Units column: Case4=4 packs/case, Case6=6 packs/case, Case12=12 packs/case, EA=1\n'
    + '  * Total packs = Purch Qty x case size (e.g. 3 cases x Case4 = 12 packs)\n'
    + '  * Codes starting with BLK (BLKPVBR, BLKKCCCUP, BLKKVCUP etc) are BULK orders — set is_bulk=true\n'
    + '  * EA unit means quantity = Purch Qty directly (no multiplication)\n\n'
    + 'OUR PRODUCT LIST:\n' + productList + '\n\n'
    + 'SEMANTIC MATCHING GUIDE:\n'
    + '- blueberry muffin / paleo muffin = PBB\n'
    + '- chocolate muffin / choc muffin = PCC\n'
    + '- lemon raspberry muffin / lemon muffin = KLR\n'
    + '- hazelnut donut / hazelnut doughnut = KHD\n'
    + '- peanut butter donut / PB donut / vegan donut = VPBD\n'
    + '- cinnamon donut = KSCD\n'
    + '- brownie / mini brownie / brownie bar (NOT ganache) = PVBR\n'
    + '- brownie ganache / ganache pouch / brownie ganache 90g = PVBRG\n'
    + neRule
    + '- pecan bar = VPCAN\n'
    + '- notella / nutella bar = PNF\n'
    + '- pistachio bar = VPB\n'
    + '- hemp cookies = PVHC\n'
    + '- hazelnut protein cookie = HPCo\n'
    + '- ginger cookie / ginger snap = PGCo\n'
    + '- shortbread = POS\n'
    + '- keto almond butter cookie = KAB\n'
    + '- keto walnut cookie = KWAL\n'
    + '- snickerdoodle = KSCo\n'
    + '- BRWGN / brownie ganache 90g = PVBRG\n'
    + '- COBIS / choc orange biscotti = COBIS\n'
    + '- HZLSPRD / hazelnut spread = WIPNotella\n'
    + '- MCC / mini carrot cake = CMC\n'
    + '- MLC / mini lemon cake = LMC\n'
    + '- MRPC / mini raspberry pistachio = PRMC\n'
    + '- VDTC / truffle cake for 2 = TMC\n'
    + '- KLRCAK / klr cake = KLRCKE\n'
    + '- PCrt / paleo carrot cake = PCrt\n'
    + '- PPOSC / pistachio orange shortbread = POS\n'
    + '- BLKPVBR / brownie ganache bulk = PVBRGBu (is_bulk=true)\n'
    + '- BLKKCALM / keto choc almond cupcake = CKAC (is_bulk=true)\n'
    + '- BLKKCCCUP / keto choc cupcake = KCC (is_bulk=true)\n'
    + '- BLKKVCUP / keto vanilla cupcake = KVC (is_bulk=true)\n'
    + '- BLKKLRCUP / klr cupcake = KLRCup (is_bulk=true)\n'
    + '- BLKVPCAN / pecan bar = VPCANBu (is_bulk=true)\n'
    + '- BLKVPB / pistachio bar = VPBBu (is_bulk=true)\n'
    + '- pistachio 2 pack / pistachio 2-pack = VPB2P (regular pack, not bulk)\n'
    + "- no'tella fudge 2 pack / notella 2 pack = PNF2P (regular pack, not bulk)\n"
    + '- pecan pie 2 pack / pecan 2 pack = VPCAN2P (regular pack, not bulk)\n'
    + '- peppermint brownie / peppermint brownie 2pk / peppermint brownie ganache / peppermint ganache pouch = PRMNTBG (NOT WSBIS)\n'
    + '- winter spiced biscotti / spiced biscotti = WSBIS\n'
    + '- KSCO = KSCo (same product, always use KSCo)\n'
    + '- collagen cookie = KCCo (KCOC)\n'
    + '- banana bread / banana loaf = PVBB\n'
    + '- ginger loaf = GBL\n'
    + '- pumpkin loaf = KPL\n'
    + '- focaccia = PVFB\n'
    + '- vanilla strawberry slice = VSCS\n'
    + '- truffle cake slice = TRFCS\n'
    + '- hazelnut royale slice = HRCS\n'
    + '- truffle cake whole = WTC (TRFC)\n'
    + '- pistachio raspberry mini cake = PRMC\n'
    + '- carrot mini cake = CMC\n'
    + '- lemon mini cake = LMC\n'
    + '- truffle mini cake = TMC\n'
    + '- almond biscotti / keto biscotti = KABIS\n'
    + '- keto chocolate cupcake = KCC\n'
    + '- keto vanilla cupcake = KVC\n'
    + '- klr cupcake = KLRCup\n'
    + '- keto chocolate cake = KCCKE\n'
    + '- keto vanilla cake = KVCKE\n'
    + '- klr cake = KLRCKE\n'
    + '- carrot cake cup = CCKCU\n'
    + '- lemon cake cup = LCKCU\n'
    + '- strawberry cake cup / keto strawberry cake cup = KSCKCU\n'
    + '- truffle cake cup / chocolate truffle cake cup = TCKCU\n\n'
    + 'BULK DETECTION: If a SKU/code starts with BLK OR description says bulk, set is_bulk=true.\n\n'
    + 'Return ONLY a JSON array:\n'
    + '[\n'
    + '  {"product_name": "exact name", "quantity": 12, "quantity_type": "packs", "is_bulk": false, "product_code": "MATCHED_CODE", "matched": true}\n'
    + ']\n'
    + 'Return ONLY the JSON array, no other text.\n\n'
    + 'IMPORTANT: Submit the items by calling the record_order_items tool. Do not ask questions; if unsure of a code, set matched=false.'
  const isPDF = fileType === 'application/pdf'
  const messages = isImage
    ? [{ role: 'user', content: [isPDF ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: content } } : { type: 'image', source: { type: 'base64', media_type: fileType, data: content } }, { type: 'text', text: prompt }] }]
    : [{ role: 'user', content: 'This is a customer order:\n\n' + content + '\n\n' + prompt }]
  // Structured answer: Claude is told to call this tool (forced tool_choice
  // is not supported on the current model), with a text fallback below.
  const orderTool = {
    name: 'record_order_items',
    description: 'Record every line item from the customer order.',
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              product_name: { type: 'string' },
              quantity: { type: 'number' },
              quantity_type: { type: 'string' },
              is_bulk: { type: 'boolean' },
              product_code: { type: 'string' },
              matched: { type: 'boolean' }
            },
            required: ['product_name', 'quantity']
          }
        }
      },
      required: ['items']
    }
  }
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: API_HEADERS,
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 4000, messages, tools: [orderTool], tool_choice: { type: 'auto' } })
  })
  const data = await response.json()
  if (!response.ok) throw new Error('API ' + response.status + ': ' + JSON.stringify(data))
  if (data.stop_reason === 'max_tokens') throw new Error('AI reply was cut off (order too long). Try splitting the order.')

  // Normal path: the tool call
  const toolBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'record_order_items')
  if (toolBlock && Array.isArray(toolBlock.input?.items)) return toolBlock.input.items

  // Fallback: dig a list out of any text reply
  const text = replyText(data)
  if (!text) throw new Error('Empty response from AI. Please try again.')
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim()
  const arrayMatch = cleaned.match(/\[[\s\S]*\]/)
  if (arrayMatch) { try { return JSON.parse(arrayMatch[0]) } catch (e) {} }
  const objMatch = cleaned.match(/\{[\s\S]*\}/)
  if (objMatch) {
    try {
      const arr = Object.values(JSON.parse(objMatch[0])).find(Array.isArray)
      if (arr) return arr
    } catch (e) {}
  }
  console.error('AI raw reply:', text)
  throw new Error('AI did not return a valid order list. AI said:\n\n' + text.slice(0, 300))
}


function CustomerSelect({ customers, value, onChange, onAddNew }) {
  const [search, setSearch] = useState(value || '')
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    function handler(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler); return () => document.removeEventListener('mousedown', handler)
  }, [])
  const filtered = customers.filter(c => c.name.toLowerCase().includes(search.toLowerCase())).slice(0, 20)
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <input value={search} onChange={e => { setSearch(e.target.value); setOpen(true); onChange('') }} onFocus={() => setOpen(true)}
        placeholder="Search or select customer..."
        style={{ width: '100%', padding: '10px 14px', border: '1.5px solid var(--border)', borderRadius: 'var(--radius)', fontFamily: 'var(--body)', fontSize: 13, background: 'var(--surface)', color: 'var(--ink)', outline: 'none', boxSizing: 'border-box' }} />
      {open && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: '#fff', border: '1px solid var(--border)', borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,0.1)', zIndex: 200, maxHeight: 240, overflowY: 'auto' }}>
          {filtered.map(c => (
            <div key={c.id} onClick={() => { setSearch(c.name); onChange(c.id); setOpen(false) }}
              style={{ padding: '10px 14px', cursor: 'pointer', fontSize: 13, borderBottom: '1px solid #f0f0f0' }}
              onMouseEnter={e => e.target.style.background = '#f5f5f5'} onMouseLeave={e => e.target.style.background = ''}>
              {c.name} <span style={{ fontSize: 10, color: '#888', marginLeft: 6 }}>{c.type}</span>
            </div>
          ))}
          {search.length > 1 && !customers.find(c => c.name.toLowerCase() === search.toLowerCase()) && (
            <div onClick={() => { onAddNew(search); setOpen(false) }}
              style={{ padding: '10px 14px', cursor: 'pointer', fontSize: 13, color: 'var(--kk-green)', fontWeight: 600, borderTop: '1px solid #eee', background: '#f9f9f9' }}>
              + Add "{search}" as new customer
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function Orders() {
  const { profile } = useAuth()
  const isAdmin = profile?.role === 'admin'
  const isKitchen = profile?.role === 'kitchen'
  const canEdit = isAdmin || isKitchen
  const [orders, setOrders] = useState([])
  const [customers, setCustomers] = useState([])
  const [products, setProducts] = useState([])
  const [loading, setLoading] = useState(true)
  const [showModal, setShowModal] = useState(false)
  const [viewOrder, setViewOrder] = useState(null)
  const [editingOrder, setEditingOrder] = useState(null)
  const [editItems, setEditItems] = useState([])
  const [editSaving, setEditSaving] = useState(false)
  const [filterStatus, setFilterStatus] = useState('active')
  const [aiLoading, setAiLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [inputMode, setInputMode] = useState('upload')
  const [pasteText, setPasteText] = useState('')
  const [exportLoading, setExportLoading] = useState(false)
  const [exportWeek, setExportWeek] = useState('current')
  const [selectedOrders, setSelectedOrders] = useState(new Set())
  const fileInputRef = useRef(null)
  const [form, setForm] = useState({ customer_id: '', customer_name: '', order_source: 'Email', po_number: '', delivery_day: '', dispatch_date: '', notes: '', attachment: null, attachment_preview: null, order_input_mode: '' })
  const [orderItems, setOrderItems] = useState([])
  // Prices agreed with a customer (customer_prices table), by product code.
  // Products not listed use the normal price_per_pack. E.g. Purity Life
  // (formerly ONFC) pays its own distributor prices.
  const [custPrices, setCustPrices] = useState({})
  const custPricesRef = useRef({})
  const [editPrices, setEditPrices] = useState({})
  const [unmatchedItems, setUnmatchedItems] = useState([])

  useEffect(() => { loadData() }, [])

  async function loadData() {
    setLoading(true)
    await loadProductConfig()
    const [o, c, p] = await Promise.all([
      supabase.from('orders').select('*, order_items(*)').order('created_at', { ascending: false }).limit(200),
      supabase.from('customers').select('*').order('name'),
      supabase.from('products').select('code,name,category,price_per_pack,units_per_case,packs_per_case,units_per_pack').not('code','like','WIP%').order('code'),
    ])
    setOrders(o.data || []); setCustomers(c.data || []); setProducts(p.data || []); setLoading(false)
  }

  // Customer's own price if they have one, otherwise the product's list price.
  function priceFor(p, prices = custPricesRef.current) {
    if (!p) return 0
    const own = prices[p.code]
    return own != null ? parseFloat(own) : (p.price_per_pack || 0)
  }

  async function fetchCustomerPrices(customerId) {
    if (!customerId) return {}
    const { data, error } = await supabase.from('customer_prices').select('product_code,price_per_pack').eq('customer_id', customerId)
    if (error) { console.warn('customer_prices:', error.message); return {} }
    const map = {}
    ;(data || []).forEach(r => { map[r.product_code] = r.price_per_pack })
    return map
  }

  async function loadCustomerPrices(customerId) {
    const map = await fetchCustomerPrices(customerId)
    custPricesRef.current = map
    setCustPrices(map)
    // Re-price lines already on the form (e.g. PO read before the customer
    // was picked). Cake lines keep their size-based price.
    setOrderItems(prev => prev.map(i => {
      if (!i.product_code || i.cake_size) return i
      const p = products.find(x => x.code === i.product_code)
      return p ? { ...i, price_per_pack: priceFor(p, map) } : i
    }))
    return map
  }

  function clearCustomerPrices() { custPricesRef.current = {}; setCustPrices({}) }

  async function handleAddNewCustomer(name) {
    const { data } = await supabase.from('customers').insert({ name, type: 'retail' }).select().single()
    if (data) { setCustomers(prev => [...prev, data].sort((a,b) => a.name.localeCompare(b.name))); setForm(f => ({ ...f, customer_id: data.id, customer_name: data.name })); clearCustomerPrices() }
  }

  async function handleCustomerChange(id) {
    const c = customers.find(c => c.id === id); if (!c) return
    setForm(f => ({ ...f, customer_id: id, customer_name: c.name, delivery_day: c.preferred_delivery_day || f.delivery_day }))
    await loadCustomerPrices(id)
  }

  function processAIItems(items) {
    const matched = items.filter(i => i.matched)
    const unmatched = items.filter(i => !i.matched)
    const orderMode = form.order_input_mode || 'cases'

    // Normalise case variants of known codes
    items.forEach(i => { if (i.product_code === 'KSCO') i.product_code = 'KSCo' })
    const enriched = matched.map(i => {
      let productCode = i.product_code
      // Detect bulk from AI flag or order mode or BLK prefix in original name
      const aiBulk = i.is_bulk === true
      let itemType = (orderMode === 'bulk' || aiBulk) ? 'bulk' : 'pack'
      if (itemType === 'bulk') { productCode = BULK_MAP[i.product_code] || i.product_code }

      const p = products.find(p => p.code === productCode)
      const isNatures = form.customer_name.toLowerCase().includes('natures emporium') || form.customer_name.toLowerCase().includes('nature emporium')
      const ppc = (isNatures && itemType === 'bulk' && NATURES_BULK_CASE_MAP[productCode])
        ? NATURES_BULK_CASE_MAP[productCode]
        : PACKS_PER_CASE_MAP[productCode] || parseInt(p?.packs_per_case) || 6
      const upp = UNITS_PER_PACK_MAP[productCode] || parseInt(p?.units_per_pack) || 1

      // Convert AI quantity to packs
      const qType = i.quantity_type || (orderMode === 'packs' ? 'packs' : orderMode === 'bulk' ? 'units' : 'cases')
      let packs = null, quantity = 0

      if (itemType === 'bulk') {
        quantity = Math.max(1, parseFloat(i.quantity) || 0)
      } else if (qType === 'cases') {
        packs = Math.round(parseFloat(i.quantity) * ppc)
        quantity = packs * upp
      } else if (qType === 'packs') {
        packs = Math.round(parseFloat(i.quantity))
        quantity = packs * upp
      } else {
        // units — convert to packs
        quantity = parseFloat(i.quantity) || 0
        packs = Math.round(quantity / Math.max(1, upp))
      }

      return {
        product_code: productCode,
        product_name: p?.name || i.product_name,
        input_mode: itemType === 'bulk' ? 'units' : 'packs',
        item_type: itemType,
        packs: itemType === 'bulk' ? null : packs,
        cases: null,
        quantity,
        packs_per_case: ppc,
        units_per_pack: upp,
        price_per_pack: priceFor(p),
        notes: ''
      }
    })
    setOrderItems(enriched)
    setUnmatchedItems(unmatched.map(i => ({ ...i, selected_code: '', quantity: i.quantity })))
  }

  async function handleAttachment(e) {
    const file = e.target.files?.[0]; if (!file) return
    setForm(f => ({ ...f, attachment: file, attachment_preview: URL.createObjectURL(file) }))
    setAiLoading(true); setOrderItems([]); setUnmatchedItems([])
    try {
      const base64 = await new Promise((res, rej) => { const reader = new FileReader(); reader.onload = () => res(reader.result.split(',')[1]); reader.onerror = rej; reader.readAsDataURL(file) })
      processAIItems(await readOrderWithAI(base64, products, form.customer_name, true, file.type, form.order_input_mode || 'cases'))
    } catch(err) { alert('Error: ' + err.message) }
    setAiLoading(false); if (fileInputRef.current) fileInputRef.current.value = ''
  }

  async function handlePasteRead() {
    if (!pasteText.trim()) { alert('Please paste order text first'); return }
    setAiLoading(true); setOrderItems([]); setUnmatchedItems([])
    try { processAIItems(await readOrderWithAI(pasteText, products, form.customer_name, false, '', form.order_input_mode || 'cases')) }
    catch(err) { alert('Error: ' + err.message) }
    setAiLoading(false)
  }

  function handleUnmatchedSelect(idx, code) {
    const p = products.find(p => p.code === code); if (!p) return
    const ppc = PACKS_PER_CASE_MAP[code] || parseInt(p?.packs_per_case) || 6
    const upp = UNITS_PER_PACK_MAP[code] || parseInt(p?.units_per_pack) || 1
    const qty = unmatchedItems[idx].quantity || 1
    const packs = Math.round(qty / Math.max(1, upp))
    setOrderItems(prev => [...prev, { product_code: code, product_name: p.name, input_mode: 'packs', item_type: 'pack', packs, cases: null, quantity: packs * upp, packs_per_case: ppc, units_per_pack: upp, price_per_pack: priceFor(p), notes: '' }])
    setUnmatchedItems(prev => prev.filter((_, i) => i !== idx))
  }

  function updateItem(idx, field, val) { setOrderItems(prev => prev.map((item, i) => i === idx ? { ...item, [field]: val } : item)) }
  function removeItem(idx) { setOrderItems(prev => prev.filter((_, i) => i !== idx)) }

  function addManualItem() {
    const m = form.order_input_mode || 'packs'
    const isBulk = m === 'bulk'
    setOrderItems(prev => [...prev, {
      product_code: '', product_name: '', input_mode: isBulk ? 'units' : 'packs',
      item_type: isBulk ? 'bulk' : 'pack', packs: isBulk ? null : 1,
      cases: null, quantity: isBulk ? 1 : 1, packs_per_case: 6, units_per_pack: 1, price_per_pack: 0, notes: ''
    }])
  }

  function updateEditItem(idx, field, val) { setEditItems(prev => prev.map((item, i) => i === idx ? { ...item, [field]: val } : item)) }
  function removeEditItem(idx) { setEditItems(prev => prev.filter((_, i) => i !== idx)) }
  function addEditItem() {
    setEditItems(prev => [...prev, { product_code: '', product_name: '', input_mode: 'packs', item_type: 'pack', packs: 1, cases: null, quantity: 1, packs_per_case: 6, units_per_pack: 1, price_per_pack: 0, notes: '', isNew: true }])
  }
  function startEditOrder(order) {
    setEditingOrder({ ...order }); setEditItems((order.order_items || []).map(i => i.product_code === CUSTOM_CAKE_CODE ? { ...i, ...parseCakeNotes(i.notes) } : { ...i })); setViewOrder(null)
    setEditPrices({}); fetchCustomerPrices(order.customer_id).then(setEditPrices)
  }

  async function saveEditOrder() {
    if (editItems.length === 0) { alert('Please add at least one product'); return }
    setEditSaving(true)
    try {
      const total = editItems.reduce((sum, i) => {
        const isBulkE = i.item_type === 'bulk' || (i.packs === null && i.cases === null)
        const value = isBulkE
          ? (i.quantity || 0) * parseFloat(i.price_per_pack || 0)
          : (i.packs || (i.cases ? parseFloat(i.cases) * (i.packs_per_case || 6) : Math.round((i.quantity || 0) / Math.max(1, i.units_per_pack || 1)))) * parseFloat(i.price_per_pack || 0)
        return sum + value
      }, 0)
      await supabase.from('orders').update({ delivery_day: editingOrder.delivery_day || null, dispatch_date: editingOrder.dispatch_date || null, po_number: editingOrder.po_number || null, order_source: editingOrder.order_source, notes: editingOrder.notes || null, status: editingOrder.status, total_value: total, updated_at: new Date().toISOString() }).eq('id', editingOrder.id)
      await supabase.from('order_items').delete().eq('order_id', editingOrder.id)
      const editItemsToInsert = editItems.map(i => {
        const isBulk = i.item_type === 'bulk'
        const upp = i.units_per_pack || UNITS_PER_PACK_MAP[i.product_code] || 1
        const ppc = i.packs_per_case || PACKS_PER_CASE_MAP[i.product_code] || 6
        const packs = isBulk ? null : (i.packs ? parseFloat(i.packs) : Math.round((i.quantity || 0) / Math.max(1, upp)))
        return { order_id: editingOrder.id, product_code: i.product_code || null, product_name: i.product_name || '', packs, cases: null, quantity: parseFloat(i.quantity || 0), packs_per_case: ppc, units_per_pack: upp, price_per_pack: parseFloat(i.price_per_pack || 0), notes: i.notes || null }
      })
      const { error: editItemsError } = await supabase.from('order_items').insert(editItemsToInsert)
      if (editItemsError) throw new Error('Items save failed: ' + editItemsError.message)
      setEditingOrder(null); setEditItems([]); await loadData()
    } catch(err) { alert('Save failed: ' + err.message) }
    setEditSaving(false)
  }

  async function saveOrder() {
    if (!form.customer_name) { alert('Please select a customer'); return }
    if (orderItems.length === 0) { alert('Please add at least one product'); return }
    setSaving(true)
    try {
      let attachment_url = null
      if (form.attachment) {
        const ext = form.attachment.name.split('.').pop()
        const path = 'orders/' + Date.now() + '-' + form.customer_name.replace(/\s+/g,'-') + '.' + ext
        const { data: upData } = await supabase.storage.from('order-attachments').upload(path, form.attachment, { contentType: form.attachment.type })
        if (upData) { const { data: { publicUrl } } = supabase.storage.from('order-attachments').getPublicUrl(path); attachment_url = publicUrl }
      }
      const order_number = 'KK' + Date.now()
      const total = orderItems.reduce((sum, i) => {
        const isBulk = i.item_type === 'bulk' || (i.packs === null && i.cases === null)
        const value = isBulk
          ? (i.quantity || 0) * parseFloat(i.price_per_pack || 0)
          : (i.packs || Math.round((i.quantity || 0) / Math.max(1, i.units_per_pack || 1))) * parseFloat(i.price_per_pack || 0)
        return sum + value
      }, 0)
      const { count } = await supabase.from('orders').select('*', { count: 'exact', head: true })
      const slipNum = 'SLIP-' + String((count || 0) + 1).padStart(3, '0')
      const { data: order, error } = await supabase.from('orders').insert({
        order_number, customer_id: form.customer_id || null, customer_name: form.customer_name,
        order_source: form.order_source, po_number: form.po_number || null,
        delivery_day: form.delivery_day || null, dispatch_date: form.dispatch_date || null,
        notes: form.notes || null, order_attachment_url: attachment_url,
        total_value: total, status: 'order_sheet', created_by_name: profile?.name, slip_number: slipNum
      }).select().single()
      if (error) throw error
      const itemsToInsert = orderItems.map(i => {
        const isBulk = i.item_type === 'bulk'
        const upp = i.units_per_pack || UNITS_PER_PACK_MAP[i.product_code] || 1
        const ppc = i.packs_per_case || PACKS_PER_CASE_MAP[i.product_code] || 6
        // Always calculate packs for pack items — never let it be null
        let packs = null
        if (!isBulk) {
          packs = i.packs
            ? parseFloat(i.packs)
            : i.cases
              ? Math.round(parseFloat(i.cases) * ppc)
              : Math.round((i.quantity || 0) / Math.max(1, upp))
        }
        return {
          order_id: order.id,
          product_code: i.product_code || null,
          product_name: i.product_name || '',
          packs: packs,
          cases: null,
          quantity: Math.max(isBulk ? 1 : 0, parseFloat(i.quantity || 0)),
          packs_per_case: ppc,
          units_per_pack: upp,
          price_per_pack: parseFloat(i.price_per_pack || 0),
          notes: i.notes || null
        }
      })
      const { error: itemsError } = await supabase.from('order_items').insert(itemsToInsert)
      if (itemsError) throw new Error('Items save failed: ' + itemsError.message)
      if (form.customer_id && form.delivery_day) await supabase.from('customers').update({ preferred_delivery_day: form.delivery_day }).eq('id', form.customer_id)
      await supabase.from('activity').insert({ type: 'dispatch', title: 'Order received: ' + form.customer_name, description: order_number + ' · ' + slipNum + ' · ' + orderItems.length + ' items · $' + total.toFixed(2), created_by_name: profile?.name })

      // ── Auto-create draft invoice ──────────────────────────
      try {
        const HST_RATE = 0.13
        const EXPORT_NAMES = ['ontario natural food']
        const isExport = EXPORT_NAMES.some(e => (form.customer_name || '').toLowerCase().includes(e))
        const taxRate = isExport ? 0 : HST_RATE
        const subtotal = total
        const taxAmount = Math.round(subtotal * taxRate * 100) / 100
        const totalAmount = Math.round((subtotal + taxAmount) * 100) / 100
        const issueDate = new Date().toISOString().split('T')[0]
        const dueD = new Date(); dueD.setDate(dueD.getDate() + 30)
        const dueDate = dueD.toISOString().split('T')[0]
        const invNum = 'DRAFT-' + order_number

        const { data: inv } = await supabase.from('invoices').insert({
          invoice_number: invNum,
          order_id: order.id,
          customer_name: form.customer_name,
          customer_email: null,
          issue_date: issueDate,
          due_date: dueDate,
          payment_terms: 'Net 30',
          subtotal, tax_amount: taxAmount, total_amount: totalAmount,
          status: 'draft',
          notes: 'Auto-created from order ' + order_number,
          created_by_name: profile?.name
        }).select().single()

        if (inv) {
          const invItems = itemsToInsert.map(i => {
            const packs = i.packs || Math.round((i.quantity || 0) / Math.max(1, i.units_per_pack || 1))
            const qty = i.packs === null ? (i.quantity || 0) : packs
            return {
              invoice_id: inv.id,
              product_code: i.product_code || null,
              description: i.product_name || i.product_code || '',
              quantity: qty,
              unit_price: parseFloat(i.price_per_pack || 0),
              line_total: qty * parseFloat(i.price_per_pack || 0)
            }
          })
          if (invItems.length > 0) await supabase.from('invoice_items').insert(invItems)
        }
      } catch(invErr) { console.warn('Draft invoice creation failed:', invErr.message) }
      // ── End auto-create draft invoice ──────────────────────

      setShowModal(false); resetForm(); await loadData()
    } catch(err) { alert('Save failed: ' + err.message) }
    setSaving(false)
  }

  function resetForm() {
    setForm({ customer_id:'', customer_name:'', order_source:'Email', po_number:'', delivery_day:'', dispatch_date:'', notes:'', attachment:null, attachment_preview:null, order_input_mode:'' })
    clearCustomerPrices()
    setOrderItems([]); setUnmatchedItems([]); setPasteText(''); setInputMode('upload')
  }

  async function updateStatus(id, status) {
    await supabase.from('orders').update({ status }).eq('id', id)
    setOrders(prev => prev.map(o => o.id === id ? { ...o, status } : o))
    if (viewOrder?.id === id) setViewOrder(v => ({ ...v, status }))
  }

  async function exportManifest() {
    if (!selectedOrders.size) { alert('Select orders first.'); return }
    const toExport = orders.filter(o => selectedOrders.has(o.id))
    const customerNames = [...new Set(toExport.map(o => o.customer_name))]
    const { data: custData } = await supabase.from('customers').select('name, street_address, city, province, postal_code, phone').in('name', customerNames)
    const custMap = {}; (custData || []).forEach(c => { custMap[c.name] = c })
    const wb = XLSX.utils.book_new(); const ws = XLSX.utils.aoa_to_sheet([])
    const rows = []
    rows.push(['KONSCIOUS KITCHEN — DELIVERY MANIFEST — ' + new Date().toLocaleDateString('en-CA')]); rows.push([])
    rows.push(['#', 'Store Name', 'Address', 'City', 'Special Notes'])
    toExport.forEach((order, i) => { const cust = custMap[order.customer_name] || {}; const addr = [cust.street_address, cust.province, cust.postal_code].filter(Boolean).join(', '); rows.push([i + 1, order.customer_name, addr || '—', cust.city || '—', order.notes || '—']) })
    XLSX.utils.sheet_add_aoa(ws, rows, { origin: 'A1' }); ws['!cols'] = [{ wch: 4 }, { wch: 32 }, { wch: 40 }, { wch: 18 }, { wch: 35 }]
    const encode = (r, c) => XLSX.utils.encode_cell({ r, c })
    for (let c = 0; c < 5; c++) { const a = encode(0, c); if (!ws[a]) ws[a] = { v: '', t: 's' }; ws[a].s = { font: { bold: true, sz: 13, color: { rgb: 'E3DDD1' } }, fill: { fgColor: { rgb: '223824' } }, alignment: { horizontal: 'left' } } }
    for (let c = 0; c < 5; c++) { const a = encode(2, c); if (!ws[a]) ws[a] = { v: '', t: 's' }; ws[a].s = { font: { bold: true, sz: 11, color: { rgb: 'FFFFFF' } }, fill: { fgColor: { rgb: '2D4A35' } }, alignment: { horizontal: 'left' } } }
    for (let r = 3; r < rows.length; r++) { const bg = r % 2 === 0 ? 'F5F5F5' : 'FFFFFF'; for (let c = 0; c < 5; c++) { const a = encode(r, c); if (!ws[a]) ws[a] = { v: '', t: 's' }; ws[a].s = { font: { sz: 12 }, fill: { fgColor: { rgb: bg } }, alignment: { horizontal: 'left', wrapText: true } } } }
    ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }]; ws['!rows'] = [{ hpt: 24 }, { hpt: 6 }, { hpt: 20 }]
    for (let i = 3; i < rows.length; i++) { if (!ws['!rows'][i]) ws['!rows'][i] = {}; ws['!rows'][i].hpt = 40 }
    XLSX.utils.book_append_sheet(wb, ws, 'Delivery Manifest')
    XLSX.writeFile(wb, 'KK_Delivery_Manifest_' + new Date().toISOString().split('T')[0] + '.xlsx')
  }

  async function exportOrderSheet(includePricing) {
    setExportLoading(true)
    try {
      const offset = exportWeek === 'next' ? 1 : 0
      const sheetOrders = orders.filter(o => isWeekOrder(o, offset))
      if (!sheetOrders.length) { alert('No active orders for ' + (exportWeek === 'next' ? 'next' : 'this') + ' week.'); setExportLoading(false); return }
      const weekLabel = getWeekLabel(offset); const wb = XLSX.utils.book_new()
      buildRetailSheet(wb, sheetOrders, includePricing, weekLabel)
      buildBulkSheet(wb, sheetOrders, weekLabel, includePricing)
      const suffix = includePricing ? 'FULL' : 'TEAM'
      await writeWorkbookWithFreeze(wb, 'KK_Order_Sheet_' + weekLabel.replace(/[^a-zA-Z0-9]/g, '_') + '_' + suffix + '.xlsx', {
        'Retail Packs': { xSplit: 0, ySplit: 3, topLeftCell: 'A4' },
        'Bulk Orders': { xSplit: 0, ySplit: 3, topLeftCell: 'A4' },
      })
    } catch(err) { alert('Export failed: ' + err.message) }
    setExportLoading(false)
  }

  function viewOrderSheetInBrowser(includePricing) {
    const offset = exportWeek === 'next' ? 1 : 0
    const sheetOrders = orders.filter(o => isWeekOrder(o, offset))
    if (!sheetOrders.length) { alert('No active orders for ' + (exportWeek === 'next' ? 'next' : 'this') + ' week.'); return }
    const weekLabel = getWeekLabel(offset)
    const html = buildOrderSheetPage(sheetOrders, includePricing, weekLabel)
    const win = window.open('', '_blank')
    if (!win) { alert('Please allow pop-ups to view the order sheet in your browser.'); return }
    win.document.open(); win.document.write(html); win.document.close()
  }

  async function resetWeek() {
    const weekLabel = getWeekLabel(0)
    if (!window.confirm('Archive all active orders for week of ' + weekLabel + '?\n\nNext-week orders will NOT be affected.')) return
    const currentWeekOrders = orders.filter(o => o.status !== 'archived' && isWeekOrder(o, 0))
    if (!currentWeekOrders.length) { alert('No active orders for this week to archive.'); return }
    const { error } = await supabase.from('orders').update({ status: 'archived' }).in('id', currentWeekOrders.map(o => o.id))
    if (error) { alert('Reset failed: ' + error.message); return }
    await loadData()
  }

  function toggleOrder(id) { setSelectedOrders(prev => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next }) }
  function toggleAll(orderList) {
    const allIds = orderList.map(o => o.id); const allSelected = allIds.every(id => selectedOrders.has(id))
    if (allSelected) setSelectedOrders(prev => { const next = new Set(prev); allIds.forEach(id => next.delete(id)); return next })
    else setSelectedOrders(prev => { const next = new Set(prev); allIds.forEach(id => next.add(id)); return next })
  }
  function printSelected() { const toPrint = orders.filter(o => selectedOrders.has(o.id)); if (!toPrint.length) { alert('No orders selected.'); return }; printDispatchSlip(toPrint) }
  function showPackingList() { const toPack = orders.filter(o => selectedOrders.has(o.id)); if (!toPack.length) { alert('Select the orders you\'re packing first.'); return }; printPackingListHTML(toPack) /* async internally; opens the tab immediately, fills it in once stock loads */ }

  const activeOrders = orders.filter(o => o.status !== 'archived')
  const archivedOrders = orders.filter(o => o.status === 'archived')
  const filteredByStatus = filterStatus === 'archived' ? archivedOrders : activeOrders

  // Orders list is grouped by the day they're dispatched: soonest day first for
  // active orders (what's going out next is at the top), most recent first for
  // the archive. Orders with no dispatch date yet sit together at the end.
  const orderDayGroups = (() => {
    const byDay = {}
    filteredByStatus.forEach(o => {
      const key = o.dispatch_date || 'none'
      if (!byDay[key]) byDay[key] = []
      byDay[key].push(o)
    })
    const dated = Object.keys(byDay).filter(k => k !== 'none').sort()
    if (filterStatus === 'archived') dated.reverse()
    const todayStr = new Date().toLocaleDateString('en-CA')
    const groups = dated.map(k => {
      const d = new Date(k + 'T00:00:00')
      return {
        key: k,
        label: d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' }),
        isToday: k === todayStr,
        orders: byDay[k].slice().sort((a, b) => String(a.customer_name || '').localeCompare(String(b.customer_name || ''))),
      }
    })
    if (byDay.none) groups.push({ key: 'none', label: 'No dispatch date yet', isToday: false, orders: byDay.none.slice().sort((a, b) => String(a.customer_name || '').localeCompare(String(b.customer_name || ''))) })
    return groups
  })()
  const sel = { padding: '10px 14px', border: '1.5px solid var(--border)', borderRadius: 'var(--radius)', fontFamily: 'var(--body)', fontSize: 13, background: 'var(--surface)', color: 'var(--ink)', width: '100%', outline: 'none' }

  return (
    <>
      <div className="page-header">
        <div><h2>ORDERS</h2><p>Incoming order management</p></div>
        <div style={{ display:'flex', gap:8 }}>
          {selectedOrders.size > 0 && (<>
            <button className="btn btn-green" onClick={showPackingList}>📦 Packing List ({selectedOrders.size})</button>
            <button className="btn btn-secondary" onClick={printSelected}>🖨️ Print {selectedOrders.size} Slip{selectedOrders.size > 1 ? 's' : ''}</button>
            <button className="btn btn-secondary" onClick={exportManifest}>📋 Manifest ({selectedOrders.size})</button>
          </>)}
          {canEdit && <button className="btn btn-green" onClick={() => setShowModal(true)}>+ New Order</button>}
        </div>
      </div>
      <div className="page-body">
        <div className="grid2" style={{ marginBottom: 16, maxWidth: isAdmin ? 700 : 400 }}>
          <div className="stat green"><div className="stat-label">Active Orders</div><div className="stat-value">{activeOrders.length}</div></div>
          <div className="stat purple"><div className="stat-label">Archived</div><div className="stat-value">{archivedOrders.length}</div></div>
          {isAdmin && <div className="stat" style={{ borderTop: '3px solid var(--kk-green)' }}>
            <div className="stat-label">Week Total Value</div>
            <div className="stat-value" style={{ color: 'var(--kk-green)' }}>${orders.filter(o => isWeekOrder(o, 0)).reduce((s, o) => s + (o.total_value || 0), 0).toFixed(2)}</div>
            <div className="stat-sub">{orders.filter(o => isWeekOrder(o, 0)).length} orders · {getWeekLabel(0)}</div>
          </div>}
        </div>
        {isAdmin && (() => {
          const weekOrders = orders.filter(o => isWeekOrder(o, 0))
          const byDay = {}
          weekOrders.forEach(o => {
            const day = o.delivery_day || 'Unscheduled'
            if (!byDay[day]) byDay[day] = { count: 0, value: 0 }
            byDay[day].count++
            byDay[day].value += o.total_value || 0
          })
          const days = [...DELIVERY_DAYS, 'Unscheduled'].filter(d => byDay[d])
          if (!days.length) return null
          return (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title">📅 This Week by Day</div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {days.map(day => (
                  <div key={day} style={{ flex: '1 1 120px', minWidth: 100, background: day === 'Unscheduled' ? 'var(--surface2)' : 'var(--green-l)', borderRadius: 8, padding: '10px 14px', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, fontFamily: 'var(--display)', letterSpacing: 1, color: 'var(--ink3)', textTransform: 'uppercase', marginBottom: 4 }}>{day}</div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--kk-green)' }}>${byDay[day].value.toFixed(2)}</div>
                    <div style={{ fontSize: 11, color: 'var(--ink3)' }}>{byDay[day].count} order{byDay[day].count !== 1 ? 's' : ''}</div>
                  </div>
                ))}
              </div>
            </div>
          )
        })()}
        {canEdit && (
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-title">📊 Order Sheet Export</div>
            <div style={{ display:'flex', gap:10, alignItems:'center', marginBottom:12, flexWrap:'wrap' }}>
              <select style={{ ...sel, width:'auto', fontSize:12, padding:'6px 12px' }} value={exportWeek} onChange={e => setExportWeek(e.target.value)}>
                <option value="current">This Week ({getWeekLabel(0)})</option>
                <option value="next">Next Week ({getWeekLabel(1)})</option>
              </select>
              {(() => {
                const weekNum = exportWeek === 'next' ? 1 : 0
                const weekOrders = orders.filter(o => o.status !== 'archived' && isWeekOrder(o, weekNum))
                const weekValue = weekOrders.reduce((s, o) => s + (o.total_value || 0), 0)
                return (
                  <span style={{ fontSize:11, color:'var(--ink3)' }}>
                    {weekOrders.length} orders{isAdmin && <> · <strong style={{ color:'var(--kk-green)' }}>${weekValue.toFixed(2)}</strong></>}
                  </span>
                )
              })()}
            </div>
            <div style={{ display:'flex', gap:10, flexWrap:'wrap', alignItems:'center' }}>
              <button className="btn btn-green" onClick={() => exportOrderSheet(true)} disabled={exportLoading} style={{ display: isAdmin ? 'inline-flex' : 'none' }}>{exportLoading ? '⏳ Generating...' : '📥 Export Full (with pricing)'}</button>
              <button className="btn btn-secondary" onClick={() => exportOrderSheet(false)} disabled={exportLoading}>{exportLoading ? '⏳ Generating...' : '📥 Export Team Sheet'}</button>
              <button className="btn btn-secondary" onClick={() => viewOrderSheetInBrowser(true)} style={{ display: isAdmin ? 'inline-flex' : 'none' }}>🌐 View Full (browser)</button>
              <button className="btn btn-secondary" onClick={() => viewOrderSheetInBrowser(false)}>🌐 View Team (browser)</button>
              <button className="btn btn-red" onClick={resetWeek} disabled={exportLoading} style={{ marginLeft:'auto' }}>🗄 Reset Week</button>
            </div>
          </div>
        )}
        <div className="filter-bar">
          {[{ key:'active',label:'All Active' },{ key:'archived',label:'Archived' }].map(f => (
            <button key={f.key} className={'filter-btn ' + (filterStatus===f.key?'active':'')} onClick={() => setFilterStatus(f.key)}>{f.label}</button>
          ))}
        </div>
        <div className="card">
          <div className="card-title">{filteredByStatus.length} orders</div>
          {loading ? <div style={{ textAlign:'center', padding:32, color:'var(--ink3)' }}>Loading...</div> : (
            <div className="table-wrap">
              <table>
                <thead><tr>
                  <th style={{width:36}}><input type="checkbox" checked={filteredByStatus.length > 0 && filteredByStatus.every(o => selectedOrders.has(o.id))} onChange={() => toggleAll(filteredByStatus)} style={{cursor:'pointer'}} /></th>
                  <th>Slip #</th><th>Order #</th><th>Customer</th><th>Source</th><th>Dispatch Date</th><th>Items</th>{isAdmin && <th>Value</th>}<th>Status</th><th></th>
                </tr></thead>
                <tbody>
                  {filteredByStatus.length === 0 && <tr><td colSpan={10} style={{ textAlign:'center', padding:32, color:'var(--ink3)' }}>No orders</td></tr>}
                  {orderDayGroups.map(g => (
                   <React.Fragment key={g.key}>
                    <tr>
                      <td colSpan={10} style={{ background: g.isToday ? 'var(--kk-green)' : 'var(--surface2)', color: g.isToday ? 'var(--kk-cream)' : 'var(--ink)', fontFamily:'var(--display)', fontSize:12, letterSpacing:1, textTransform:'uppercase', fontWeight:700, padding:'8px 12px', borderTop:'2px solid var(--border)' }}>
                        {g.label}{g.isToday ? ' · Today' : ''}
                        <span style={{ fontWeight:400, marginLeft:10, opacity:0.8 }}>
                          {g.orders.length} order{g.orders.length === 1 ? '' : 's'}{isAdmin ? ' · $' + g.orders.reduce((s, x) => s + (x.total_value || 0), 0).toFixed(2) : ''}
                        </span>
                      </td>
                    </tr>
                  {g.orders.map(o => {
                    const isStale = o.status !== 'archived' && o.dispatch_date && !isWeekOrder(o, 0) && !isWeekOrder(o, 1)
                    return (
                      <tr key={o.id} style={{ background: selectedOrders.has(o.id) ? 'var(--green-l)' : isStale ? '#FFF8E1' : '' }}>
                        <td><input type="checkbox" checked={selectedOrders.has(o.id)} onChange={() => toggleOrder(o.id)} style={{cursor:'pointer'}} /></td>
                        <td><span style={{ fontSize:11, color:'var(--ink3)', fontFamily:'var(--mono)' }}>{o.slip_number || '—'}</span></td>
                        <td><span className="code-tag">{o.order_number}</span></td>
                        <td style={{ fontWeight:500 }}>
                          {o.customer_name}
                          {o.notes && <div style={{ marginTop:4, padding:'3px 6px', background:'#FFF8E1', borderLeft:'3px solid #FBC02D', borderRadius:3, fontSize:11, fontWeight:400, color:'var(--ink2)', whiteSpace:'pre-wrap', maxWidth:320 }}>📝 {o.notes}</div>}
                          {(o.order_items || []).filter(i => i.notes).map((i, k) => (
                            <div key={k} style={{ marginTop:2, fontSize:10, fontWeight:400, color:'var(--ink3)', maxWidth:320 }}><strong>{i.product_code || i.product_name}:</strong> {i.notes}</div>
                          ))}
                        </td>
                        <td style={{ fontSize:11 }}>{o.order_source}</td>
                        <td style={{ fontSize:11 }}>{o.dispatch_date || o.delivery_day || '—'}</td>
                        <td style={{ fontSize:11 }}>{o.order_items?.length || 0}</td>
                        {isAdmin && <td style={{ fontWeight:600, color:'var(--kk-green)', fontSize:12 }}>${(o.total_value||0).toFixed(2)}</td>}
                        <td><span className={'badge badge-' + STATUS_COLORS[o.status]}>{STATUS_LABELS[o.status]}</span></td>
                        <td style={{ display:'flex', gap:4, flexWrap:'wrap' }}>
                          <button onClick={() => setViewOrder(o)} className="btn btn-secondary btn-sm">View</button>
                          {canEdit && <button onClick={() => startEditOrder(o)} className="btn btn-secondary btn-sm">Edit</button>}
                          {canEdit && <button onClick={() => updateStatus(o.id, o.status === 'archived' ? 'order_sheet' : 'archived')} className="btn btn-sm" style={{ background: o.status === 'archived' ? '#7e57c2' : 'var(--surface)', color: o.status === 'archived' ? '#fff' : 'var(--ink3)', border: '1px solid var(--border)' }}>{o.status === 'archived' ? '↩' : '🗄'}</button>}
                          {canEdit && <button onClick={async () => { if(window.confirm('Delete order ' + o.order_number + '?')) { await supabase.from('orders').delete().eq('id', o.id); await loadData() }}} className="btn btn-red btn-sm">Del</button>}
                        </td>
                      </tr>
                    )
                  })}
                   </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* ── NEW ORDER MODAL ── */}
      {showModal && (
        <div className="modal-bg" onClick={e => e.target===e.currentTarget && setShowModal(false)}>
          <div className="modal" style={{ maxWidth: 640 }}>
            <button className="modal-close" onClick={() => { setShowModal(false); resetForm() }}>&times;</button>
            <div className="modal-title">NEW ORDER</div>
            <div className="field"><label>Customer</label><CustomerSelect customers={customers} value={form.customer_name} onChange={handleCustomerChange} onAddNew={handleAddNewCustomer} />
              {isAdmin && Object.keys(custPrices).length > 0 && <div style={{ fontSize:11, color:'var(--ink3)', marginTop:4 }}>Customer pricing applied ({Object.keys(custPrices).length} products)</div>}</div>
            <div className="field-row">
              <div className="field" style={{ margin:0 }}><label>Order Source</label><select style={sel} value={form.order_source} onChange={e => setForm(f=>({...f,order_source:e.target.value}))}><option>Email</option><option>PO</option><option>Direct</option><option>KK Website</option></select></div>
              <div className="field" style={{ margin:0 }}><label>PO Number (optional)</label><input style={sel} value={form.po_number} onChange={e => setForm(f=>({...f,po_number:e.target.value}))} placeholder="e.g. PO-12345" /></div>
            </div>
            <div className="field-row">
              <div className="field" style={{ margin:0 }}><label>Packing Day</label><select style={sel} value={form.delivery_day} onChange={e => setForm(f=>({...f,delivery_day:e.target.value}))}><option value="">Select day...</option>{DELIVERY_DAYS.map(d => <option key={d}>{d}</option>)}</select></div>
              <div className="field" style={{ margin:0 }}><label>Dispatch Date</label><input type="date" style={sel} value={form.dispatch_date} onChange={e => setForm(f=>({...f,dispatch_date:e.target.value}))} /></div>
            </div>
            <div className="field">
              <label>Order Type</label>
              <div style={{ display:'flex', gap:0, border:'1px solid var(--border)', borderRadius:'var(--radius)', overflow:'hidden', marginBottom:8 }}>
                {[{ key:'cases', label:'📦 Cases' },{ key:'packs', label:'📦 Packs' },{ key:'bulk', label:'🧺 Bulk' },{ key:'mix', label:'🔀 Mix' }].map(m => (
                  <button key={m.key} onClick={() => setForm(f => ({ ...f, order_input_mode: m.key }))} style={{ flex:1, padding:'10px 8px', border:'none', cursor:'pointer', fontSize:12, fontFamily:'var(--display)', letterSpacing:0.5, textTransform:'uppercase', background: form.order_input_mode === m.key ? 'var(--kk-green)' : 'var(--surface)', color: form.order_input_mode === m.key ? 'var(--kk-cream)' : 'var(--ink3)', fontWeight: form.order_input_mode === m.key ? 700 : 400, borderRight: '1px solid var(--border)' }}>{m.label}</button>
                ))}
              </div>
              {!form.order_input_mode && <div style={{ fontSize:11, color:'var(--amber)' }}>⚠️ Select order type to continue</div>}
              {form.order_input_mode === 'cases' && <div style={{ fontSize:11, color:'var(--ink3)' }}>📦 Enter cases — display will show packs. PVBRG/KCOC = 12 pks/case · Cakes = 4 pks/case · Default = 6 pks/case</div>}
              {form.order_input_mode === 'packs' && <div style={{ fontSize:11, color:'var(--ink3)' }}>📦 Enter pack count directly.</div>}
              {form.order_input_mode === 'bulk' && <div style={{ fontSize:11, color:'var(--ink3)' }}>🧺 Enter units. Products auto-switch to bulk codes.</div>}
              {form.order_input_mode === 'mix' && <div style={{ fontSize:11, color:'var(--ink3)' }}>🔀 Set Pack or Bulk per item.</div>}
            </div>
            {form.order_input_mode && (
              <div className="field">
                <label>Order Input</label>
                <div style={{ display:'flex', gap:0, marginBottom:10, border:'1px solid var(--border)', borderRadius:'var(--radius)', overflow:'hidden' }}>
                  {['upload','paste'].map(mode => (
                    <button key={mode} onClick={() => setInputMode(mode)} style={{ flex:1, padding:'8px 12px', border:'none', cursor:'pointer', fontSize:12, fontFamily:'var(--display)', letterSpacing:1, textTransform:'uppercase', background: inputMode===mode ? 'var(--kk-green)' : 'var(--surface)', color: inputMode===mode ? 'var(--kk-cream)' : 'var(--ink3)' }}>{mode === 'upload' ? '📎 Upload' : '📋 Paste Text'}</button>
                  ))}
                </div>
                {inputMode === 'upload' && (<>
                  <input ref={fileInputRef} type="file" accept="image/*,application/pdf" onChange={handleAttachment} style={{ display:'none' }} />
                  <button className="btn btn-secondary btn-full" onClick={() => fileInputRef.current.click()}>{form.attachment ? '📎 Change Attachment' : '📎 Upload Photo or PDF'}</button>
                  {form.attachment_preview && form.attachment?.type?.includes('image') && <img src={form.attachment_preview} alt="Order" style={{ width:'100%', maxHeight:150, objectFit:'contain', borderRadius:6, marginTop:8, background:'#f5f5f5' }} />}
                  {form.attachment && !form.attachment?.type?.includes('image') && <div style={{ marginTop:8, fontSize:12, color:'var(--kk-green)' }}>✅ {form.attachment.name}</div>}
                </>)}
                {inputMode === 'paste' && (<>
                  <textarea value={pasteText} onChange={e => setPasteText(e.target.value)} placeholder="Paste the order email or text here..." style={{ width:'100%', minHeight:120, padding:'10px 14px', border:'1.5px solid var(--border)', borderRadius:'var(--radius)', fontFamily:'var(--body)', fontSize:12, background:'var(--surface)', color:'var(--ink)', outline:'none', resize:'vertical', boxSizing:'border-box' }} />
                  <button className="btn btn-green btn-full" style={{ marginTop:8 }} onClick={handlePasteRead} disabled={aiLoading || !pasteText.trim()}>{aiLoading ? '⏳ Reading...' : '🤖 Read Order with AI'}</button>
                </>)}
              </div>
            )}
            {aiLoading && inputMode === 'upload' && <div style={{ background:'var(--blue-l)', border:'1px solid var(--blue)', borderRadius:6, padding:'10px 14px', fontSize:12, color:'var(--blue)', marginBottom:12 }}>⏳ Reading order with AI...</div>}
            {unmatchedItems.length > 0 && (
              <div style={{ background:'var(--amber-l)', border:'1px solid var(--amber)', borderRadius:6, padding:12, marginBottom:12 }}>
                <div style={{ fontSize:12, fontWeight:700, color:'#9E5A3E', marginBottom:8 }}>⚠️ {unmatchedItems.length} item(s) not matched:</div>
                {unmatchedItems.map((item, idx) => (
                  <div key={idx} style={{ display:'flex', gap:8, alignItems:'center', marginBottom:6 }}>
                    <span style={{ fontSize:12, flex:1 }}>{item.product_name} × {item.quantity}</span>
                    <select style={{ ...sel, width:'auto', flex:2, padding:'6px 10px' }} onChange={e => handleUnmatchedSelect(idx, e.target.value)} defaultValue=""><option value="">Select product...</option>{products.map(p => <option key={p.code} value={p.code}>{p.code} — {p.name}</option>)}</select>
                    <button onClick={() => setUnmatchedItems(prev => prev.filter((_,i)=>i!==idx))} style={{ background:'none', border:'none', color:'var(--red)', cursor:'pointer', fontSize:16 }}>&times;</button>
                  </div>
                ))}
              </div>
            )}
            {orderItems.length > 0 && (
              <div style={{ marginBottom:12 }}>
                <div style={{ fontSize:11, letterSpacing:2, textTransform:'uppercase', color:'var(--ink3)', marginBottom:8, fontFamily:'var(--display)' }}>Order Items ({orderItems.length})</div>
                {orderItems.map((item, idx) => {
                  const isBulk = item.item_type === 'bulk'
                  const ppc = PACKS_PER_CASE_MAP[item.product_code] || item.packs_per_case || 6
                  const upp = item.units_per_pack || 1
                  return (
                    <div key={idx} style={{ display:'flex', gap:6, alignItems:'center', marginBottom:6, background:'var(--surface2)', padding:'8px 10px', borderRadius:6, flexWrap:'wrap' }}>
                      <div style={{ flex:3, minWidth:180 }}>
                        {form.order_input_mode === 'mix' && (
                          <div style={{ display:'flex', border:'1px solid var(--border)', borderRadius:4, overflow:'hidden', marginBottom:4 }}>
                            {['pack','bulk'].map(t => (
                              <button key={t} onClick={() => {
                                const isBulkT = t === 'bulk'; let newCode = item.product_code
                                if (isBulkT && BULK_MAP[item.product_code]) newCode = BULK_MAP[item.product_code]
                                if (!isBulkT) { const rev = Object.entries(BULK_MAP).find(([, v]) => v === item.product_code); if (rev) newCode = rev[0] }
                                const p = products.find(p => p.code === newCode)
                                updateItem(idx, 'item_type', t)
                                updateItem(idx, 'input_mode', isBulkT ? 'units' : 'packs')
                                updateItem(idx, 'product_code', newCode)
                                updateItem(idx, 'product_name', p?.name || item.product_name)
                                updateItem(idx, 'price_per_pack', priceFor(p))
                              }} style={{ flex:1, padding:'3px 8px', border:'none', cursor:'pointer', fontSize:10, fontFamily:'var(--display)', textTransform:'uppercase', background: (item.item_type || 'pack') === t ? '#E79B81' : 'var(--surface)', color: (item.item_type || 'pack') === t ? '#fff' : 'var(--ink3)' }}>{t}</button>
                            ))}
                          </div>
                        )}
                        <select style={{ ...sel, padding:'6px 10px', fontSize:12 }} value={productSelectValue(item)} onChange={e => {
                          if (e.target.value.startsWith(CAKE_VALUE)) { pickCake(item, idx, e.target.value.slice(CAKE_VALUE.length), updateItem, products); return }
                          if (e.target.value === CUSTOM_CAKE_CODE) return
                          const p = products.find(p => p.code === e.target.value)
                          const newPpc = PACKS_PER_CASE_MAP[e.target.value] || parseInt(p?.packs_per_case) || 6
                          const newUpp = UNITS_PER_PACK_MAP[e.target.value] || parseInt(p?.units_per_pack) || 1
                          updateItem(idx, 'product_code', p?.code || '')
                          updateItem(idx, 'product_name', p?.name || '')
                          updateItem(idx, 'price_per_pack', priceFor(p))
                          updateItem(idx, 'packs_per_case', newPpc)
                          updateItem(idx, 'units_per_pack', newUpp)
                          if (item.packs) updateItem(idx, 'quantity', item.packs * newUpp)
                        }}>
                          <option value="">{item.product_name || 'Select product...'}</option>
                          <ProductOptions products={products} item={item} />
                        </select>
                      </div>
                      {item.product_code === CUSTOM_CAKE_CODE && <CakeOptions item={item} idx={idx} updateFn={updateItem} sel={sel} />}

                      <div style={{ display:'flex', alignItems:'center', gap:6 }}>
                        {isBulk
                          ? <span style={{ fontSize:10, color:'#E79B81', fontFamily:'var(--display)', letterSpacing:1, padding:'4px 8px', background:'#fff3ee', borderRadius:4 }}>UNITS</span>
                          : (form.order_input_mode === 'cases' && (
                            <span style={{ fontSize:10, color:'var(--ink3)', padding:'4px 6px', background:'var(--surface)', border:'1px solid var(--border)', borderRadius:4 }}>
                              1 case = {ppc} packs
                            </span>
                          ))
                        }
                        <input type="number"
                          value={isBulk ? (item.quantity || '') : (form.order_input_mode === 'cases' ? (item.cases || '') : (item.packs || ''))}
                          onChange={e => {
                            const val = parseFloat(e.target.value) || 0
                            if (isBulk) {
                              updateItem(idx, 'quantity', val)
                            } else if (form.order_input_mode === 'cases') {
                              const packs = Math.round(val * ppc)
                              updateItem(idx, 'cases', val)
                              updateItem(idx, 'packs', packs)
                              updateItem(idx, 'quantity', packs * upp)
                            } else {
                              updateItem(idx, 'packs', Math.round(val))
                              updateItem(idx, 'cases', null)
                              updateItem(idx, 'quantity', Math.round(val) * upp)
                            }
                          }}
                          placeholder={isBulk ? 'Units' : form.order_input_mode === 'cases' ? 'Cases' : 'Packs'}
                          style={{ ...sel, width:70, padding:'6px 8px', fontSize:14, fontWeight:700 }} />
                        {/* Display: show packs result */}
                        {!isBulk && form.order_input_mode === 'cases' && item.packs && (
                          <span style={{ fontSize:12, color:'var(--kk-green)', fontWeight:700, whiteSpace:'nowrap' }}>
                            = {item.packs} pks
                          </span>
                        )}
                        {!isBulk && form.order_input_mode !== 'cases' && item.packs && (
                          <span style={{ fontSize:11, color:'var(--ink3)' }}>pks</span>
                        )}
                      </div>

                      <input type="text" value={item.notes || ''} placeholder="Notes" onChange={e => updateItem(idx,'notes',e.target.value)} style={{ ...sel, flex:1, minWidth:80, padding:'6px 8px', fontSize:11 }} />
                      <button onClick={() => removeItem(idx)} style={{ background:'none', border:'none', color:'var(--red)', cursor:'pointer', fontSize:18, lineHeight:1 }}>&times;</button>
                    </div>
                  )
                })}
              </div>
            )}
            <button className="btn btn-secondary btn-sm" onClick={addManualItem} style={{ marginBottom:12 }}>+ Add Item Manually</button>
            <div className="field"><label>Notes</label><textarea style={{ ...sel, minHeight:60 }} value={form.notes} onChange={e => setForm(f=>({...f,notes:e.target.value}))} placeholder="Special instructions..." /></div>
            <div style={{ display:'flex', gap:10 }}>
              <button className="btn btn-green btn-full" onClick={saveOrder} disabled={saving || !form.order_input_mode}>{saving ? 'Saving...' : 'Save Order'}</button>
              <button className="btn btn-secondary" onClick={() => { setShowModal(false); resetForm() }}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* ── VIEW ORDER MODAL ── */}
      {viewOrder && (
        <div className="modal-bg" onClick={e => e.target===e.currentTarget && setViewOrder(null)}>
          <div className="modal" style={{ maxWidth: 640 }}>
            <button className="modal-close" onClick={() => setViewOrder(null)}>&times;</button>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:16, flexWrap:'wrap', gap:8 }}>
              <div>
                <div className="modal-title" style={{ marginBottom:4 }}>{viewOrder.customer_name}</div>
                <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
                  <span className="code-tag">{viewOrder.order_number}</span>
                  {viewOrder.slip_number && <span style={{ fontSize:11, color:'var(--ink3)', fontFamily:'var(--mono)' }}>{viewOrder.slip_number}</span>}
                  <span className={'badge badge-' + STATUS_COLORS[viewOrder.status]}>{STATUS_LABELS[viewOrder.status]}</span>
                  <span style={{ fontSize:11, color:'var(--ink3)' }}>{viewOrder.order_source}{viewOrder.po_number ? ' · PO: ' + viewOrder.po_number : ''}</span>
                </div>
              </div>
              <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
                <button className="btn btn-secondary btn-sm" onClick={() => printDispatchSlip([viewOrder])}>🖨️ Print Slip</button>
                {canEdit && <button className="btn btn-amber btn-sm" onClick={() => startEditOrder(viewOrder)}>✏️ Edit</button>}
                {canEdit && <button className="btn btn-red btn-sm" onClick={async () => { if(window.confirm('Delete order ' + viewOrder.order_number + '?')) { await supabase.from('orders').delete().eq('id', viewOrder.id); setViewOrder(null); await loadData() }}}>🗑️ Delete</button>}
              </div>
            </div>
            {canEdit && (
              <div style={{ display:'flex', gap:6, marginBottom:16 }}>
                <button onClick={() => updateStatus(viewOrder.id, viewOrder.status === 'archived' ? 'order_sheet' : 'archived')} style={{ padding:'6px 14px', borderRadius:20, border:'1px solid var(--border)', cursor:'pointer', fontSize:11, fontFamily:'var(--display)', letterSpacing:1, textTransform:'uppercase', background: viewOrder.status === 'archived' ? '#7e57c2' : 'var(--surface)', color: viewOrder.status === 'archived' ? '#fff' : 'var(--ink3)' }}>{viewOrder.status === 'archived' ? '↩ Unarchive' : '🗄 Archive'}</button>
              </div>
            )}
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12, marginBottom:16, fontSize:12 }}>
              <div><span style={{ color:'var(--ink3)' }}>Packing Day:</span> <strong>{viewOrder.delivery_day || '—'}</strong></div>
              <div><span style={{ color:'var(--ink3)' }}>Dispatch Date:</span> <strong>{viewOrder.dispatch_date || '—'}</strong></div>
              {isAdmin && <div><span style={{ color:'var(--ink3)' }}>Total Value:</span> <strong style={{ color:'var(--kk-green)' }}>${(viewOrder.total_value||0).toFixed(2)}</strong></div>}
              <div><span style={{ color:'var(--ink3)' }}>Created by:</span> <strong>{viewOrder.created_by_name}</strong></div>
            </div>
            {viewOrder.order_attachment_url && <div style={{ marginBottom:16 }}><a href={viewOrder.order_attachment_url} target="_blank" rel="noopener noreferrer" className="btn btn-secondary btn-sm">📎 View Original Order</a></div>}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Code</th>
                    <th>Packs</th>
                    {isAdmin && <th>Pack $</th>}
                    {isAdmin && <th>Line Total</th>}
                    <th>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {(viewOrder.order_items || []).map(item => {
                    const isBulk = item.item_type === 'bulk' || (item.product_code && BULK_CODES.has(item.product_code))
                    const packs = isBulk ? null : getItemPacks(item)
                    const lineTotal = isBulk ? (item.quantity * (item.price_per_pack || 0)) : (packs * (item.price_per_pack || 0))
                    return (
                      <tr key={item.id}>
                        <td style={{ fontWeight:500, fontSize:12 }}>{item.product_name}</td>
                        <td>{item.product_code ? <span className="code-tag">{item.product_code}</span> : '—'}</td>
                        <td style={{ fontWeight:700, color: isBulk ? 'var(--blue)' : 'var(--kk-green)', fontSize:13 }}>
                          {isBulk ? (item.quantity + ' units') : (packs + ' packs')}
                        </td>
                        {isAdmin && <td style={{ fontSize:11, color:'var(--ink3)' }}>${(item.price_per_pack||0).toFixed(2)}</td>}
                        {isAdmin && <td style={{ fontSize:11, fontWeight:600, color:'var(--kk-green)' }}>${lineTotal.toFixed(2)}</td>}
                        <td style={{ fontSize:11, color:'var(--ink3)' }}>{item.notes || '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            {viewOrder.notes && <div style={{ marginTop:12, padding:'10px 14px', background:'var(--surface2)', borderRadius:6, fontSize:12, color:'var(--ink2)' }}>📝 {viewOrder.notes}</div>}
          </div>
        </div>
      )}

      {/* ── EDIT ORDER MODAL ── */}
      {editingOrder && (
        <div className="modal-bg" onClick={e => e.target===e.currentTarget && setEditingOrder(null)}>
          <div className="modal" style={{ maxWidth: 640 }}>
            <button className="modal-close" onClick={() => setEditingOrder(null)}>&times;</button>
            <div className="modal-title">EDIT ORDER — {editingOrder.order_number}</div>
            <div style={{ fontSize:13, color:'var(--ink3)', marginBottom:16 }}>{editingOrder.customer_name} · {editingOrder.slip_number}</div>
            <div className="field-row">
              <div className="field" style={{ margin:0 }}><label>Order Source</label><select style={sel} value={editingOrder.order_source} onChange={e => setEditingOrder(o=>({...o,order_source:e.target.value}))}><option>Email</option><option>PO</option><option>Direct</option><option>KK Website</option></select></div>
              <div className="field" style={{ margin:0 }}><label>PO Number</label><input style={sel} value={editingOrder.po_number || ''} onChange={e => setEditingOrder(o=>({...o,po_number:e.target.value}))} placeholder="e.g. PO-12345" /></div>
            </div>
            <div className="field-row">
              <div className="field" style={{ margin:0 }}><label>Packing Day</label><select style={sel} value={editingOrder.delivery_day || ''} onChange={e => setEditingOrder(o=>({...o,delivery_day:e.target.value}))}><option value="">Select day...</option>{DELIVERY_DAYS.map(d => <option key={d}>{d}</option>)}</select></div>
              <div className="field" style={{ margin:0 }}><label>Dispatch Date</label><input type="date" style={sel} value={editingOrder.dispatch_date || ''} onChange={e => setEditingOrder(o=>({...o,dispatch_date:e.target.value}))} /></div>
            </div>
            <div className="field"><label>Status</label><select style={sel} value={editingOrder.status} onChange={e => setEditingOrder(o=>({...o,status:e.target.value}))}><option value="order_sheet">Active</option><option value="archived">Archived</option></select></div>
            <div style={{ fontSize:11, letterSpacing:2, textTransform:'uppercase', color:'var(--ink3)', marginBottom:8, fontFamily:'var(--display)' }}>Order Items ({editItems.length})</div>
            {editItems.map((item, idx) => {
              const isBulk = item.item_type === 'bulk'
              const ppc = PACKS_PER_CASE_MAP[item.product_code] || item.packs_per_case || 6
              const upp = item.units_per_pack || UNITS_PER_PACK_MAP[item.product_code] || 1
              return (
                <div key={idx} style={{ display:'flex', gap:6, alignItems:'center', marginBottom:6, background:'var(--surface2)', padding:'8px 10px', borderRadius:6, flexWrap:'wrap' }}>
                  <div style={{ flex:3, minWidth:180 }}>
                    <select style={{ ...sel, padding:'6px 10px', fontSize:12 }} value={productSelectValue(item)} onChange={e => {
                      if (e.target.value.startsWith(CAKE_VALUE)) { pickCake(item, idx, e.target.value.slice(CAKE_VALUE.length), updateEditItem, products); return }
                      if (e.target.value === CUSTOM_CAKE_CODE) return
                      const p = products.find(p => p.code === e.target.value)
                      updateEditItem(idx, 'product_code', p?.code || '')
                      updateEditItem(idx, 'product_name', p?.name || '')
                      updateEditItem(idx, 'price_per_pack', priceFor(p, editPrices))
                      updateEditItem(idx, 'packs_per_case', PACKS_PER_CASE_MAP[p?.code] || parseInt(p?.packs_per_case) || 6)
                      updateEditItem(idx, 'units_per_pack', UNITS_PER_PACK_MAP[p?.code] || parseInt(p?.units_per_pack) || 1)
                    }}>
                      <option value="">{item.product_name || 'Select product...'}</option>
                      <ProductOptions products={products} item={item} />
                    </select>
                  </div>
                  {item.product_code === CUSTOM_CAKE_CODE && <CakeOptions item={item} idx={idx} updateFn={updateEditItem} sel={sel} />}
                  <div style={{ display:'flex', alignItems:'center', gap:6 }}>
                    {isBulk
                      ? <span style={{ fontSize:10, color:'#E79B81', fontFamily:'var(--display)', letterSpacing:1, padding:'4px 8px', background:'#fff3ee', borderRadius:4 }}>UNITS</span>
                      : <span style={{ fontSize:10, color:'var(--ink3)' }}>packs</span>
                    }
                    <input type="number"
                      value={isBulk ? (item.quantity || '') : (item.packs || Math.round((item.quantity || 0) / Math.max(1, upp)) || '')}
                      onChange={e => {
                        const val = parseFloat(e.target.value) || 0
                        if (isBulk) {
                          updateEditItem(idx, 'quantity', val)
                        } else {
                          updateEditItem(idx, 'packs', Math.round(val))
                          updateEditItem(idx, 'quantity', Math.round(val) * upp)
                          updateEditItem(idx, 'cases', null)
                        }
                      }}
                      style={{ ...sel, width:70, padding:'6px 8px', fontSize:14, fontWeight:700 }} />
                  </div>
                  <input type="text" value={item.notes || ''} placeholder="Notes" onChange={e => updateEditItem(idx,'notes',e.target.value)} style={{ ...sel, flex:1, minWidth:80, padding:'6px 8px', fontSize:11 }} />
                  <button onClick={() => removeEditItem(idx)} style={{ background:'none', border:'none', color:'var(--red)', cursor:'pointer', fontSize:18, lineHeight:1 }}>&times;</button>
                </div>
              )
            })}
            <button className="btn btn-secondary btn-sm" onClick={addEditItem} style={{ marginBottom:12 }}>+ Add Item</button>
            <div className="field"><label>Notes</label><textarea style={{ ...sel, minHeight:60 }} value={editingOrder.notes || ''} onChange={e => setEditingOrder(o=>({...o,notes:e.target.value}))} placeholder="Special instructions..." /></div>
            <div style={{ display:'flex', gap:10 }}>
              <button className="btn btn-green btn-full" onClick={saveEditOrder} disabled={editSaving}>{editSaving ? 'Saving...' : 'Save Changes'}</button>
              <button className="btn btn-secondary" onClick={() => setEditingOrder(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
