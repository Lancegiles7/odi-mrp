/**
 * Regression tests for the finished-goods stock ledger (lib/stock-movements.ts).
 *
 * These lock in three fixes made in Dec 2026 after planned/in-transit stock was
 * being shown but not counted:
 *   1. A planned (un-received) transfer leg dated in a CLOSED month must NOT
 *      inflate that month's closing stock (it never actually moved).
 *   2. A transfer leg sitting in a FORECAST month must be added to that month's
 *      balance — this is what makes the data-loader's "roll an overdue transfer
 *      into the current month" behaviour actually count.
 *   3. A partially-received PO's remaining (still-to-come) units must count as
 *      incoming supply, not just show as a chip.
 *
 * Pure-function tests — buildStockLedger takes plain maps, no DB. Run with:
 *   node --test tests/*.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildStockLedger, type MarketMaps } from '../lib/stock-movements.ts'
import type { TransferDetail, OpenPoDetail } from '../lib/stock-movements.ts'

const PM = (obj: Record<string, Record<string, number>> = {}) => {
  const m = new Map<string, Map<string, number>>()
  for (const [pid, months] of Object.entries(obj)) m.set(pid, new Map(Object.entries(months)))
  return m
}
const emptyMaps = (): MarketMaps => ({
  inbound: PM(), outbound: PM(), writeoff: PM(), produced: PM(), demand: PM(),
})
const PROD = [{ id: 'P', sku_code: 'SKU', name: 'Test', product_type: null }]
const leg = (units: number, date: string): TransferDetail =>
  ({ po: 'TRN-X', poId: 'x', from: 'A', to: 'B', units, date, planned: true })
const openPo = (po: string, remaining: number, partial: boolean): OpenPoDetail =>
  ({ po, supplier: null, remaining, expected: null, partial })

// 1 — planned transfer in a CLOSED month is excluded from that month's EOM.
test('closed-month EOM excludes a planned (un-received) transfer leg', () => {
  const au = emptyMaps()
  au.inbound = PM({ P: { '2026-11-01': 2478 } })
  au.outbound = PM({ P: { '2026-11-01': 2486 } })
  au.opening = new Map([['P', 135]])
  au.transfers = new Map([['P', new Map([['2026-11-01', [leg(1974, '2026-11-30')]]])]])
  const rows = buildStockLedger({
    products: PROD, actualMonths: ['2026-11-01'], forecastMonths: ['2026-12-01'],
    auStartMonth: '2026-09-01', nz: emptyMaps(), au,
  })
  const row = rows.find((r) => r.market === 'AU')!
  // 135 + 2478 − 2486 = 127  (the +1,974 planned transfer must NOT be added)
  assert.equal(row.actual['2026-11-01'].eom, 127)
  // …but it's still carried for display.
  assert.equal(row.actual['2026-11-01'].transfer, 1974)
})

// 2 — a transfer leg in a FORECAST month IS added (so a rolled-forward overdue
//     transfer actually counts toward the current month's balance).
test('forecast-month EOM includes a planned transfer leg', () => {
  const au = emptyMaps()
  au.opening = new Map([['P', 100]])
  au.transfers = new Map([['P', new Map([['2026-12-01', [leg(1974, '2026-11-30')]]])]])
  const rows = buildStockLedger({
    products: PROD, actualMonths: [], forecastMonths: ['2026-12-01'],
    auStartMonth: '2026-09-01', nz: emptyMaps(), au,
  })
  const row = rows.find((r) => r.market === 'AU')!
  assert.equal(row.forecast['2026-12-01'].eom, 2074)   // 100 + 1,974
  assert.equal(row.forecast['2026-12-01'].transfer, 1974)
})

// 3 — a partially-received PO's remaining counts as incoming supply, on top of a
//     non-partial PO, even when the production plan only covers the non-partial.
test('forecast supply counts a partial PO remaining on top of a non-partial PO', () => {
  const au = emptyMaps()
  au.opening = new Map([['P', 0]])
  au.planned = PM({ P: { '2026-12-01': 2000 } })        // plan == the non-partial PO
  au.openPo = new Map([['P', new Map([['2026-12-01', [
    openPo('PO-178', 2000, false),                       // non-partial
    openPo('PO-177', 4232, true),                        // partial — still to come
  ]]])]])
  const rows = buildStockLedger({
    products: PROD, actualMonths: [], forecastMonths: ['2026-12-01'],
    auStartMonth: '2026-09-01', nz: emptyMaps(), au,
  })
  const row = rows.find((r) => r.market === 'AU')!
  // supply must include BOTH POs = 6,232 (not just the plan/non-partial 2,000).
  assert.equal(row.forecast['2026-12-01'].supply, 6232)
  assert.equal(row.forecast['2026-12-01'].eom, 6232)
})
