import { useState } from 'react'
import * as XLSX from 'xlsx-js-style'
import { supabase } from '../lib/supabase'

// ── Full backup — every table in one Excel file ───────────────────────────
// One sheet per table, all rows and all columns as stored, plus a Summary sheet
// that says how many rows each table has and whether all of them made it in.
// Supabase returns at most 1,000 rows per request, so tables are read in pages.
// A new table in the database has to be added here to be included.
const TABLES = [
  ['orders', 'Orders'], ['order_items', 'Order Items'], ['customers', 'Customers'], ['customer_prices', 'Customer Prices'],
  ['dispatches', 'Dispatches'], ['dispatch_items', 'Dispatch Items'],
  ['productions', 'Productions'], ['production_lots', 'Production Lots'], ['production_schedule', 'Production Schedule'], ['packing_runs', 'Packing Runs'],
  ['products', 'Products'], ['bom', 'Recipes (BOM)'], ['packaging_bom', 'Packaging BOM'],
  ['raw_materials', 'Raw Materials'], ['sourcing', 'Sourcing'], ['suppliers', 'Suppliers'],
  ['stock_adjustments', 'Stock Adjustments'], ['stock_movements', 'Stock Movements'],
  ['invoices', 'Invoices'], ['invoice_items', 'Invoice Items'], ['invoice_payments', 'Invoice Payments'],
  ['financial_transactions', 'Transactions'], ['monthly_expenses', 'Monthly Expenses'],
  ['employees', 'Employees'], ['time_entries', 'Time Entries'], ['activity', 'Activity'],
]
const PAGE = 1000
const CELL_MAX = 32767 // Excel's limit for text in one cell

// Item tables only hold the id of their order / dispatch. These columns are added
// in front so the sheet can be read and filtered on its own.
const PARENTS = {
  order_items: { of: 'orders', by: 'order_id', cols: { order_customer: 'customer_name', order_dispatch_date: 'dispatch_date' } },
  dispatch_items: { of: 'dispatches', by: 'dispatch_id', cols: { dispatch_date: 'date', dispatch_customer: 'customer_name', dispatch_invoice: 'invoice_number' } },
  invoice_items: { of: 'invoices', by: 'invoice_id', cols: { invoice_no: 'invoice_number', invoice_customer: 'customer_name' } },
  time_entries: { of: 'employees', by: 'employee_id', cols: { employee: 'name' } },
}

async function readTable(table, onRows) {
  // Sorting by a unique column keeps pages from overlapping. Not every table has
  // an id, so fall back to the order the database gives.
  for (const sortBy of ['id', null]) {
    const rows = []
    let total = null, failed = null
    for (;;) {
      let q = supabase.from(table).select('*', { count: 'exact' })
      if (sortBy) q = q.order(sortBy)
      const { data, error, count } = await q.range(rows.length, rows.length + PAGE - 1)
      if (error) { failed = error; break }
      total = count ?? total
      rows.push(...(data || []))
      onRows(rows.length)
      if (!data?.length || (total != null ? rows.length >= total : data.length < PAGE)) break
    }
    if (!failed) return { rows, total: total ?? rows.length }
    const noSuchColumn = failed.code === '42703' || /column .* does not exist/i.test(failed.message || '')
    if (!sortBy || !noSuchColumn) throw new Error(failed.message || 'could not be read')
  }
}

function toSheet(rows, note) {
  if (!rows.length) return XLSX.utils.aoa_to_sheet([['No rows']])
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))]
  const cell = v => {
    if (v == null) return null
    if (typeof v === 'number' || typeof v === 'boolean') return v
    const text = typeof v === 'object' ? JSON.stringify(v) : String(v)
    if (text.length > CELL_MAX) { note(); return text.slice(0, CELL_MAX) }
    return text
  }
  const ws = XLSX.utils.aoa_to_sheet([cols, ...rows.map(r => cols.map(c => cell(r[c])))])
  cols.forEach((_, i) => { ws[XLSX.utils.encode_cell({ r: 0, c: i })].s = { font: { bold: true, color: { rgb: 'E3DDD1' } }, fill: { fgColor: { rgb: '223824' } } } })
  ws['!cols'] = cols.map(c => ({ wch: Math.min(40, Math.max(c.length, ...rows.slice(0, 50).map(r => String(cell(r[c]) ?? '').length)) + 2) }))
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: cols.length - 1 } }) }
  return ws
}

export default function BackupExport() {
  const [progress, setProgress] = useState('')
  const [result, setResult] = useState(null)

  async function run() {
    setResult(null)
    try {
      const got = {}, summary = []
      for (let i = 0; i < TABLES.length; i++) {
        const [table, label] = TABLES[i]
        const say = n => setProgress((i + 1) + ' of ' + TABLES.length + ' — ' + label + (n ? ' (' + n.toLocaleString() + ' rows)' : ''))
        say(0)
        try {
          const { rows, total } = await readTable(table, say)
          got[table] = rows
          summary.push({ label, rows: rows.length, ok: rows.length >= total, status: rows.length >= total ? 'Complete' : 'INCOMPLETE: ' + rows.length + ' of ' + total + ' rows' })
        } catch (err) {
          summary.push({ label, rows: 0, ok: false, status: 'NOT INCLUDED: ' + err.message })
        }
      }
      setProgress('Building the Excel file…')
      await new Promise(r => setTimeout(r, 50)) // let the message show before the heavy part

      const wb = XLSX.utils.book_new()
      const now = new Date()
      const stamp = now.toLocaleDateString('en-CA')
      const problems = summary.filter(s => !s.ok)
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['']]), 'Summary') // filled in at the end
      TABLES.forEach(([table, label]) => {
        if (!got[table]) return
        const link = PARENTS[table]
        let rows = got[table]
        if (link && got[link.of]) {
          const parent = new Map(got[link.of].map(p => [p.id, p]))
          rows = rows.map(r => ({ ...Object.fromEntries(Object.entries(link.cols).map(([to, from]) => [to, parent.get(r[link.by])?.[from] ?? null])), ...r }))
        }
        const s = summary.find(x => x.label === label)
        XLSX.utils.book_append_sheet(wb, toSheet(rows, () => { if (s.ok) s.status = 'Complete (some very long text was cut to fit Excel)' }), label)
      })
      const sum = XLSX.utils.aoa_to_sheet([
        ['KK ERP backup'], ['Made on', stamp + ' ' + now.toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' })],
        ['Result', problems.length ? problems.length + ' table(s) have a problem, see below' : 'All tables complete'], [],
        ['Sheet', 'Rows', 'Status'], ...summary.map(s => [s.label, s.rows, s.status]),
      ])
      sum['!cols'] = [{ wch: 24 }, { wch: 20 }, { wch: 70 }]
      ;['A1', 'A5', 'B5', 'C5'].forEach(a => { sum[a].s = { font: { bold: true } } })
      wb.Sheets.Summary = sum
      const file = 'KK_ERP_Backup_' + stamp + (problems.length ? '_INCOMPLETE' : '') + '.xlsx'
      XLSX.writeFile(wb, file, { compression: true })
      setResult({ file, summary, problems })
    } catch (err) {
      setResult({ error: err.message })
    }
    setProgress('')
  }

  return (
    <div className="card" style={{ maxWidth: 720 }}>
      <div className="card-title">Full Backup</div>
      <p style={{ fontSize: 13, color: 'var(--ink2)', lineHeight: 1.6, margin: '0 0 14px' }}>
        Downloads everything in the ERP, from the first entry to now, as one Excel file with a sheet for each table. It includes prices, invoices and employee records, so keep it somewhere private.
      </p>
      <button className="btn btn-green" onClick={run} disabled={!!progress}>{progress ? 'Working…' : '⬇️ Download full backup (Excel)'}</button>
      {progress && <div style={{ marginTop: 12, fontSize: 13, color: 'var(--ink3)' }}>{progress}. Keep this page open.</div>}
      {result?.error && <div style={{ marginTop: 12, fontSize: 13, color: 'var(--red)' }}>Backup failed, no file was made: {result.error}</div>}
      {result?.file && (
        <div style={{ marginTop: 14 }}>
          <div style={{ padding: '10px 14px', borderRadius: 6, fontSize: 13, background: result.problems.length ? 'var(--red-l)' : 'var(--green-l)', color: result.problems.length ? 'var(--red)' : 'var(--green)' }}>
            {result.problems.length ? '⚠ Downloaded, but some tables have a problem: ' : '✓ Downloaded, all tables complete: '}{result.file}
          </div>
          <div className="table-wrap" style={{ marginTop: 12 }}>
            <table>
              <thead><tr><th>Sheet</th><th>Rows</th><th>Status</th></tr></thead>
              <tbody>{result.summary.map(s => (
                <tr key={s.label}><td>{s.label}</td><td>{s.rows.toLocaleString()}</td><td style={{ color: s.ok ? 'var(--green)' : 'var(--red)' }}>{s.status}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
