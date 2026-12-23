import { CAKE_MENU, CUSTOM_CAKES, CUSTOM_VALUE, CAKE_FILLINGS, CAKE_FROSTINGS, CAKE_VALUE, parseCake, cakeCode, cakeName, sizeLabel, slabLabel } from '../lib/cakes'

// The "Whole cakes" part of the Orders product dropdown: every cake by name.
export function CakeOptions() {
  return (
    <optgroup label="Whole cakes">
      {CAKE_MENU.map(c => <option key={c.key} value={CAKE_VALUE + c.key}>{c.name}</option>)}
      <option value={CUSTOM_VALUE}>Custom cake (pick everything)</option>
    </optgroup>
  )
}

// Production lists all cakes as one "Custom Cake" entry; the cake itself is picked
// in CakeForm. Choosing it starts on the first cake of the menu.
export const ONE_CAKE_VALUE = CAKE_VALUE + CAKE_MENU[0].key
export const oneCakeSelectValue = code => parseCake(code) ? ONE_CAKE_VALUE : (code || '')

// The choices for one cake, limited to what is on the menu (lib/cakes.js); a
// custom cake can have any slab, size, filling and frosting. A
// choice with only one option is shown as text. `stock` (optional) is how many of exactly this cake are in stock.
export default function CakeBuilder({ code, onChange, stock }) {
  const c = parseCake(code)
  if (!c) return null
  const sel = { padding: '8px 10px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--ink)', width: '100%' }
  const pick = (label, field, options) => (
    <label key={label} style={{ flex: '1 1 140px', fontSize: 10, color: 'var(--ink3)' }}>
      {label}
      {options.length > 1
        ? <select aria-label={label} style={sel} value={c[field]} onChange={e => onChange(cakeCode({ ...c, [field]: e.target.value }))}>
            {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
          </select>
        : <div style={{ fontSize: 12, color: 'var(--ink)', padding: '8px 0' }}>{options[0][1]}</div>}
    </label>
  )
  return (
    <div style={{ width: '100%', background: '#fff', border: '1px dashed var(--kk-peach)', borderRadius: 6, padding: 10, marginBottom: 10 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {pick('Size', 'size', c.cake.sizes.map(x => [x, sizeLabel(x)]))}
        {pick('Frosting', 'frosting', c.cake.frostings.map(x => [x, CAKE_FROSTINGS[x].name]))}
        {pick('Filling', 'filling', c.cake.fillings.map(x => [x, CAKE_FILLINGS[x].name]))}
        {c.cake.custom ? pick('Slab', 'key', CUSTOM_CAKES.map(x => [x.key, slabLabel(x)])) : pick('Slab', 'slab', [['', slabLabel(c.cake)]])}
      </div>
      <div style={{ marginTop: 8, fontSize: 11, color: 'var(--ink2)' }}>
        <strong>{cakeName(code)}</strong>{stock !== undefined ? ' · ' + (parseFloat(stock) || 0) + ' in stock' : ''}
      </div>
    </div>
  )
}

// The same choices as a full-size form (Production, schedule, Inventory): Cake on
// top, then Slab / Size, Layers / Frosting, and Filling. Anything the cake fixes
// shows as already selected. `children` goes at the bottom of the box.
export function CakeForm({ code, onChange, stock, children }) {
  const c = parseCake(code)
  if (!c) return null
  const style = { width: '100%', padding: '12px 14px', fontSize: '14px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--ink)', fontFamily: 'var(--mono)', cursor: 'pointer', height: '48px' }
  const set = changes => onChange(cakeCode({ ...c, ...changes }))
  const pick = (label, value, options, onPick) => (
    <>
      <label>{label}</label>
      <select aria-label={label} style={style} value={value} onChange={e => onPick(e.target.value)}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </>
  )
  const inches = [...new Set(c.cake.sizes.map(x => x[0]))]
  const layers = c.cake.sizes.filter(x => x[0] === c.size[0]).map(x => x[1])
  const cakes = [...CAKE_MENU.map(x => [x.key, x.name]), [c.cake.custom ? c.key : 'XV', 'Mix your own (pick everything)']]
  const slabs = c.cake.custom ? CUSTOM_CAKES.map(x => [x.key, slabLabel(x)]) : [[c.key, slabLabel(c.cake)]]
  return (
    <div style={{ background: '#fff', border: '1px dashed var(--kk-peach)', borderRadius: 6, padding: 10, marginBottom: 14 }}>
      <div style={{ fontSize: 10, letterSpacing: 1.5, textTransform: 'uppercase', color: 'var(--ink3)', marginBottom: 8 }}>Which cake</div>
      <div className="field" style={{ marginBottom: 8 }}>{pick('Cake', c.key, cakes, v => set({ key: v }))}</div>
      <div className="field-row" style={{ marginBottom: 8 }}>
        <div className="field" style={{ margin: 0 }}>{pick('Slab', c.key, slabs, v => set({ key: v }))}</div>
        <div className="field" style={{ margin: 0 }}>{pick('Size', c.size[0], inches.map(x => [x, x + '"']), v => set({ size: v + c.size[1] }))}</div>
      </div>
      <div className="field-row" style={{ marginBottom: 0 }}>
        <div className="field" style={{ margin: 0 }}>{pick('Layers', c.size[1], layers.map(x => [x, x + ' layers']), v => set({ size: c.size[0] + v }))}</div>
        <div className="field" style={{ margin: 0 }}>{pick('Frosting', c.frosting, c.cake.frostings.map(x => [x, CAKE_FROSTINGS[x].name]), v => set({ frosting: v }))}</div>
      </div>
      <div className="field" style={{ margin: '8px 0 0' }}>{pick('Filling', c.filling, c.cake.fillings.map(x => [x, CAKE_FILLINGS[x].name]), v => set({ filling: v }))}</div>
      <div style={{ marginTop: 10, fontSize: 11, color: 'var(--ink3)' }}>
        <div><strong>{cakeName(code)}</strong>{stock !== undefined ? ' · ' + (parseFloat(stock) || 0) + ' in stock' : ''}</div>
        {children}
      </div>
    </div>
  )
}
