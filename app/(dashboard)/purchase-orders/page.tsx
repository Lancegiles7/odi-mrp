import type { Metadata } from 'next'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { POQuickView, type QuickViewLine } from '@/components/purchase-orders/po-quick-view'

export const metadata: Metadata = { title: 'Purchase orders' }

interface POListRow {
  id: string
  po_number: string
  po_type: string | null
  destination_supplier_id: string | null
  status: 'draft' | 'submitted' | 'partially_received' | 'received' | 'cancelled'
  order_date: string
  expected_delivery_date: string | null
  supplier_id: string
  market: string | null
}

interface PageProps {
  searchParams: { status?: string; supplier?: string; type?: string }
}

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  partially_received: 'Partial',
  received: 'Received',
  cancelled: 'Cancelled',
}

const STATUS_CLS: Record<string, string> = {
  draft:              'bg-gray-100 text-gray-600',
  submitted:          'bg-blue-100 text-blue-700',
  partially_received: 'bg-amber-100 text-amber-800',
  received:           'bg-emerald-100 text-emerald-700',
  cancelled:          'bg-gray-100 text-gray-500 line-through',
}

function fmtDate(d: string | null): string {
  if (!d) return '—'
  const [y, m, day] = d.slice(0, 10).split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, day))
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' })
}

export default async function PurchaseOrdersPage({ searchParams }: PageProps) {
  const supabase = createClient()

  const [{ data: pos }, { data: suppliers }, { data: lines }, { data: products }, { data: ingredients }, { data: packaging }] = await Promise.all([
    supabase.from('purchase_orders')
      .select('id, po_number, po_type, destination_supplier_id, status, order_date, expected_delivery_date, supplier_id, market')
      .order('po_number', { ascending: false }) as unknown as Promise<{ data: POListRow[] | null }>,
    supabase.from('suppliers')
      .select('id, name')
      .eq('is_active', true)
      .order('name') as unknown as Promise<{ data: Array<{ id: string; name: string }> | null }>,
    supabase.from('purchase_order_lines')
      .select('purchase_order_id, quantity_ordered, unit_cost, ingredient_id, product_id, packaging_id, description, unit_of_measure') as unknown as Promise<{ data: Array<{
        purchase_order_id: string; quantity_ordered: number; unit_cost: number | null
        ingredient_id: string | null; product_id: string | null; packaging_id: string | null
        description: string | null; unit_of_measure: string | null
      }> | null }>,
    supabase.from('products').select('id, name').is('deleted_at', null) as unknown as Promise<{ data: Array<{ id: string; name: string }> | null }>,
    supabase.from('ingredients').select('id, name') as unknown as Promise<{ data: Array<{ id: string; name: string }> | null }>,
    supabase.from('packaging').select('id, name') as unknown as Promise<{ data: Array<{ id: string; name: string }> | null }>,
  ])

  const allPos = pos ?? []
  const supplierById = new Map((suppliers ?? []).map((s) => [s.id, s.name]))
  const productName    = new Map((products ?? []).map((p) => [p.id, p.name]))
  const ingredientName = new Map((ingredients ?? []).map((i) => [i.id, i.name]))
  const packagingName  = new Map((packaging ?? []).map((p) => [p.id, p.name]))

  // Aggregate line counts, totals, units and item detail per PO. The detail feeds
  // the quick-view popover on each row — the data is already loaded here, so the
  // popover opens instantly with no extra fetch.
  const linesByPo = new Map<string, { count: number; total: number; units: number; kinds: Set<string>; detail: QuickViewLine[] }>()
  for (const l of lines ?? []) {
    const cur = linesByPo.get(l.purchase_order_id) ?? { count: 0, total: 0, units: 0, kinds: new Set<string>(), detail: [] as QuickViewLine[] }
    cur.count += 1
    cur.units += Number(l.quantity_ordered)
    if (l.unit_cost != null) cur.total += Number(l.unit_cost) * Number(l.quantity_ordered)
    const name = l.product_id ? (productName.get(l.product_id) ?? 'Product')
      : l.ingredient_id ? (ingredientName.get(l.ingredient_id) ?? 'Ingredient')
      : l.packaging_id ? (packagingName.get(l.packaging_id) ?? 'Packaging')
      : (l.description || 'Item')
    cur.kinds.add(l.product_id ? 'product' : l.ingredient_id ? 'ingredient' : l.packaging_id ? 'packaging' : 'other')
    // Unit only matters on weight/count stock lines (kg, each…), not finished goods.
    const uom = (l.ingredient_id || l.packaging_id) ? l.unit_of_measure : null
    cur.detail.push({ name, qty: Number(l.quantity_ordered), uom, unitCost: l.unit_cost != null ? Number(l.unit_cost) : null })
    linesByPo.set(l.purchase_order_id, cur)
  }

  const kindLabel = (kinds: Set<string>): string =>
    kinds.size !== 1 ? 'Mixed'
      : kinds.has('product') ? 'Finished goods'
      : kinds.has('ingredient') ? 'Ingredients'
      : kinds.has('packaging') ? 'Packaging' : 'Other'

  const filterStatus   = searchParams.status   ?? 'all'
  const filterSupplier = searchParams.supplier ?? 'all'
  const filterType     = searchParams.type     ?? 'all'
  const poType = (p: POListRow) => (p.po_type === 'transfer' ? 'transfer' : 'purchase')

  // Overdue = still open (submitted/partial) and its expected date is today or
  // past — it should have arrived but hasn't been (fully) received yet.
  const today = new Date().toISOString().slice(0, 10)
  const daysOverdue = (d: string | null): number | null => {
    if (!d) return null
    const n = Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(d.slice(0, 10) + 'T00:00:00Z')) / 86_400_000)
    return n < 0 ? null : n
  }
  const isOverdue = (p: POListRow) =>
    ['submitted', 'partially_received'].includes(p.status) && daysOverdue(p.expected_delivery_date) !== null

  const matchStatus = (p: POListRow) =>
    filterStatus === 'all' ? true : filterStatus === 'overdue' ? isOverdue(p) : p.status === filterStatus
  const filtered = allPos.filter((p) =>
    matchStatus(p) &&
    (filterType === 'all'     || poType(p) === filterType) &&
    (filterSupplier === 'all' || p.supplier_id === filterSupplier),
  )
  // Overdue view: most-overdue (oldest expected) first.
  if (filterStatus === 'overdue') {
    filtered.sort((a, b) => (a.expected_delivery_date ?? '').localeCompare(b.expected_delivery_date ?? ''))
  }

  // Derived stats
  const totalCount = allPos.length
  const awaitingCount = allPos.filter((p) => p.status === 'submitted').length
  const partialCount  = allPos.filter((p) => p.status === 'partially_received').length
  const overdueCount  = allPos.filter(isOverdue).length

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Purchase orders</h1>
          <p className="text-sm text-gray-500 mt-1">
            {totalCount} POs · {awaitingCount} awaiting receipt{partialCount > 0 ? ` · ${partialCount} partial` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/purchase-orders/new-transfer"
            className="px-3 py-1.5 text-sm bg-violet-600 text-white rounded-md hover:bg-violet-700"
          >
            + New transfer
          </Link>
          <Link
            href="/purchase-orders/new"
            className="px-3 py-1.5 text-sm bg-gray-900 text-white rounded-md hover:bg-gray-800"
          >
            + New PO
          </Link>
        </div>
      </div>

      <div className="bg-white border border-gray-200 rounded-lg p-3 flex items-center gap-3">
        <span className="text-xs text-gray-500">Filter:</span>
        <form className="flex items-center gap-2" action="/purchase-orders" method="get">
          <select name="type" defaultValue={filterType} className="text-xs border border-gray-300 rounded-md px-2 py-1.5">
            <option value="all">All types</option>
            <option value="purchase">Purchase</option>
            <option value="transfer">Transfer</option>
          </select>
          <select name="status" defaultValue={filterStatus} className="text-xs border border-gray-300 rounded-md px-2 py-1.5">
            <option value="all">All statuses</option>
            <option value="overdue">⚠ Overdue / due — needs receipting</option>
            <option value="draft">Draft</option>
            <option value="submitted">Submitted</option>
            <option value="partially_received">Partial</option>
            <option value="received">Received</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <select name="supplier" defaultValue={filterSupplier} className="text-xs border border-gray-300 rounded-md px-2 py-1.5">
            <option value="all">All suppliers</option>
            {(suppliers ?? []).map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
          <button className="text-xs px-2 py-1.5 bg-gray-100 border border-gray-300 rounded-md hover:bg-gray-200">Apply</button>
        </form>
      </div>

      {overdueCount > 0 && filterStatus !== 'overdue' && (
        <Link href="/purchase-orders?status=overdue"
          className="flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm hover:bg-amber-100">
          <span className="text-amber-900">
            <b>⚠ {overdueCount}</b> purchase order{overdueCount === 1 ? '' : 's'} overdue or due for receipting — expected by today but not fully received.
          </span>
          <span className="text-amber-800 font-medium whitespace-nowrap">Review →</span>
        </Link>
      )}

      {filtered.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-500">
          No purchase orders match this filter. Click <span className="font-medium">+ New PO</span> to create one.
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-gray-50 text-[10px] uppercase tracking-wider text-gray-500">
                <th className="text-left px-4 py-2 font-medium w-[160px]">PO #</th>
                <th className="text-left px-3 py-2 font-medium w-[92px]">Type</th>
                <th className="text-left px-4 py-2 font-medium">Supplier / route</th>
                <th className="text-right px-3 py-2 font-medium w-[60px]">Lines</th>
                <th className="text-right px-3 py-2 font-medium w-[110px]">Total</th>
                <th className="text-left px-3 py-2 font-medium w-[110px]">Status</th>
                <th className="text-left px-3 py-2 font-medium w-[100px]">Order date</th>
                <th className="text-left px-3 py-2 font-medium w-[100px]">Expected</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((p) => {
                const stats = linesByPo.get(p.id) ?? { count: 0, total: 0, units: 0, kinds: new Set<string>(), detail: [] as QuickViewLine[] }
                const isTransfer = poType(p) === 'transfer'
                const subtitle = isTransfer ? 'Transfer' : `${kindLabel(stats.kinds)} · ${p.market === 'AU' ? 'AU' : 'NZ'}`
                const route = `${supplierById.get(p.supplier_id) ?? '—'} → ${supplierById.get(p.destination_supplier_id ?? '') ?? '—'}`
                const legs = isTransfer && p.expected_delivery_date ? `Arrives ${fmtDate(p.expected_delivery_date)}` : null
                return (
                  <tr key={p.id} className="border-t border-gray-100 hover:bg-gray-50">
                    <td className="px-4 py-2 font-mono">
                      <span className="inline-flex items-center gap-2">
                        <POQuickView
                          poNumber={p.po_number}
                          subtitle={subtitle}
                          legs={legs}
                          lines={stats.detail}
                          totalUnits={stats.units}
                          totalCost={stats.total}
                          footerLeft={isTransfer ? route : (supplierById.get(p.supplier_id) ?? null)}
                          href={`/purchase-orders/${p.id}`}
                          isTransfer={isTransfer}
                        />
                        <span>
                          <Link href={`/purchase-orders/${p.id}`} className="hover:underline text-gray-900">{p.po_number}</Link>
                          {p.market === 'AU' && (
                            <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 font-sans">AU</span>
                          )}
                        </span>
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${isTransfer ? 'bg-violet-100 text-violet-700' : 'bg-emerald-50 text-emerald-700'}`}>
                        {isTransfer ? 'Transfer' : 'Purchase'}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-gray-700">
                      {isTransfer
                        ? <span>{supplierById.get(p.supplier_id) ?? '—'} <span className="text-gray-400">→</span> {supplierById.get(p.destination_supplier_id ?? '') ?? '—'}</span>
                        : (supplierById.get(p.supplier_id) ?? '—')}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{stats.count}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {stats.total > 0 ? `$${stats.total.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : <span className="text-gray-400">—</span>}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${STATUS_CLS[p.status]}`}>
                        {STATUS_LABEL[p.status]}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-gray-700">{fmtDate(p.order_date)}</td>
                    <td className="px-3 py-2 text-gray-700">
                      {fmtDate(p.expected_delivery_date)}
                      {isOverdue(p) && (() => { const n = daysOverdue(p.expected_delivery_date) ?? 0
                        return <div className="mt-0.5 text-[9px] font-bold text-amber-700">{n === 0 ? 'due today' : `${n}d overdue`}</div> })()}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
