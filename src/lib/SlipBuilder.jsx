import { useEffect, useState } from 'react'
import { BATCH_YIELD, TRAY_YIELD, LOG_YIELD, CAKE_YIELD } from '../lib/productConfig'
import { SLAB_WEIGHT_G } from '../lib/wipCosting'
import { isBuiltCake, menuCode, cakeName, codeFromSelect } from '../lib/cakes'
import { CakeForm, oneCakeSelectValue } from './CakeBuilder'
import { printProductionSlips } from '../lib/productionSlip'
import { readSlipFile, matchLots, findCode, readNumber } from '../lib/readProductionSlip'
import { loadLines } from './LotPicker'
import { supabase } from '../lib/supabase'

// Production > Production Slip: list what's being made, then either fill a slip
// in on screen, or print it, write on it, and have the AI read a photo of it.
// Both open in Log Batch, where the batch is checked and saved. Nothing here
// touches stock or the schedule. The lists stay in this browser until cleared.
const KEY = 'kk-production-slips'
const today = () => new Date().toLocaleDateString('en-CA')
function read() { try { const s = JSON.parse(window.localStorage.getItem(KEY)); return Array.isArray(s?.rows) ? s : null } catch { return null } }

// Only the ways of counting this product has a yield for. The first is the default.
function inputTypes(code, product) {
  if (isBuiltCake(code)) return [['units', 'Cakes']]
  const out = []
  if (BATCH_YIELD[code]) out.push(['batches', 'Batches (' + BATCH_YIELD[code] + ' units each)'])
  if (TRAY_YIELD[code]) out.push(['trays', 'Trays (' + TRAY_YIELD[code] + ' units each)'])
  if (LOG_YIELD[code]) out.push(['logs', 'Logs (' + LOG_YIELD[code] + ' units each)'])
  if (CAKE_YIELD[code]) out.push(['cakes', '9 inch cakes (' + CAKE_YIELD[code] + ' units each)'])
  if (product?.category === 'WIP') out.push(SLAB_WEIGHT_G[code] ? ['units', 'Slabs'] : ['grams', 'Grams'])
  else out.push(['units', 'Units'])
  return out
}

export default function SlipBuilder({ products, calcOutput, packsDisplay, onLog, savedId, children }) {
  const saved = useState(read)[0]
  const [date, setDate] = useState(today())
  const [rows, setRows] = useState(saved?.rows || [])
  const [reads, setReads] = useState(saved?.reads || [])
  const [files, setFiles] = useState([])
  const [busy, setBusy] = useState(false)
  const [problems, setProblems] = useState([])
  const [code, setCode] = useState('')
  const [type, setType] = useState('units')
  const [qty, setQty] = useState('')

  useEffect(() => { try { window.localStorage.setItem(KEY, JSON.stringify({ rows, reads })) } catch { /* private window: the list just isn't kept */ } }, [rows, reads])
  useEffect(() => {
    if (!savedId) return
    const done = list => list.map(r => r.id === savedId ? { ...r, done: true } : r)
    setRows(done); setReads(done)
  }, [savedId])

  const find = c => products.find(p => p.code === c)
  const types = code ? inputTypes(code, find(code)) : []
  const output = code ? calcOutput(code, type, qty) : 0
  function pick(c) { setCode(c); if (c) setType(inputTypes(c, find(c))[0][0]) }

  function add(e) {
    e.preventDefault()
    if (!code || !(output > 0)) return
    const c = menuCode(code)
    setRows([...rows, { id: Date.now(), code: c, name: find(c)?.name || cakeName(c), input: qty, inputType: type, output }])
    setCode(''); setQty(''); setType('units')
  }

  // One raw slip from the AI -> a batch ready to check in Log Batch
  async function prepare(raw, id) {
    const flags = [...(raw.flags || [])]
    const c = findCode(raw.code, products)
    if (!c) return { id, code: raw.code || '?', name: 'Product code not recognised', flags: ['Log this one by hand.'], unusable: true }
    const okDate = /^\d{4}-\d{2}-\d{2}$/.test(raw.date || '')
    const d = okDate ? raw.date : today()
    if (!okDate) flags.push('Date not read. Today is filled in.')
    else if (Math.abs(new Date(d) - new Date(today())) > 30 * 864e5) flags.push('The date is ' + d + '. Check it.')
    const planned = readNumber(raw.planned_qty), made = readNumber(raw.total_made)
    const output = Math.round(made ?? planned ?? 0)
    if (made == null) flags.push(planned ? 'Total made is blank. The planned ' + planned + ' is filled in.' : 'Total made not read.')
    const [lines, same] = await Promise.all([
      loadLines(c, d, { withLast: false }),
      supabase.from('productions').select('output_units').eq('product_code', c).eq('date', d),
    ])
    if (same.data?.length) flags.push('A batch of ' + c + ' is already logged for ' + d + ' (' + same.data.map(x => x.output_units + ' units').join(', ') + '). Don’t save this slip twice.')
    const m = matchLots(raw, lines, c, output)
    const type = find(c)?.category === 'WIP' && !SLAB_WEIGHT_G[c] ? 'grams' : 'units'
    return { id, code: c, name: find(c)?.name || c, date: d, input: output, inputType: type, output, rejected: readNumber(raw.rejected) || 0,
      notes: raw.made_by ? 'Made by ' + raw.made_by : '', lots: m.value, flags: [...flags, ...m.flags] }
  }
  async function readFiles() {
    setBusy(true); setProblems([])
    const bad = []
    const found = await Promise.all(files.map(async (f, i) => {
      try {
        const slips = await readSlipFile(f)
        if (!slips.length) bad.push(f.name + ': no complete slip found.')
        return await Promise.all(slips.map((s, k) => prepare(s, 'read-' + Date.now() + '-' + i + '-' + k)))
      } catch (e) { bad.push(f.name + ': ' + e.message); return [] }
    }))
    setReads(r => [...r, ...found.flat()])
    setProblems(bad); setFiles([]); setBusy(false)
  }

  const print = list => printProductionSlips(list.map(r => ({ ...r, date })))

  const box = { width: '100%', height: 48, padding: '10px 14px', fontSize: 15, borderRadius: 6, border: '1.5px solid var(--border)', background: 'var(--surface)', color: 'var(--ink)', fontFamily: 'var(--body)' }

  return (<>
    <div className="card">
      <div className="card-title">1. What you’re making</div>
      <p style={{ fontSize: 14, marginBottom: 16 }}>Add each product, then fill its slip in online, or print it for the kitchen to write on.</p>
      <div className="field" style={{ maxWidth: 220 }}><label htmlFor="slip-date">Date</label><input id="slip-date" type="date" value={date} onChange={e => setDate(e.target.value || today())} /></div>

      <form onSubmit={add} style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div className="field" style={{ flex: '2 1 260px' }}><label htmlFor="slip-product">Product</label>
          <select id="slip-product" style={box} value={oneCakeSelectValue(code)} onChange={e => pick(codeFromSelect(e.target.value, code))}>
            <option value="">Select product...</option>
            {children}
          </select>
        </div>
        <div className="field" style={{ flex: '1 1 110px' }}><label htmlFor="slip-qty">How many</label>
          <input id="slip-qty" style={box} type="number" min="0" step="any" value={qty} onChange={e => setQty(e.target.value)} />
        </div>
        <div className="field" style={{ flex: '1 1 200px' }}><label htmlFor="slip-type">Counted in</label>
          <select id="slip-type" style={box} value={type} disabled={!code} onChange={e => setType(e.target.value)}>
            {(types.length ? types : [['units', 'Units']]).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </div>
        <button className="btn btn-green" style={{ height: 48, marginBottom: 14 }} disabled={!code || !(output > 0)}>+ Add</button>
      </form>
      {code && isBuiltCake(code) && <CakeForm code={code} onChange={setCode} />}

      {!rows.length ? <p style={{ fontSize: 14, color: 'var(--ink2)', padding: '18px 0' }}>Nothing added yet.</p> : <>
        <div className="table-wrap"><table>
          <thead><tr><th>Product</th><th>Making</th><th>Output</th><th></th></tr></thead>
          <tbody>{rows.map(r => (
            <tr key={r.id}>
              <td><span className="code-tag">{r.code}</span> {r.name}</td>
              <td>{r.input} {isBuiltCake(r.code) ? 'cakes' : r.inputType}</td>
              <td>{r.inputType === 'grams' ? r.output + ' g' : packsDisplay(r.code, r.output)}</td>
              <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                {r.done && <span className="badge badge-green">Saved</span>}{' '}
                {!r.done && <><button className="btn btn-green btn-sm" onClick={() => onLog({ ...r, date })}>Fill online</button>{' '}</>}
                <button className="btn btn-secondary btn-sm" onClick={() => print([r])}>🖨 Print</button>{' '}
                <button className="btn btn-secondary btn-sm" aria-label={'Remove ' + r.name} onClick={() => setRows(rows.filter(x => x.id !== r.id))}>×</button>
              </td>
            </tr>))}</tbody>
        </table></div>
        <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={() => print(rows)}>🖨 Print {rows.length === 1 ? 'slip' : 'all ' + rows.length + ' slips'}</button>
          <button className="btn btn-secondary" onClick={() => { if (window.confirm('Clear this list?')) setRows([]) }}>Clear list</button>
        </div>
      </>}
    </div>

    <div className="card">
      <div className="card-title">2. Read printed slips with AI</div>
      <p style={{ fontSize: 14, marginBottom: 14 }}>Take a photo of each filled-in slip, flat and with the whole page showing. You check every slip before it’s saved.</p>
      <div className="upload-zone">
        <input type="file" aria-label="Photos of filled-in production slips" accept="image/*,.pdf,application/pdf" multiple disabled={busy} onChange={e => { setFiles(Array.from(e.target.files)); e.target.value = '' }} />
        <strong style={{ fontSize: 14 }}>{files.length ? files.map(f => f.name).join(', ') : 'Tap to add photos or a PDF'}</strong>
      </div>
      <button className="btn btn-green btn-full" style={{ marginTop: 12 }} disabled={!files.length || busy} onClick={readFiles}>{busy ? 'Reading…' : 'Read slips with AI'}</button>
      {problems.map((p, i) => <div key={i} className="alert alert-red" style={{ marginTop: 12, marginBottom: 0 }}>{p}</div>)}
      {reads.map(r => (
        <div key={r.id} style={{ borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ fontSize: 15 }}><span className="code-tag">{r.code}</span> <strong>{r.name}</strong>
              {!r.unusable && <div style={{ fontSize: 13, color: 'var(--ink2)', marginTop: 4 }}>{r.date} · {r.output} made{r.rejected ? ', ' + r.rejected + ' rejected' : ''} · lots read for {Object.keys(r.lots).length} ingredient{Object.keys(r.lots).length === 1 ? '' : 's'}</div>}
            </div>
            <div>
              {r.done && <span className="badge badge-green">Saved</span>}{' '}
              {!r.done && !r.unusable && <><button className="btn btn-green btn-sm" onClick={() => onLog(r)}>Check & save</button>{' '}</>}
              <button className="btn btn-secondary btn-sm" aria-label={'Remove slip ' + r.code} onClick={() => setReads(reads.filter(x => x.id !== r.id))}>×</button>
            </div>
          </div>
          {!r.done && r.flags.length > 0 && <ul style={{ margin: '10px 0 0 20px', fontSize: 13, color: '#9E5A3E' }}>{r.flags.map((f, i) => <li key={i}>{f}</li>)}</ul>}
        </div>
      ))}
    </div>
  </>)
}
