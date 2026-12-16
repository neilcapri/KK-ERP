import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { PACK_SIZE, loadProductConfig } from '../lib/productConfig'

// Pack sizes used to be a hand-kept copy of the PACK_SIZE map in Production.jsx here,
// which kept drifting (missing POS/PGCo/KSCo/WSBIS/COBIS/BAGL/PRMNTBG... each time one
// was added elsewhere, inflating Production/Dispatch Value on the Dashboard vs the
// per-day value in Production > History). They now come from the products table
// (units_per_pack) via lib/productConfig.js — the same single source every page uses.
// Still unverified — ask before assuming these are 1: NALCO-S, NALCO-D (private
// label "Single"/"Double" — pack size unclear), CCB (Chocolate Cinnamon Bark),
// CCBS (Chocolate Coconut Bliss Squares).

function sellableQty(code, units) {
  const ps = PACK_SIZE[code]
  if (!ps || !units) return units
  return Math.round(units / ps)
}

// Local (Toronto) YYYY-MM-DD. toISOString() is UTC, which rolls over to
// tomorrow after ~7pm and shifts every range by a day.
function localDate(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// Local midnight / end-of-day for a YYYY-MM-DD, as a UTC ISO timestamp,
// for filtering timestamptz columns like time_entries.clock_in.
function localDayStartISO(dateStr) { return new Date(dateStr + 'T00:00:00').toISOString() }
function localDayEndISO(dateStr)   { return new Date(dateStr + 'T23:59:59.999').toISOString() }

// A shift still open after this many hours is almost certainly a forgotten
// clock-out — stop counting it so it doesn't inflate the live total.
const MAX_OPEN_SHIFT_HOURS = 12

function openShiftHours(clockIn, nowMs) {
  const hrs = (nowMs - new Date(clockIn).getTime()) / 3600000
  return Math.max(0, Math.min(MAX_OPEN_SHIFT_HOURS, hrs))
}

function getRange(period, customDate) {
  if (customDate) {
    return { start: customDate, end: customDate }
  }
  const now = new Date()
  if (period === 'day') {
    const today = localDate(now)
    return { start: today, end: today }
  }
  if (period === 'week') {
    // KK week runs Saturday → Friday. Days back to the most recent Saturday:
    // Sat=0, Sun=1, Mon=2 … Fri=6
    const daysSinceSat = (now.getDay() + 1) % 7
    const saturday = new Date(now)
    saturday.setDate(now.getDate() - daysSinceSat)
    saturday.setHours(0,0,0,0)
    return { start: localDate(saturday), end: localDate(now) }
  }
  if (period === 'month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1)
    return { start: localDate(start), end: localDate(now) }
  }
}

export default function LabourVsProduction() {
  const [period, setPeriod] = useState('week')
  const [customDate, setCustomDate] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [now, setNow] = useState(Date.now())

  useEffect(() => { load(period, customDate) }, [period, customDate])

  // Tick every 30s so labour cost for people still clocked in keeps adding up.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(t)
  }, [])

  async function load(p, cd) {
    setLoading(true)
    try {
      await loadProductConfig()
      const { start, end } = getRange(p, cd || null)

      // ── 1. Labour cost ──
      const { data: entries } = await supabase
        .from('time_entries')
        .select('employee_id, hours_worked, clock_in, clock_out')
        .gte('clock_in', localDayStartISO(start))
        .lte('clock_in', localDayEndISO(end))

      // Finished shifts use hours_worked (set at clock-out). Shifts with no
      // clock-out yet are kept as a list and counted live at render time.
      let closedCost = 0, closedHours = 0
      const openShifts = []
      if (entries?.length) {
        const empIds = [...new Set(entries.map(e => e.employee_id))]
        const { data: emps } = await supabase.from('employees').select('id, hourly_rate').in('id', empIds)
        const rateMap = {}
        ;(emps || []).forEach(e => { rateMap[e.id] = parseFloat(e.hourly_rate) || 0 })
        entries.forEach(e => {
          const rate = rateMap[e.employee_id] || 0
          if (!e.clock_out) {
            openShifts.push({ clock_in: e.clock_in, rate })
            return
          }
          const hours = parseFloat(e.hours_worked) || 0
          closedHours += hours
          closedCost += hours * rate
        })
      }

      // ── 2. Production value ──
      const { data: prods } = await supabase
        .from('productions')
        .select('product_code, output_units, date, value_override')
        .gte('date', start)
        .lte('date', end)

      let prodValue = 0, totalUnits = 0
      if (prods?.length) {
        const codes = [...new Set(prods.map(p => p.product_code))]
        const { data: products } = await supabase.from('products').select('code, price_per_pack, production_value').in('code', codes)
        const priceMap = {}
        ;(products || []).forEach(p => { priceMap[p.code] = p.production_value != null ? parseFloat(p.production_value) : (parseFloat(p.price_per_pack) || 0) })
        prods.forEach(p => {
          totalUnits += p.output_units || 0
          // Custom Cake's price varies by size/layers — its real per-batch value is
          // stored directly on the entry (value_override) rather than a single
          // fixed price on the product row. Prefer it whenever it's set.
          if (p.value_override != null) {
            prodValue += parseFloat(p.value_override) || 0
          } else {
            const packs = sellableQty(p.product_code, p.output_units)
            prodValue += packs * (priceMap[p.product_code] || 0)
          }
        })
      }

      // ── 3. Dispatch value ──
      const { data: dispatches } = await supabase
        .from('dispatches')
        .select('id')
        .gte('date', start)
        .lte('date', end)

      let dispatchValue = 0
      if (dispatches?.length) {
        const ids = dispatches.map(d => d.id)
        const { data: dispItems } = await supabase
          .from('dispatch_items')
          .select('product_code, qty, dispatch_type, units_dispatched')
          .in('dispatch_id', ids)

        if (dispItems?.length) {
          const dcodes = [...new Set(dispItems.map(i => i.product_code))]
          const { data: dprods } = await supabase.from('products').select('code, price_per_pack').in('code', dcodes)
          const dpriceMap = {}
          ;(dprods || []).forEach(p => { dpriceMap[p.code] = p.price_per_pack || 0 })
          dispItems.forEach(item => {
            // Bug fix (2026-09-25): this used to force EVERY 'bulk' line to
            // count as exactly 1 unit regardless of the actual quantity
            // dispatched, so e.g. 10 bulk bars dispatched showed the same
            // dollar value as 1 — badly undercounting Dispatch Value/Packing
            // Value for any bulk-type line with qty > 1. item.qty already
            // holds the real dispatched quantity for every dispatch_type
            // (pack, bulk, and slice alike — see calcUnits/saveManual above),
            // so just use it directly; sellableQty() stays only as a fallback
            // for old rows that predate qty being stored.
            const packs = item.qty || sellableQty(item.product_code, item.units_dispatched)
            dispatchValue += packs * (dpriceMap[item.product_code] || 0)
          })
        }
      }

      // ── 4. Packing value (auto-packing runs for dispatch) ──
      const { data: packRuns } = await supabase
        .from('packing_runs')
        .select('product_code, packs_produced')
        .gte('date', start)
        .lte('date', end)
        .eq('notes', 'Auto-packed for dispatch')

      let packingValue = 0
      if (packRuns?.length) {
        const pcodes = [...new Set(packRuns.map(r => r.product_code))]
        const { data: pprods } = await supabase.from('products').select('code, price_per_pack').in('code', pcodes)
        const ppriceMap = {}
        ;(pprods || []).forEach(p => { ppriceMap[p.code] = p.price_per_pack || 0 })
        packRuns.forEach(r => {
          packingValue += (r.packs_produced || 0) * (ppriceMap[r.product_code] || 0)
        })
      }

      setData({ closedCost, closedHours, openShifts, prodValue, totalUnits, dispatchValue, packingValue })
      setNow(Date.now())
    } catch(e) { console.error(e) }
    setLoading(false)
  }

  // Live labour = finished shifts + time so far on open shifts
  let view = null
  if (data) {
    let liveHours = 0, liveCost = 0
    data.openShifts.forEach(sh => {
      const h = openShiftHours(sh.clock_in, now)
      liveHours += h
      liveCost += h * sh.rate
    })
    const labourCost = data.closedCost + liveCost
    const totalHours = data.closedHours + liveHours
    const ratio = labourCost > 0 && data.prodValue > 0 ? (labourCost / data.prodValue * 100) : 0
    view = { ...data, labourCost, totalHours, ratio, onClock: data.openShifts.length }
  }

  const btnStyle = (active) => ({
    padding: '4px 12px', borderRadius: 20, border: '1px solid var(--border)', cursor: 'pointer',
    fontSize: 11, fontFamily: 'var(--display)', letterSpacing: 0.5,
    background: active ? 'var(--kk-green)' : 'var(--surface)',
    color: active ? 'var(--kk-cream)' : 'var(--ink3)',
    fontWeight: active ? 600 : 400,
  })

  const box = (label, value, sub, color) => (
    <div style={{ background: 'var(--surface2)', borderRadius: 6, padding: '12px 16px' }}>
      <div style={{ fontSize: 9, letterSpacing: 2, color: 'var(--ink3)', textTransform: 'uppercase', fontFamily: 'var(--display)', marginBottom: 4 }}>{label}</div>
      <div style={{ fontFamily: 'var(--display)', fontSize: 26, fontWeight: 800, color, lineHeight: 1 }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--ink3)', marginTop: 4 }}>{sub}</div>}
    </div>
  )

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
        <div className="card-title" style={{ margin: 0 }}>💰 Operations Summary</div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {[['day','Today'],['week','This Week'],['month','This Month']].map(([key,label]) => (
            <button key={key} style={btnStyle(period === key && !customDate)} onClick={() => { setPeriod(key); setCustomDate('') }}>{label}</button>
          ))}
          <input
            type="date"
            value={customDate}
            onChange={e => { setCustomDate(e.target.value); setPeriod('') }}
            style={{ padding: '4px 8px', borderRadius: 20, border: '1px solid var(--border)', fontSize: 11, fontFamily: 'var(--mono)', background: customDate ? 'var(--kk-green)' : 'var(--surface)', color: customDate ? 'var(--kk-cream)' : 'var(--ink3)', cursor: 'pointer', outline: 'none' }}
          />
        </div>
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: 20, color: 'var(--ink3)' }}>Loading...</div>
      ) : !view ? null : (
        <div>
          {/* 5 boxes */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 10, marginBottom: 16 }}>
            {box('Labour Cost', '$' + view.labourCost.toFixed(0),
              view.totalHours.toFixed(1) + ' hrs worked' + (view.onClock ? ' · ' + view.onClock + ' on the clock now' : ''),
              'var(--red)')}
            {box('Production Value', '$' + view.prodValue.toFixed(0), view.totalUnits.toLocaleString() + ' units produced', 'var(--kk-green)')}
            {box('Labour %', view.prodValue > 0 ? view.ratio.toFixed(1) + '%' : '—',
              view.ratio > 30 ? '⚠️ High' : view.ratio > 20 ? '~ Watch' : view.prodValue > 0 ? '✅ Healthy' : 'No data',
              view.ratio > 30 ? 'var(--red)' : view.ratio > 20 ? 'var(--amber)' : 'var(--kk-green)'
            )}
            {box('Dispatch Value', '$' + view.dispatchValue.toFixed(0), 'retail value shipped', 'var(--blue)')}
            {box('Packing Value', '$' + view.packingValue.toFixed(0), 'auto-packed for dispatch', 'var(--purple)')}
          </div>

          {/* Ratio bar */}
          {view.prodValue > 0 && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--ink3)', marginBottom: 4, fontFamily: 'var(--mono)' }}>
                <span>Labour ${view.labourCost.toFixed(0)}</span>
                <span>Production value ${view.prodValue.toFixed(0)}</span>
              </div>
              <div style={{ height: 8, background: 'var(--border)', borderRadius: 4, overflow: 'hidden' }}>
                <div style={{ height: '100%', width: Math.min(100, view.ratio) + '%', background: view.ratio > 30 ? 'var(--red)' : view.ratio > 20 ? 'var(--amber)' : 'var(--kk-green)', borderRadius: 4, transition: 'width 0.4s' }} />
              </div>
              <div style={{ fontSize: 10, color: 'var(--ink3)', marginTop: 4, textAlign: 'center' }}>
                For every $1 of labour → ${view.labourCost > 0 ? (view.prodValue / view.labourCost).toFixed(2) : '—'} in production value
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
