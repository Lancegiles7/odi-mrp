import type { Metadata } from 'next'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  rollingMonths, indexDemand, indexProduction,
  getGrandTotal, getCountryTotal, getProductionCell, monthLabel, MONTH_SHORT,
} from '@/lib/demand'
import { getPlanningAnchor } from '@/lib/settings'
import {
  aggregateIngredientDemand, hasAnyShortfall, demandUnitLabel,
  convertGramsToIngredientUom, monthShortfallStates,
} from '@/lib/ingredient-demand'
import { IngredientDemandRow } from '@/components/ingredients/ingredient-demand-row'
import { loadIngredientStockLedger } from '@/lib/ingredient-stock-movements'
import { MonthlyShortfallStrip } from '@/components/inventory/monthly-shortfall-strip'
import { getCellsWithComments } from '@/app/(dashboard)/_actions/cell-comments'
import { PROCURED_INGREDIENT_CATEGORY } from '@/lib/constants'

export const metadata: Metadata = { title: 'Ingredient demand' }

interface PageProps {
  searchParams: { source?: string; market?: string }
}

type Market = 'combined' | 'nz' | 'au'

export default async function IngredientDemandPage({ searchParams }: PageProps) {
  const supabase = createClient()
  const anchor = await getPlanningAnchor()
  const months = rollingMonths(undefined, anchor)
  const firstMonth = months[0]
  const lastMonth  = months[months.length - 1]

  const source: 'production' | 'forecast' =
    searchParams.source === 'forecast' ? 'forecast' : 'production'

  // Which build's procurement to show: combined (NZ + AU), NZ (Brand Nation),
  // or AU (VMC). The page already computes the NZ and AU demand maps; this just
  // selects which of them feed the aggregator.
  const market: Market =
    searchParams.market === 'nz' ? 'nz' : searchParams.market === 'au' ? 'au' : 'combined'

  // Opening stock comes from the ingredient Stock Movements ledger's close of
  // the month before the window starts (last closed month). Built after the
  // ledger loads; `openingForMarket` is defined below.

  // ── Fetch everything we need in parallel ───────────────────
  const [
    { data: products }, { data: ingredients }, { data: suppliers },
    { data: boms }, { data: bomItems },
    demand, { data: production },
    { data: openPos }, { data: openPoLines },
  ] = await Promise.all([
    supabase.from('products')
      .select('id, sku_code, name, size_g, wet_weight_g, wastage_pct, manufacture_market')
      .is('deleted_at', null) as unknown as Promise<{ data: Array<{ id: string; sku_code: string; name: string; size_g: number | null; wet_weight_g: number | null; wastage_pct: number | null; manufacture_market: string | null }> | null }>,
    supabase.from('ingredients')
      .select('id, sku_code, name, unit_of_measure, supplier_id, opening_stock_override, opening_stock_override_au, yield_pct, is_active')
      .eq('is_active', true)
      // Only what Odi buys — manufacturer-supplied / snack ingredients have nothing to order.
      .eq('category', PROCURED_INGREDIENT_CATEGORY) as unknown as Promise<{ data: Array<{
        id: string; sku_code: string; name: string; unit_of_measure: string | null;
        supplier_id: string | null; opening_stock_override: number | null; opening_stock_override_au: number | null; yield_pct: number | null; is_active: boolean
      }> | null }>,
    supabase.from('suppliers')
      .select('id, name') as unknown as Promise<{ data: Array<{ id: string; name: string }> | null }>,
    supabase.from('boms')
      .select('id, product_id, is_active, market')
      .eq('is_active', true) as unknown as Promise<{ data: Array<{ id: string; product_id: string; is_active: boolean; market: string | null }> | null }>,
    supabase.from('bom_items')
      .select('bom_id, ingredient_id, quantity_g, wet_quantity_g, unit_quantity, yield_pct') as unknown as Promise<{ data: Array<{ bom_id: string; ingredient_id: string; quantity_g: number; wet_quantity_g: number | null; unit_quantity: number | null; yield_pct: number | null }> | null }>,
    fetchAllRows<{ product_id: string; year_month: string; channel: string; units: number; is_edited: boolean }>((from, to) =>
      supabase.from('demand_forecasts')
        .select('product_id, year_month, channel, units, is_edited')
        .gte('year_month', firstMonth).lte('year_month', lastMonth)
        .order('product_id').order('year_month').order('channel')
        .range(from, to) as unknown as PromiseLike<{ data: Array<{ product_id: string; year_month: string; channel: string; units: number; is_edited: boolean }> | null; error: { message: string } | null }>),
    supabase.from('production_plans')
      .select('product_id, year_month, units_planned, market')
      .gte('year_month', firstMonth).lte('year_month', lastMonth) as unknown as Promise<{ data: Array<{ product_id: string; year_month: string; units_planned: number; market: string | null }> | null }>,
    supabase.from('purchase_orders')
      // 'received' is included so stock delivered inside the open window (no
      // longer "on order") can still be credited as on-hand — see below.
      .select('id, po_number, status, po_type, expected_delivery_date, market')
      .in('status', ['submitted', 'partially_received', 'received'])
      .not('expected_delivery_date', 'is', null) as unknown as Promise<{ data: Array<{ id: string; po_number: string; status: string; po_type: string | null; expected_delivery_date: string | null; market: string | null }> | null }>,
    supabase.from('purchase_order_lines')
      .select('purchase_order_id, ingredient_id, quantity_ordered, quantity_received, unit_of_measure')
      .not('ingredient_id', 'is', null) as unknown as Promise<{ data: Array<{ purchase_order_id: string; ingredient_id: string | null; quantity_ordered: number; quantity_received: number; unit_of_measure: string }> | null }>,
  ])

  // ── BOM lookups (per market) ───────────────────────────────
  // NZ / default build vs the optional AU (VMC) build. Products with an AU BOM
  // are "dual" and have their demand routed per market below.
  const activeBomByProduct   = new Map<string, string>()
  const activeBomByProductAu = new Map<string, string>()
  for (const b of boms ?? []) {
    if ((b.market ?? 'NZ') === 'AU') activeBomByProductAu.set(b.product_id, b.id)
    else activeBomByProduct.set(b.product_id, b.id)
  }

  const bomItemsByBom = new Map<string, Array<{ ingredient_id: string; quantity_g: number; wet_quantity_g: number | null; unit_quantity: number | null; yield_pct: number | null }>>()
  for (const it of bomItems ?? []) {
    if (!bomItemsByBom.has(it.bom_id)) bomItemsByBom.set(it.bom_id, [])
    bomItemsByBom.get(it.bom_id)!.push({ ingredient_id: it.ingredient_id, quantity_g: it.quantity_g, wet_quantity_g: it.wet_quantity_g, unit_quantity: it.unit_quantity, yield_pct: it.yield_pct })
  }

  // ── Source units, split by market for dual builds ──────────
  // month → product → units. For a dual product the NZ map holds only NZ-channel
  // units and the AU map holds AU-channel units, each exploding through its own
  // recipe. Non-dual products keep their full units in the NZ map (unchanged).
  const unitsByMonthByProduct   = new Map<string, Map<string, number>>()
  const unitsAuByMonthByProduct = new Map<string, Map<string, number>>()
  for (const m of months) { unitsByMonthByProduct.set(m, new Map()); unitsAuByMonthByProduct.set(m, new Map()) }

  const demandIdx  = indexDemand((demand ?? []) as never[])
  const prodIdxNz  = indexProduction(((production ?? []) as Array<{ market: string | null }>).filter((r) => (r.market ?? 'NZ') !== 'AU') as never[])
  const prodIdxAu  = indexProduction(((production ?? []) as Array<{ market: string | null }>).filter((r) => r.market === 'AU') as never[])

  for (const p of products ?? []) {
    const isDual = activeBomByProductAu.has(p.id)
    const mm = (p as { manufacture_market: string | null }).manufacture_market
    for (const m of months) {
      let nz = 0, au = 0
      if (source === 'forecast') {
        if (isDual) {
          nz = getCountryTotal(demandIdx, p.id, m, 'NZ') || 0
          au = getCountryTotal(demandIdx, p.id, m, 'AUS') || 0
        } else {
          nz = getGrandTotal(demandIdx, p.id, m) || 0
        }
      } else {
        // Production source: each build's own plan (Brand Nation NZ, VMC AU).
        nz = getProductionCell(prodIdxNz, p.id, m) || 0
        au = isDual ? (getProductionCell(prodIdxAu, p.id, m) || 0) : 0
      }
      // Ingredient consumption follows where the product is MANUFACTURED, not
      // where it's sold: a made-in-AU product consumes everything via the AU
      // build (and vice versa); 'BOTH'/unset keep the per-market split.
      if (mm === 'AU' && isDual) {
        if (nz + au) unitsAuByMonthByProduct.get(m)!.set(p.id, nz + au)
      } else if (mm === 'NZ') {
        if (nz + au) unitsByMonthByProduct.get(m)!.set(p.id, nz + au)
      } else {
        if (nz) unitsByMonthByProduct.get(m)!.set(p.id, nz)
        if (isDual && au) unitsAuByMonthByProduct.get(m)!.set(p.id, au)
      }
    }
  }

  // ── Build arrivals map: ingredient_id → [{ po, month, qty }] ──
  // Only include lines from open POs with a delivery date inside the window.
  // Only count POs raised for the selected build (Combined counts all). POs are
  // tagged NZ/AU on their header; an AU PO replenishes the AU build, etc.
  const poById = new Map<string, { po_number: string; expected_delivery_date: string | null; market: string; status: string; po_type: string | null }>()
  for (const p of openPos ?? []) {
    const poMarket = p.market === 'AU' ? 'AU' : 'NZ'
    if (market !== 'combined' && poMarket !== (market === 'au' ? 'AU' : 'NZ')) continue
    poById.set(p.id, { po_number: p.po_number, expected_delivery_date: p.expected_delivery_date, market: poMarket, status: p.status, po_type: p.po_type })
  }

  const arrivalsByIngredient = new Map<string, Array<{ po_id: string; po_number: string; month: string; qty: number }>>()
  const ingredientById = new Map((ingredients ?? []).map((i) => [i.id, i]))

  for (const ln of openPoLines ?? []) {
    if (!ln.ingredient_id) continue
    const po = poById.get(ln.purchase_order_id)
    if (!po?.expected_delivery_date) continue
    // Fully-received POs aren't "still to come" — their stock is credited to
    // opening as on-hand below, not shown as an arrival here.
    if (po.status === 'received') continue
    // An open PO whose delivery date has already passed is still stock we're
    // owed, so pull it into the first planning month rather than dropping it.
    // POs due beyond the end of the window are still skipped.
    const rawMonth = po.expected_delivery_date.slice(0, 7) + '-01'  // 'YYYY-MM-01'
    const monthKey = rawMonth < months[0] ? months[0] : rawMonth
    if (!months.includes(monthKey)) continue

    const remaining = Math.max(0, Number(ln.quantity_ordered) - Number(ln.quantity_received))
    if (remaining <= 0) continue

    // Convert PO line UoM into the ingredient's display UoM.
    // PO lines store UoM as text; if it's 'g' treat as grams (convert to kg
    // when ingredient is kg). If 'kg' and ingredient is kg, pass through.
    // Otherwise fall through (best-effort).
    const ing = ingredientById.get(ln.ingredient_id)
    const ingUom = (ing?.unit_of_measure ?? '').trim().toLowerCase()
    const lineUom = (ln.unit_of_measure ?? '').trim().toLowerCase()

    let qty = remaining
    if ((ingUom === 'kg' || ingUom === 'g' || ingUom === '') && lineUom === 'g') {
      // Convert PO grams into the ingredient's display unit (kg for weight)
      qty = convertGramsToIngredientUom(remaining, ing?.unit_of_measure ?? null)
    }
    // If line is in 'kg' and ingredient is also kg → no conversion. If
    // line is in kg but ingredient stored as 'g' (rare), assume the user
    // means the same unit and pass through.

    if (!arrivalsByIngredient.has(ln.ingredient_id)) arrivalsByIngredient.set(ln.ingredient_id, [])
    arrivalsByIngredient.get(ln.ingredient_id)!.push({
      po_id: ln.purchase_order_id, po_number: po.po_number, month: monthKey, qty,
    })
  }

  // ── Stock already RECEIVED inside the open window ──────────
  // Opening stock is the Stock Movements close of the last CLOSED month (e.g.
  // end September). A purchase PO delivered after that — an October receipt when
  // the window starts October — is no longer "on order", yet the stock is in the
  // warehouse. It lands in neither opening nor arrivals, so the page reads a
  // phantom shortfall. Credit the received quantity to opening so it shows as
  // real on-hand stock. Deliveries dated in a closed month are already in opening
  // via that month's stocktake (skipped). Transfers move existing stock, not new
  // supply (skipped).
  const receivedInWindow = new Map<string, { nz: number; au: number }>()
  for (const ln of openPoLines ?? []) {
    if (!ln.ingredient_id) continue
    const po = poById.get(ln.purchase_order_id)
    if (!po?.expected_delivery_date) continue
    if (po.po_type === 'transfer') continue
    if (po.status !== 'received' && po.status !== 'partially_received') continue

    const received = Math.max(0, Number(ln.quantity_received))
    if (received <= 0) continue

    const monthKey = po.expected_delivery_date.slice(0, 7) + '-01'
    if (monthKey < months[0]) continue   // already in opening via the month's close

    const ing = ingredientById.get(ln.ingredient_id)
    const ingUom = (ing?.unit_of_measure ?? '').trim().toLowerCase()
    const lineUom = (ln.unit_of_measure ?? '').trim().toLowerCase()
    let qty = received
    if ((ingUom === 'kg' || ingUom === 'g' || ingUom === '') && lineUom === 'g') {
      qty = convertGramsToIngredientUom(received, ing?.unit_of_measure ?? null)
    }

    const cur = receivedInWindow.get(ln.ingredient_id) ?? { nz: 0, au: 0 }
    if (po.market === 'AU') cur.au += qty; else cur.nz += qty
    receivedInWindow.set(ln.ingredient_id, cur)
  }

  // ── Aggregate (scoped to the selected market) ──────────────
  // NZ pass explodes unitsByMonthByProduct through the NZ BOMs; AU pass explodes
  // unitsAuByMonthByProduct through the AU BOMs. To show one market only, feed
  // the other side empty/undefined so its pass produces nothing.
  const emptyUnits = new Map<string, Map<string, number>>(months.map((m) => [m, new Map<string, number>()]))
  const nzUnitsArg = market === 'au' ? emptyUnits : unitsByMonthByProduct
  const auBomArg   = market === 'nz' ? undefined : activeBomByProductAu
  const auUnitsArg = market === 'nz' ? undefined : unitsAuByMonthByProduct

  const groups = aggregateIngredientDemand({
    ingredients: ingredients ?? [],
    suppliers: suppliers ?? [],
    activeBomByProduct,
    activeBomByProductAu: auBomArg,
    bomItemsByBom,
    products: products ?? [],
    unitsByMonthByProduct: nzUnitsArg,
    unitsAuByMonthByProduct: auUnitsArg,
    months,
    // Arrivals are already scoped to the selected market's POs (above).
    arrivalsByIngredient,
  })

  // ── Opening = Stock Movements close of the month BEFORE the window starts ──
  // The window starts at the planning anchor (firstMonth), so this is the last
  // closed month's end-of-month balance — e.g. window starts Oct → opening =
  // the end-of-September ingredient stock-movements balance. Dynamic so it
  // tracks the anchor instead of being pinned to one month (was hardcoded Aug,
  // which left September skipped once the anchor rolled to October).
  const ingredientLedger = await loadIngredientStockLedger()
  const [oy, om] = firstMonth.split('-').map(Number)
  const openPrev = new Date(Date.UTC(oy, om - 2, 1))
  const openingMonth = `${openPrev.getUTCFullYear()}-${String(openPrev.getUTCMonth() + 1).padStart(2, '0')}-01`
  const openingLabel = `end ${MONTH_SHORT[openPrev.getUTCMonth()]}`   // e.g. "end Sep"
  const smOpenByIngredient = new Map<string, { nz: number; au: number }>()
  for (const r of ingredientLedger.rows) {
    smOpenByIngredient.set(r.entity_id, {
      nz: r.nz.cells[openingMonth]?.eom ?? 0,
      au: r.au.cells[openingMonth]?.eom ?? 0,
    })
  }
  const openingForMarket = (ing: { id: string }) => {
    const s = smOpenByIngredient.get(ing.id)
    const base = !s ? 0 : market === 'au' ? s.au : market === 'nz' ? s.nz : s.nz + s.au
    // Stock received inside the open window counts as on-hand (see above).
    const rec = receivedInWindow.get(ing.id)
    const extra = !rec ? 0 : market === 'au' ? rec.au : market === 'nz' ? rec.nz : rec.nz + rec.au
    return base + extra
  }

  // ── Derived totals for tiles ───────────────────────────────
  let totalIngredients = 0
  let totalShortfalls = 0
  const demandByUnit = new Map<string, number>()
  let openingSumKg = 0
  const allIngredientIds: string[] = []

  for (const g of groups) {
    for (const row of g.ingredients) {
      totalIngredients++
      const unit = demandUnitLabel(row.ingredient.unit_of_measure)
      demandByUnit.set(unit, (demandByUnit.get(unit) ?? 0) + row.totalDemand)
      const opening = openingForMarket(row.ingredient)
      // Skip shortfall count for ingredients with no supplier — there's
      // nothing the user can action on those, so they shouldn't pad the
      // headline number. They still render in the table; only the tile
      // and the supplier groupings reflect actionable ingredients.
      if (row.ingredient.supplier_id && hasAnyShortfall(row, opening, months)) totalShortfalls++
      if (unit === 'kg') openingSumKg += opening
      allIngredientIds.push(row.ingredient.id)
    }
  }

  // Page-level monthly shortfall counts (every ingredient across every supplier).
  // Drives the single top-of-page summary strip — totals across the board, so
  // the user sees the same numbers regardless of which supplier accordion is open.
  const pageTotals = new Map<string, number>(months.map((m) => [m, 0]))
  const pageShorts = new Map<string, number>(months.map((m) => [m, 0]))
  for (const g of groups) {
    for (const row of g.ingredients) {
      // Exclude "Supplier not set" ingredients — consistent with the headline
      // shortfall count, which only tallies ingredients that have a supplier.
      if (!row.ingredient.supplier_id) continue
      const opening = openingForMarket(row.ingredient)
      const states  = monthShortfallStates(row, opening, months)
      for (const m of months) {
        if ((row.demandByMonth.get(m) ?? 0) > 0) pageTotals.set(m, (pageTotals.get(m) ?? 0) + 1)
        if (states.get(m) === 'red')             pageShorts.set(m, (pageShorts.get(m) ?? 0) + 1)
      }
    }
  }

  const commentedCells = await getCellsWithComments('ingredient', allIngredientIds, firstMonth, lastMonth)

  const demandSummaryParts: string[] = []
  for (const [u, v] of demandByUnit.entries()) {
    if (!v) continue
    demandSummaryParts.push(`${Math.round(v).toLocaleString()} ${u}`)
  }
  const demandSummary = demandSummaryParts[0] ?? '0'
  const demandSubParts = demandSummaryParts.slice(1)

  // Build a URL preserving the other toggle's current value.
  const hrefFor = (s: 'forecast' | 'production', m: Market) => {
    const p = new URLSearchParams()
    if (s === 'forecast') p.set('source', 'forecast')
    if (m !== 'combined') p.set('market', m)
    const str = p.toString()
    return str ? `/ingredients/demand?${str}` : '/ingredients/demand'
  }
  const marketLabel = market === 'nz' ? 'NZ build · Brand Nation' : market === 'au' ? 'AU build · VMC' : 'NZ + AU combined'

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold">Ingredient demand</h1>
          <p className="text-sm text-gray-500 mt-1">
            Rolling 12 months ({monthLabel(firstMonth)} → {monthLabel(lastMonth)}) · Based on{' '}
            <span className="font-semibold text-gray-800">
              {source === 'production' ? 'production plan' : 'demand forecast'}
            </span>
            {' · '}<span className="font-semibold text-gray-800">{marketLabel}</span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-md border border-gray-300 overflow-hidden text-xs">
            {([['combined', 'Combined'], ['nz', 'NZ'], ['au', 'AU']] as [Market, string][]).map(([m, label], i) => (
              <Link
                key={m}
                href={hrefFor(source, m)}
                className={`px-3 py-1.5 font-medium ${i > 0 ? 'border-l border-gray-300' : ''} ${market === m ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
              >
                {label}
              </Link>
            ))}
          </div>
          <div className="inline-flex rounded-md border border-gray-300 overflow-hidden text-xs">
            <Link
              href={hrefFor('forecast', market)}
              className={`px-3 py-1.5 font-medium ${source === 'forecast' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
            >
              From forecast
            </Link>
            <Link
              href={hrefFor('production', market)}
              className={`px-3 py-1.5 font-medium border-l border-gray-300 ${source === 'production' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
            >
              From production plan
            </Link>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-4 text-xs text-gray-500">
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-white border border-dashed border-gray-300"></span> Opening stock (from Stock Movements · {openingLabel})</span>
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-red-50 border border-red-200"></span> Shortfall (opening won&rsquo;t cover cumulative demand)</span>
        <span className="text-gray-300">·</span>
        <span>Click an ingredient row to see which products are driving the demand.</span>
      </div>

      <div className="grid grid-cols-4 gap-3">
        <Tile label="Ingredients" value={totalIngredients.toString()} sub={`across ${groups.length} supplier${groups.length === 1 ? '' : 's'}`} />
        <Tile label="Demand 12mo" value={demandSummary} sub={demandSubParts.join(' · ') || undefined} />
        <Tile label="Shortfalls" value={totalShortfalls.toString()} sub="ingredients short" accent={totalShortfalls > 0 ? 'red' : undefined} />
        <Tile label="Opening stock" value={`${Math.round(openingSumKg).toLocaleString()} kg`} sub="kg-tracked ingredients" />
      </div>

      <MonthlyShortfallStrip months={months} totalsByMonth={pageTotals} shortByMonth={pageShorts} />

      {groups.length === 0 && (
        <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-500">
          No ingredient demand to show. Add BOMs to products, or set an opening stock override.
        </div>
      )}

      {groups.map((g) => {
        const shortCount = g.ingredients.reduce((n, r) =>
          n + (hasAnyShortfall(r, openingForMarket(r.ingredient), months) ? 1 : 0), 0)
        return (
          <details key={g.supplier.id ?? 'none'} className="bg-white rounded-lg border border-gray-200 overflow-hidden" open={shortCount > 0}>
            <summary className="list-none cursor-pointer px-5 py-3 flex items-center justify-between hover:bg-gray-50">
              <div className="flex items-center gap-3">
                <span className="text-gray-400">▶</span>
                <span className="font-semibold text-sm">{g.supplier.name}</span>
                <span className="text-xs text-gray-500">
                  {g.ingredients.length} ingredient{g.ingredients.length === 1 ? '' : 's'}
                </span>
              </div>
              {shortCount > 0
                ? <span className="text-xs text-red-600 font-medium">{shortCount} shortfall{shortCount === 1 ? '' : 's'}</span>
                : <span className="text-xs text-gray-500">On track</span>}
            </summary>

            <div className="border-t border-gray-100 overflow-x-auto">
              <table className="w-full text-xs table-fixed" style={{ minWidth: 1740 }}>
                <colgroup>
                  <col style={{ width: 280 }} />
                  <col style={{ width: 110 }} />
                  {months.map((m) => <col key={m} style={{ width: 80 }} />)}
                  <col style={{ width: 96 }} />
                  <col style={{ width: 110 }} />
                </colgroup>
                <thead>
                  <tr className="bg-gray-50 text-[10px] uppercase tracking-wider text-gray-500">
                    <th className="text-left font-medium px-4 py-2">Ingredient</th>
                    <th className="text-right font-medium px-3 py-2">
                      Opening
                      <span className="block text-[9px] normal-case tracking-normal text-gray-400 font-normal">{openingLabel} · SM</span>
                    </th>
                    {months.map((m) => (
                      <th key={m} className="text-right font-medium px-2 py-2 border-l border-gray-200">{monthLabel(m)}</th>
                    ))}
                    <th className="text-right font-medium px-2 py-2 bg-gray-50 border-l border-gray-200">Total needed</th>
                    <th className="text-right font-medium px-2 py-2 border-l border-gray-200">Total shortfall</th>
                  </tr>
                </thead>
                <tbody>
                  {g.ingredients.map((row) => (
                    <IngredientDemandRow
                      key={`${row.ingredient.id}-${market}`}
                      row={row}
                      months={months}
                      market={market}
                      commentedCells={commentedCells}
                      opening={openingForMarket(row.ingredient)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )
      })}
    </div>
  )
}

function Tile({ label, value, sub, accent }: { label: string; value: string; sub?: string; accent?: 'red' }) {
  const cls = accent === 'red'
    ? 'p-3 bg-red-50 border border-red-200 rounded-md'
    : 'p-3 bg-white border border-gray-200 rounded-md'
  const labelCls = accent === 'red' ? 'text-red-700' : 'text-gray-500'
  const valCls   = accent === 'red' ? 'text-red-800' : 'text-gray-900'
  return (
    <div className={cls}>
      <div className={`text-[11px] uppercase font-semibold ${labelCls}`}>{label}</div>
      <div className={`text-lg font-semibold ${valCls}`}>{value}</div>
      {sub && <div className={`text-[11px] ${labelCls}`}>{sub}</div>}
    </div>
  )
}
