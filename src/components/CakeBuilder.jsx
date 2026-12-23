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
// in CakeBuilder (pickCake). Choosing it starts on the first cake of the menu.
export const ONE_CAKE_VALUE = CAKE_VALUE + CAKE_MENU[0].key
export const oneCakeSelectValue = code => parseCake(code) ? ONE_CAKE_VALUE : (code || '')

// The choices for one cake, limited to what is on the menu (lib/cakes.js); a
// custom cake can have any slab, size, filling and frosting. A
// choice with only one option is shown as text. `pickCake` adds the cake itself
// as a dropdown; `stock` (optional) is how many of exactly this cake are in stock.
export default function CakeBuilder({ code, onChange, stock, pickCake }) {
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
        {pickCake && pick('Cake', 'key', [...CAKE_MENU.map(x => [x.key, x.name]), [c.cake.custom ? c.key : 'XV', 'Mix your own (pick everything)']])}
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
