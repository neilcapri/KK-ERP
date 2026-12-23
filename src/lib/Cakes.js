// Whole cakes: the cake menu, and how each cake becomes a stock item.
//
// Every choice on the menu (cake + size + filling + frosting) is its own product
// with its own stock, price and recipe. It is created the first time it is made,
// ordered or scheduled, through the database function kk_ensure_cake
// (cakes_setup.sql). After that it is an ordinary product everywhere.
//
// The code spells it out: CK + size + layers - cake - filling - frosting.
// CK62-CR-RJ-GA = 6", 2 layers, Chocolate Raspberry, raspberry, ganache.
import { supabase } from './supabase'

export const CUSTOM_CAKE_CODE = 'CSTCK' // old shared cake line, kept for past entries only

// `wip` = the item in Inventory > Cake Slabs that gets deducted.
const SLABS = {
  vanilla: { name: 'Vanilla', 6: 'WIPPVCKE6', 9: 'WIPPVCKE9' },
  chocolate: { name: 'Chocolate', 6: 'WIPPCCKE6', 9: 'WIPPCCKE9' },
  klr: { name: 'Keto Lemon Raspberry', 6: 'WIPKLRCKE6', 9: 'WIPKLRCKE9' },
  ketoChoc: { name: 'Keto Chocolate', 6: 'WIPKCCKE6', 9: 'WIPKCCKE9' },
  ketoVan: { name: 'Keto Vanilla', 6: 'WIPkVCKE6', 9: 'WIPKVCKE9' },
  vegan: { name: 'Vegan Chocolate', 6: 'WIPVCCKE6', 9: 'WIPVCCKE9' },
}
// A filling made of two items uses half of each.
export const CAKE_FILLINGS = {
  NF: { name: 'No filling', wips: [] },
  SJ: { name: 'Strawberry', wips: ['WIPPSJAM'] },
  RJ: { name: 'Raspberry', wips: ['WIPPRJAM'] },
  BJ: { name: 'Blueberry', wips: ['WIPPBJAM'] },
  LC: { name: 'Lemon Curd', wips: ['WIPLECURD'] },
  RL: { name: 'Raspberry + Lemon Curd', wips: ['WIPPRJAM', 'WIPLECURD'] },
  SR: { name: 'Strawberry + Raspberry', wips: ['WIPPSJAM', 'WIPPRJAM'] },
  GA: { name: 'Chocolate Ganache', wips: ['WIPPGANACHE'] },
  HZ: { name: 'Hazelnut Spread', wips: ['WIPNotella'] },
  HB: { name: 'Hazelnut Spread + Hazelnut Buttercream', wips: ['WIPNotella', 'WIPHZBC'] },
  // Truffle cake has no frosting: the truffle cream fills and covers it, so it
  TR: { name: 'Truffle', wips: ['WIPTRCR'], coversCake: true },
  KJ: { name: 'Keto Raspberry Jam', wips: ['WIPKJAM'] },
}
export const CAKE_FROSTINGS = {
  MS: { name: 'Paleo Maple Sugar', wip: 'WIPPFROST' },
  BM: { name: 'Butter Maple Sugar', wip: 'WIPBMFROST' },
  GA: { name: 'Chocolate Ganache', wip: 'WIPPGANACHE' },
  VB: { name: 'Vanilla Buttercream', wip: 'WIPVBCREAM' },
  KF: { name: 'Regular Keto Frosting', wip: 'WIPKFROST' },
  BK: { name: 'Butter Keto Frosting', wip: 'WIPBKFROST' },
  NO: { name: 'No frosting', wip: null },
}

// ── The menu ── the first size, filling and frosting is the default.
const STD = ['62', '63', '92', '93'] // size + layers
export const CAKE_MENU = [
  { key: 'VS', name: 'Vanilla Strawberry Cake', slabs: ['vanilla'], sizes: STD, fillings: ['SJ'], frostings: ['MS', 'GA', 'BM'] },
  { key: 'VR', name: 'Vanilla Raspberry Cake', slabs: ['vanilla'], sizes: STD, fillings: ['RJ'], frostings: ['MS', 'BM'] },
  { key: 'VB', name: 'Vanilla Blueberry Cake', slabs: ['vanilla'], sizes: STD, fillings: ['BJ'], frostings: ['MS', 'BM'] },
  { key: 'LR', name: 'Lemon Raspberry Cake', slabs: ['vanilla'], sizes: STD, fillings: ['LC', 'RL'], frostings: ['MS', 'BM'] },
  { key: 'LA', name: 'Paleo Lamington Cake', slabs: ['vanilla'], sizes: STD, fillings: ['SR'], frostings: ['MS'] },
  { key: 'CV', name: 'Classic Vanilla Cake', slabs: ['vanilla'], sizes: STD, fillings: ['NF'], frostings: ['MS', 'BM'] },
  { key: 'CC', name: 'Classic Chocolate Cake', slabs: ['chocolate'], sizes: STD, fillings: ['GA'], frostings: ['MS', 'BM', 'VB', 'GA'] },
  { key: 'CH', name: 'Chocolate Hazelnut Cake', slabs: ['chocolate'], sizes: STD, fillings: ['HZ'], frostings: ['GA'] },
  { key: 'CR', name: 'Chocolate Raspberry Cake', slabs: ['chocolate'], sizes: STD, fillings: ['RJ'], frostings: ['MS', 'BM', 'GA'] },
  { key: 'CS', name: 'Chocolate Strawberry Cake', slabs: ['chocolate'], sizes: STD, fillings: ['SJ'], frostings: ['MS', 'BM', 'GA'] },
  { key: 'CM', name: 'Chocolate Mocha Cake', slabs: ['chocolate'], sizes: STD, fillings: ['NF'], frostings: ['MS', 'BM'] },
  { key: 'CT', name: 'Chocolate Truffle Cake', slabs: ['chocolate'], sizes: STD, fillings: ['TR'], frostings: ['NO'] },
  { key: 'HR', name: 'Hazelnut Royale Cake', slabs: ['chocolate', 'vanilla'], sizes: ['64', '94'], fillings: ['HB'], frostings: ['GA'] },
  { key: 'KR', name: 'Keto Lemon Raspberry Cake', slabs: ['klr'], sizes: STD, fillings: ['KJ'], frostings: ['KF', 'BK'] },
  { key: 'KO', name: 'Keto Classic Chocolate Cake', slabs: ['ketoChoc'], sizes: STD, fillings: ['NF'], frostings: ['KF', 'BK'] },
  { key: 'KN', name: 'Keto Classic Vanilla Cake', slabs: ['ketoVan'], sizes: STD, fillings: ['NF'], frostings: ['KF', 'BK'] },
  { key: 'VD', name: 'Vegan Double Chocolate Cake', slabs: ['vegan'], sizes: STD, fillings: ['GA'], frostings: ['GA'] },
]
// Custom cake: any slab, size, filling and frosting. One entry per slab so the
// slab is part of the code; the dropdown shows them as a single "Custom cake".
const ANY = { sizes: ['62', '63', '64', '92', '93', '94'], fillings: Object.keys(CAKE_FILLINGS), frostings: Object.keys(CAKE_FROSTINGS), custom: true }
export const CUSTOM_CAKES = [
  { key: 'XV', name: 'Custom Vanilla Cake', slabs: ['vanilla'], ...ANY },
  { key: 'XC', name: 'Custom Chocolate Cake', slabs: ['chocolate'], ...ANY },
  { key: 'XM', name: 'Custom Chocolate & Vanilla Cake', slabs: ['chocolate', 'vanilla'], ...ANY, sizes: ['62', '64', '92', '94'] },
  { key: 'XL', name: 'Custom Keto Lemon Raspberry Cake', slabs: ['klr'], ...ANY },
  { key: 'XK', name: 'Custom Keto Chocolate Cake', slabs: ['ketoChoc'], ...ANY },
  { key: 'XN', name: 'Custom Keto Vanilla Cake', slabs: ['ketoVan'], ...ANY },
  { key: 'XG', name: 'Custom Vegan Chocolate Cake', slabs: ['vegan'], ...ANY },
]
const ALL_CAKES = [...CAKE_MENU, ...CUSTOM_CAKES]
export const sizeLabel = s => s[0] + '" - ' + s[1] + ' layers'
export const slabLabel = cake => cake.slabs.map(x => SLABS[x].name).join(' & ')

export function parseCake(code) {
  const m = /^CK([69][234])-([A-Z]{2})-([A-Z]{2})-([A-Z]{2})$/.exec(code || '')
  const cake = m && ALL_CAKES.find(c => c.key === m[2])
  if (!cake || !cake.sizes.includes(m[1]) || !cake.fillings.includes(m[3]) || !cake.frostings.includes(m[4])) return null
  return { cake, key: m[2], size: m[1], filling: m[3], frosting: m[4] }
}
export const isBuiltCake = code => !!parseCake(code)
// Anything that isn't on the menu for this cake falls back to its default.
export function cakeCode({ key, size, filling, frosting }) {
  const c = ALL_CAKES.find(x => x.key === key)
  const ok = (list, v) => list.includes(v) ? v : list[0]
  return 'CK' + ok(c.sizes, size) + '-' + key + '-' + ok(c.fillings, filling) + '-' + ok(c.frostings, frosting)
}
// A custom cake that is really one on the menu is saved as the menu cake, so the
// same cake never has two stock lines. (Mocha is left out: it has the same parts
// as a plain chocolate cake but isn't one.) Used when saving, not while picking.
export function menuCode(code) {
  const c = parseCake(code)
  if (!c?.cake.custom) return code
  const hit = CAKE_MENU.find(m => m.key !== 'CM' && m.slabs.join() === c.cake.slabs.join() && m.sizes.includes(c.size) && m.fillings.includes(c.filling) && m.frostings.includes(c.frosting))
  return hit ? cakeCode({ ...c, key: hit.key }) : code
}
export function cakeName(code) {
  const c = parseCake(code)
  if (!c) return code
  const extra = []
  if (c.cake.fillings.length > 1) extra.push(CAKE_FILLINGS[c.filling].name)
  if (c.cake.frostings.length > 1) extra.push(CAKE_FROSTINGS[c.frosting].name)
  return c.cake.name + ' ' + c.size[0] + '" ' + c.size[1] + '-layer' + (extra.length ? ' (' + extra.join(', ') + ')' : '')
}

// Starting price of a new cake, by size and layers. Once a cake exists its price
// is on the product and can be changed in Costing.
const CAKE_PRICE = { '62': 15, '63': 20, '64': 30, '92': 20, '93': 30, '94': 40 }
export const cakePrice = code => { const c = parseCake(code); return c ? CAKE_PRICE[c.size] : 0 }

// What one cake uses. Frosting: 6" 250g / 9" 500g for 2 layers, plus half that
// per extra layer. Filling: 6" 150g / 9" 250g. A cake with two slabs uses the
// layers evenly. An item used twice (ganache filling and frosting) is one line.
export function cakeRecipe(code) {
  const c = parseCake(code)
  if (!c) return []
  const nine = c.size[0] === '9', layers = parseInt(c.size[1]), base = nine ? 500 : 250
  const frostingG = base + (layers - 2) * base / 2
  const filling = CAKE_FILLINGS[c.filling], frosting = CAKE_FROSTINGS[c.frosting]
  const lines = {}
  const add = (wip, qty, unit) => {
    if (lines[wip]) lines[wip].qty_per_unit += qty
    else lines[wip] = { rm_name: wip, wip_code: wip, component_type: 'wip', qty_per_unit: qty, unit }
  }
  c.cake.slabs.forEach(x => add(SLABS[x][c.size[0]], layers / c.cake.slabs.length, 'ea'))
  filling.wips.forEach(w => add(w, (filling.coversCake && !frosting.wip ? frostingG : nine ? 250 : 150) / filling.wips.length, 'g'))
  if (frosting.wip) add(frosting.wip, frostingG, 'g')
  return Object.values(lines)
}

// Creates the product and recipe for any of these codes that is a cake and isn't
// in the system yet. Does nothing for other products. Throws if it can't, so
// call it BEFORE saving anything that uses the code.
export async function ensureCakes(codes) {
  for (const code of new Set(codes.filter(isBuiltCake))) {
    const { error } = await supabase.rpc('kk_ensure_cake', { p_code: code, p_name: cakeName(code), p_price: cakePrice(code), p_recipe: cakeRecipe(code) })
    if (error) throw new Error(/Could not find the function|does not exist/i.test(error.message) ? 'Run cakes_setup.sql in Supabase first.' : error.message)
  }
}

// ── Lists ──
// Belongs in Inventory's Whole Cakes tab and on the order sheet's Whole Cakes
// tab. The retail cakes (KCCKE, KLRCKE, TRFC) stay with the retail products.
export const isWholeCake = code => isBuiltCake(code) || code === 'VDCCKE' || code === 'KVCKE' || code === CUSTOM_CAKE_CODE
// A combination that was made before but has none in stock now — normal, so it
// is left out of stock lists and out-of-stock alerts.
export const isSoldOutCake = p => isBuiltCake(p.code) && !(parseFloat(p.units) || 0)

// ── Product dropdowns ──
// Each cake on the menu is one entry; CakeBuilder then shows its choices. These
// translate between the dropdown's value and the product code.
export const CAKE_VALUE = 'CAKE:'
export const CUSTOM_VALUE = CAKE_VALUE + 'CUSTOM'
export const productSelectValue = code => { const c = parseCake(code); return c ? (c.cake.custom ? CUSTOM_VALUE : CAKE_VALUE + c.key) : (code || '') }
export function codeFromSelect(value, currentCode) {
  if (!value.startsWith(CAKE_VALUE)) return value
  const cur = parseCake(currentCode) // keep the size when switching cakes
  return cakeCode({ key: value === CUSTOM_VALUE ? 'XV' : value.slice(CAKE_VALUE.length), size: cur?.size, frosting: cur?.frosting })
}

// Two older products that are now on the menu (merged by retire_old_cakes.sql).
export const MERGED_CAKES = { VDCCKE: 'CK62-VD-GA-GA', KVCKE: 'CK62-KN-NF-KF' }

// Orders taken under the old shared code only describe the cake in their notes,
// e.g. 'Chocolate Raspberry Cake — Chocolate slab, 9" size, 3 layers, Raspberry
// Jam filling, Chocolate Ganache frosting | message'. Returns the line under the
// real cake (price unchanged), or as it was if it isn't exactly on the menu.
export function upgradeOldCake(item) {
  const merged = MERGED_CAKES[item.product_code]
  if (merged) return { ...item, product_code: merged, product_name: cakeName(merged) }
  if (item.product_code !== CUSTOM_CAKE_CODE) return item
  const [spec, ...rest] = String(item.notes || '').split(' | ')
  const cake = CAKE_MENU.find(c => spec.startsWith(c.name + ' — ') || spec.startsWith('Custom Cake (' + c.name.replace(/ Cake$/, '') + ') — '))
  if (!cake) return item
  const size = (/([69])" size/.exec(spec)?.[1] || '') + (/([234]) layers/.exec(spec)?.[1] || '')
  const frosting = cake.key === 'CT' ? 'NO' : spec.includes('Ganache') ? 'GA' : spec.includes('Maple Sugar') ? 'MS' : ''
  if (!cake.sizes.includes(size) || !cake.frostings.includes(frosting)) return item
  const code = cakeCode({ key: cake.key, size, frosting })
  return { ...item, product_code: code, product_name: cakeName(code), notes: rest.join(' | ') }
}
