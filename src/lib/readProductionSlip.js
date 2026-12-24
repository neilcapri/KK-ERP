// Reads filled-in production slips (lib/productionSlip.js) from a photo or PDF,
// and matches what was written to the ingredients and lots in the ERP. Nothing is
// saved here: every slip is opened in Log Batch for a person to check first.
import { AI_MODEL, replyJSON } from './aiModel'
import { convert, lotKey, needAmounts, norm } from './trace'

const PROMPT = `You are reading Konscious Kitchen production slips from a phone photo.

LAYOUT (printed by our system, then filled in by hand). Each slip is one page:
- Header: product name followed by the product code in brackets (printed). Copy the code EXACTLY, including upper/lower case.
- Below it: the planned amount, e.g. "4 batches = 560 units", "300 units", "2000 g" or "2 cakes" (printed), and the date as YYYY-MM-DD (printed, right side).
- Three HANDWRITTEN boxes: Made by, Total made, Rejected.
- A table with one row per ingredient: ingredient name | sometimes an amount per batch or tray | total amount with its unit (printed, bold) | up to three LOT cells | OTHER LOT.
  - A LOT cell has a PRINTED lot number (or "No lot #", or "Made") and a PRINTED date such as "18 DEC", then a box where the kitchen HANDWRITES the quantity used from that lot. The unit is printed beside the box.
  - OTHER LOT has a HANDWRITTEN lot number box and a HANDWRITTEN quantity box, for a lot that isn't printed.
  - Grey cells and "none on file" hold nothing.

RULES:
- Return one entry in "lots" for each lot cell with something handwritten in its box. A box left empty means that lot was not used: leave it out.
- qty is the handwritten number exactly as written, with its decimal point. Look closely for a small decimal point. Never fill in, correct or work out a number yourself, even if the lots don't add up to the total.
- A tick or check mark with no number: qty = "all".
- If a different unit is written by hand, use that unit for "unit". Otherwise use the printed one.
- A number scribbled out and rewritten: use the rewritten one.
- A handwritten box that is empty or can't be read: null, and add a flag if something is written there.
- Include every ingredient row, even with no lots.
- Only read slips that are fully visible. Ignore pages behind or cut off.
- "flags" are short plain sentences for the person checking, only for real doubts, e.g. "Almond Flour: 10 or 16 from lot L200".

Return ONLY valid JSON:
{"slips":[{"code":"PBB","date":"2026-12-28","planned_qty":560,"planned_unit":"units","made_by":"Sam","total_made":556,"rejected":4,
"rows":[{"ingredient":"Almond Flour","unit":"kg","lots":[{"lot":"L200","date":"10 DEC","qty":10}],"other":{"lot":null,"qty":null}}],"flags":[]}]}`

const b64 = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = () => no(new Error('The file could not be opened.')); r.readAsDataURL(blob) })

async function shrink(file) {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error(file.name + ' could not be opened as a photo.')); i.src = url })
    const k = Math.min(1, 2200 / Math.max(img.width, img.height)) // big enough to keep decimal points
    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k)
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL('image/jpeg', 0.9).split(',')[1]
  } finally { URL.revokeObjectURL(url) }
}

// One file per request, like the packing slips, so slips don't get mixed up
export async function readSlipFile(file) {
  const pdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
  const source = pdf ? { type: 'base64', media_type: 'application/pdf', data: await b64(file) } : { type: 'base64', media_type: 'image/jpeg', data: await shrink(file) }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.REACT_APP_ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 8000, system: PROMPT, messages: [{ role: 'user', content: [{ type: pdf ? 'document' : 'image', source }, { type: 'text', text: 'Read every fully visible production slip. Return JSON only.' }] }] }),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error.message)
  return replyJSON(data).slips || []
}

const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const dayKey = s => { const m = /(\d{1,2})\s*([a-z]{3})/i.exec(s || ''); return m ? +m[1] + '-' + (MON.indexOf(m[2].toLowerCase()) + 1) : '' }
const isoKey = iso => iso ? +String(iso).slice(8, 10) + '-' + +String(iso).slice(5, 7) : ''
const plain = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
export const readNumber = v => { if (v == null || v === '') return null; const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) && n >= 0 ? n : null }

export function findCode(code, products) {
  const c = String(code || '').replace(/[()\s]/g, '')
  return (products.find(p => p.code === c) || products.find(p => norm(p.code) === norm(c)))?.code || null
}

// Handwritten amounts -> lots for LotPicker. Anything that can't be matched for
// sure becomes a flag. `lines` is loadLines() for this product and date.
export function matchLots(slip, lines, code, output) {
  const value = {}, flags = []
  for (const row of slip.rows || []) {
    const written = [...(row.lots || []), ...(row.other?.lot || row.other?.qty != null ? [{ ...row.other, isOther: true }] : [])].filter(l => l.qty != null || l.isOther)
    if (!written.length) continue
    const line = lines.find(l => plain(l.label) === plain(row.ingredient))
    if (!line) { flags.push(row.ingredient + ': not in this recipe, so its lots were left out.'); continue }
    const need = needAmounts(line, code, output)[0]
    const rows = []
    for (const w of written) {
      const what = line.label + ', lot ' + (w.lot || w.date || '?')
      const key = lotKey(w.lot), named = key && !['NOLOT', 'MADE'].includes(key)
      let opt = named ? line.options.find(o => lotKey(o.lot_number) === key) : null
      if (!opt && !w.isOther) {
        // "No lot #" and in-house batches are known by their date
        const same = line.options.filter(o => isoKey(o.source_date) === dayKey(w.date) && (named || !lotKey(o.lot_number)))
        if (same.length === 1) { opt = same[0]; if (named) flags.push(what + ': matched by its date to ' + (opt.lot_number || 'the delivery with no lot #') + '. Check it.') }
      }
      const isAll = norm(String(w.qty)) === 'all'
      const qty = isAll ? null : readNumber(w.qty)
      if (!opt) { flags.push(what + (qty != null ? ' (' + qty + ')' : '') + (w.isOther ? ': not in Sourcing. Add the delivery there, then pick it here.' : ': could not be matched. Pick it here.')); continue }
      if (!isAll && qty == null) flags.push(what + ': quantity not read.')
      if (rows.some(r => (r.sourcing_id || r.wip_production_id) === (opt.sourcing_id || opt.wip_production_id))) { flags.push(what + ': written twice. Check the quantity.'); continue }
      const unit = row.unit && need && convert(1, row.unit, need.unit) != null ? row.unit : need?.unit || ''
      rows.push({ ...opt, qty: qty == null ? '' : String(qty), unit, auto: isAll && !rows.some(r => r.auto) })
    }
    if (rows.length) value[line.key] = rows
  }
  return { value, flags }
}
