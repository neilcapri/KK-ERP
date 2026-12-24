import { useEffect, useMemo, useState } from 'react'
import * as XLSX from 'xlsx-js-style'
import { supabase } from '../lib/supabase'
import { STOCK_ALIAS, loadProductConfig } from '../lib/productConfig'
import { cakeRecipe } from '../lib/cakes'
import { recipeLines, traceLot, findShipments, keyOfLot, lotKey, lotOf, rmKey, norm } from '../lib/trace'
import { LOTS_SQL_MSG, isMissingTable } from '../components/LotPicker'

// Trace an ingredient lot forward to stores, or a batch / invoice back to its
// ingredients. The rules live in lib/trace.js. No dollar values on this page.

const STATUS = {
  confirmed: { label: 'Confirmed', cls: 'badge-red' },
  possible: { label: 'Lot not recorded', cls: 'badge-amber' },
  unknown: { label: 'Can’t tell', cls: 'badge-amber' },
  undated: { label: 'No production date', cls: 'badge-amber' },
}
const BATCH_COLS = 'id,product_code,product_name,date,output_units,created_by_name,production_lots!production_id(*)'
const day = iso => iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' }) : '—'
const minusDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10) }
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's')

const usedText = l => l.qty != null ? +l.qty + ' ' + (l.unit || '') : ''
// How much of the traced lot a batch used directly (not through a frosting or slab)
function usedFrom(batch, receipts) {
  const key = lotKey(lotOf(receipts[0]))
  return (batch.production_lots || []).filter(l => !l.wip_code && rmKey(l.rm_name) === rmKey(receipts[0].rm_name) &&
    (receipts.some(r => r.id === l.sourcing_id) || (key && lotKey(l.lot_number) === key))).map(usedText).filter(Boolean).join(' + ')
}

// Supabase returns 1,000 rows at most, so read every page. Throws on any error:
// half a list must never look like the whole answer in a recall.
async function readAll(build) {
  const out = []
  for (;;) {
    const { data, error } = await build().range(out.length, out.length + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

async function loadContext() {
  await loadProductConfig()
  const [bom, products, receipts, raws] = await Promise.all([
    readAll(() => supabase.from('bom').select('id,product_code,rm_name,wip_code,component_type').order('id')),
    readAll(() => supabase.from('products').select('code,name,category').order('code')),
    readAll(() => supabase.from('sourcing').select('*').order('date', { ascending: false }).order('id')),
    readAll(() => supabase.from('raw_materials').select('name,category').order('name')),
  ])
  const wips = products.filter(p => p.category === 'WIP')
  const byCode = {}
  bom.forEach(b => { (byCode[b.product_code] = byCode[b.product_code] || []).push(b) })
  const cache = {}
  const linesOf = code => cache[code] = cache[code] || recipeLines(byCode[code] || cakeRecipe(code), wips)
  return { products, receipts, raws, linesOf, nameOf: c => products.find(p => p.code === c)?.name || c }
}

const loadDispatches = from => readAll(() => supabase.from('dispatches').select('id,date,customer_name,invoice_number,dispatch_items(*)').gte('date', from).order('date', { ascending: false }).order('id'))

// Everything that went into a batch, following slabs / fillings / frostings down.
async function whatWentIn(batches, ctx) {
  const rows = []
  async function walk(batch, depth, seen) {
    const recorded = batch.production_lots || []
    const lines = [...ctx.linesOf(batch.product_code)]
    recorded.forEach(l => { // recorded, but since taken out of the recipe
      const key = keyOfLot(l)
      if (!lines.some(x => x.key === key)) lines.push({ key, kind: l.wip_code ? 'wip' : 'rm', wip_code: l.wip_code, rm_name: l.rm_name, label: l.wip_code ? ctx.nameOf(l.wip_code) : l.rm_name })
    })
    if (!lines.length) rows.push({ depth, label: 'No recipe or lots on file for ' + batch.product_code, note: true })
    for (const line of lines) {
      const mine = recorded.filter(l => keyOfLot(l) === line.key)
      if (line.kind === 'rm') {
        if (mine.length) mine.forEach(l => {
          const receipt = ctx.receipts.find(r => r.id === l.sourcing_id)
          rows.push({ depth, label: line.label, lot: l.lot_number || 'No lot #', date: receipt?.date || l.source_date, supplier: receipt?.supplier || '', receipt, used: usedText(l), recorded: true })
        })
        else rows.push({ depth, label: line.label, recorded: false, guesses: ctx.receipts.filter(r => rmKey(r.rm_name) === norm(line.rm_name) && r.date <= batch.date).slice(0, 3) })
        continue
      }
      if (!mine.length) {
        const { data, error } = await supabase.from('productions').select('id,date').eq('product_code', line.wip_code).lte('date', batch.date).order('date', { ascending: false }).limit(3)
        if (error) throw error
        rows.push({ depth, label: line.label, recorded: false, made: data || [] })
        continue
      }
      for (const l of mine) {
        rows.push({ depth, label: line.label, lot: 'Made in-house', date: l.source_date, used: usedText(l), recorded: true })
        if (!l.wip_production_id || seen.has(l.wip_production_id)) continue
        const { data, error } = await supabase.from('productions').select(BATCH_COLS).eq('id', l.wip_production_id).maybeSingle()
        if (error) throw error
        if (data) await walk(data, depth + 1, new Set([...seen, data.id]))
      }
    }
  }
  for (const b of batches) {
    if (batches.length > 1) rows.push({ depth: 0, label: 'Batch of ' + b.output_units + ' logged by ' + (b.created_by_name || 'unknown'), note: true })
    await walk(b, 0, new Set([b.id]))
  }
  return rows
}

export default function Trace() {
  const [mode, setMode] = useState('lot')
  const [ctx, setCtx] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [query, setQuery] = useState('')
  const [code, setCode] = useState('')
  const [dates, setDates] = useState([])
  const [invoice, setInvoice] = useState('')
  const [found, setFound] = useState(null)

  const fail = e => setError(isMissingTable(e) ? LOTS_SQL_MSG : 'Could not finish the trace, so no result is shown: ' + e.message)
  useEffect(() => { loadContext().then(setCtx).catch(fail) }, []) // eslint-disable-line

  // One entry per ingredient + lot, even if it came in two deliveries
  const lots = useMemo(() => {
    const groups = {}
    ;(ctx?.receipts || []).forEach(r => {
      const k = rmKey(r.rm_name) + '|' + (lotKey(lotOf(r)) || r.id)
      ;(groups[k] = groups[k] || []).push(r)
    })
    return Object.values(groups)
  }, [ctx])
  const hits = useMemo(() => {
    const q = query.trim()
    if (!q) return []
    return lots.filter(g => norm(g[0].rm_name).includes(norm(q)) || (lotKey(q) && g.some(r => lotKey(lotOf(r)).includes(lotKey(q)))))
  }, [lots, query])

  function switchMode(m) { setMode(m); setResult(null); setError(''); setFound(null) }

  async function run(work) {
    setBusy(true); setError(''); setResult(null)
    try { setResult(await work()) } catch (e) { fail(e) }
    setBusy(false)
  }

  const traceForward = picked => run(async () => {
    // Read everything again: someone may have logged a batch since the page opened
    const c = await loadContext(); setCtx(c)
    const first = picked[0]
    const key = lotKey(lotOf(first))
    const group = c.receipts.filter(r => rmKey(r.rm_name) === rmKey(first.rm_name) && (key ? lotKey(lotOf(r)) === key : r.id === first.id))
    if (!group.length) throw new Error('that delivery has been deleted from Sourcing.')
    // Start a little early in case the delivery was entered late
    const from = minusDays(group.map(r => r.date).sort()[0], 60)
    const productions = await readAll(() => supabase.from('productions').select(BATCH_COLS).gte('date', from).order('date', { ascending: false }).order('id'))
    const batches = traceLot({ receipts: group, productions, linesOf: c.linesOf })
    const shipments = batches.length ? findShipments({ batches, dispatches: await loadDispatches(from), alias: STOCK_ALIAS }) : []
    const packaging = c.raws.find(r => r.name === first.rm_name)?.category === 'Packaging'
    return { kind: 'lot', title: first.rm_name + ', ' + (lotOf(first) ? 'lot ' + lotOf(first) : 'no lot number'), receipts: group, batches, shipments, packaging }
  })

  const traceBatch = (productCode, date) => run(async () => {
    const c = await loadContext(); setCtx(c)
    const codes = [...new Set([productCode, STOCK_ALIAS[productCode]?.base].filter(Boolean))]
    const made = await readAll(() => supabase.from('productions').select(BATCH_COLS).in('product_code', codes).eq('date', date).order('id'))
    const title = c.nameOf(productCode) + ', made ' + day(date)
    if (!made.length) return { kind: 'batch', title, batches: [], shipments: [], inputs: [], missing: true }
    const batches = made.map(batch => ({ batch, status: 'confirmed' }))
    const [inputs, dispatches] = await Promise.all([whatWentIn(made, c), loadDispatches(date)])
    return { kind: 'batch', title, batches, inputs, shipments: findShipments({ batches, dispatches, alias: STOCK_ALIAS }) }
  })

  async function pickProduct(c) {
    setCode(c); setDates([]); setResult(null); setError('')
    if (!c) return
    try {
      const rows = await readAll(() => supabase.from('productions').select('id,date').eq('product_code', c).order('date', { ascending: false }).order('id'))
      setDates([...new Set(rows.map(r => r.date))])
    } catch (e) { fail(e) }
  }

  async function findInvoice() {
    const q = invoice.trim()
    if (!q) return
    setResult(null); setError(''); setFound(null)
    const { data, error: e } = await supabase.from('dispatches').select('id,date,customer_name,invoice_number,dispatch_items(*)').eq('invoice_number', q).order('date', { ascending: false })
    if (e) fail(e); else setFound(data || [])
  }

  const input = { width: '100%', maxWidth: 420, padding: '12px 14px', fontSize: 15, borderRadius: 6, border: '1.5px solid var(--border)', background: 'var(--surface)', color: 'var(--ink)', fontFamily: 'var(--body)' }

  return (
    <>
      <div className="page-header"><div><h2>TRACE</h2><p>Follow a lot to the stores it reached, or a product back to its ingredients</p></div></div>
      <div className="page-body">
        <div className="filter-bar" style={{ marginBottom: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {[['lot', 'Ingredient lot'], ['batch', 'Product batch'], ['invoice', 'Invoice']].map(([k, l]) => (
            <button key={k} className={'filter-btn ' + (mode === k ? 'active' : '')} onClick={() => switchMode(k)}>{l}</button>
          ))}
        </div>

        <div className="card">
          {!ctx && !error && <p>Loading…</p>}
          {ctx && mode === 'lot' && <>
            <label htmlFor="trace-lot" style={{ display: 'block', fontSize: 14, marginBottom: 6 }}>Lot number or ingredient</label>
            <input id="trace-lot" style={input} value={query} onChange={e => setQuery(e.target.value)} placeholder="e.g. A1234 or almond flour" />
            {query.trim() && !hits.length && <p style={{ marginTop: 12, fontSize: 14 }}>No delivery in Sourcing matches “{query.trim()}”.</p>}
            {hits.length > 0 && (
              <div className="table-wrap" style={{ marginTop: 14, maxHeight: 340, overflowY: 'auto' }}>
                <table>
                  <thead><tr><th>Ingredient</th><th>Lot</th><th>Received</th><th>Supplier</th><th></th></tr></thead>
                  <tbody>{hits.slice(0, 100).map(g => (
                    <tr key={g[0].id}>
                      <td>{g[0].rm_name}</td><td>{lotOf(g[0]) || 'No lot #'}</td><td>{g.map(r => day(r.date)).join(', ')}</td><td>{g[0].supplier || '—'}</td>
                      <td><button className="btn btn-green btn-sm" disabled={busy} onClick={() => traceForward(g)}>Trace</button></td>
                    </tr>))}</tbody>
                </table>
                {hits.length > 100 && <p style={{ fontSize: 13, padding: 10 }}>Showing 100 of {hits.length}. Type more to narrow it down.</p>}
              </div>
            )}
          </>}
          {ctx && mode === 'batch' && (
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 280px' }}>
                <label htmlFor="trace-product" style={{ display: 'block', fontSize: 14, marginBottom: 6 }}>Product</label>
                <select id="trace-product" style={input} value={code} onChange={e => pickProduct(e.target.value)}>
                  <option value="">Select product...</option>
                  {ctx.products.map(p => <option key={p.code} value={p.code}>{p.code} — {p.name}</option>)}
                </select>
              </div>
              <div style={{ flex: '1 1 220px' }}>
                <label htmlFor="trace-date" style={{ display: 'block', fontSize: 14, marginBottom: 6 }}>Production date</label>
                <select id="trace-date" style={input} value="" disabled={!dates.length || busy} onChange={e => e.target.value && traceBatch(code, e.target.value)}>
                  <option value="">{code && !dates.length ? 'No batches logged under this code' : 'Select date...'}</option>
                  {dates.map(d => <option key={d} value={d}>{day(d)}</option>)}
                </select>
              </div>
            </div>
          )}
          {ctx && mode === 'invoice' && <>
            <form onSubmit={e => { e.preventDefault(); findInvoice() }} style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 240px', maxWidth: 420 }}>
                <label htmlFor="trace-invoice" style={{ display: 'block', fontSize: 14, marginBottom: 6 }}>Invoice number</label>
                <input id="trace-invoice" style={input} value={invoice} onChange={e => setInvoice(e.target.value)} />
              </div>
              <button className="btn btn-green">Find</button>
            </form>
            {found && !found.length && <p style={{ marginTop: 12, fontSize: 14 }}>No dispatch has that invoice number.</p>}
            {(found || []).map(d => (
              <div key={d.id} className="table-wrap" style={{ marginTop: 14 }}>
                <p style={{ fontSize: 14, marginBottom: 6 }}><strong>{d.customer_name}</strong>, sent {day(d.date)}</p>
                <table>
                  <thead><tr><th>Product</th><th>Qty</th><th>Made</th><th></th></tr></thead>
                  <tbody>{(d.dispatch_items || []).map(i => (
                    <tr key={i.id}>
                      <td>{i.product_name || i.product_code}</td><td>{i.qty}</td><td>{i.production_date ? day(i.production_date) : 'Not recorded'}</td>
                      <td>{i.production_date && <button className="btn btn-green btn-sm" disabled={busy} onClick={() => traceBatch(i.product_code, String(i.production_date).slice(0, 10))}>Trace</button>}</td>
                    </tr>))}</tbody>
                </table>
              </div>
            ))}
          </>}
        </div>

        {error && <div className="alert alert-red" role="alert">{error}</div>}
        {busy && <p style={{ padding: 20 }}>Tracing…</p>}
        {result && <Result r={result} onTraceLot={receipt => { setMode('lot'); setQuery(lotOf(receipt) || receipt.rm_name); traceForward([receipt]) }} />}
      </div>
    </>
  )
}

const Badge = ({ s }) => <span className={'badge ' + STATUS[s].cls} style={{ whiteSpace: 'nowrap' }}>{STATUS[s].label}</span>
const stores = list => new Set(list.map(s => s.dispatch.customer_name)).size

function Result({ r, onTraceLot }) {
  const sure = r.shipments.filter(s => s.status === 'confirmed')
  const maybe = r.shipments.filter(s => s.status !== 'confirmed')
  const sureBatches = r.batches.filter(b => b.status === 'confirmed').length

  function exportXlsx() {
    const wb = XLSX.utils.book_new()
    const add = (name, rows) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
    add('Stores', [['Status', 'Store', 'Sent', 'Invoice', 'Product', 'Code', 'Qty', 'Type', 'Production date'],
      ...[...sure, ...maybe].map(s => [STATUS[s.status].label, s.dispatch.customer_name, s.dispatch.date, s.dispatch.invoice_number, s.item.product_name || s.item.product_code, s.item.product_code, s.item.qty, s.item.dispatch_type, s.item.production_date || ''])])
    add('Batches', [['Status', 'Product', 'Code', 'Made', 'Good units', 'Used from this lot', 'Logged by'],
      ...r.batches.map(({ batch: b, status }) => [r.kind === 'batch' ? 'Traced' : STATUS[status].label, b.product_name || b.product_code, b.product_code, b.date, b.output_units, r.receipts ? usedFrom(b, r.receipts) : '', b.created_by_name])])
    XLSX.writeFile(wb, 'KK trace - ' + r.title.replace(/[^\w ,.-]/g, '') + '.xlsx')
  }

  if (r.missing) return <div className="alert alert-amber">No batch is logged for {r.title}. The production date on the slip may be wrong.</div>

  return (
    <>
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div>
            <h3 style={{ fontFamily: 'var(--display)', fontSize: 20, color: 'var(--kk-green)' }}>{r.title}</h3>
            <p style={{ fontSize: 15, marginTop: 6 }}>
              {r.kind === 'lot'
                ? plural(sureBatches, 'confirmed batch', 'confirmed batches') + (r.batches.length > sureBatches ? ' and ' + (r.batches.length - sureBatches) + ' more that can’t be ruled out.' : '.')
                : plural(r.batches.length, 'batch', 'batches') + ' logged.'}{' '}
              Sent to <strong>{plural(stores(sure), 'store')}</strong> for certain{maybe.length > 0 && <>, with {plural(stores(maybe), 'store')} to check</>}.
            </p>
          </div>
          <button className="btn btn-secondary btn-sm" onClick={exportXlsx}>Download Excel</button>
        </div>
        {r.receipts && r.receipts.map(x => (
          <p key={x.id} style={{ fontSize: 13, color: 'var(--ink2)', marginTop: 8 }}>
            Received {day(x.date)}: {x.qty_received} {x.unit}{x.supplier ? ' from ' + x.supplier : ''}{x.expiry_date ? ', best before ' + day(x.expiry_date) : ''}
            {x.lot_photo_url && <> · <a href={x.lot_photo_url} target="_blank" rel="noreferrer">label photo</a></>}
          </p>
        ))}
        {r.packaging && <div className="alert alert-amber" style={{ marginTop: 12, marginBottom: 0 }}>This is packaging. Packaging isn’t recorded against batches, so it can’t be traced to stores here.</div>}
        <p style={{ fontSize: 13, color: 'var(--ink2)', marginTop: 10 }}>Not covered here: website, app and walk-in sales (recorded as totals only), and stock still in the freezer (not kept by batch).</p>
      </div>

      {r.inputs && <Inputs rows={r.inputs} onTraceLot={onTraceLot} />}
      <Shipments title="Stores it went to" rows={sure} empty="No dispatch is confirmed for this." />
      {maybe.length > 0 && <Shipments title="Stores to check" rows={maybe} note="These can’t be ruled out: the lot wasn’t recorded on the batch, or no production date was written on the slip." />}

      {r.kind === 'lot' && (
        <div className="card">
          <div className="card-title">Batches</div>
          {!r.batches.length ? <p style={{ fontSize: 14 }}>No batch since this arrived uses it.</p> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Product</th><th>Made</th><th>Good units</th><th>Used from this lot</th><th>Logged by</th><th>Status</th></tr></thead>
              <tbody>{[...r.batches].sort((a, b) => (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1)).map(({ batch: b, status }) => (
                <tr key={b.id}><td><span className="code-tag">{b.product_code}</span> {b.product_name}</td><td>{day(b.date)}</td><td>{b.output_units}</td><td>{usedFrom(b, r.receipts) || '—'}</td><td>{b.created_by_name || '—'}</td><td><Badge s={status} /></td></tr>
              ))}</tbody>
            </table></div>
          )}
        </div>
      )}
    </>
  )
}

function Shipments({ title, rows, note, empty }) {
  return (
    <div className="card">
      <div className="card-title">{title}</div>
      {note && <p style={{ fontSize: 14, marginBottom: 12 }}>{note}</p>}
      {!rows.length ? <p style={{ fontSize: 14 }}>{empty}</p> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Store</th><th>Sent</th><th>Invoice</th><th>Product</th><th>Qty</th><th>Made</th><th>Status</th></tr></thead>
          <tbody>{[...rows].sort((a, b) => (a.dispatch.customer_name || '').localeCompare(b.dispatch.customer_name || '') || (a.dispatch.date < b.dispatch.date ? 1 : -1)).map(s => (
            <tr key={s.item.id}>
              <td><strong>{s.dispatch.customer_name}</strong></td><td>{day(s.dispatch.date)}</td><td>{s.dispatch.invoice_number || '—'}</td>
              <td>{s.item.product_name || s.item.product_code}</td><td>{s.item.qty}</td><td>{day(s.item.production_date)}</td><td><Badge s={s.status} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  )
}

function Inputs({ rows, onTraceLot }) {
  return (
    <div className="card">
      <div className="card-title">What went in</div>
      <div className="table-wrap"><table>
        <thead><tr><th>Ingredient</th><th>Lot</th><th>Used</th><th>Received / made</th><th>Supplier</th><th></th></tr></thead>
        <tbody>{rows.map((x, i) => {
          const pad = { paddingLeft: 14 + x.depth * 26 }
          if (x.note) return <tr key={i}><td colSpan={6} style={{ ...pad, fontWeight: 600 }}>{x.label}</td></tr>
          if (!x.recorded) return (
            <tr key={i}>
              <td style={pad}>{x.label}</td>
              <td colSpan={5} style={{ fontSize: 13 }}><span className="badge badge-amber">Not recorded</span>{' '}
                {x.guesses?.length ? 'Latest deliveries before this batch: ' + x.guesses.map(g => (lotOf(g) || 'no lot #') + ' (' + day(g.date) + ')').join(', ')
                  : x.made?.length ? 'Latest batches before this one: ' + x.made.map(m => day(m.date)).join(', ') : 'Nothing on file before this batch.'}</td>
            </tr>
          )
          return (
            <tr key={i}>
              <td style={pad}>{x.label}</td><td><strong>{x.lot}</strong></td><td>{x.used || '—'}</td><td>{day(x.date)}</td><td>{x.supplier || '—'}</td>
              <td>{x.receipt && <button className="btn btn-secondary btn-sm" onClick={() => onTraceLot(x.receipt)}>Where else?</button>}</td>
            </tr>
          )
        })}</tbody>
      </table></div>
    </div>
  )
}
