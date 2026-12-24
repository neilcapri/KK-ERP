import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { cakeRecipe } from '../lib/cakes'
import { recipeLines, needAmounts, amountText, addRow, setRowQty, splitRows, leftOver, keyOfLot, lotKey, lotOf, rmKey } from '../lib/trace'

// Picks the ingredient lots that went into a batch, for traceability.
// `value` is { [line key]: [production_lots rows] }. Nothing is ever ticked by
// itself: a guessed lot is worse in a recall than a blank one.

const SHOWN = 3 // same three lots, in the same order, as the printed production slip
export const LOTS_SQL_MSG = 'Lot tracking isn’t set up yet. Run production_lots.sql in Supabase.'
export const isMissingTable = e => !!e && (e.code === '42P01' || e.code === 'PGRST205' || e.code === 'PGRST200' || /production_lots/.test(e.message || ''))

const day = iso => iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }) : 'no date'
const optionId = l => l.sourcing_id || l.wip_production_id || 'gone:' + l.lot_number + l.source_date

// Rows ready to save. Everything picked, one row per lot.
export function lotRows(value, productionId, by) {
  return Object.values(value).flat().map(({ rm_name, wip_code, sourcing_id, wip_production_id, lot_number, source_date, qty, unit }) => ({
    production_id: productionId, rm_name: rm_name || null, wip_code: wip_code || null, sourcing_id: sourcing_id || null,
    wip_production_id: wip_production_id || null, lot_number: lot_number || null, source_date: source_date || null,
    qty: qty === '' || qty == null || isNaN(parseFloat(qty)) ? null : parseFloat(qty), unit: unit || null, created_by_name: by || null,
  }))
}

export function groupLots(rows) {
  const out = {}
  ;(rows || []).forEach(r => { const k = keyOfLot(r); (out[k] = out[k] || []).push(r) })
  return out
}

// Every ingredient of a product with its amounts and the lots on hand to pick from,
// newest first. The production slip uses this too, without the last-used lots.
export async function loadLines(code, date, { skipId, withLast = true } = {}) {
  const [bom, wips] = await Promise.all([
    supabase.from('bom').select('rm_name,wip_code,component_type,qty_per_unit,unit').eq('product_code', code),
    supabase.from('products').select('code,name').eq('category', 'WIP'),
  ])
  if (bom.error || wips.error) throw bom.error || wips.error
  const lines = recipeLines(bom.data?.length ? bom.data : cakeRecipe(code), wips.data || [])
  const names = lines.filter(l => l.kind === 'rm').map(l => l.rm_name)
  const codes = lines.filter(l => l.kind === 'wip').map(l => l.wip_code)
  // Receipts are stored under the raw material's own spelling
  const all = names.length ? await supabase.from('raw_materials').select('name') : { data: [] }
  if (all.error) throw all.error
  const stocked = (all.data || []).map(r => r.name).filter(n => names.some(x => rmKey(x) === rmKey(n)))
  const none = { data: [] }
  const [rec, made, lastRm, lastWip] = await Promise.all([
    stocked.length ? supabase.from('sourcing').select('*').in('rm_name', stocked).lte('date', date).order('date', { ascending: false }).order('created_at', { ascending: false }).limit(1000) : none,
    codes.length ? supabase.from('productions').select('id,product_code,date,output_units').in('product_code', codes).lte('date', date).order('date', { ascending: false }).order('created_at', { ascending: false }).limit(1000) : none,
    withLast && stocked.length ? supabase.from('production_lots').select('*').in('rm_name', stocked).order('created_at', { ascending: false }).limit(1000) : none,
    withLast && codes.length ? supabase.from('production_lots').select('*').in('wip_code', codes).order('created_at', { ascending: false }).limit(1000) : none,
  ])
  const err = [rec, made, lastRm, lastWip].find(r => r.error)
  if (err) throw err.error
  const last = [...(lastRm.data || []), ...(lastWip.data || [])].filter(l => l.production_id !== skipId)

  return lines.map(line => {
    let options
    if (line.kind === 'rm') {
      const seen = new Set()
      options = (rec.data || []).filter(r => rmKey(r.rm_name) === rmKey(line.rm_name)).filter(r => {
        const k = lotKey(lotOf(r))
        if (!k) return true
        if (seen.has(k)) return false // same lot delivered twice: one button
        seen.add(k); return true
      }).map(r => ({ rm_name: r.rm_name, sourcing_id: r.id, lot_number: lotOf(r), source_date: r.date }))
    } else {
      options = (made.data || []).filter(p => p.product_code === line.wip_code && p.id !== skipId)
        .map(p => ({ wip_code: line.wip_code, wip_production_id: p.id, lot_number: '', source_date: p.date }))
    }
    const mine = last.filter(l => keyOfLot(l) === line.key)
    const lastUsed = mine.length ? options.filter(o => mine.some(l => l.production_id === mine[0].production_id &&
      (optionId(l) === optionId(o) || (lotKey(l.lot_number) && lotKey(l.lot_number) === lotKey(o.lot_number))))) : []
    return { ...line, options, lastUsed }
  })
}

export default function LotPicker({ code, date, output, value, onChange, skipId }) {
  const [lines, setLines] = useState(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState({})

  useEffect(() => {
    let live = true
    setLines(null); setError(''); setOpen({})
    if (!code || !date) return
    loadLines(code, date, { skipId })
      .then(l => { if (live) setLines(l) })
      .catch(e => { if (live) setError(isMissingTable(e) ? LOTS_SQL_MSG : 'Could not load lots: ' + e.message) })
    return () => { live = false }
  }, [code, date, skipId])

  // One amount to split between lots; null if there's no output yet
  const needOf = line => { const n = output > 0 ? needAmounts(line, code, output) : []; return n.length === 1 ? n[0] : null }

  // The batch size changed: the lot taking "the rest" has to follow it
  useEffect(() => {
    if (!lines) return
    const next = { ...value }
    let changed = false
    lines.forEach(l => {
      const rows = value[l.key]
      if (!rows?.some(r => r.auto)) return
      const fixed = splitRows(rows, needOf(l))
      if (fixed.some((r, i) => r.qty !== rows[i].qty || r.unit !== rows[i].unit)) { next[l.key] = fixed; changed = true }
    })
    if (changed) onChange(next)
  }, [output, lines]) // eslint-disable-line

  if (error) return <div className="alert alert-amber">{error}</div>
  if (!lines) return code ? <div style={{ fontSize: 12, color: 'var(--ink3)', marginBottom: 14 }}>Loading lots…</div> : null
  if (!lines.length) return <div style={{ fontSize: 12, color: 'var(--ink3)', marginBottom: 14 }}>No recipe for this product, so there are no lots to pick.</div>

  const done = lines.filter(l => value[l.key]?.length).length
  const canFill = lines.some(l => !value[l.key]?.length && l.lastUsed.length)

  function toggle(line, opt) {
    const cur = value[line.key] || []
    const need = needOf(line)
    let next
    if (cur.some(l => optionId(l) === optionId(opt))) {
      next = cur.filter(l => optionId(l) !== optionId(opt))
      if (next.length === 1) next = [{ ...next[0], auto: true }] // back to one lot: it's the full amount again
      next = splitRows(next, need)
    } else next = addRow(cur, opt, need)
    onChange({ ...value, [line.key]: next })
  }
  function fillLast() {
    const next = { ...value }
    lines.forEach(l => { if (!next[l.key]?.length && l.lastUsed.length) next[l.key] = l.lastUsed.reduce((rows, o) => addRow(rows, o, needOf(l)), []) })
    onChange(next)
  }

  return (
    <div style={{ background: 'var(--surface2)', padding: 12, borderRadius: 6, marginBottom: 14, border: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <strong style={{ fontSize: 13 }}>Lots used <span className={'badge ' + (done === lines.length ? 'badge-green' : 'badge-amber')}>{done} of {lines.length}</span></strong>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!canFill} style={{ opacity: canFill ? 1 : 0.45 }} onClick={fillLast}>Same lots as last time</button>
      </div>
      {lines.map(line => {
        const picked = value[line.key] || []
        const need = needOf(line)
        const left = leftOver(picked, need)
        const off = need && picked.length > 0 && Math.abs(left) > Math.max(0.01, need.qty * 0.005)
        // Keep a picked lot visible even if it's an old one, or its receipt was deleted
        const base = open[line.key] ? line.options : line.options.slice(0, SHOWN)
        const shown = [...base, ...picked.filter(p => !base.some(o => optionId(o) === optionId(p)))]
        const newest = line.options[0]
        const older = picked.length > 0 && newest && picked.every(p => (p.source_date || '') < newest.source_date)
        return (
          <div key={line.key} style={{ borderTop: '1px solid var(--border)', padding: '10px 0' }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>{line.label}{output > 0 && <span style={{ color: 'var(--kk-green)', fontWeight: 700 }}> · {needAmounts(line, code, output).map(amountText).join(' + ')}</span>}{line.kind === 'wip' && <span style={{ fontWeight: 400, color: 'var(--ink3)' }}> (made in-house, pick the batch)</span>}</div>
            {!shown.length && <div style={{ fontSize: 12, color: 'var(--ink3)' }}>{line.kind === 'wip' ? 'No batch logged on or before this date.' : 'Nothing received on or before this date. Add it in Sourcing.'}</div>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {shown.map(o => {
                const on = picked.some(p => optionId(p) === optionId(o))
                return (
                  <button type="button" key={optionId(o)} aria-pressed={on} onClick={() => toggle(line, o)}
                    style={{ padding: '8px 12px', minHeight: 38, borderRadius: 6, cursor: 'pointer', fontSize: 12, fontFamily: 'var(--body)', border: '1px solid ' + (on ? 'var(--kk-green)' : 'var(--border2)'), background: on ? 'var(--kk-green)' : 'var(--surface)', color: on ? 'var(--kk-cream)' : 'var(--ink)' }}>
                    {on ? '✓ ' : ''}{line.kind === 'wip' ? 'Made ' + day(o.source_date) : (o.lot_number || 'No lot #') + ' · ' + day(o.source_date)}
                  </button>
                )
              })}
              {!open[line.key] && line.options.length > SHOWN && (
                <button type="button" onClick={() => setOpen(s => ({ ...s, [line.key]: true }))} style={{ background: 'none', border: 'none', color: 'var(--blue)', cursor: 'pointer', fontSize: 12, textDecoration: 'underline' }}>{line.options.length - SHOWN} older</button>
              )}
            </div>
            {picked.map((p, i) => (
              <label key={optionId(p)} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 13 }}>
                <span style={{ flex: '1 1 0', minWidth: 0, overflowWrap: 'anywhere' }}>Used from {line.kind === 'wip' ? day(p.source_date) : p.lot_number || 'delivery of ' + day(p.source_date)}</span>
                <input type="number" min="0" step="any" inputMode="decimal" value={p.qty ?? ''} placeholder="qty"
                  onChange={e => onChange({ ...value, [line.key]: setRowQty(picked, i, e.target.value, need) })}
                  style={{ width: 100, padding: '8px 10px', fontSize: 15, textAlign: 'right', border: '1.5px solid var(--border2)', borderRadius: 6, background: 'var(--surface)', color: 'var(--ink)' }} />
                <span style={{ width: 24 }}>{p.unit}</span>
              </label>
            ))}
            {off && <div style={{ fontSize: 12, color: '#9E5A3E', marginTop: 6 }}>{left > 0 ? amountText({ qty: left, unit: need.unit }) + ' still to assign.' : amountText({ qty: -left, unit: need.unit }) + ' more than the recipe needs.'}</div>}
            {older && <div style={{ fontSize: 12, color: '#9E5A3E', marginTop: 6 }}>There’s a newer {line.kind === 'wip' ? 'batch' : 'lot'} from {day(newest.source_date)}. Tap it too if this batch used it.</div>}
          </div>
        )
      })}
      <div style={{ fontSize: 12, color: 'var(--ink3)', borderTop: '1px solid var(--border)', paddingTop: 8 }}>Tap each lot that went in and enter how much came from it. You can save with some missing and add them later in History.</div>
    </div>
  )
}

// Add or fix the lots on a batch that's already saved (Production > History).
export function LotsModal({ batch, by, onClose, onSaved }) {
  const [value, setValue] = useState(null)
  const [oldIds, setOldIds] = useState([])
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let live = true
    supabase.from('production_lots').select('*').eq('production_id', batch.id).then(({ data, error: e }) => {
      if (!live) return
      if (e) { setError(isMissingTable(e) ? LOTS_SQL_MSG : e.message); return }
      setOldIds((data || []).map(r => r.id))
      setValue(groupLots(data))
    })
    return () => { live = false }
  }, [batch.id])

  async function save() {
    setSaving(true); setError('')
    // New rows first, then remove the old ones, so a failure never leaves the batch with none
    const rows = lotRows(value, batch.id, by)
    if (rows.length) {
      const { error: e } = await supabase.from('production_lots').insert(rows)
      if (e) { setError('Not saved: ' + e.message); setSaving(false); return }
    }
    if (oldIds.length) {
      const { error: e } = await supabase.from('production_lots').delete().in('id', oldIds)
      if (e) { setError('The new lots were saved but the old ones could not be removed: ' + e.message + '. Close this and check the batch.'); return }
    }
    onSaved()
  }

  return (
    <div className="modal-bg" onClick={e => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal">
        <button className="modal-close" onClick={onClose} aria-label="Close">×</button>
        <div className="modal-title">LOTS USED</div>
        <p style={{ fontSize: 14, marginBottom: 14 }}><span className="code-tag">{batch.product_code}</span> {batch.product_name} · {batch.date}</p>
        {error && <div className="alert alert-red">{error}</div>}
        {value && <LotPicker code={batch.product_code} date={batch.date} output={(batch.output_units || 0) + (batch.rejected_units || 0)} value={value} onChange={setValue} skipId={batch.id} />}
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="btn btn-green btn-full" disabled={!value || saving} onClick={save}>{saving ? 'Saving…' : 'Save Lots'}</button>
          <button className="btn btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}
