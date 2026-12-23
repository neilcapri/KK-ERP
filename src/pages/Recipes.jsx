import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { SLAB_WEIGHT_G } from '../lib/wipCosting'

// ── Recipes (BOM editor) — admin only ─────────────────────────
// Edits the `bom` table: one row per ingredient per product.
// qty_per_unit = amount of that ingredient in ONE finished unit, except the
// cake-slab WIPs in SLAB_WEIGHT_G, whose recipe is per GRAM of finished slab.
//
// Ingredient lines are either a raw material (rm_name = raw_materials.name)
// or a WIP (wip_code = the WIP product code, component_type 'wip'). rm_name may
// only hold names from raw_materials, so it stays empty on a WIP line.

const CUSTOM_CAKE_CODE = 'CSTCK' // no fixed recipe — configured per cake in Production
const UNITS = ['g', 'kg', 'ml', 'l', 'ea']

const sel = { width: '100%', padding: '8px 10px', border: '1.5px solid var(--border)', borderRadius: 'var(--radius)', fontFamily: 'var(--body)', fontSize: 13, background: 'var(--surface)', color: 'var(--ink)', outline: 'none', boxSizing: 'border-box' }
const num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n }
const lineKey = l => (l.is_wip ? 'W:' : 'R:') + (l.ingredient || '').toLowerCase()

export default function Recipes() {
  const { profile, isAdmin } = useAuth()
  const [products, setProducts] = useState([])
  const [rms, setRms] = useState([])
  const [bom, setBom] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [onlyMissing, setOnlyMissing] = useState(false)
  const [selected, setSelected] = useState(null)
  const [lines, setLines] = useState([])
  const [newLine, setNewLine] = useState({ ingredient: '', qty: '', unit: 'g' })
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState(null)

  useEffect(() => { loadAll() }, [])

  async function loadAll() {
    setLoading(true)
    const [{ data: p }, { data: r }, { data: b }] = await Promise.all([
      supabase.from('products').select('code,name,category,wip_unit').order('code'),
      supabase.from('raw_materials').select('name,unit').order('name'),
      supabase.from('bom').select('*'),
    ])
    setProducts(p || []); setRms(r || []); setBom(b || [])
    setLoading(false)
    return b || []
  }

  const wipCodes = useMemo(() => new Map(products.filter(p => p.category === 'WIP').map(p => [p.code.toLowerCase(), p])), [products])
  const rmNames = useMemo(() => new Map(rms.map(r => [r.name.toLowerCase(), r])), [rms])
  // Whatever existing raw-material rows use for component_type (often null) —
  // new raw lines copy it so they match the rest of the table.
  const rawType = useMemo(() => {
    const c = {}; bom.forEach(b => { if (b.component_type !== 'wip') { const k = b.component_type ?? '__null'; c[k] = (c[k] || 0) + 1 } })
    const top = Object.entries(c).sort((a, b) => b[1] - a[1])[0]
    return !top || top[0] === '__null' ? null : top[0]
  }, [bom])
  const bomCount = useMemo(() => { const m = {}; bom.forEach(b => { m[b.product_code] = (m[b.product_code] || 0) + 1 }); return m }, [bom])

  // One editable line from a bom row
  function toLine(b) {
    const ingredient = b.rm_name || b.wip_code || ''
    const is_wip = b.component_type === 'wip' || wipCodes.has(ingredient.toLowerCase())
    return { id: b.id, ingredient, is_wip, qty: String(b.qty_per_unit ?? ''), unit: b.unit || 'g', orig: b, brokenRm: !b.rm_name && !b.wip_code }
  }

  function openProduct(code, bomRows = bom) {
    setSelected(code); setMsg(null)
    setLines(bomRows.filter(b => b.product_code === code).map(toLine))
    setNewLine({ ingredient: '', qty: '', unit: 'g' })
  }

  const product = products.find(p => p.code === selected)
  const isSlab = selected && SLAB_WEIGHT_G[selected]

  const filtered = products.filter(p => {
    if (onlyMissing && bomCount[p.code]) return false
    const q = search.trim().toLowerCase()
    return !q || p.code.toLowerCase().includes(q) || (p.name || '').toLowerCase().includes(q)
  })

  // Is the edit screen different from what's saved?
  const dirty = useMemo(() => {
    if (!selected) return false
    const saved = bom.filter(b => b.product_code === selected)
    if (saved.length !== lines.length) return true
    return lines.some(l => !l.id || num(l.qty) !== num(l.orig.qty_per_unit) || (l.unit || '') !== (l.orig.unit || '') || l.brokenRm)
  }, [lines, bom, selected])

  function updateLine(idx, field, val) { setLines(ls => ls.map((l, i) => i === idx ? { ...l, [field]: val } : l)) }
  function removeLine(idx) { setLines(ls => ls.filter((_, i) => i !== idx)) }

  function addLine() {
    const ing = newLine.ingredient
    if (!ing) { alert('Pick an ingredient'); return }
    if (!(num(newLine.qty) > 0)) { alert('Enter a quantity above 0'); return }
    const is_wip = ing.startsWith('W:')
    const name = ing.slice(2)
    const line = { id: null, ingredient: name, is_wip, qty: newLine.qty, unit: newLine.unit, orig: null }
    if (lines.some(l => lineKey(l) === lineKey(line))) { alert(name + ' is already in this recipe — change its quantity instead.'); return }
    if (name === selected) { alert('A product can\'t be an ingredient of itself.'); return }
    setLines(ls => [...ls, line])
    setNewLine({ ingredient: '', qty: '', unit: newLine.unit })
  }

  function pickNewIngredient(val) {
    // Default the unit to the ingredient's stock unit (or 'ea' for slabs)
    let unit = newLine.unit
    if (val.startsWith('R:')) unit = rmNames.get(val.slice(2).toLowerCase())?.unit || unit
    if (val.startsWith('W:')) unit = wipCodes.get(val.slice(2).toLowerCase())?.wip_unit === 'ea' ? 'ea' : 'g'
    if (!UNITS.includes(unit)) unit = 'g'
    setNewLine(n => ({ ...n, ingredient: val, unit }))
  }

  async function save() {
    for (const l of lines) if (!(num(l.qty) > 0)) { alert('Every line needs a quantity above 0 (' + l.ingredient + ')'); return }
    const saved = bom.filter(b => b.product_code === selected)
    const keepIds = new Set(lines.filter(l => l.id).map(l => l.id))
    const toDelete = saved.filter(b => !keepIds.has(b.id))
    const toUpdate = lines.filter(l => l.id && (num(l.qty) !== num(l.orig.qty_per_unit) || (l.unit || '') !== (l.orig.unit || '') || l.brokenRm))
    const toInsert = lines.filter(l => !l.id)

    const summary = [
      ...toInsert.map(l => '+ ' + l.ingredient + ' ' + num(l.qty) + l.unit),
      ...toUpdate.map(l => '~ ' + l.ingredient + ' ' + num(l.orig.qty_per_unit) + (l.orig.unit || '') + ' → ' + num(l.qty) + l.unit),
      ...toDelete.map(b => '− ' + (b.rm_name || b.wip_code)),
    ]
    if (!summary.length) return
    if (!window.confirm('Save recipe for ' + selected + '?\n\n' + summary.join('\n') + '\n\nThis changes stock deductions in Production and costs in Product Costing from now on. Past production entries are not changed.')) return

    setSaving(true); setMsg(null)
    try {
      const row = l => ({
        product_code: selected,
        // keep a name the database already accepted on an unchanged line
        rm_name: !l.is_wip ? l.ingredient : (l.orig?.rm_name === l.ingredient ? l.ingredient : null),
        qty_per_unit: num(l.qty),
        unit: l.unit,
        component_type: l.is_wip ? 'wip' : (l.orig ? l.orig.component_type : rawType),
        wip_code: l.is_wip ? l.ingredient : null,
      })
      if (toDelete.length) {
        const { error } = await supabase.from('bom').delete().in('id', toDelete.map(b => b.id))
        if (error) throw error
      }
      for (const l of toUpdate) {
        const { error } = await supabase.from('bom').update(row(l)).eq('id', l.id)
        if (error) throw error
      }
      if (toInsert.length) {
        const { error } = await supabase.from('bom').insert(toInsert.map(row))
        if (error) throw error
      }
      await supabase.from('activity').insert({ type: 'stock', title: 'Recipe changed: ' + selected, description: summary.join(' · '), created_by_name: profile?.name })
      const fresh = await loadAll()
      openProduct(selected, fresh)
      setMsg({ ok: true, text: 'Saved — ' + summary.length + ' change' + (summary.length === 1 ? '' : 's') + '.' })
    } catch (e) {
      setMsg({ ok: false, text: 'Save failed: ' + (e.message || e) + ' — nothing after the error was saved. Reload to see the current recipe.' })
    }
    setSaving(false)
  }

  function switchProduct(code) {
    if (dirty && !window.confirm('You have unsaved changes to ' + selected + '. Discard them?')) return
    openProduct(code)
  }

  if (!isAdmin) return <div className="page-body"><div className="card">Admins only.</div></div>

  return (
    <div>
      <div className="page-header">
        <div><h2>RECIPES</h2><p>Bill of materials — what each product uses</p></div>
      </div>
      <div className="page-body">
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 320px) 1fr', gap: 16, alignItems: 'start' }}>

          {/* Product list */}
          <div className="card" style={{ padding: 12 }}>
            <input style={sel} placeholder="Search product..." value={search} onChange={e => setSearch(e.target.value)} />
            <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, color: 'var(--ink3)', margin: '8px 2px' }}>
              <input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)} /> Only products with no recipe
            </label>
            {loading ? <div style={{ padding: 20, textAlign: 'center', color: 'var(--ink3)' }}>Loading...</div> : (
              <div style={{ maxHeight: '70vh', overflowY: 'auto' }}>
                {filtered.map(p => (
                  <div key={p.code} onClick={() => switchProduct(p.code)}
                    style={{ padding: '8px 10px', borderRadius: 6, cursor: 'pointer', marginBottom: 2, background: selected === p.code ? 'var(--green-l)' : 'transparent', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--kk-green)' }}>{p.code}</div>
                      <div style={{ fontSize: 11, color: 'var(--ink3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</div>
                    </div>
                    <span style={{ fontSize: 11, color: bomCount[p.code] ? 'var(--ink3)' : '#C62828', whiteSpace: 'nowrap' }}>{bomCount[p.code] ? bomCount[p.code] + ' items' : 'none'}</span>
                  </div>
                ))}
                {filtered.length === 0 && <div style={{ padding: 12, fontSize: 12, color: 'var(--ink3)' }}>No products</div>}
              </div>
            )}
          </div>

          {/* Recipe editor */}
          <div className="card">
            {!product ? <div style={{ color: 'var(--ink3)', fontSize: 13 }}>Pick a product on the left to see or change its recipe.</div> : (<>
              <div className="card-title" style={{ marginBottom: 8 }}>
                <span><span className="code-tag">{product.code}</span> <span style={{ textTransform: 'none', letterSpacing: 0, color: 'var(--ink)', fontSize: 14 }}>{product.name}</span></span>
                {dirty && <span className="badge badge-amber">Unsaved</span>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink3)', marginBottom: 12 }}>
                {isSlab
                  ? <>Quantities are per <strong>1 gram</strong> of finished slab (one slab ≈ {SLAB_WEIGHT_G[selected]} g).</>
                  : <>Quantities are for <strong>1 unit</strong> of {product.name}.</>}
              </div>

              {selected === CUSTOM_CAKE_CODE && (
                <div style={{ background: 'var(--amber-l)', borderRadius: 6, padding: '8px 12px', fontSize: 12, marginBottom: 12 }}>
                  Cakes don't use a recipe here — slabs, filling and frosting are deducted from the cake options picked in Production.
                </div>
              )}

              <div className="table-wrap">
                <table>
                  <thead><tr><th>Ingredient</th><th>Type</th><th style={{ width: 120 }}>Qty</th><th style={{ width: 90 }}>Unit</th><th style={{ width: 40 }}></th></tr></thead>
                  <tbody>
                    {lines.length === 0 && <tr><td colSpan={5} style={{ textAlign: 'center', padding: 20, color: 'var(--ink3)' }}>No ingredients yet</td></tr>}
                    {lines.map((l, idx) => {
                      const known = l.is_wip ? wipCodes.has(l.ingredient.toLowerCase()) : rmNames.has(l.ingredient.toLowerCase())
                      const changed = l.id && (num(l.qty) !== num(l.orig.qty_per_unit) || l.unit !== (l.orig.unit || 'g'))
                      return (
                        <tr key={l.id || 'new' + idx} style={{ background: !l.id ? '#F1F8E9' : changed ? '#FFF8E1' : '' }}>
                          <td>
                            <div style={{ fontWeight: 500 }}>{l.is_wip ? (wipCodes.get(l.ingredient.toLowerCase())?.name || l.ingredient) : l.ingredient}</div>
                            {l.is_wip && <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--ink3)' }}>{l.ingredient}</div>}
                            {!known && <div style={{ fontSize: 10, color: '#C62828' }}>Not found in {l.is_wip ? 'WIP products' : 'raw materials'} — won't deduct</div>}
                            {l.brokenRm && known && <div style={{ fontSize: 10, color: '#9E5A3E' }}>Currently skipped by Production — saving fixes it</div>}
                          </td>
                          <td><span className={'badge ' + (l.is_wip ? 'badge-blue' : 'badge-green')}>{l.is_wip ? 'WIP' : 'Raw'}</span></td>
                          <td><input type="number" step="any" min="0" style={sel} value={l.qty} onChange={e => updateLine(idx, 'qty', e.target.value)} /></td>
                          <td><select style={sel} value={l.unit} onChange={e => updateLine(idx, 'unit', e.target.value)}>
                            {[...new Set([...UNITS, l.unit])].map(u => <option key={u} value={u}>{u}</option>)}
                          </select></td>
                          <td><button className="btn btn-sm btn-secondary" title="Remove" onClick={() => removeLine(idx)} style={{ color: 'var(--red)' }}>✕</button></td>
                        </tr>
                      )
                    })}
                    {/* Add line */}
                    <tr>
                      <td colSpan={2}>
                        <select style={sel} value={newLine.ingredient} onChange={e => pickNewIngredient(e.target.value)}>
                          <option value="">+ Add ingredient...</option>
                          <optgroup label="Raw materials">
                            {rms.map(r => <option key={'R' + r.name} value={'R:' + r.name}>{r.name}</option>)}
                          </optgroup>
                          <optgroup label="WIP (slabs, frostings, jams...)">
                            {products.filter(p => p.category === 'WIP').map(p => <option key={'W' + p.code} value={'W:' + p.code}>{p.name} ({p.code})</option>)}
                          </optgroup>
                        </select>
                      </td>
                      <td><input type="number" step="any" min="0" style={sel} placeholder="Qty" value={newLine.qty} onChange={e => setNewLine(n => ({ ...n, qty: e.target.value }))} onKeyDown={e => e.key === 'Enter' && addLine()} /></td>
                      <td><select style={sel} value={newLine.unit} onChange={e => setNewLine(n => ({ ...n, unit: e.target.value }))}>{UNITS.map(u => <option key={u}>{u}</option>)}</select></td>
                      <td><button className="btn btn-sm btn-green" onClick={addLine}>Add</button></td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 14 }}>
                <button className="btn btn-green" disabled={!dirty || saving} onClick={save}>{saving ? 'Saving...' : 'Save recipe'}</button>
                <button className="btn btn-secondary" disabled={!dirty || saving} onClick={() => openProduct(selected)}>Discard changes</button>
                {msg && <span style={{ fontSize: 12, color: msg.ok ? 'var(--kk-green)' : 'var(--red)' }}>{msg.text}</span>}
              </div>
            </>)}
          </div>
        </div>
      </div>
    </div>
  )
}
