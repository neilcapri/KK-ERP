import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { STOCK_ALIAS } from '../lib/productConfig'
import { isWholeCake, upgradeOldCake } from '../lib/cakes'

// ── Fill Slip — the packing slip, filled in on screen ─────────────────────
// Same slip the Orders page prints: one per order, each product with its last 3
// production runs to put quantities against, plus an "other run". Dispatching it
// goes through Dispatch.jsx (onDispatch), exactly like a slip read from a photo.
//
// Half-filled slips are kept in this browser until they are dispatched, together
// with the request ID, so pressing Dispatch twice can't create two dispatches.

const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
const shortDate = iso => iso.slice(8) + ' ' + MONTHS[parseInt(iso.slice(5, 7), 10) - 1]
const todayISO = () => new Date().toLocaleDateString('en-CA')
const shiftDay = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA') }
const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')
const int = v => Math.max(0, parseInt(v, 10) || 0)

const draftKey = id => 'kk-slip-' + id
function readDraft(id) { try { return JSON.parse(window.localStorage.getItem(draftKey(id))) } catch { return null } }
function writeDraft(id, d) { try { window.localStorage.setItem(draftKey(id), JSON.stringify(d)) } catch { /* private window — the slip still works */ } }
function clearDraft(id) { try { window.localStorage.removeItem(draftKey(id)) } catch { /* ignore */ } }

// Order lines as slip lines: one per product, quantity in packs (or units for
// bulk and slices) — the same number the printed slip shows.
function slipLines(order, lineType) {
  const byCode = {}
  ;(order.order_items || []).map(upgradeOldCake).forEach(i => {
    if (!i.product_code) return
    const type = lineType(i.product_code)
    const packs = i.packs
      || (i.cases ? parseFloat(i.cases) * (i.packs_per_case || 6) : null)
      || (i.quantity || 0) / Math.max(1, i.units_per_pack || 1)
    const qty = Math.round(type === 'pack' ? packs : (i.quantity || 0))
    const l = byCode[i.product_code] = byCode[i.product_code] || { code: i.product_code, name: i.product_name, type, ordered: 0, notes: [] }
    l.ordered += qty
    if (i.notes) l.notes.push(i.notes)
  })
  return Object.values(byCode)
}

// Production dates in the last 180 days per product, newest first. Bulk codes,
// slices and 2-packs also show the runs of the product they are made from.
async function loadRuns(codes, upTo) {
  const base = c => STOCK_ALIAS[c]?.base
  const all = [...new Set(codes.flatMap(c => [c, base(c)]).filter(Boolean))]
  if (!all.length) return {}
  const { data } = await supabase.from('productions').select('product_code,date,output_units')
    .in('product_code', all).gte('date', shiftDay(upTo, -180)).lte('date', upTo)
    .order('date', { ascending: false }).limit(5000)
  const out = {}
  codes.forEach(c => {
    out[c] = [...new Set((data || []).filter(r => (r.product_code === c || r.product_code === base(c)) && parseFloat(r.output_units) > 0).map(r => r.date))].sort().reverse()
  })
  return out
}

const box = { padding: '8px 6px', border: '1.5px solid var(--border)', borderRadius: 6, background: 'var(--surface)', color: 'var(--ink)', fontSize: 16, textAlign: 'center' }

export default function FillSlip({ products, lineType, newRequestId, onDispatch, saving }) {
  const [date, setDate] = useState(todayISO())
  const [orders, setOrders] = useState(null) // null = loading
  const [sent, setSent] = useState([]) // dispatches already saved for that date
  const [open, setOpen] = useState(null) // the order being filled in
  const [done, setDone] = useState('')
  const wanted = useRef(date)

  const load = useCallback(async d => {
    wanted.current = d
    setOrders(null)
    const [o, s] = await Promise.all([
      supabase.from('orders').select('*, order_items(*)').eq('dispatch_date', d).eq('status', 'order_sheet').order('customer_name'),
      supabase.from('dispatches').select('id,customer_name,invoice_number').eq('date', d),
    ])
    if (wanted.current !== d) return // moved to another day while this was loading
    setOrders(o.data || []); setSent(s.data || [])
  }, [])
  useEffect(() => { load(date) }, [date, load])

  const sentFor = o => sent.filter(s => norm(s.customer_name) === norm(o.customer_name))

  if (open) return (
    <SlipForm key={open.id} order={open} already={sentFor(open)} products={products} lineType={lineType} newRequestId={newRequestId} saving={saving}
      onBack={() => { setOpen(null); load(date) }}
      onDispatch={async slip => {
        if (!(await onDispatch(slip))) return
        clearDraft(open.id)
        setDone(open.customer_name + (slip.invoice ? ' (Inv #' + slip.invoice + ')' : '') + ' dispatched. Stock updated.')
        setOpen(null); load(date)
      }} />
  )

  const toSend = (orders || []).filter(o => !sentFor(o).length).length
  return (
    <div className="card" style={{ maxWidth: 820 }}>
      <div className="card-title">Fill Packing Slips</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
        <button className="btn btn-secondary btn-sm" aria-label="Previous day" onClick={() => setDate(d => shiftDay(d, -1))}>◀</button>
        <input type="date" aria-label="Dispatch date" value={date} onChange={e => { if (e.target.value) setDate(e.target.value) }} style={{ ...box, fontSize: 14, padding: '8px 10px' }} />
        <button className="btn btn-secondary btn-sm" aria-label="Next day" onClick={() => setDate(d => shiftDay(d, 1))}>▶</button>
        {orders && <span style={{ fontSize: 12, color: 'var(--ink3)' }}>{orders.length} order{orders.length === 1 ? '' : 's'} · {toSend} to dispatch</span>}
      </div>
      {done && <div style={{ background: 'var(--green-l)', color: 'var(--green)', padding: '10px 14px', borderRadius: 6, fontSize: 13, marginBottom: 12 }}>✓ {done}</div>}
      {!orders ? <div style={{ fontSize: 13, color: 'var(--ink3)', padding: 20 }}>Loading orders…</div>
        : !orders.length ? <div style={{ fontSize: 13, color: 'var(--ink3)', padding: 20 }}>No active orders with this dispatch date. The date comes from the order, so set or change it in Orders.</div>
        : orders.map(o => {
          const s = sentFor(o)
          return (
            <button key={o.id} onClick={() => { setDone(''); setOpen(o) }}
              style={{ display: 'flex', width: '100%', gap: 10, alignItems: 'center', textAlign: 'left', padding: '12px 14px', marginBottom: 8, border: '1px solid var(--border)', borderRadius: 8, background: s.length ? 'var(--surface2)' : 'var(--surface)', color: 'var(--ink)', cursor: 'pointer' }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontWeight: 600, fontSize: 15 }}>{o.customer_name}</span>
                <span style={{ fontSize: 11, color: 'var(--ink3)' }}>{(o.order_items || []).length} lines{o.po_number ? ' · PO ' + o.po_number : ''}</span>
              </span>
              {s.length
                ? <span className="badge badge-green">✓ Dispatched{s[0].invoice_number ? ' · Inv #' + s[0].invoice_number : ''}</span>
                : readDraft(o.id) ? <span className="badge badge-amber">In progress</span> : <span className="badge badge-blue">To fill</span>}
            </button>
          )
        })}
    </div>
  )
}

function SlipForm({ order, already, products, lineType, newRequestId, saving, onBack, onDispatch }) {
  // draft = { rid, invoice, extra: [codes], fill: { [code]: { runs: { [iso]: qty }, otherQty, otherDate } } }
  const [draft, setDraft] = useState(() => readDraft(order.id) || { rid: newRequestId(), invoice: '', extra: [], fill: {} })
  const [runs, setRuns] = useState(null)
  const [addCode, setAddCode] = useState('')

  const ordered = slipLines(order, lineType)
  const lines = [...ordered, ...draft.extra.filter(c => !ordered.some(l => l.code === c))
    .map(c => ({ code: c, name: products.find(p => p.code === c)?.name || c, type: lineType(c), ordered: 0, notes: [], added: true }))]
  const codes = lines.map(l => l.code).join('|')
  useEffect(() => {
    let off = false
    loadRuns(codes.split('|').filter(Boolean), order.dispatch_date).then(r => { if (!off) setRuns(r) })
    return () => { off = true }
  }, [codes, order.dispatch_date])

  function change(next) { setDraft(next); writeDraft(order.id, next) }
  const fillOf = code => draft.fill[code] || { runs: {}, otherQty: '', otherDate: '' }
  const setFill = (code, f) => change({ ...draft, fill: { ...draft.fill, [code]: f } })
  const packed = code => { const f = fillOf(code); return Object.values(f.runs).reduce((s, v) => s + int(v), 0) + int(f.otherQty) }
  // Puts everything still missing on one run
  const fillRest = (l, iso, f = fillOf(l.code)) => ({ ...f, runs: { ...f.runs, [iso]: String(Math.max(0, l.ordered - packed(l.code)) + int(f.runs[iso])) } })
  function fillAllLatest() {
    const fill = { ...draft.fill }
    lines.forEach(l => { const iso = runs?.[l.code]?.[0]; if (iso && packed(l.code) < l.ordered) fill[l.code] = fillRest(l, iso) })
    change({ ...draft, fill })
  }

  function submit() {
    const items = [], empty = [], diff = [], undated = []
    lines.forEach(l => {
      const f = fillOf(l.code), n = packed(l.code)
      if (!n) { empty.push(l.code); return }
      if (l.ordered && n !== l.ordered) diff.push(l.code + ': ' + n + ' packed, ' + l.ordered + ' ordered')
      Object.entries(f.runs).filter(([, q]) => int(q)).sort().forEach(([iso, q]) => items.push({ code: l.code, name: l.name, type: l.type, qty: int(q), date: iso, verified: true }))
      if (int(f.otherQty)) {
        if (!f.otherDate) undated.push(l.code)
        items.push({ code: l.code, name: l.name, type: l.type, qty: int(f.otherQty), date: f.otherDate || null, verified: f.otherDate ? (runs?.[l.code] || []).includes(f.otherDate) : null })
      }
    })
    if (!items.length) { alert('Fill in at least one quantity first.'); return }
    const msg = ['Dispatch to ' + order.customer_name + ' on ' + order.dispatch_date + '? Stock will be deducted.']
    if (already.length) msg.push('⚠ This customer ALREADY has a dispatch on this date' + (already[0].invoice_number ? ' (Inv #' + already[0].invoice_number + ')' : '') + '. This will save another one.')
    if (!draft.invoice) msg.push('⚠ No invoice number.')
    if (empty.length) msg.push('Not filled in, so NOT dispatched:\n' + empty.join(', '))
    if (diff.length) msg.push('Different from the order:\n' + diff.join('\n'))
    if (undated.length) msg.push('Other run without a date:\n' + undated.join(', '))
    if (!window.confirm(msg.join('\n\n'))) return
    onDispatch({ rid: draft.rid, customer: order.customer_name, date: order.dispatch_date, invoice: draft.invoice.trim(), items })
  }

  return (
    <div className="card" style={{ maxWidth: 820 }}>
      <button className="btn btn-secondary btn-sm" onClick={onBack} disabled={saving}>← All slips</button>
      <div style={{ margin: '14px 0 4px', fontSize: 22, fontWeight: 700, color: 'var(--ink)' }}>{order.customer_name}</div>
      <div style={{ fontSize: 13, color: 'var(--ink3)', marginBottom: 12 }}>{order.dispatch_date}{order.po_number ? ' · PO ' + order.po_number : ''}</div>
      {already.length > 0 && <div style={{ background: 'var(--red-l)', color: 'var(--red)', padding: '10px 14px', borderRadius: 6, fontSize: 13, marginBottom: 12 }}>⚠ This customer already has a dispatch on this date{already[0].invoice_number ? ' (Inv #' + already[0].invoice_number + ')' : ''}. To change it, use History → Edit.</div>}
      {order.notes && <div style={{ background: 'var(--surface2)', padding: '10px 14px', borderRadius: 6, fontSize: 13, marginBottom: 12 }}>📝 {order.notes}</div>}
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 14 }}>
        <label style={{ fontSize: 12, color: 'var(--ink3)' }}>Invoice #<br />
          <input aria-label="Invoice number" inputMode="numeric" value={draft.invoice} onChange={e => change({ ...draft, invoice: e.target.value.replace(/\D/g, '') })} placeholder="e.g. 5507" style={{ ...box, width: 140, textAlign: 'left', padding: '8px 10px' }} />
        </label>
        <button className="btn btn-secondary btn-sm" onClick={fillAllLatest} disabled={!runs}>Fill all from latest run</button>
      </div>

      {lines.map(l => {
        const f = fillOf(l.code), n = packed(l.code), dates = (runs?.[l.code] || []).slice(0, 3)
        const ok = n > 0 && n === l.ordered
        return (
          <div key={l.code} data-line={l.code} style={{ border: '1px solid ' + (ok ? 'var(--green)' : 'var(--border)'), borderRadius: 8, padding: 12, marginBottom: 10 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', marginBottom: 8 }}>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{l.name} {!isWholeCake(l.code) && <span className="code-tag">{l.code}</span>}</span>
              <span style={{ fontSize: 14, fontWeight: 700, whiteSpace: 'nowrap', color: ok ? 'var(--green)' : n > l.ordered && !l.added ? 'var(--red)' : 'var(--ink2)' }}>
                {ok ? '✓ ' : ''}{n}{l.added ? '' : ' of ' + l.ordered} {l.type === 'pack' ? (isWholeCake(l.code) ? 'cakes' : 'packs') : l.type === 'slice' ? 'slices' : 'units'}
              </span>
              {l.added && <button aria-label={'Remove ' + l.code} onClick={() => { const { [l.code]: _gone, ...fill } = draft.fill; change({ ...draft, extra: draft.extra.filter(c => c !== l.code), fill }) }} style={{ background: 'none', border: 'none', color: 'var(--red)', cursor: 'pointer', fontSize: 18 }}>×</button>}
            </div>
            {l.notes.length > 0 && <div style={{ fontSize: 12, color: 'var(--ink3)', marginBottom: 8 }}>📝 {l.notes.join(' · ')}</div>}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              {!runs ? <span style={{ fontSize: 12, color: 'var(--ink3)' }}>Loading runs…</span>
                : !dates.length ? <span style={{ fontSize: 12, color: 'var(--ink3)', alignSelf: 'center' }}>No production logged</span>
                : dates.map(iso => (
                  <div key={iso} style={{ textAlign: 'center' }}>
                    <button title="Put the rest on this run" onClick={() => setFill(l.code, fillRest(l, iso))} style={{ display: 'block', width: 78, padding: '4px 0', marginBottom: 4, fontSize: 11, fontWeight: 700, border: '1px solid var(--border)', borderRadius: 4, background: 'var(--surface2)', color: 'var(--ink2)', cursor: 'pointer' }}>{shortDate(iso)}</button>
                    <input aria-label={l.code + ' ' + iso} type="number" min="0" inputMode="numeric" value={f.runs[iso] ?? ''} onChange={e => setFill(l.code, { ...f, runs: { ...f.runs, [iso]: e.target.value } })} style={{ ...box, width: 78 }} />
                  </div>
                ))}
              <div style={{ borderLeft: '1px solid var(--border)', paddingLeft: 10 }}>
                <div style={{ fontSize: 11, color: 'var(--ink3)', marginBottom: 6 }}>Other run</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input aria-label={l.code + ' other qty'} type="number" min="0" inputMode="numeric" placeholder="Qty" value={f.otherQty} onChange={e => setFill(l.code, { ...f, otherQty: e.target.value })} style={{ ...box, width: 64 }} />
                  <input aria-label={l.code + ' other date'} type="date" max={order.dispatch_date} value={f.otherDate} onChange={e => setFill(l.code, { ...f, otherDate: e.target.value })} style={{ ...box, width: 140, fontSize: 13 }} />
                </div>
              </div>
            </div>
          </div>
        )
      })}

      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <select aria-label="Add a product" value={addCode} onChange={e => setAddCode(e.target.value)} style={{ ...box, flex: 1, minWidth: 0, fontSize: 13, textAlign: 'left' }}>
          <option value="">Add a product that isn't on the order…</option>
          {products.filter(p => !p.code.startsWith('WIP') && !lines.some(l => l.code === p.code)).map(p => <option key={p.code} value={p.code}>{p.code} — {p.name}</option>)}
        </select>
        <button className="btn btn-secondary btn-sm" disabled={!addCode} onClick={() => { change({ ...draft, extra: [...draft.extra, addCode] }); setAddCode('') }}>+ Add</button>
      </div>
      <button className="btn btn-green btn-full" onClick={submit} disabled={saving || !runs}>{saving ? 'Dispatching…' : '✓ Dispatch & update stock'}</button>
    </div>
  )
}
