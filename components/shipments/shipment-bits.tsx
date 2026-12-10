import type { ShipmentDirection, ShipmentStatus, ContainerType } from '@/lib/shipments'

export const DIRECTION_LABEL: Record<ShipmentDirection, string> = {
  AU_TO_NZ: 'Australia → New Zealand',
  NZ_TO_AU: 'New Zealand → Australia',
}

export function fmtDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T00:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })
}

function Flag({ c }: { c: 'NZ' | 'AU' }) {
  return <span className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded ${c === 'AU' ? 'bg-sky-100 text-sky-800' : 'bg-gray-900 text-white'}`}>{c}</span>
}

export function RouteFlags({ direction }: { direction: ShipmentDirection }) {
  const [from, to]: ['NZ' | 'AU', 'NZ' | 'AU'] = direction === 'AU_TO_NZ' ? ['AU', 'NZ'] : ['NZ', 'AU']
  return (
    <span className="inline-flex items-center gap-1.5 font-medium">
      <Flag c={from} /> <span className="text-emerald-700 font-bold">→</span> <Flag c={to} />
    </span>
  )
}

const STATUS_STYLE: Record<ShipmentStatus, string> = {
  planned:   'bg-gray-100 text-gray-600',
  departed:  'bg-blue-50 text-blue-700',
  arrived:   'bg-emerald-50 text-emerald-700',
  cancelled: 'bg-rose-50 text-rose-600',
}

export function StatusPill({ status }: { status: ShipmentStatus }) {
  // Arrived = done → green tick instead of a pill (the row is also softened).
  if (status === 'arrived') {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-700">
        <svg viewBox="0 0 24 24" className="h-[15px] w-[15px]">
          <circle cx="12" cy="12" r="10" fill="#ecfdf5" stroke="#a7f3d0" strokeWidth="1.5" />
          <path d="M17 9l-5.5 6L8 12" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        Arrived
      </span>
    )
  }
  return <span className={`text-[10.5px] font-semibold rounded-full px-2.5 py-0.5 ${STATUS_STYLE[status]}`}>{status[0].toUpperCase() + status.slice(1)}</span>
}

// Air vs sea, read from the shipment's container/freight type — no separate field.
// air → Air freight · 40ft/20ft/lcl → Sea freight · other/unset → —
export function FreightBadge({ containerType }: { containerType: ContainerType | null }) {
  if (containerType === 'air') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-bold rounded-full px-2.5 py-0.5 bg-indigo-50 text-indigo-700 whitespace-nowrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-[13px] w-[13px]"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z" /></svg>
        Air freight
      </span>
    )
  }
  if (containerType === '40ft' || containerType === '20ft' || containerType === 'lcl') {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-bold rounded-full px-2.5 py-0.5 bg-cyan-50 text-cyan-700 whitespace-nowrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-[13px] w-[13px]"><path d="M3 15l2-5h14l2 5" /><path d="M2 18s1.5 2 4 2 4-2 4-2 1.5 2 4 2 4-2 4-2" /><path d="M12 3v7" /></svg>
        Sea freight
      </span>
    )
  }
  return <span className="text-[11px] font-semibold text-gray-300">—</span>
}
