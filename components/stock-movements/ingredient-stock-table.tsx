'use client'

import { Fragment, createContext, useContext, useMemo, useRef, useState, useTransition } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { setStockAdjustment } from '@/app/(dashboard)/stock-movements/actions'
import type { IngStockLedger, IngStockRow, IngMarketRow, IngCell } from '@/lib/ingredient-stock-movements'

const nf = (n: number) => (n === 0 ? '—' : Number(n.toFixed(n < 100 && n % 1 !== 0 ? 2 : 0)).toLocaleString())
const money = (n: number, cur: 'NZ$' | 'A$') => (n ? `${cur}${Math.round(n).toLocaleString()}` : '—')
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const label = (m: string) => `${MON3[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`

type EntityType = 'ingredient' | 'packaging'
// Which adjustments the manual cells save against — set once by the table.
const EntityCtx = createContext<EntityType>('ingredient')

interface Props {
  ledger: IngStockLedger
  group: 'flat' | 'supplier'
  /** Same ledger layout serves the Ingredients and Packaging tabs. */
  entityType?: EntityType
}

export function IngredientStockTable({ ledger, group, entityType = 'ingredient' }: Props) {
  const { rows, months } = ledger
  const isPkg = entityType === 'packaging'
  const viewHref = `/stock-movements?view=${isPkg ? 'packaging' : 'ingredients'}`
  const noun = isPkg ? 'packaging item' : 'ingredient'
  const seedLabel = 'End Jul'
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((r) => r.name.toLowerCase().includes(q) || r.sku.toLowerCase().includes(q) || r.supplier_name.toLowerCase().includes(q))
  }, [rows, query])

  const groups = useMemo(() => {
    if (group !== 'supplier') return [{ key: 'all', name: null as string | null, rows: filtered }]
    const by = new Map<string, IngStockRow[]>()
    for (const r of filtered) {
      const k = r.supplier_name
      if (!by.has(k)) by.set(k, [])
      by.get(k)!.push(r)
    }
    return Array.from(by.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([name, rs]) => ({ key: name, name, rows: rs }))
  }, [group, filtered])

  const minWidth = 240 + 74 + months.length * 7 * 58

  // Total stock holding $ = sum of every ingredient's EOM value (NZ + AUS in
  // NZ$) — across ALL ingredients, independent of the search filter.
  const monthTotal = (m: string) => rows.reduce((s, r) => s + (r.total.cells[m]?.value ?? 0), 0)
  const monthIn    = (m: string) => rows.reduce((s, r) => s + (r.total.cells[m]?.inboundValue ?? 0), 0)
  const monthOut   = (m: string) => rows.reduce((s, r) => s + (r.total.cells[m]?.outValue ?? 0), 0)
  const monthUsed  = (m: string) => rows.reduce((s, r) => s + (r.total.cells[m]?.usedValue ?? 0), 0)
  const todayMonth = new Date().toISOString().slice(0, 7) + '-01'
  const currentMonth = months.includes(todayMonth) ? todayMonth : months[0]

  return (
    <div className="space-y-3">
      {months.length > 0 && (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 flex items-stretch gap-5 flex-wrap">
          <div className="shrink-0">
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Total stock holding</div>
            <div className="text-2xl font-semibold text-emerald-800 leading-tight">{money(monthTotal(currentMonth), 'NZ$')}</div>
            <div className="text-[10px] text-gray-400">as at {label(currentMonth)} EOM · all {isPkg ? 'packaging' : 'ingredients'} (NZ + AUS in NZ$)</div>
          </div>
          <div className="flex-1 min-w-0 overflow-x-auto border-l border-gray-100 pl-4">
            <div className="flex gap-2">
              {months.map((m) => (
                <div key={m} className={`text-right px-2 py-1 rounded shrink-0 ${m === currentMonth ? 'bg-emerald-50' : ''}`}>
                  <div className="text-[9px] uppercase tracking-wide text-gray-400">{label(m)}</div>
                  <div className="text-[10px] text-emerald-700 tabular-nums leading-tight" title="Value of stock received this month — POs + manual + transfers in (NZ$)">In {money(monthIn(m), 'NZ$')}</div>
                  <div className="text-[10px] text-blue-600 tabular-nums leading-tight" title={`Value of ${isPkg ? 'packaging' : 'ingredients'} used in production this month (NZ$)`}>Used {money(monthUsed(m), 'NZ$')}</div>
                  <div className="text-[10px] text-rose-600 tabular-nums leading-tight" title="Value of stock transferred out to the other market this month, NZ↔AU (NZ$)">Out {money(monthOut(m), 'NZ$')}</div>
                  <div className="text-xs font-medium text-gray-700 tabular-nums leading-tight" title="Closing stock value (NZ$)">EOM {money(monthTotal(m), 'NZ$')}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="inline-flex rounded-md border border-gray-300 overflow-hidden text-xs">
          <Link href={viewHref}
            className={`px-3 py-1.5 font-medium ${group === 'flat' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}>By {isPkg ? 'item' : 'ingredient'}</Link>
          <Link href={`${viewHref}&group=supplier`}
            className={`px-3 py-1.5 font-medium border-l border-gray-300 ${group === 'supplier' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}>By supplier</Link>
        </div>
        <div className="relative">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search ${isPkg ? 'packaging' : 'ingredient'}, SKU or supplier…`}
            className="text-xs border border-gray-300 rounded-md pl-7 pr-6 py-1.5 w-64 focus:outline-none focus:ring-2 focus:ring-gray-300" />
          <span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs">⌕</span>
          {query && <button onClick={() => setQuery('')} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 text-xs">✕</button>}
        </div>
        {query && <span className="text-xs text-gray-500">{filtered.length} match{filtered.length === 1 ? '' : 'es'}</span>}
        <span className="text-xs text-gray-500 hidden lg:inline">
          Opening + in − used − wastage − out = system · In: <span className="text-emerald-700">green = from a PO</span>, <span className="text-amber-600">amber = typed</span> · Out = transfers to the other market · enter your month-end count to override
        </span>
      </div>

      {rows.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-500">
          Nothing to show yet — set an end-of-July count on {isPkg ? 'a packaging item' : 'an ingredient'}, or once production plans and POs exist the ledger fills in.
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-500">
          No {noun} matches “{query}”.
        </div>
      ) : (
        <EntityCtx.Provider value={entityType}>
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="overflow-auto max-h-[calc(100vh-230px)]">
            <table className="text-xs tabular-nums border-separate border-spacing-0" style={{ minWidth }}>
              <thead>
                <tr>
                  <th className="sticky left-0 top-0 z-40 bg-gray-50 h-7 border-b border-gray-200" />
                  <th className="sticky left-[240px] top-0 z-40 bg-gray-50 h-7 border-b border-r-2 border-gray-300 text-[10px] font-semibold text-gray-500 uppercase tracking-wide">Opening<div className="text-[8px] font-normal normal-case text-gray-400">{seedLabel}</div></th>
                  {months.map((m, i) => (
                    <th key={m} colSpan={7} className={`sticky top-0 z-30 h-7 text-center text-[10px] font-bold uppercase tracking-wider text-emerald-800 bg-emerald-50 border-b border-gray-200 ${i > 0 ? 'border-l-2 border-emerald-200' : ''}`}>{label(m)}</th>
                  ))}
                </tr>
                <tr>
                  <th className="sticky left-0 top-7 z-40 bg-gray-50 px-3 py-1.5 text-left text-[10px] font-semibold text-gray-500 uppercase tracking-wide border-b border-gray-200 w-[240px] min-w-[240px]">{isPkg ? 'Packaging' : 'Ingredient'}</th>
                  <th className="sticky left-[240px] top-7 z-40 bg-gray-50 border-b border-r-2 border-gray-300" />
                  {months.map((m, i) => (
                    <Fragment key={m}>
                      <th className={`top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-gray-400 uppercase border-b border-gray-200 ${i > 0 ? 'border-l-2 border-emerald-200' : ''}`}>In</th>
                      <th className="top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-rose-400 uppercase border-b border-gray-200" title="Out — stock shipped to the other market on a transfer (NZ↔AU). Not waste (own column) and not used.">Out</th>
                      <th className="top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-gray-400 uppercase border-b border-gray-200">Used</th>
                      <th className="top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-gray-400 uppercase border-b border-gray-200">Waste</th>
                      <th className="top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-gray-400 uppercase border-b border-gray-200">Sys</th>
                      <th className="top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-gray-400 uppercase border-b border-gray-200">Actual</th>
                      <th className="top-7 sticky z-30 bg-gray-50 px-1.5 py-1.5 text-right text-[9px] font-semibold text-gray-400 uppercase border-b border-gray-200">Value</th>
                    </Fragment>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => (
                  <Fragment key={g.key}>
                    {g.name && (
                      <tr>
                        <td colSpan={2 + months.length * 7} className="sticky left-0 bg-gray-100/70 px-3 py-1.5 text-[11px] font-bold text-gray-700 border-y border-gray-200">{g.name} · {g.rows.length}</td>
                      </tr>
                    )}
                    {g.rows.map((r) => (
                      <IngredientRows key={r.entity_id} row={r} months={months} uomLabel={r.uom} />
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        </EntityCtx.Provider>
      )}
    </div>
  )
}

function IngredientRows({ row, months, uomLabel }: { row: IngStockRow; months: string[]; uomLabel: string }) {
  const [open, setOpen] = useState(false)
  // Drivers per product per month for the expand. Keyed by MARKET + product:
  // a dual-made product is a separate driver per build (the AU one is already
  // named "… (AU)"), so an NZ build never gets folded into the AU line.
  const drivers = useMemo(() => {
    const byProduct = new Map<string, { key: string; sku: string; name: string; byMonth: Record<string, number> }>()
    for (const m of months) {
      for (const mk of [row.nz, row.au]) {
        for (const d of mk.cells[m]?.drivers ?? []) {
          const key = `${mk.market}|${d.product_id}`
          if (!byProduct.has(key)) byProduct.set(key, { key, sku: d.sku, name: d.name, byMonth: {} })
          const p = byProduct.get(key)!
          p.byMonth[m] = (p.byMonth[m] ?? 0) + d.used
        }
      }
    }
    return Array.from(byProduct.values()).sort((a, b) => a.name.localeCompare(b.name))
  }, [row, months])

  // Only show a market's row when that market actually has activity (used in a
  // recipe, received, counted or wasted). Total only when it's in BOTH.
  const cellActive = (c: IngCell) => !!(c.used || c.inbound || c.wastage || c.transferIn || c.transferOut || c.counted != null)
  const auActiveRaw = row.au.opening !== 0 || months.some((m) => cellActive(row.au.cells[m]))
  // An item with no activity anywhere still gets its NZ row, so a first
  // count can be entered (the packaging ledger starts blank).
  const nzActive = row.nz.opening !== 0 || months.some((m) => cellActive(row.nz.cells[m])) || !auActiveRaw
  const auActive = row.au.opening !== 0 || months.some((m) => cellActive(row.au.cells[m]))
  const showTotal = nzActive && auActive
  const expandBtn = <button onClick={() => setOpen((v) => !v)} className="text-gray-400 hover:text-gray-700 mr-1">{open ? '▾' : '▸'}</button>

  return (
    <>
      {nzActive && (
        <MarketRow row={row} market="NZ" data={row.nz} cur="NZ$" months={months} uomLabel={uomLabel} head={expandBtn} showName topDivider />
      )}
      {auActive && (
        <MarketRow row={row} market="AU" data={row.au} cur="A$" months={months} uomLabel={uomLabel} head={nzActive ? undefined : expandBtn} showName={!nzActive} topDivider={!nzActive} />
      )}
      {showTotal && <MarketRow row={row} market="TOTAL" data={row.total} cur="NZ$" months={months} uomLabel={uomLabel} isTotal />}
      {open && drivers.map((d) => (
        <tr key={d.key} className="text-[11px]">
          <td className="sticky left-0 bg-emerald-50/40 pl-9 pr-3 py-1 text-gray-600 border-b border-gray-100">└ {d.name} <span className="text-gray-400 font-mono text-[9px]">{d.sku}</span></td>
          <td className="sticky left-[240px] bg-emerald-50/40 border-b border-r-2 border-gray-300" />
          {months.map((m, i) => (
            <Fragment key={m}>
              <td className={`bg-emerald-50/30 border-b border-gray-100 ${i > 0 ? 'border-l-2 border-emerald-200' : ''}`} />
              <td className="bg-emerald-50/30 border-b border-gray-100" />
              <td className="bg-emerald-50/30 border-b border-gray-100 px-1.5 text-right text-blue-700">{d.byMonth[m] ? nf(d.byMonth[m]) : ''}</td>
              <td colSpan={4} className="bg-emerald-50/30 border-b border-gray-100" />
            </Fragment>
          ))}
        </tr>
      ))}
    </>
  )
}

function MarketRow({ row, market, data, cur, months, uomLabel, head, showName, isTotal, topDivider }: {
  row: IngStockRow; market: 'NZ' | 'AU' | 'TOTAL'; data: IngMarketRow; cur: 'NZ$' | 'A$'
  months: string[]; uomLabel: string; head?: React.ReactNode; showName?: boolean; isTotal?: boolean; topDivider?: boolean
}) {
  const badge = market === 'NZ'
    ? <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-gray-800 text-white">NZ</span>
    : market === 'AU'
      ? <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 border border-sky-200">AUS</span>
      : <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-gray-200 text-gray-700">TOTAL</span>
  // Opaque backgrounds are required: the Name + Opening columns are sticky, so a
  // translucent fill lets the scrolling value columns bleed through underneath.
  const bg = market === 'AU' ? 'bg-sky-50' : isTotal ? 'bg-gray-50' : 'bg-white'
  const editable = market !== 'TOTAL'
  // Solid divider above each ingredient block; thin separators between its market rows.
  const topB = topDivider ? ' border-t-2 border-gray-300' : ''
  const rowBorder = (isTotal ? 'border-b-2 border-gray-300' : 'border-b border-gray-100') + topB

  return (
    <tr className={`${bg}`}>
      <td className={`sticky left-0 z-10 ${bg} px-3 py-1 ${rowBorder}`}>
        <div className="flex items-center gap-1.5">
          {showName ? head : <span className="w-4" />}
          {badge}
          {showName
            ? <span className="font-medium text-gray-900 truncate max-w-[150px]">{row.name}</span>
            : <span className="text-gray-400 text-[10px] truncate max-w-[150px]">{row.name}</span>}
        </div>
        {showName && <div className="text-[9px] font-mono text-gray-400 pl-[26px]">{row.sku} · {uomLabel}</div>}
      </td>
      {/* Opening (end-July count) */}
      <td className={`sticky left-[240px] z-10 ${bg} px-1.5 py-1 text-right border-r-2 border-gray-300 ${rowBorder} text-gray-500`}>
        {editable
          ? <ManualCell entity={row.entity_id} market={market} month="2026-07-01" field="count" units={data.opening || null} comment={data.openingComment} tone="count" uom={uomLabel} />
          : nf(data.opening)}
      </td>
      {months.map((m, i) => {
        const c = data.cells[m]
        return (
          <Fragment key={m}>
            <td className={`px-1 py-0.5 text-right ${rowBorder} ${i > 0 ? 'border-l-2 border-emerald-100' : ''}`}>
              {editable ? (
                <div className="flex flex-col items-end gap-0.5">
                  {c.inboundPo > 0 && (
                    <span className="text-emerald-700 font-semibold leading-none" title="From a purchase order — received through Procurement">
                      {nf(c.inboundPo)} <span className="text-[8px] font-bold text-emerald-600 align-middle">PO</span>
                    </span>
                  )}
                  <ManualCell entity={row.entity_id} market={market} month={m} field="inbound" units={c.inboundManual || null} comment={c.inboundComment} tone="inbound" uom={uomLabel} />
                  {c.inboundManual > 0 && <div className="text-[8px] text-amber-600 font-semibold leading-none">typed</div>}
                  {c.transferIn > 0 && <div className="text-[8px] text-teal-600 leading-none">+{nf(c.transferIn)} transfer</div>}
                </div>
              ) : (
                <span className="leading-none">
                  {c.inboundPo > 0 && <span className="text-emerald-700 font-semibold">{nf(c.inboundPo)}</span>}
                  {c.inboundManual > 0 && <span className="text-amber-600">{c.inboundPo > 0 ? ' +' : ''}{nf(c.inboundManual)}</span>}
                  {c.transferIn > 0 && <span className="text-teal-600">{(c.inboundPo || c.inboundManual) ? ' +' : ''}{nf(c.transferIn)}</span>}
                  {!c.inboundPo && !c.inboundManual && !c.transferIn && <span className="text-gray-300">—</span>}
                </span>
              )}
            </td>
            <td className={`px-1.5 py-1 text-right ${rowBorder}`} title={c.transferOut ? 'Leaving on a transfer to the other market' : undefined}>
              {c.transferOut > 0 ? <span className="text-rose-600 font-medium">−{nf(c.transferOut)}</span> : <span className="text-gray-300">—</span>}
            </td>
            <td className={`px-1.5 py-1 text-right text-blue-700 ${rowBorder}`}>{nf(c.used)}</td>
            <td className={`px-1 py-0.5 text-right ${rowBorder}`}>
              {editable ? <ManualCell entity={row.entity_id} market={market} month={m} field="wastage" units={c.wastage || null} comment={c.wastageComment} tone="waste" uom={uomLabel} /> : nf(c.wastage)}
            </td>
            <td className={`px-1.5 py-1 text-right text-gray-400 ${rowBorder}`}>{c.counted != null ? <s>{nf(c.system)}</s> : nf(c.system)}</td>
            <td className={`px-1 py-0.5 text-right ${rowBorder}`}>
              {editable
                ? <ManualCell entity={row.entity_id} market={market} month={m} field="count" units={c.counted} comment={c.countComment} tone="count" uom={uomLabel} placeholderVal={c.system} />
                : <span className="font-semibold">{nf(c.eom)}</span>}
            </td>
            <td className={`px-1.5 py-1 text-right text-emerald-800 ${rowBorder} ${isTotal ? 'font-semibold' : ''}`}>{money(c.value, cur)}</td>
          </Fragment>
        )
      })}
    </tr>
  )
}

/** Editable number + comment popover. Sends units and comment together so the
 *  server keeps both in step. */
function ManualCell({ entity, market, month, field, units, comment, tone, uom, placeholderVal }: {
  entity: string; market: 'NZ' | 'AU'; month: string; field: 'wastage' | 'count' | 'inbound'
  units: number | null; comment: string | null; tone: 'waste' | 'count' | 'inbound'; uom: string; placeholderVal?: number
}) {
  const router = useRouter()
  const entityType = useContext(EntityCtx)
  const [pending, start] = useTransition()
  const [val, setVal] = useState<string>(units == null ? '' : String(units))
  const [cmt, setCmt] = useState<string>(comment ?? '')
  const [openC, setOpenC] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const btnRef = useRef<HTMLButtonElement>(null)

  function save(nextVal: string, nextCmt: string) {
    const u = nextVal.trim() === '' ? null : Number(nextVal)
    if (u != null && !Number.isFinite(u)) return
    start(async () => {
      await setStockAdjustment({ entity_type: entityType, entity_id: entity, year_month: month, market, field, units: u, comment: nextCmt.trim() || null })
      router.refresh()
    })
  }
  const hasComment = (comment ?? '').trim().length > 0
  const border = tone === 'waste' ? 'border-rose-200 focus:border-rose-400'
    : tone === 'inbound' ? (units != null ? 'border-amber-400 focus:border-amber-500' : 'border-gray-200 focus:border-amber-400')
    : 'border-violet-200 focus:border-violet-400'
  const text = tone === 'waste' ? 'text-rose-700'
    : tone === 'inbound' ? (units != null ? 'text-amber-700 font-semibold' : 'text-gray-400')
    : (units != null ? 'text-violet-700 font-semibold' : 'text-gray-500')
  const cmtLabel = tone === 'waste' ? 'Why wasted' : tone === 'inbound' ? 'Received without a PO — note' : 'Why the count differs'
  const cmtPlaceholder = tone === 'waste' ? (entityType === 'packaging' ? 'e.g. damaged cartons' : 'e.g. spoiled at Brand Nation') : tone === 'inbound' ? 'e.g. sample stock in, no PO' : (entityType === 'packaging' ? 'e.g. recount — 200 short' : 'e.g. recount — 5kg short')

  return (
    <span className="inline-flex items-center gap-0.5 justify-end">
      <input value={val} disabled={pending} inputMode="decimal"
        onChange={(e) => setVal(e.target.value)}
        onBlur={() => { if ((val.trim() === '' ? null : Number(val)) !== units) save(val, cmt) }}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
        placeholder={placeholderVal != null && placeholderVal !== 0 ? String(Math.round(placeholderVal)) : (tone === 'waste' ? '0' : '—')}
        className={`w-12 text-right text-[11px] tabular-nums bg-white border rounded px-1 py-0.5 ${border} ${text} placeholder:text-gray-300`} />
      <button ref={btnRef} type="button" title={hasComment ? comment! : 'Add a note'}
        onClick={() => { const r = btnRef.current?.getBoundingClientRect(); if (r) setPos({ top: r.bottom + 4, left: Math.max(8, r.right - 240) }); setOpenC(true) }}
        className={`text-[9px] w-4 h-4 rounded border inline-flex items-center justify-center ${hasComment ? 'bg-violet-50 border-violet-300 text-violet-600' : 'border-gray-200 text-gray-300 hover:text-gray-500'}`}>✎</button>
      {openC && createPortal(
        <>
          {/* Rendered on document.body so the scrollable table can't clip it. */}
          <div className="fixed inset-0 z-[90]" onClick={() => { setOpenC(false); if (cmt !== (comment ?? '')) save(val, cmt) }} />
          <div style={{ position: 'fixed', top: pos.top, left: pos.left }} className="z-[100] w-56 bg-white border border-gray-200 rounded-lg shadow-lg p-2.5">
            <div className="text-[10px] font-semibold text-gray-600 mb-1">{cmtLabel}</div>
            <textarea value={cmt} onChange={(e) => setCmt(e.target.value)} autoFocus
              placeholder={cmtPlaceholder}
              className="w-full text-xs border border-gray-200 rounded p-1.5 min-h-[52px] resize-y" />
            <div className="flex justify-end mt-1.5">
              <button type="button" onClick={() => { setOpenC(false); save(val, cmt) }} className="text-[11px] font-medium px-2.5 py-1 rounded bg-gray-900 text-white">Save</button>
            </div>
          </div>
        </>,
        document.body,
      )}
    </span>
  )
}
