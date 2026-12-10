import type { Metadata } from 'next'
import Link from 'next/link'
import { listShipments, type ShipmentListRow } from '@/lib/shipments'
import { NewShipmentButton } from '@/components/shipments/new-shipment-button'
import { RouteFlags, StatusPill, FreightBadge, fmtDate } from '@/components/shipments/shipment-bits'
import { POQuickView, type QuickViewLine } from '@/components/purchase-orders/po-quick-view'

export const metadata: Metadata = { title: 'Shipments' }

export default async function ShipmentsPage() {
  const shipments = await listShipments()

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Shipments</h1>
          <p className="text-sm text-gray-500 mt-1">Book a freight movement once, then load transfers and purchase orders onto it. The shipment owns the depart / arrive dates.</p>
        </div>
        <NewShipmentButton />
      </div>

      {shipments.length === 0 ? (
        <div className="bg-white border border-dashed border-gray-300 rounded-lg p-8 text-center text-sm text-gray-500">
          No shipments yet. Create one with <span className="font-medium">+ New shipment</span>, then load transfers and purchase orders onto it (from here or the Create‑transfer dialog on Production).
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-200">
                <th className="text-left font-semibold px-4 py-2.5">Shipment</th>
                <th className="text-left font-semibold px-3 py-2.5">Route</th>
                <th className="text-left font-semibold px-3 py-2.5">Freight</th>
                <th className="text-left font-semibold px-3 py-2.5">Depart</th>
                <th className="text-left font-semibold px-3 py-2.5">Arrive</th>
                <th className="text-left font-semibold px-3 py-2.5">Status</th>
                <th className="text-right font-semibold px-3 py-2.5">Orders</th>
                <th className="text-right font-semibold px-4 py-2.5">Units</th>
              </tr>
            </thead>
            <tbody>
              {shipments.map((s: ShipmentListRow) => {
                const freightWord = s.container_type === 'air' ? 'Air'
                  : (s.container_type === '40ft' || s.container_type === '20ft' || s.container_type === 'lcl') ? 'Sea' : ''
                const lines: QuickViewLine[] = s.items.map((it) => ({
                  name: it.contents && it.contents !== '—' ? `${it.po_number} · ${it.contents}` : it.po_number,
                  qty: it.units,
                  uom: 'u',
                  tag: it.kind === 'transfer' ? 'TRN' : 'PO',
                }))
                const done = s.status === 'arrived'
                const dim = done ? 'opacity-60' : ''
                return (
                <tr key={s.id} className={`border-b border-gray-100 last:border-0 ${done ? 'bg-emerald-50/40' : 'hover:bg-gray-50'}`}>
                  <td className={`px-4 py-2.5 ${dim}`}>
                    <span className="inline-flex items-center gap-2">
                      <POQuickView
                        poNumber={s.shipment_number}
                        subtitle={`${s.direction === 'AU_TO_NZ' ? 'AU → NZ' : 'NZ → AU'}${freightWord ? ` · ${freightWord}` : ''}`}
                        lines={lines}
                        totalUnits={s.total_units}
                        totalCost={0}
                        footerLeft={s.carrier ?? null}
                        href={`/shipments/${s.id}`}
                        isTransfer={false}
                        openLabel="shipment"
                      />
                      <Link href={`/shipments/${s.id}`} className="font-semibold text-emerald-800 hover:underline">{s.shipment_number}</Link>
                    </span>
                  </td>
                  <td className={`px-3 py-2.5 ${dim}`}><RouteFlags direction={s.direction} /></td>
                  <td className={`px-3 py-2.5 ${dim}`}><FreightBadge containerType={s.container_type} /></td>
                  <td className={`px-3 py-2.5 whitespace-nowrap ${dim}`}>{fmtDate(s.depart_date)}</td>
                  <td className={`px-3 py-2.5 whitespace-nowrap ${dim}`}>{fmtDate(s.arrive_date)}</td>
                  <td className="px-3 py-2.5"><StatusPill status={s.status} /></td>
                  <td className={`px-3 py-2.5 text-right tabular-nums ${dim}`}>{s.transfer_count}</td>
                  <td className={`px-4 py-2.5 text-right tabular-nums font-medium ${dim}`}>{s.total_units.toLocaleString()}</td>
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
