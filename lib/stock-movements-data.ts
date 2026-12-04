/**
 * Shared loader for the Stock Movements ledger.
 *
 * Assembles every per-country/per-product/per-month map from the DB (receipts,
 * BvA actuals, write-offs, production plan, demand, open POs) and rolls them
 * into the stacked NZ/AUS ledger via buildStockLedger. Both the Stock Movements
 * page and the Production page use this so the closing (EOM) figures always
 * agree — Stock Movements is the single source of truth for stock on hand.
 */
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { buildStockLedger, type StockRow, type ReceiptDetail, type OpenPoDetail } from '@/lib/stock-movements'
import { loadBuildTransfers, type BuildTransfers } from '@/lib/transfer-stock'
import { calcProductCostSummary } from '@/lib/costing'
import { getAppSettings } from '@/lib/settings'

const AU_START = '2026-09-01'   // AU demand begins Sept 2026 (fallback row start)

const norm = (d: unknown) => String(d).slice(0, 7) + '-01'
function nextMonth(m: string): string {
  let y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)) + 1
  if (mo > 12) { mo = 1; y++ }
  return `${y}-${String(mo).padStart(2, '0')}-01`
}

type PM = Map<string, Map<string, number>>
function addTo(map: PM, pid: string, month: string, units: number) {
  if (!Number.isFinite(units)) return
  if (!map.has(pid)) map.set(pid, new Map())
  const mm = map.get(pid)!
  mm.set(month, (mm.get(month) ?? 0) + units)
}

export interface StockLedger {
  rows: StockRow[]
  months: string[]
  actualMonths: string[]
  forecastMonths: string[]
  /** Latest month with actuals loaded — the last "closed" month. */
  actualThrough: string | null
  /** NZ ↔ AU transfer legs per market: product_id → month → transfers. */
  transfers: BuildTransfers
}

export async function loadStockLedger(scenario: 'ontime' | 'nodelivery' = 'ontime'): Promise<StockLedger> {
  const supabase = createClient()

  const [
    { data: products }, { data: receipts }, { data: actuals },
    { data: writeoffs }, { data: production }, demand, transfers, { data: expo },
  ] = await Promise.all([
    supabase.from('products')
      .select('id, sku_code, name, product_type')
      .is('deleted_at', null).eq('is_active', true).order('sku_code') as { data: Array<{ id: string; sku_code: string; name: string; product_type: string | null }> | null },
    supabase.from('finished_goods_receipts')
      .select('product_id, received_month, received_date, units, po_number, source, batch_ref, market, purchase_order_line_id') as { data: Array<{ product_id: string; received_month: string; received_date: string | null; units: number; po_number: string | null; source: string; batch_ref: string | null; market: string | null; purchase_order_line_id: string | null }> | null },
    supabase.from('product_actuals')
      .select('product_id, year_month, units, channel') as { data: Array<{ product_id: string; year_month: string; units: number; channel: string | null }> | null },
    supabase.from('product_writeoffs')
      .select('product_id, year_month, units, market') as { data: Array<{ product_id: string; year_month: string; units: number; market: string | null }> | null },
    supabase.from('production_plans')
      .select('product_id, year_month, units_planned, market') as { data: Array<{ product_id: string; year_month: string; units_planned: number; market: string | null }> | null },
    fetchAllRows<{ product_id: string; year_month: string; units: number; channel: string | null }>((from, to) =>
      supabase.from('demand_forecasts')
        .select('product_id, year_month, units, channel')
        .order('product_id').order('year_month')
        .range(from, to) as unknown as PromiseLike<{ data: Array<{ product_id: string; year_month: string; units: number; channel: string | null }> | null; error: { message: string } | null }>),
    loadBuildTransfers(),
    supabase.from('expo_sales')
      .select('product_id, market, year_month, units') as { data: Array<{ product_id: string; market: string; year_month: string; units: number }> | null },
  ])

  // AU channels differ by table: product_actuals uses the `au_*` prefix
  // (au_retail, au_d2c, au_samples); demand_forecasts uses the `*_au` suffix
  // (retail_au, ecomm_au). Match either. Everything else (incl. pipefill) = NZ.
  const chanIsAu = (c: string | null) => { const s = (c ?? '').toLowerCase(); return s.startsWith('au_') || s.endsWith('_au') }
  const mktIsAu  = (m: string | null) => (m ?? 'NZ').toUpperCase() === 'AU'

  // ── Per-country / per-product / per-month maps ──────────────
  const inboundNz: PM = new Map(),  inboundAu: PM = new Map()
  const outboundNz: PM = new Map(), outboundAu: PM = new Map()
  const writeoffNz: PM = new Map(), writeoffAu: PM = new Map()
  const plannedNz: PM = new Map(),  plannedAu: PM = new Map()
  const demandNz: PM = new Map(),   demandAu: PM = new Map()
  const receiptsNz = new Map<string, Map<string, ReceiptDetail[]>>()
  const receiptsAu = new Map<string, Map<string, ReceiptDetail[]>>()

  // Join PO-line ordered qty + short-closed flag onto PO receipts, so the hover
  // can show "ordered 4,000 · 999 received · 3,001 shortfall closed" for a line
  // received short and closed off (otherwise a closed partial just reads "999").
  const poLineIds = Array.from(new Set((receipts ?? [])
    .map((r) => r.purchase_order_line_id).filter((id): id is string => !!id)))
  const poLineById = new Map<string, { ordered: number; shortClosed: boolean }>()
  if (poLineIds.length) {
    const { data: poLines } = await supabase.from('purchase_order_lines')
      .select('id, quantity_ordered, short_closed')
      .in('id', poLineIds) as { data: Array<{ id: string; quantity_ordered: number; short_closed: boolean | null }> | null }
    for (const l of poLines ?? []) poLineById.set(l.id, { ordered: Number(l.quantity_ordered), shortClosed: l.short_closed === true })
  }

  for (const r of receipts ?? []) {
    const au = mktIsAu(r.market)
    const month = norm(r.received_month)
    addTo(au ? inboundAu : inboundNz, r.product_id, month, Number(r.units))
    const detail = au ? receiptsAu : receiptsNz
    if (!detail.has(r.product_id)) detail.set(r.product_id, new Map())
    const byMonth = detail.get(r.product_id)!
    if (!byMonth.has(month)) byMonth.set(month, [])
    const poLine = r.purchase_order_line_id ? poLineById.get(r.purchase_order_line_id) : undefined
    byMonth.get(month)!.push({
      date: r.received_date ?? null, units: Number(r.units), po: r.po_number ?? null,
      source: r.source, batch: r.batch_ref ?? null,
      ordered: poLine?.ordered ?? null, shortClosed: poLine?.shortClosed ?? false,
    })
  }
  for (const detail of [receiptsNz, receiptsAu])
    for (const byMonth of Array.from(detail.values()))
      for (const list of Array.from(byMonth.values()))
        list.sort((a: ReceiptDetail, b: ReceiptDetail) => (b.date ?? '').localeCompare(a.date ?? ''))

  for (const a of actuals ?? [])   addTo(chanIsAu(a.channel) ? outboundAu : outboundNz, a.product_id, norm(a.year_month), Number(a.units))
  for (const w of writeoffs ?? []) addTo(mktIsAu(w.market)   ? writeoffAu : writeoffNz, w.product_id, norm(w.year_month), Number(w.units))
  for (const p of production ?? []) addTo(mktIsAu(p.market)  ? plannedAu  : plannedNz,  p.product_id, norm(p.year_month), Number(p.units_planned))
  for (const d of demand ?? [])    addTo(chanIsAu(d.channel) ? demandAu   : demandNz,   d.product_id, norm(d.year_month), Number(d.units))

  // Forecast produced = production plan, with any real receipts logged for a
  // month taking precedence (per country). No make-to-demand default.
  const mergeProduced = (planned: PM, inbound: PM): PM => {
    const out: PM = new Map()
    for (const [pid, mm] of Array.from(planned.entries())) out.set(pid, new Map(mm))
    for (const [pid, mm] of Array.from(inbound.entries())) {
      if (!out.has(pid)) out.set(pid, new Map())
      for (const [m, u] of Array.from(mm.entries())) out.get(pid)!.set(m, u)
    }
    return out
  }
  const producedNz = mergeProduced(plannedNz, inboundNz)
  const producedAu = mergeProduced(plannedAu, inboundAu)

  // ── Open POs still to receipt (chips), split NZ / AU by PO market ──
  // Transfers are excluded: the goods already exist, so an open transfer is
  // not new stock arriving. NZ ↔ AU ones move stock via `transfers`.
  const openPoNz = new Map<string, Map<string, OpenPoDetail[]>>()
  const openPoAu = new Map<string, Map<string, OpenPoDetail[]>>()
  const { data: openPos } = await supabase.from('purchase_orders')
    // Name the FK: transfers added a second link to suppliers (the "To" site),
    // and an unqualified suppliers(name) embed fails outright (PGRST201).
    .select('id, po_number, expected_delivery_date, market, suppliers!purchase_orders_supplier_id_fkey(name)')
    .in('status', ['submitted', 'partially_received'])
    .neq('po_type', 'transfer') as {
      data: Array<{ id: string; po_number: string; expected_delivery_date: string | null; market: string | null; suppliers: { name: string } | null }> | null }
  // Open POs are shown as "still to receipt" chips but NOT counted in the balance
  // (the balance mirrors the Production page — planned production + receipts). An
  // overdue PO (due in a closed month) has its chip rolled forward to the current
  // month, so it shows as still-expected now rather than on a month already shut.
  const nowMonth = norm(new Date().toISOString())
  if ((openPos ?? []).length) {
    const poById = new Map((openPos ?? []).map((p) => [p.id, p]))
    const { data: openLines } = await supabase.from('purchase_order_lines')
      .select('purchase_order_id, product_id, quantity_ordered, quantity_received, short_closed')
      .in('purchase_order_id', (openPos ?? []).map((p) => p.id))
      .not('product_id', 'is', null) as {
        data: Array<{ purchase_order_id: string; product_id: string; quantity_ordered: number; quantity_received: number; short_closed: boolean | null }> | null }
    for (const l of openLines ?? []) {
      // Short-closed line: shortfall written off — nothing more to come.
      if (l.short_closed === true) continue
      const remaining = Number(l.quantity_ordered) - Number(l.quantity_received)
      if (remaining <= 0) continue
      const po = poById.get(l.purchase_order_id)
      if (!po?.expected_delivery_date) continue
      const dueMonth = norm(po.expected_delivery_date)
      const month = dueMonth < nowMonth ? nowMonth : dueMonth   // overdue → roll to now
      const target = mktIsAu(po.market) ? openPoAu : openPoNz
      if (!target.has(l.product_id)) target.set(l.product_id, new Map())
      const bm = target.get(l.product_id)!
      if (!bm.has(month)) bm.set(month, [])
      bm.get(month)!.push({ po: po.po_number, supplier: po.suppliers?.name ?? null, remaining, expected: po.expected_delivery_date, partial: Number(l.quantity_received) > 0 })
    }
  }

  // ── Month range + actual/forecast split ─────────────────────
  const monthSet = new Set<string>()
  for (const map of [inboundNz, inboundAu, outboundNz, outboundAu, writeoffNz, writeoffAu, plannedNz, plannedAu, demandNz, demandAu]) {
    for (const [, mm] of Array.from(map.entries())) for (const k of Array.from(mm.keys())) monthSet.add(k)
  }
  for (const src of [openPoNz, openPoAu])
    for (const bm of Array.from(src.values())) for (const k of Array.from(bm.keys())) monthSet.add(k)
  for (const src of [transfers.NZ, transfers.AU])
    for (const bm of Array.from(src.values())) for (const k of Array.from(bm.keys())) monthSet.add(k)
  const sorted = Array.from(monthSet).sort()
  const months: string[] = []
  if (sorted.length) {
    let cur = sorted[0]
    const end = sorted[sorted.length - 1]
    while (cur <= end) { months.push(cur); cur = nextMonth(cur) }
  }

  const maxOf = (...maps: PM[]): string | null => {
    let mx: string | null = null
    for (const map of maps) for (const [, mm] of Array.from(map.entries())) for (const k of Array.from(mm.keys())) if (!mx || k > mx) mx = k
    return mx
  }
  const actualThrough = maxOf(outboundNz, outboundAu) ?? maxOf(inboundNz, inboundAu)
  const actualMonths   = months.filter((m) => actualThrough != null && m <= actualThrough)
  const forecastMonths = months.filter((m) => actualThrough == null || m > actualThrough)

  // Overdue planned transfers → roll forward to the first forecast month.
  // `transfers` holds only still-un-received (planned) legs. A leg due in a
  // now-closed month (≤ actualThrough) is excluded from that month's actual EOM
  // (a closed month reflects what actually moved), so if it stayed on its
  // original month it would never reach a forecast cell either and the stock
  // that's still coming would vanish from the balance. Roll it to the current
  // (first forecast) month so it reads as still-expected now — exactly how an
  // overdue open PO's chip is rolled forward above. e.g. TRN-048 (due 30 Nov,
  // un-received) now shows its 1,974 arriving in December, not lost.
  const firstForecast = forecastMonths[0] ?? null
  if (firstForecast && actualThrough) {
    for (const src of [transfers.NZ, transfers.AU]) {
      for (const [, bm] of Array.from(src.entries())) {
        const stale = Array.from(bm.keys()).filter((k) => k <= actualThrough)
        if (!stale.length) continue
        const target = bm.get(firstForecast) ?? []
        for (const k of stale) { for (const leg of bm.get(k)!) target.push(leg); bm.delete(k) }
        bm.set(firstForecast, target)
      }
    }
  }

  // Expo / POS-event sales deplete stock as outbound. Added AFTER actualThrough
  // is fixed so a current-month expo can't flip that month to "closed"; each
  // lands in its own month per market (NZ expo → NZ, Brisbane → AU). Only actual
  // months are summed into the balance, so a forecast-month expo stays inert here
  // (Stockout Watch subtracts the current month's expo separately).
  for (const e of expo ?? []) {
    addTo(mktIsAu(e.market) ? outboundAu : outboundNz, e.product_id, norm(e.year_month), Number(e.units))
  }

  const rows = buildStockLedger({
    products: products ?? [], actualMonths, forecastMonths, auStartMonth: AU_START, scenario,
    nz: { inbound: inboundNz, outbound: outboundNz, writeoff: writeoffNz, produced: producedNz, planned: plannedNz, demand: demandNz, inboundReceipts: receiptsNz, openPo: openPoNz, transfers: transfers.NZ },
    au: { inbound: inboundAu, outbound: outboundAu, writeoff: writeoffAu, produced: producedAu, planned: plannedAu, demand: demandAu, inboundReceipts: receiptsAu, openPo: openPoAu, transfers: transfers.AU },
  })

  return { rows, months, actualMonths, forecastMonths, actualThrough, transfers }
}

// ============================================================
// Finished-goods monthly VALUE summary (NZ$) for the top of the FG tab.
// Per month: In / Out / Write-off / EOM units, each valued at full MRP landed
// cost AND RRP ex-GST. NZ units use NZ figures; AU units use AU figures
// converted A$→NZ$ at FX. Actual months use received/sold/write-off; forecast
// months use planned production / demand.
// ============================================================
export interface FgValueCell { cost: number; rrp: number }
export interface FgMonthValue { inbound: FgValueCell; out: FgValueCell; writeoff: FgValueCell; eom: FgValueCell }
export type FgValueSummary = Record<string, FgMonthValue>

export async function loadFgValueSummary(ledger: StockLedger): Promise<FgValueSummary> {
  const supabase = createClient()
  const [{ data: products }, settings] = await Promise.all([
    supabase.from('products').select(`
      id, sku_code, name, product_type, size_g, serving_size, wet_weight_g, rrp, rrp_au,
      packaging, packaging_au, toll, toll_au, margin, other, freight, freight_nz, freight_au,
      toll_currency, margin_currency, other_currency, freight_nz_currency, freight_au_currency,
      apply_fx, wastage_pct, manufacturer_au, manufacture_market, gst_free_au, is_active,
      boms ( id, is_active, market, bom_items (
        id, ingredient_id, quantity_g, wet_quantity_g, unit_quantity, uom, price_override, notes, sort_order,
        ingredients ( id, name, sku_code, unit_of_measure, total_loaded_cost, total_loaded_cost_au, is_organic, currency, price, yield_pct )
      ) )
    `).is('deleted_at', null).eq('is_active', true) as unknown as { data: Array<Record<string, unknown>> | null },
    getAppSettings(),
  ])

  // NZ$ per A$ (NZD = AUD × fx). Single source: fx_rates.AUD, fallback legacy.
  const s = settings as unknown as { fx_rates?: { AUD?: number }; fx_rate?: number }
  const fx = Number(s.fx_rates?.AUD) || Number(s.fx_rate) || 1

  // Per-unit cost + RRP ex-GST per product, per market.
  const costByProduct = new Map<string, { nzCost: number; auCost: number; nzRrp: number; auRrp: number }>()
  for (const p of products ?? []) {
    const boms = (p.boms as Array<{ is_active: boolean; market: string | null; bom_items: unknown[] }> | undefined) ?? []
    const nzBom = boms.find((b) => b.is_active && (b.market ?? 'NZ') === 'NZ')
    const auBom = boms.find((b) => b.is_active && b.market === 'AU')
    const c = calcProductCostSummary(p as never, (nzBom?.bom_items ?? []) as never, settings as never, (auBom?.bom_items ?? []) as never)
    costByProduct.set(p.id as string, {
      nzCost: Number(c.nz_grand_total) || 0, auCost: Number(c.au_grand_total) || 0,
      nzRrp: Number(c.rrp_ex_gst_nz) || 0, auRrp: Number(c.rrp_ex_gst_au) || 0,
    })
  }

  const blank = (): FgMonthValue => ({ inbound: { cost: 0, rrp: 0 }, out: { cost: 0, rrp: 0 }, writeoff: { cost: 0, rrp: 0 }, eom: { cost: 0, rrp: 0 } })
  const summary: FgValueSummary = {}
  for (const m of ledger.months) summary[m] = blank()
  const actualSet = new Set(ledger.actualMonths)

  for (const row of ledger.rows) {
    const cost = costByProduct.get(row.product_id)
    if (!cost) continue
    const isAu = row.market === 'AU'
    const costU = (isAu ? cost.auCost : cost.nzCost) * (isAu ? fx : 1)   // → NZ$
    const rrpU  = (isAu ? cost.auRrp  : cost.nzRrp)  * (isAu ? fx : 1)
    for (const m of ledger.months) {
      const t = summary[m]
      if (actualSet.has(m)) {
        const c = row.actual[m]; if (!c) continue
        t.inbound.cost  += c.inbound  * costU; t.inbound.rrp  += c.inbound  * rrpU
        t.out.cost      += c.outbound * costU; t.out.rrp      += c.outbound * rrpU
        t.writeoff.cost += c.writeoff * costU; t.writeoff.rrp += c.writeoff * rrpU
        t.eom.cost      += c.eom      * costU; t.eom.rrp      += c.eom      * rrpU
      } else {
        const c = row.forecast[m]; if (!c) continue
        t.inbound.cost += c.produced * costU; t.inbound.rrp += c.produced * rrpU
        t.out.cost     += c.demand   * costU; t.out.rrp     += c.demand   * rrpU
        t.eom.cost     += c.eom      * costU; t.eom.rrp     += c.eom      * rrpU
      }
    }
  }
  return summary
}

/**
 * Per-product closing stock (EOM) at a given month, split by market. Used by
 * Production to default each row's opening stock to the last closed month's EOM.
 */
export function closingStockAt(rows: StockRow[], month: string | null): Map<string, { NZ: number; AU: number }> {
  const out = new Map<string, { NZ: number; AU: number }>()
  if (!month) return out
  for (const r of rows) {
    const eom = r.actual[month]?.eom ?? 0
    const e = out.get(r.product_id) ?? { NZ: 0, AU: 0 }
    e[r.market] = eom
    out.set(r.product_id, e)
  }
  return out
}
