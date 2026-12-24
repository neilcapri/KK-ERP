// Traceability rules, with no database calls, so they can be tested on their own.
//
// A batch is one row in `productions`. What went into it is in `production_lots`:
// raw ingredients point at a receipt (sourcing_id), slabs / fillings / frostings
// point at the batch that made them (wip_production_id).
//
// Every answer is one of:
//   'confirmed' the recorded lots say this batch used the lot
//   'possible'  the recipe uses the ingredient, but the lot wasn't recorded
//   'unknown'   no recipe and no lots recorded, so it can't be ruled out
//   'no'        a different lot was recorded, or the recipe doesn't use it
// In a recall, anything that can't be ruled out has to be shown.
import { resolveRMName } from './rawMaterialAlias'
import { SLAB_WEIGHT_G } from './wipCosting'

export const norm = s => (s || '').trim().toLowerCase()
export const rmKey = name => norm(resolveRMName(name))
// "L 4471-B" and "l4471b" are the same lot
export const lotKey = s => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
export const lotOf = receipt => receipt.lot_number || receipt.batch_number || ''

// What a recipe needs lots for: one line per ingredient or WIP item.
// Same WIP matching as Production.jsx: exact code first, then ignoring case.
// `parts` holds the recipe amounts, for needText().
export function recipeLines(bomRows, wips) {
  const out = {}
  const add = (line, b) => {
    const l = out[line.key] = out[line.key] || { ...line, parts: [] }
    let qty = parseFloat(b.qty_per_unit) || 0, unit = (b.unit || '').trim().toLowerCase()
    // Slabs are counted in pieces, even if a recipe lists one in grams
    if (SLAB_WEIGHT_G[line.wip_code] && UNITS[unit]?.base === 'g') { qty = qty * UNITS[unit].x / SLAB_WEIGHT_G[line.wip_code]; unit = 'ea' }
    l.parts.push({ qty, unit })
  }
  for (const b of bomRows || []) {
    const name = b.rm_name || b.wip_code
    if (!name) continue
    const wip = wips.find(w => w.code === b.wip_code) || wips.find(w => w.code === b.rm_name) || wips.find(w => norm(w.code) === norm(name))
    if (wip || b.component_type === 'wip') {
      const code = wip ? wip.code : b.wip_code || name
      add({ key: 'wip:' + code, kind: 'wip', wip_code: code, label: wip?.name || code }, b)
    } else {
      const real = resolveRMName(name).trim()
      add({ key: 'rm:' + norm(real), kind: 'rm', rm_name: real, label: norm(real) === norm(name) ? real : real + ' (' + name.trim() + ')' }, b)
    }
  }
  return Object.values(out)
}

const UNITS = {}
;['g', 'gm', 'gms', 'gram', 'grams'].forEach(u => { UNITS[u] = { base: 'g', x: 1 } })
;['kg', 'kgs', 'kilogram', 'kilograms'].forEach(u => { UNITS[u] = { base: 'g', x: 1000 } })
;['ml', 'mls', 'millilitre', 'millilitres', 'milliliter', 'milliliters'].forEach(u => { UNITS[u] = { base: 'ml', x: 1 } })
;['l', 'lt', 'litre', 'litres', 'liter', 'liters'].forEach(u => { UNITS[u] = { base: 'ml', x: 1000 } })

// How much of a recipe line `output` units of `code` need: [{ qty, unit }], almost
// always just one. Same amounts saveProduction deducts: slab recipes are stored
// per gram of slab, so their output is counted in grams.
export function needAmounts(line, code, output) {
  const n = (parseFloat(output) || 0) * (SLAB_WEIGHT_G[code] || 1)
  const sums = {}
  for (const p of line.parts || []) {
    const u = UNITS[p.unit] || { base: p.unit, x: 1 }
    sums[u.base] = (sums[u.base] || 0) + p.qty * u.x * n
  }
  return Object.entries(sums).filter(([, q]) => q > 0).map(([base, q]) => {
    const big = { g: 'kg', ml: 'L' }[base]
    if (big && q >= 1000) return { qty: +(q / 1000).toFixed(2), unit: big }
    return { qty: +q.toFixed(big && q >= 10 ? 0 : 1), unit: base }
  })
}
export const amountText = a => a.qty + (a.unit ? ' ' + a.unit : '')
export const needText = (line, code, output) => needAmounts(line, code, output).map(amountText).join(' + ')

const round = q => +q.toFixed(3)
// An amount in another unit; null if they can't be compared (kg and L)
export function convert(qty, from, to) {
  const a = UNITS[norm(from)] || { base: norm(from), x: 1 }, b = UNITS[norm(to)] || { base: norm(to), x: 1 }
  return a.base === b.base ? round((parseFloat(qty) || 0) * a.x / b.x) : null
}

// Splitting an ingredient across lots. At most one lot is `auto`: it takes
// whatever the others don't. So one lot gets the full amount, and typing 10 on
// it leaves the rest for the next lot tapped.
const amount = r => r.qty === '' || r.qty == null ? null : parseFloat(r.qty)
export function splitRows(rows, need) {
  if (!need) return rows.map(r => r.auto ? { ...r, qty: '' } : r)
  const others = rows.filter(r => !r.auto).reduce((t, r) => t + (convert(amount(r) || 0, r.unit, need.unit) || 0), 0)
  return rows.map(r => r.auto ? { ...r, unit: need.unit, qty: String(Math.max(0, round(need.qty - others))) } : r)
}
export function addRow(rows, row, need) {
  return splitRows([...rows, { ...row, qty: '', unit: need?.unit || row.unit || '', auto: !rows.some(r => r.auto) }], need)
}
export function setRowQty(rows, i, qty, need) {
  const next = rows.map((r, k) => k === i ? { ...r, qty, auto: false } : r)
  if (qty !== '' && !next.some(r => r.auto)) {
    const blank = next.findIndex(r => amount(r) == null)
    if (blank >= 0) next[blank] = { ...next[blank], auto: true }
  }
  return splitRows(next, need)
}
// Positive = still to assign, negative = more than the recipe needs
export function leftOver(rows, need) {
  if (!need) return 0
  return round(need.qty - rows.reduce((t, r) => t + (convert(amount(r) || 0, r.unit, need.unit) || 0), 0))
}

export const keyOfLot = l => l.wip_code ? 'wip:' + l.wip_code : 'rm:' + rmKey(l.rm_name)

// receipts:    the deliveries being traced (same ingredient, same lot)
// productions: every batch since the first of them arrived, with production_lots
// linesOf:     product code -> recipeLines()
export function traceLot({ receipts, productions, linesOf }) {
  const ids = new Set(receipts.map(r => r.id))
  const ingredient = rmKey(receipts[0].rm_name)
  const lots = new Set(receipts.map(r => lotKey(lotOf(r))).filter(Boolean))
  const from = receipts.map(r => r.date).sort()[0]
  const byId = new Map(productions.map(p => [p.id, p]))
  const byCode = {}
  productions.forEach(p => { (byCode[p.product_code] = byCode[p.product_code] || []).push(p) })
  const memo = new Map()
  const worst = list => ['confirmed', 'possible', 'unknown'].find(s => list.includes(s)) || 'no'

  function status(p) {
    if (memo.has(p.id)) return memo.get(p.id)
    memo.set(p.id, 'no') // stops a recipe that loops back on itself
    const recorded = p.production_lots || []
    const lines = linesOf(p.product_code)
    const found = []

    const own = recorded.filter(l => !l.wip_code && rmKey(l.rm_name) === ingredient)
    if (own.length) {
      if (own.some(l => ids.has(l.sourcing_id) || (lotKey(l.lot_number) && lots.has(lotKey(l.lot_number))))) found.push('confirmed')
    } else if (lines.some(l => l.kind === 'rm' && norm(l.rm_name) === ingredient) && p.date >= from) found.push('possible')

    const wipCodes = new Set([...lines.filter(l => l.kind === 'wip').map(l => l.wip_code), ...recorded.filter(l => l.wip_code).map(l => l.wip_code)])
    for (const code of wipCodes) {
      const links = recorded.filter(l => l.wip_code === code)
      if (links.length) {
        for (const l of links) {
          if (l.wip_production_id) {
            // Not in the list means it was made before the lot arrived
            const made = byId.get(l.wip_production_id)
            if (made) found.push(status(made))
          } else if (!l.source_date || l.source_date >= from) found.push('unknown') // that batch was deleted
        }
      } else {
        const s = worst((byCode[code] || []).filter(w => w.date <= p.date && w.id !== p.id).map(status))
        if (s !== 'no') found.push(s === 'confirmed' ? 'possible' : s)
      }
    }
    if (!lines.length && !recorded.length && p.date >= from) found.push('unknown')
    const s = worst(found)
    memo.set(p.id, s)
    return s
  }

  return productions.map(p => ({ batch: p, status: status(p) })).filter(x => x.status !== 'no')
}

// Which dispatch lines carried these batches. Bulk, slices and 2-packs are sold
// under their own code but baked under another, so both codes count.
// Lines sent after a batch was made with no production date written on them
// can't be ruled out either; they come back as 'undated'.
export function findShipments({ batches, dispatches, alias }) {
  const rank = { confirmed: 0, possible: 1, unknown: 2 }
  const dated = {}, first = {}
  for (const { batch, status } of batches) {
    const k = batch.product_code + '|' + batch.date
    if (!(k in dated) || rank[status] < rank[dated[k]]) dated[k] = status
    if (!first[batch.product_code] || batch.date < first[batch.product_code]) first[batch.product_code] = batch.date
  }
  const out = []
  for (const d of dispatches) {
    for (const i of d.dispatch_items || []) {
      const codes = [i.product_code, alias[i.product_code]?.base].filter(Boolean)
      const row = { dispatch: d, item: i }
      if (i.production_date) {
        const day = String(i.production_date).slice(0, 10)
        const hits = codes.map(c => dated[c + '|' + day]).filter(Boolean)
        if (hits.length) out.push({ ...row, status: hits.sort((a, b) => rank[a] - rank[b])[0] })
      } else if (codes.some(c => first[c] && d.date >= first[c])) out.push({ ...row, status: 'undated' })
    }
  }
  return out
}
