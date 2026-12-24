// Production slip: the kitchen's version of the dispatch slip. One page per
// product, listing every ingredient with the quantity needed and the last three
// lots received. The kitchen writes how much it used from each, then whoever logs the
// batch enters the same amounts in Production > Log Batch (same three, same order).
import { loadLines } from '../components/LotPicker'
import { needAmounts, needText } from './trace'
import { BATCH_YIELD, loadProductConfig } from './productConfig'
import { isBuiltCake } from './cakes'

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const shortDate = iso => iso ? String(iso).slice(8, 10) + ' ' + MONTHS[parseInt(String(iso).slice(5, 7), 10) - 1] : ''
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const num = n => String(+(parseFloat(n) || 0).toFixed(2))
const ONE = { batches: 'batch', trays: 'tray', loaves: 'loaf', logs: 'log', cakes: 'cake' }

// "4 batches", and the output of one of them so the slip can show the amount to
// weigh each time. Products made by the mixer batch always show per batch.
function runSize(run) {
  const made = parseFloat(run.output) || 0
  const type = run.inputType, count = parseFloat(run.input) || 0
  if (BATCH_YIELD[run.code] && type !== 'trays') {
    const n = made / BATCH_YIELD[run.code]
    return { text: num(n) + (n === 1 ? ' batch' : ' batches'), one: 'batch', each: n > 1 ? BATCH_YIELD[run.code] : 0 }
  }
  if (ONE[type] && count) return { text: num(count) + ' ' + (count === 1 ? ONE[type] : type), one: ONE[type], each: count > 1 ? made / count : 0 }
  return { text: '', one: '', each: 0 }
}

function slipPage(run, lines) {
  const size = runSize(run)
  const made = num(run.output) + (run.inputType === 'grams' ? ' g' : isBuiltCake(run.code) ? ' cakes' : ' units')
  const box = unit => '<span class="box"><i></i>' + esc(unit) + '</span>'
  const lotCell = (o, i, unit) => o
    ? '<td class="lot"><div class="no">' + (o.wip_code ? 'Made' : esc(o.lot_number || 'No lot #')) + '</div><div class="dt">' + shortDate(o.source_date) + '</div>' + box(unit) + '</td>'
    : '<td class="lot none">' + (i === 0 ? 'none on file' : '') + '</td>'
  const rows = lines.map(l => { const unit = needAmounts(l, run.code, run.output)[0]?.unit || ''; return '<tr>' +
    '<td class="ing">' + esc(l.label) + '</td>' +
    (size.each ? '<td class="qty">' + esc(needText(l, run.code, size.each)) + '</td>' : '') +
    '<td class="qty total">' + esc(needText(l, run.code, run.output)) + '</td>' +
    [0, 1, 2].map(i => lotCell(l.options[i], i, unit)).join('') +
    '<td class="other"><div><small>Lot #</small><i></i></div><div><small>Qty</small>' + box(unit) + '</div></td></tr>' }).join('')
  return '<div class="page"><div class="logo">KONSCIOUS KITCHEN<b>PRODUCTION SLIP</b></div><div class="block">' +
    '<div class="head"><strong>' + esc(run.name || run.code) + ' (' + esc(run.code) + ')</strong>' +
    '<div class="meta">' + (size.text ? esc(size.text) + ' = ' : '') + made + '<span>' + esc(run.date) + '</span></div>' +
    (run.notes ? '<div class="notes">Note: ' + esc(run.notes) + '</div>' : '') +
    '<div class="fill"><label>Made by <i style="width:44mm"></i></label><label>Total made <i style="width:24mm"></i></label><label>Rejected <i style="width:20mm"></i></label></div></div>' +
    (lines.length
      ? '<table style="--pv:7px;--fs:16px"><thead><tr><th>Ingredient</th>' + (size.each ? '<th class="r">Per ' + size.one + '</th>' : '') + '<th class="r">' + (size.each ? 'Total' : 'Quantity') + '</th><th colspan="3" class="y">Last 3 lots: write qty used from each</th><th class="y">Other lot</th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<p class="empty">No recipe on file for this product. Add it on the Recipes page, then print again.</p>') +
    '</div></div>'
}

const CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
@page { size: letter; margin: 8mm; }
body { font-family: Arial, sans-serif; background: #fff; color: #000; width: 199mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.page { width: 199mm; break-after: page; page-break-after: always; }
.page:last-child { break-after: auto; page-break-after: auto; }
.logo { display: flex; justify-content: space-between; font-size: 13px; font-weight: 900; letter-spacing: 2px; border-bottom: 2px solid #000; padding-bottom: 4px; margin-bottom: 8px; }
.block { border: 2px solid #000; }
.head { background: #f0f0f0; border-bottom: 2px solid #000; padding: 10px 14px; }
.head strong { display: block; font-size: 25px; font-weight: 900; line-height: 1.2; }
.meta { display: flex; justify-content: space-between; font-size: 20px; font-weight: 700; margin-top: 4px; }
.notes { font-size: 14px; margin-top: 4px; }
.fill { display: flex; justify-content: space-between; margin-top: 12px; font-size: 14px; font-weight: 700; }
.fill label { display: flex; align-items: center; gap: 6px; }
.fill i { display: inline-block; height: 10mm; border: 2px solid #000; background: #fff; }
table { width: 100%; border-collapse: collapse; }
th { background: #e0e0e0; border-bottom: 1.5px solid #000; padding: 6px 8px; font-size: 11px; text-transform: uppercase; text-align: left; }
th.r { text-align: right; } th.y { background: #fff3c4; text-align: center; }
td { border-bottom: 1px solid #999; padding: var(--pv) 6px; font-size: var(--fs); vertical-align: middle; }
tr { break-inside: avoid; }
tr:last-child td { border-bottom: none; }
.ing { font-weight: 700; overflow-wrap: anywhere; }
.qty { text-align: right; white-space: nowrap; }
.total { font-weight: 900; }
.lot { width: 98px; background: #fffde7; border-left: 1px solid #bbb; text-align: center; padding: calc(var(--pv) * .6) 4px; }
.lot .no { font-size: 13px; line-height: 14px; font-weight: 700; overflow-wrap: anywhere; }
.lot .dt { font-size: 11px; line-height: 13px; color: #444; }
.lot.none { background: #f4f4f4; color: #555; font-size: 11px; font-style: italic; }
.box { display: flex; align-items: center; justify-content: center; gap: 3px; font-size: 12px; font-weight: 700; margin-top: 2px; }
.box i, .other i { display: block; height: calc(var(--fs) * 1.7); border: 1.5px solid #000; background: #fff; }
.box i { width: 62px; }
.other { width: 172px; background: #fffde7; border-left: 1px solid #bbb; padding: 4px 6px; }
.other div { display: inline-block; vertical-align: top; }
.other div:first-child { width: 72px; margin-right: 6px; }
.other div:last-child .box { margin-top: 0; } .other .box i { width: 56px; }
.other small { display: block; font-size: 10px; line-height: 12px; color: #444; text-transform: uppercase; }
.empty { padding: 24px 14px; font-size: 16px; }
`

// Few ingredients: taller rows, easier to write on. Many: shrink to one page.
function fitToPage(doc) {
  const LIMIT = (279.4 - 16 - 6) * 96 / 25.4 // Letter height, less margins and a little slack
  doc.querySelectorAll('.page').forEach(page => {
    const t = page.querySelector('table')
    if (!t) return
    let pv = 7, fs = 16
    const set = () => { t.style.setProperty('--pv', pv + 'px'); t.style.setProperty('--fs', fs + 'px') }
    while (page.offsetHeight < LIMIT * 0.8 && pv < 18) { pv += 1; fs = Math.min(18, fs + 0.5); set() }
    while (page.offsetHeight > LIMIT && (pv > 2 || fs > 12)) { if (pv > 2) pv -= 1; else fs -= 0.5; set() }
  })
}

// runs: [{ code, name, date, input, inputType, output, notes }]
export async function printProductionSlips(runs) {
  // Open the tab inside the click, so pop-up blockers allow it, then fill it in
  const w = window.open('', '_blank')
  if (!w) { alert('Please allow pop-ups to print slips.'); return }
  const show = body => { w.document.open(); w.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>KK Production Slips</title><style>' + CSS + '</style></head><body>' + body + '</body></html>'); w.document.close() }
  show('<p class="empty">Loading ingredients and lots&hellip;</p>')
  try {
    await loadProductConfig()
    const pages = await Promise.all(runs.map(async r => slipPage(r, await loadLines(r.code, r.date, { withLast: false }))))
    show(pages.join(''))
    fitToPage(w.document)
    w.print()
  } catch (e) { show('<p class="empty">The slip could not be made: ' + esc(e.message) + '</p>') }
}
