'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Order, ShippingCompany, STATUS_LABELS, OrderStatus, OrderType, ORDER_TYPE_COLORS, OrderStatusLog } from '@/lib/types'
import { fetchAllOrders } from '@/lib/orders'
import { generateShippingExcel } from '@/lib/excel'
import { printLabels } from '@/lib/printLabels'
import { acceptOrder, shipOrder, deliverOrder, cancelOrder, bulkUpdateStatus, bulkShipOrders, markOrderReady, setMigrated, setIsReturned, revertOrdersSnapshot, confirmOrder } from '@/app/actions/orders'
import OrderStatusBadge from '@/components/OrderStatusBadge'
import OrderSyncPanel from '@/components/OrderSyncPanel'
import { formatDate, formatCurrency } from '@/lib/utils'
import Link from 'next/link'
import {
  FileDown, Search, Check, Truck, X, Eye,
  Package, Clock, CheckCircle, XCircle, ChevronDown, Pencil, Printer, FileUp, PackageCheck, PhoneCall,
} from 'lucide-react'

const BULK_STATUS_OPTIONS: { value: string; label: string; color: string }[] = [
  { value: 'new',       label: 'جديد',           color: 'text-blue-700 hover:bg-blue-50' },
  { value: 'confirmed', label: 'مؤكد',            color: 'text-indigo-700 hover:bg-indigo-50' },
  { value: 'preparing', label: 'جاري التجهيز',   color: 'text-orange-700 hover:bg-orange-50' },
  { value: 'ready',     label: 'جاهز',            color: 'text-teal-700 hover:bg-teal-50' },
  { value: 'shipped',   label: 'مشحون',           color: 'text-purple-700 hover:bg-purple-50' },
  { value: 'returned',  label: 'مرتجع',           color: 'text-amber-700 hover:bg-amber-50' },
  { value: 'delivered', label: 'تم التسليم',      color: 'text-green-700 hover:bg-green-50' },
  { value: 'cancelled', label: 'ملغي',            color: 'text-red-700 hover:bg-red-50' },
]

const STATUS_FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: 'all',       label: 'جميع الطلبات' },
  { value: 'new',       label: 'جديد' },
  { value: 'confirmed', label: 'مؤكد' },
  { value: 'preparing', label: 'جاري التجهيز' },
  { value: 'ready',     label: 'جاهز' },
  { value: 'shipped',   label: 'مشحون' },
  { value: 'returned',  label: 'مرتجع' },
  { value: 'delivered', label: 'تم التسليم' },
  { value: 'cancelled', label: 'ملغي' },
]

type ModalType = 'accept' | 'ship' | 'detail' | null

interface ModalState {
  type: ModalType
  order: Order | null
}

export default function AdminOrdersPage() {
  const supabase = useMemo(() => createClient(), [])
  const [orders, setOrders] = useState<Order[]>([])
  const [companies, setCompanies] = useState<ShippingCompany[]>([])
  const [loading, setLoading] = useState(true)
  const [userRole, setUserRole] = useState<string>('employee')
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [modal, setModal] = useState<ModalState>({ type: null, order: null })
  const [actionLoading, setActionLoading] = useState(false)
  const [actionError, setActionError] = useState('')
  const [orderLogs, setOrderLogs] = useState<OrderStatusLog[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  const [bulkStatusOpen, setBulkStatusOpen] = useState(false)
  const [printMenuOpen, setPrintMenuOpen] = useState(false)
  const [bulkPrintMenuOpen, setBulkPrintMenuOpen] = useState(false)
  const [sourceFilter, setSourceFilter] = useState('all')
  const [migratedFilter, setMigratedFilter] = useState<'all' | 'yes' | 'no'>('all')
  const [returnedFilter, setReturnedFilter] = useState<'all' | 'yes' | 'no'>('all')
  const [orderTypeFilter, setOrderTypeFilter] = useState('all')
  const [companyFilter, setCompanyFilter] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  // Accept form state
  const [deliveryDate, setDeliveryDate] = useState('')
  // Ship form state
  const [selectedCompany, setSelectedCompany] = useState<ShippingCompany | null>(null)
  // Undo
  type UndoSnapshot = { id: string; status: string; shipping_company_id: string | null; shipping_company_name: string | null }
  const [undoSnapshot, setUndoSnapshot] = useState<{ orders: UndoSnapshot[]; label: string } | null>(null)
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const saveUndo = (label: string) => {
    const snap = orders.filter(o => selected.has(o.id)).map(o => ({
      id: o.id, status: o.status,
      shipping_company_id: o.shipping_company_id,
      shipping_company_name: o.shipping_company_name,
    }))
    if (undoTimer.current) clearTimeout(undoTimer.current)
    setUndoSnapshot({ orders: snap, label })
    undoTimer.current = setTimeout(() => setUndoSnapshot(null), 8000)
  }

  const handleUndo = async () => {
    if (!undoSnapshot) return
    if (undoTimer.current) clearTimeout(undoTimer.current)
    setUndoSnapshot(null)
    const result = await revertOrdersSnapshot(undoSnapshot.orders)
    if (result.error) alert(result.error)
    showSyncWarnings(result)
    fetchOrders()
  }

  // Bulk ship modal
  const [bulkShipOpen, setBulkShipOpen] = useState(false)
  const [bulkShipCompany, setBulkShipCompany] = useState<ShippingCompany | null>(null)
  const [bulkShipLoading, setBulkShipLoading] = useState(false)
  const [bulkShipError, setBulkShipError] = useState('')

  // Shopify/Meta can't follow some changes (e.g. un-cancelling); the server says which.
  const showSyncWarnings = (res: { warnings?: string[] } | undefined) => {
    if (res?.warnings?.length) alert(`تنبيه Shopify / Meta:\n\n${res.warnings.join('\n\n')}`)
  }
  const [syncErrorIds, setSyncErrorIds] = useState<Set<string>>(new Set())

  const fetchOrders = useCallback(async () => {
    supabase.from('order_sync').select('order_id').eq('state', 'error')
      .then(({ data }) => setSyncErrorIds(new Set((data ?? []).map(r => r.order_id))))
    setOrders(await fetchAllOrders(supabase))
    setLoading(false)
  }, [supabase])

  useEffect(() => {
    fetchOrders()
    supabase.from('shipping_companies').select('*').order('name')
      .then(({ data }) => setCompanies((data ?? []) as ShippingCompany[]))
    supabase.auth.getUser().then(({ data: { user } }) => {
      if (user) supabase.from('profiles').select('role').eq('id', user.id).single()
        .then(({ data }) => setUserRole(data?.role ?? 'employee'))
    })
  }, [fetchOrders, supabase])

  const isEmployee = userRole === 'employee'

  const filtered = orders.filter((o) => {
    const matchStatus = statusFilter === 'all' || o.status === statusFilter
    const q = search.toLowerCase()
    const matchSearch =
      !q ||
      o.order_number.toLowerCase().includes(q) ||
      o.customer_name.toLowerCase().includes(q) ||
      o.mobile.includes(q)
    const matchSource = sourceFilter === 'all' || o.source === sourceFilter
    const matchOrderType = orderTypeFilter === 'all' || o.order_type === orderTypeFilter
    const matchCompany = !companyFilter || o.shipping_company_id === companyFilter
    const migratable = o.status === 'ready' || o.status === 'shipped' || o.status === 'returned'
    const matchMigrated = migratedFilter === 'all'
      || (migratedFilter === 'yes' ? !!o.migrated : migratable && !o.migrated)
    const matchReturned = returnedFilter === 'all'
      || (returnedFilter === 'yes' ? !!o.is_returned : o.status === 'returned' && !o.is_returned)
    const orderDate = new Date(o.created_at)
    const matchDateFrom = !dateFrom || orderDate >= new Date(dateFrom)
    const matchDateTo = !dateTo || orderDate <= new Date(dateTo + 'T23:59:59')
    return matchStatus && matchSearch && matchSource && matchOrderType && matchCompany && matchMigrated && matchReturned && matchDateFrom && matchDateTo
  })

  // Stats
  const stats = {
    new: orders.filter((o) => o.status === 'new').length,
    confirmed: orders.filter((o) => o.status === 'confirmed').length,
    preparing: orders.filter((o) => o.status === 'preparing').length,
    ready: orders.filter((o) => o.status === 'ready').length,
    delivered: orders.filter((o) => o.status === 'delivered').length,
    returned: orders.filter((o) => o.status === 'returned').length,
    cancelled: orders.filter((o) => o.status === 'cancelled').length,
    total: orders.length,
  }
  const resolved = stats.delivered + stats.returned + stats.cancelled
  const deliveryRate = resolved > 0 ? Math.round((stats.delivered / resolved) * 100) : null
  const returnRate  = resolved > 0 ? Math.round(((stats.returned + stats.cancelled) / resolved) * 100) : null

  // Shipping company breakdown — computed from loaded orders
  const companyStats = useMemo(() => {
    type CompanyStat = { id: string; name: string; shipped: number; delivered: number; returned: number; cancelled: number; total: number; shippedValue: number }
    const map = new Map<string, CompanyStat>()
    for (const order of orders) {
      if (!order.shipping_company_id || !order.shipping_company_name) continue
      const prev = map.get(order.shipping_company_id) ?? {
        id: order.shipping_company_id,
        name: order.shipping_company_name,
        shipped: 0, delivered: 0, returned: 0, cancelled: 0, total: 0, shippedValue: 0,
      }
      prev.total++
      if (order.status === 'shipped')   { prev.shipped++; prev.shippedValue += Number(order.total) }
      if (order.status === 'delivered') prev.delivered++
      if (order.status === 'returned')  prev.returned++
      if (order.status === 'cancelled') prev.cancelled++
      map.set(order.shipping_company_id, prev)
    }
    return Array.from(map.values()).sort((a, b) => b.total - a.total)
  }, [orders])

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const toggleAll = () => {
    if (selected.size === filtered.length) {
      setSelected(new Set())
    } else {
      setSelected(new Set(filtered.map((o) => o.id)))
    }
  }

  const openModal = async (type: ModalType, order: Order) => {
    setModal({ type, order })
    setActionError('')
    setDeliveryDate('')
    setSelectedCompany(null)
    setOrderLogs([])

    if (type === 'detail') {
      setLogsLoading(true)
      const { data } = await supabase
        .from('order_status_logs')
        .select('*')
        .eq('order_id', order.id)
        .order('created_at', { ascending: true })
      setOrderLogs((data ?? []) as OrderStatusLog[])
      setLogsLoading(false)
    }
  }

  const closeModal = () => {
    setModal({ type: null, order: null })
    setActionError('')
    setOrderLogs([])
  }

  const handleAccept = async () => {
    if (!modal.order || !deliveryDate) return
    setActionLoading(true)
    const result = await acceptOrder(modal.order.id, deliveryDate)
    showSyncWarnings(result)
    if (result.error) {
      setActionError(result.error)
    } else {
      closeModal()
      fetchOrders()
    }
    setActionLoading(false)
  }

  const handleShip = async () => {
    if (!modal.order || !selectedCompany) return
    setActionLoading(true)
    const result = await shipOrder(modal.order.id, selectedCompany.id, selectedCompany.name)
    showSyncWarnings(result)
    if (result.error) {
      setActionError(result.error)
    } else {
      closeModal()
      fetchOrders()
    }
    setActionLoading(false)
  }

  const handleSetMigrated = async (orderId: string, value: boolean) => {
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, migrated: value } : o))
    const result = await setMigrated(orderId, value)
    if (result.error) {
      alert(result.error)
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, migrated: !value } : o))
    }
  }

  const handleSetIsReturned = async (orderId: string, value: boolean) => {
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, is_returned: value } : o))
    const result = await setIsReturned(orderId, value)
    if (result.error) {
      alert(result.error)
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, is_returned: !value } : o))
    }
  }

  const handleConfirm = async (orderId: string) => {
    if (!confirm('تأكيد: العميل أكّد الطلب؟')) return
    const result = await confirmOrder(orderId)
    if (result.error) { alert(result.error); return }
    showSyncWarnings(result)
    fetchOrders()
  }

  const handleMarkReady = async (orderId: string) => {
    const result = await markOrderReady(orderId)
    showSyncWarnings(result)
    if (result.error) { alert(result.error); return }
    fetchOrders()
  }

  const handleDeliver = async (orderId: string) => {
    if (!confirm('تأكيد: تم تسليم هذا الطلب؟')) return
    const result = await deliverOrder(orderId)
    if (result.error) alert(result.error)
    showSyncWarnings(result)
    fetchOrders()
  }

  const handleCancel = async (orderId: string) => {
    if (!confirm('تأكيد: إلغاء هذا الطلب؟')) return
    const result = await cancelOrder(orderId)
    if (result.error) alert(result.error)
    showSyncWarnings(result)
    fetchOrders()
  }

  const handleBulkStatus = async (status: string) => {
    setBulkStatusOpen(false)
    if (status === 'shipped') {
      setBulkShipCompany(null)
      setBulkShipError('')
      setBulkShipOpen(true)
      return
    }
    const label = BULK_STATUS_OPTIONS.find(o => o.value === status)?.label ?? status
    if (!confirm(`تغيير حالة ${selected.size} طلب إلى "${label}"؟`)) return
    saveUndo(`${selected.size} طلب → ${label}`)
    const result = await bulkUpdateStatus(Array.from(selected), status)
    if (result.error) { alert(result.error); setUndoSnapshot(null) }
    showSyncWarnings(result)
    setSelected(new Set())
    fetchOrders()
  }

  const handleBulkShip = async () => {
    if (!bulkShipCompany) return
    setBulkShipLoading(true)
    setBulkShipError('')
    saveUndo(`${selected.size} طلب → مشحون (${bulkShipCompany.name})`)
    const result = await bulkShipOrders(Array.from(selected), bulkShipCompany.id, bulkShipCompany.name)
    showSyncWarnings(result)
    setBulkShipLoading(false)
    if (result.error) { setBulkShipError(result.error); setUndoSnapshot(null); return }
    setBulkShipOpen(false)
    setSelected(new Set())
    fetchOrders()
  }

  const handleExport = () => {
    const toExport =
      selected.size > 0
        ? orders.filter((o) => selected.has(o.id))
        : filtered
    if (toExport.length === 0) return
    generateShippingExcel(toExport)
  }

  const handlePrint = (format: 'label' | 'a4' = 'label') => {
    const toPrint =
      selected.size > 0
        ? orders.filter((o) => selected.has(o.id))
        : filtered
    if (toPrint.length === 0) return
    printLabels(toPrint, format)
    setPrintMenuOpen(false)
    setBulkPrintMenuOpen(false)
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-gray-400 text-sm">جاري التحميل...</div>
      </div>
    )
  }

  return (
    <div>
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-gray-900">جميع الطلبات</h1>
          <p className="text-sm text-gray-500 mt-0.5">{orders.length} طلب</p>
        </div>
        {!isEmployee && <div className="flex gap-2">
          <Link
            href="/dashboard/admin/import"
            className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white px-3 md:px-4 py-2.5 rounded-lg text-sm font-semibold transition-colors"
          >
            <FileUp className="w-4 h-4" />
            <span className="hidden sm:inline">استيراد Excel</span>
          </Link>
          <div className="relative">
            <div className="flex rounded-lg overflow-visible">
              <button
                onClick={() => handlePrint('label')}
                className="flex items-center gap-2 bg-gray-800 hover:bg-gray-900 text-white px-3 md:px-4 py-2.5 text-sm font-semibold transition-colors rounded-r-lg"
              >
                <Printer className="w-4 h-4" />
                <span className="hidden sm:inline">
                  {selected.size > 0 ? `طباعة (${selected.size})` : 'طباعة Labels'}
                </span>
              </button>
              <button
                onClick={() => setPrintMenuOpen(v => !v)}
                className="flex items-center px-2 py-2.5 bg-gray-700 hover:bg-gray-600 text-white border-r border-gray-600 text-sm transition-colors rounded-l-lg"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>
            {printMenuOpen && (
              <div className="absolute left-0 top-full mt-1 bg-white rounded-xl shadow-xl border border-gray-100 py-1 z-50 min-w-[150px]">
                <button
                  onClick={() => handlePrint('label')}
                  className="w-full text-right px-4 py-2.5 text-sm text-gray-700 hover:bg-gray-50 font-medium transition-colors flex items-center gap-2"
                >
                  <Printer className="w-4 h-4 text-gray-500" />
                  ملصق 4×6
                </button>
                <button
                  onClick={() => handlePrint('a4')}
                  className="w-full text-right px-4 py-2.5 text-sm text-gray-700 hover:bg-gray-50 font-medium transition-colors flex items-center gap-2"
                >
                  <Printer className="w-4 h-4 text-gray-500" />
                  A4 (2×2)
                </button>
              </div>
            )}
          </div>
          <button
            onClick={handleExport}
            className="flex items-center gap-2 bg-emerald-700 hover:bg-emerald-800 text-white px-3 md:px-4 py-2.5 rounded-lg text-sm font-semibold transition-colors"
          >
            <FileDown className="w-4 h-4" />
            <span className="hidden sm:inline">
              {selected.size > 0 ? `تصدير (${selected.size})` : 'تصدير Excel'}
            </span>
          </button>
        </div>}
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 md:gap-4 mb-3">
        {[
          { label: 'إجمالي الطلبات', value: stats.total, icon: Package, color: 'text-gray-600', bg: 'bg-gray-100' },
          { label: 'جديد', value: stats.new, icon: Clock, color: 'text-blue-600', bg: 'bg-blue-50' },
          { label: 'مؤكد', value: stats.confirmed, icon: PhoneCall, color: 'text-indigo-600', bg: 'bg-indigo-50' },
          { label: 'جاري التجهيز', value: stats.preparing, icon: Truck, color: 'text-orange-600', bg: 'bg-orange-50' },
          { label: 'جاهز', value: stats.ready, icon: PackageCheck, color: 'text-teal-600', bg: 'bg-teal-50' },
        ].map(({ label, value, icon: Icon, color, bg }) => (
          <div key={label} className="bg-white rounded-xl p-4" style={{ border: '1px solid rgba(0,0,0,0.08)', boxShadow: '0 1px 4px rgba(0,0,0,0.04)' }}>
            <div className="flex items-center gap-3">
              <div className={`w-10 h-10 ${bg} rounded-lg flex items-center justify-center`}>
                <Icon className={`w-5 h-5 ${color}`} />
              </div>
              <div>
                <p className="text-2xl font-bold text-gray-900">{value}</p>
                <p className="text-xs text-gray-500">{label}</p>
              </div>
            </div>
          </div>
        ))}
      </div>
      {deliveryRate !== null && (
        <div className="grid grid-cols-2 gap-3 md:gap-4 mb-6">
          <div className="bg-white rounded-xl p-4" style={{ border: '1px solid rgba(0,0,0,0.08)', boxShadow: '0 1px 4px rgba(0,0,0,0.04)' }}>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-emerald-50 rounded-lg flex items-center justify-center">
                <CheckCircle className="w-5 h-5 text-emerald-600" />
              </div>
              <div>
                <p className="text-2xl font-bold text-emerald-600">{deliveryRate}%</p>
                <p className="text-xs text-gray-500">معدل التسليم <span className="text-gray-300">({stats.delivered}/{resolved})</span></p>
              </div>
            </div>
          </div>
          <div className="bg-white rounded-xl p-4" style={{ border: '1px solid rgba(0,0,0,0.08)', boxShadow: '0 1px 4px rgba(0,0,0,0.04)' }}>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-amber-50 rounded-lg flex items-center justify-center">
                <XCircle className="w-5 h-5 text-amber-600" />
              </div>
              <div>
                <p className="text-2xl font-bold text-amber-600">{returnRate}%</p>
                <p className="text-xs text-gray-500">معدل المرتجع <span className="text-gray-300">({stats.returned + stats.cancelled}/{resolved})</span></p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Shipping company summaries */}
      {!isEmployee && companyStats.length > 0 && (
        <div className="mb-4">
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2 px-0.5">ملخص شركات الشحن</p>
          <div className="flex gap-3 overflow-x-auto pb-1 scrollbar-thin">
            {companyStats.map(c => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCompanyFilter(prev => prev === c.id ? '' : c.id)}
                className={`flex-shrink-0 bg-white rounded-xl p-4 text-right transition-all ${
                  companyFilter === c.id
                    ? 'ring-2 ring-pink-500 shadow-md'
                    : 'hover:shadow-md'
                }`}
                style={{ border: '1px solid rgba(0,0,0,0.08)', boxShadow: companyFilter === c.id ? undefined : '0 1px 4px rgba(0,0,0,0.04)', minWidth: '160px' }}
              >
                <p className="text-sm font-semibold text-gray-800 mb-3 truncate">{c.name}</p>
                <div className="grid grid-cols-3 gap-2 text-center mb-3">
                  <div>
                    <p className="text-xl font-bold text-purple-600">{c.shipped}</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">في الطريق</p>
                  </div>
                  <div>
                    <p className="text-xl font-bold text-emerald-600">{c.delivered}</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">تم التسليم</p>
                  </div>
                  <div>
                    <p className="text-xl font-bold text-gray-400">{c.total}</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">الإجمالي</p>
                  </div>
                </div>
                {(() => {
                  const resolved = c.delivered + c.returned + c.cancelled
                  if (resolved === 0) return null
                  const deliveryRate = Math.round((c.delivered / resolved) * 100)
                  const returnRate = Math.round(((c.returned + c.cancelled) / resolved) * 100)
                  return (
                    <div className="border-t border-gray-100 pt-2 grid grid-cols-2 gap-1 text-center">
                      <div>
                        <p className="text-sm font-bold text-emerald-600">{deliveryRate}%</p>
                        <p className="text-[10px] text-gray-400">معدل التسليم</p>
                      </div>
                      <div>
                        <p className="text-sm font-bold text-amber-600">{returnRate}%</p>
                        <p className="text-[10px] text-gray-400">معدل المرتجع</p>
                      </div>
                    </div>
                  )
                })()}
                {c.shipped > 0 && (
                  <div className="border-t border-gray-100 pt-2 text-center">
                    <p className="text-sm font-bold text-purple-700">{c.shippedValue.toLocaleString('ar-EG')} ج.م</p>
                    <p className="text-[10px] text-gray-400">قيمة المشحونات</p>
                  </div>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="bg-white rounded-xl p-3 md:p-4 mb-4 flex flex-col gap-3" style={{ border: '1px solid rgba(0,0,0,0.08)', boxShadow: '0 1px 4px rgba(0,0,0,0.04)' }}>
        <div className="relative">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            type="text"
            placeholder="بحث باسم العميل أو رقم الأوردر..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input-field pr-9"
          />
        </div>
        <div className="flex gap-1.5 flex-wrap">
          {STATUS_FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              onClick={() => setStatusFilter(opt.value)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                statusFilter === opt.value
                  ? 'bg-pink-700 text-white'
                  : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2 items-center border-t border-gray-50 pt-3">
          {/* Order type filter */}
          <div className="flex gap-1.5 items-center">
            <span className="text-xs text-gray-400 whitespace-nowrap">النوع:</span>
            {([
              { value: 'all', label: 'الكل' },
              { value: 'تسليم', label: 'تسليم' },
              { value: 'استرجاع', label: 'استرجاع' },
              { value: 'استبدال', label: 'استبدال' },
            ] as const).map(opt => (
              <button
                key={opt.value}
                onClick={() => setOrderTypeFilter(opt.value)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  orderTypeFilter === opt.value
                    ? opt.value === 'استرجاع' ? 'bg-red-600 text-white'
                      : opt.value === 'استبدال' ? 'bg-amber-600 text-white'
                      : opt.value === 'تسليم' ? 'bg-gray-600 text-white'
                      : 'bg-gray-800 text-white'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {/* Source filter */}
          <div className="flex gap-1.5 items-center">
            <span className="text-xs text-gray-400 whitespace-nowrap">المصدر:</span>
            {[{ value: 'all', label: 'الكل' }, { value: 'اورجانيك', label: 'اورجانيك' }, { value: 'ممول', label: 'ممول' }].map(opt => (
              <button
                key={opt.value}
                onClick={() => setSourceFilter(opt.value)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  sourceFilter === opt.value
                    ? opt.value === 'اورجانيك' ? 'bg-emerald-600 text-white' : opt.value === 'ممول' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-white'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {/* Migrated / returned checkbox filters */}
          <div className="flex gap-1.5 items-center">
            <span className="text-xs text-gray-400 whitespace-nowrap">الترحيل:</span>
            {([{ value: 'all', label: 'الكل', hint: '' }, { value: 'yes', label: 'مترحل', hint: 'اتعلّم عليه تم الترحيل' }, { value: 'no', label: 'لسه', hint: 'جاهز أو مشحون أو مرتجع ولسه ماتعلّمش عليه تم الترحيل' }] as const).map(opt => (
              <button
                key={opt.value}
                onClick={() => setMigratedFilter(opt.value)}
                title={opt.hint}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  migratedFilter === opt.value ? 'bg-gray-800 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="flex gap-1.5 items-center">
            <span className="text-xs text-gray-400 whitespace-nowrap">المرتجع:</span>
            {([{ value: 'all', label: 'الكل', hint: '' }, { value: 'yes', label: 'وصل', hint: 'اتعلّم عليه مرتجع (رجع من شركة الشحن)' }, { value: 'no', label: 'لسه', hint: 'حالته مرتجع ولسه مارجعش من شركة الشحن' }] as const).map(opt => (
              <button
                key={opt.value}
                onClick={() => setReturnedFilter(opt.value)}
                title={opt.hint}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  returnedFilter === opt.value ? 'bg-gray-800 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {/* Company filter */}
          {companies.length > 0 && (
            <div className="flex gap-1.5 items-center">
              <span className="text-xs text-gray-400 whitespace-nowrap">الشركة:</span>
              <select
                value={companyFilter}
                onChange={e => setCompanyFilter(e.target.value)}
                className="text-xs rounded-md px-2 py-1 bg-gray-100 text-gray-700 border-0 focus:ring-1 focus:ring-pink-400 outline-none"
              >
                <option value="">الكل</option>
                {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          )}
          {/* Date range */}
          <div className="flex gap-1.5 items-center">
            <span className="text-xs text-gray-400 whitespace-nowrap">من:</span>
            <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
              className="text-xs rounded-md px-2 py-1 bg-gray-100 text-gray-700 border-0 focus:ring-1 focus:ring-pink-400 outline-none" />
            <span className="text-xs text-gray-400">إلى:</span>
            <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
              className="text-xs rounded-md px-2 py-1 bg-gray-100 text-gray-700 border-0 focus:ring-1 focus:ring-pink-400 outline-none" />
          </div>
          {/* Clear filters */}
          {(sourceFilter !== 'all' || orderTypeFilter !== 'all' || migratedFilter !== 'all' || returnedFilter !== 'all' || companyFilter || dateFrom || dateTo) && (
            <button
              onClick={() => { setSourceFilter('all'); setOrderTypeFilter('all'); setMigratedFilter('all'); setReturnedFilter('all'); setCompanyFilter(''); setDateFrom(''); setDateTo('') }}
              className="text-xs text-red-500 hover:text-red-700 font-medium transition-colors"
            >
              مسح الفلاتر
            </button>
          )}
        </div>
      </div>

      {/* Bulk action bar */}
      {!isEmployee && selected.size > 0 && (
        <div className="bg-gray-900 text-white rounded-xl px-4 py-3 mb-4 flex items-center gap-3 shadow-lg flex-wrap">
          <span className="text-sm font-medium flex-1">
            {selected.size} طلب محدد
            {' · '}
            <span className="text-pink-300 font-bold">
              {orders
                .filter(o => selected.has(o.id))
                .reduce((sum, o) => sum + o.total, 0)
                .toLocaleString('ar-EG')} ج.م
            </span>
          </span>
          {/* Bulk status change */}
          <div className="relative">
            <button
              onClick={() => setBulkStatusOpen(v => !v)}
              className="flex items-center gap-2 bg-white/10 hover:bg-white/20 px-4 py-2 rounded-xl text-sm font-medium transition-colors"
            >
              تغيير الحالة
              <ChevronDown className="w-4 h-4" />
            </button>
            {bulkStatusOpen && (
              <div className="absolute left-0 top-full mt-1 bg-white rounded-xl shadow-xl border border-gray-100 py-1 z-50 min-w-[160px]">
                {BULK_STATUS_OPTIONS.map(opt => (
                  <button
                    key={opt.value}
                    onClick={() => handleBulkStatus(opt.value)}
                    className={`w-full text-right px-4 py-2.5 text-sm font-medium transition-colors ${opt.color}`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {/* Bulk print */}
          <div className="relative">
            <button
              onClick={() => setBulkPrintMenuOpen(v => !v)}
              className="flex items-center gap-2 bg-gray-600 hover:bg-gray-500 px-4 py-2 rounded-xl text-sm font-medium transition-colors"
            >
              <Printer className="w-4 h-4" />
              طباعة
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
            {bulkPrintMenuOpen && (
              <div className="absolute left-0 top-full mt-1 bg-white text-gray-800 rounded-xl shadow-xl border border-gray-100 py-1 z-50 min-w-[150px]">
                <button
                  onClick={() => handlePrint('label')}
                  className="w-full text-right px-4 py-2.5 text-sm font-medium hover:bg-gray-50 transition-colors flex items-center gap-2"
                >
                  <Printer className="w-4 h-4 text-gray-500" />
                  ملصق 4×6
                </button>
                <button
                  onClick={() => handlePrint('a4')}
                  className="w-full text-right px-4 py-2.5 text-sm font-medium hover:bg-gray-50 transition-colors flex items-center gap-2"
                >
                  <Printer className="w-4 h-4 text-gray-500" />
                  A4 (2×2)
                </button>
              </div>
            )}
          </div>
          {/* Bulk export */}
          <button
            onClick={handleExport}
            className="flex items-center gap-2 bg-emerald-500 hover:bg-emerald-400 px-4 py-2 rounded-xl text-sm font-medium transition-colors"
          >
            <FileDown className="w-4 h-4" />
            تصدير Excel
          </button>
          {/* Bulk cancel */}
          <button
            onClick={() => handleBulkStatus('cancelled')}
            className="flex items-center gap-2 bg-red-500 hover:bg-red-400 px-4 py-2 rounded-xl text-sm font-medium transition-colors"
          >
            <XCircle className="w-4 h-4" />
            إلغاء الكل
          </button>
          {/* Deselect */}
          <button
            onClick={() => setSelected(new Set())}
            className="p-2 hover:bg-white/10 rounded-xl transition-colors"
            title="إلغاء التحديد"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Table */}
      <div className="bg-white rounded-xl overflow-hidden" style={{ border: '1px solid rgba(0,0,0,0.08)', boxShadow: '0 1px 4px rgba(0,0,0,0.04)' }}>
        {filtered.length === 0 ? (
          <div className="p-16 text-center">
            <Package className="w-12 h-12 text-gray-200 mx-auto mb-3" />
            <p className="text-gray-400">لا توجد طلبات مطابقة</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-100">
                  {!isEmployee && <th className="px-3 md:px-4 py-3 text-right">
                    <input
                      type="checkbox"
                      checked={selected.size > 0 && selected.size === filtered.length}
                      onChange={toggleAll}
                      className="rounded border-gray-300 text-pink-600 focus:ring-pink-400"
                    />
                  </th>}
                  <th className="px-3 md:px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">رقم الأوردر</th>
                  <th className="px-3 md:px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">الاسم</th>
                  <th className="hidden md:table-cell px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">الموبايل</th>
                  <th className="px-3 md:px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">الإجمالي</th>
                  <th className="hidden sm:table-cell px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">الباقي</th>
                  <th className="hidden lg:table-cell px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">الموظف</th>
                  <th className="hidden lg:table-cell px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">التاريخ</th>
                  <th className="px-3 md:px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">الحالة</th>
                  <th className="hidden sm:table-cell px-3 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">ترحيل</th>
                  <th className="hidden sm:table-cell px-3 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">مرتجع</th>
                  <th className="px-3 md:px-4 py-3 text-right font-semibold text-gray-600 whitespace-nowrap">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {filtered.map((order) => (
                  <tr key={order.id} className={`hover:bg-gray-50/50 transition-colors ${selected.has(order.id) ? 'bg-pink-50/30' : ''}`}>
                    {!isEmployee && <td className="px-3 md:px-4 py-3">
                      <input
                        type="checkbox"
                        checked={selected.has(order.id)}
                        onChange={() => toggleSelect(order.id)}
                        className="rounded border-gray-300 text-pink-600 focus:ring-pink-400"
                      />
                    </td>}
                    <td className="px-3 md:px-4 py-3">
                      <div className="font-mono font-semibold text-pink-700">{order.order_number}</div>
                      <div className="flex flex-wrap gap-1 mt-0.5">
                        {order.source && (
                          <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${order.source === 'اورجانيك' ? 'bg-emerald-100 text-emerald-700' : 'bg-blue-100 text-blue-700'}`}>
                            {order.source}
                          </span>
                        )}
                        {order.order_type && order.order_type !== 'تسليم' && (
                          <span className={`text-xs px-1.5 py-0.5 rounded font-medium border ${ORDER_TYPE_COLORS[order.order_type as OrderType]}`}>
                            {order.order_type}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 md:px-4 py-3 text-gray-900 font-medium whitespace-nowrap">{order.customer_name}</td>
                    <td className="hidden md:table-cell px-4 py-3 text-gray-600" dir="ltr">{order.mobile}</td>
                    <td className="px-3 md:px-4 py-3 text-gray-900 font-medium whitespace-nowrap">{formatCurrency(order.total)}</td>
                    <td className="hidden sm:table-cell px-4 py-3 whitespace-nowrap">
                      <span className={Number(order.remaining) > 0 ? 'text-orange-600 font-medium' : 'text-green-600 font-medium'}>
                        {formatCurrency(order.remaining)}
                      </span>
                    </td>
                    <td className="hidden lg:table-cell px-4 py-3 text-gray-500 whitespace-nowrap">{order.created_by_name}</td>
                    <td className="hidden lg:table-cell px-4 py-3 text-gray-400 text-xs whitespace-nowrap">{formatDate(order.created_at)}</td>
                    <td className="px-3 md:px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <OrderStatusBadge status={order.status} />
                        {syncErrorIds.has(order.id) && (
                          <span className="w-2 h-2 rounded-full bg-red-500 flex-shrink-0" title="خطأ في مزامنة Shopify / Meta — افتح التفاصيل" />
                        )}
                      </div>
                    </td>
                    <td className="hidden sm:table-cell px-3 py-3 text-center">
                      {order.status === 'ready' || order.status === 'shipped' || order.status === 'returned' || order.migrated ? (
                        <input
                          type="checkbox"
                          checked={!!order.migrated}
                          onChange={e => !isEmployee && handleSetMigrated(order.id, e.target.checked)}
                          title="تم الترحيل"
                          className={`w-4 h-4 rounded accent-teal-600 ${isEmployee ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
                          readOnly={isEmployee}
                        />
                      ) : (
                        <span className="text-gray-200">—</span>
                      )}
                    </td>
                    <td className="hidden sm:table-cell px-3 py-3 text-center">
                      {order.status === 'returned' || order.is_returned ? (
                        <input
                          type="checkbox"
                          checked={!!order.is_returned}
                          onChange={e => !isEmployee && handleSetIsReturned(order.id, e.target.checked)}
                          title="مرتجع"
                          className={`w-4 h-4 rounded accent-amber-600 ${isEmployee ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
                          readOnly={isEmployee}
                        />
                      ) : (
                        <span className="text-gray-200">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        {/* View */}
                        <button
                          onClick={() => openModal('detail', order)}
                          title="عرض التفاصيل"
                          className="p-1.5 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        {/* Edit */}
                        <Link
                          href={`/dashboard/employee/edit-order/${order.id}`}
                          title="تعديل الطلب"
                          className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                        >
                          <Pencil className="w-4 h-4" />
                        </Link>
                        {/* Confirm with customer: employees and admins */}
                        {order.status === 'new' && (
                          <button onClick={() => handleConfirm(order.id)} title="تأكيد مع العميل" className="p-1.5 text-indigo-500 hover:text-indigo-700 hover:bg-indigo-50 rounded-lg transition-colors">
                            <PhoneCall className="w-4 h-4" />
                          </button>
                        )}
                        {/* Admin-only status actions */}
                        {!isEmployee && (order.status === 'new' || order.status === 'confirmed') && (
                          <button onClick={() => openModal('accept', order)} title="قبول الطلب" className="p-1.5 text-blue-500 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition-colors">
                            <Check className="w-4 h-4" />
                          </button>
                        )}
                        {!isEmployee && order.status === 'preparing' && (
                          <button onClick={() => handleMarkReady(order.id)} title="تم التجهيز - جاهز" className="p-1.5 text-teal-500 hover:text-teal-700 hover:bg-teal-50 rounded-lg transition-colors">
                            <PackageCheck className="w-4 h-4" />
                          </button>
                        )}
                        {!isEmployee && (order.status === 'preparing' || order.status === 'ready') && (
                          <button onClick={() => openModal('ship', order)} title="شحن الطلب" className="p-1.5 text-purple-500 hover:text-purple-700 hover:bg-purple-50 rounded-lg transition-colors">
                            <Truck className="w-4 h-4" />
                          </button>
                        )}
                        {!isEmployee && order.status === 'shipped' && (
                          <button onClick={() => handleDeliver(order.id)} title="تم التسليم" className="p-1.5 text-green-500 hover:text-green-700 hover:bg-green-50 rounded-lg transition-colors">
                            <CheckCircle className="w-4 h-4" />
                          </button>
                        )}
                        {/* Cancel — available unless already delivered or cancelled */}
                        {order.status !== 'delivered' && order.status !== 'cancelled' && (
                          <button
                            onClick={() => handleCancel(order.id)}
                            title="إلغاء الطلب"
                            className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                          >
                            <XCircle className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Undo Toast ──────────────────────────────────────────────────────── */}
      {undoSnapshot && (
        <div className="fixed bottom-5 right-4 left-4 md:left-auto md:w-auto z-50 flex justify-center md:justify-end">
          <div className="flex items-center gap-3 bg-gray-900 text-white px-4 py-3 rounded-xl shadow-2xl text-sm">
            <span className="text-gray-300">{undoSnapshot.label}</span>
            <button
              onClick={handleUndo}
              className="font-bold text-yellow-400 hover:text-yellow-300 transition-colors whitespace-nowrap"
            >
              تراجع
            </button>
            <button onClick={() => { if (undoTimer.current) clearTimeout(undoTimer.current); setUndoSnapshot(null) }} className="text-gray-500 hover:text-gray-300 transition-colors">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* ── Bulk Ship Modal ─────────────────────────────────────────────────── */}
      {bulkShipOpen && (
        <div
          className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={e => e.target === e.currentTarget && setBulkShipOpen(false)}
        >
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md mx-2 sm:mx-0">
            <div className="p-6">
              <div className="flex items-center justify-between mb-5">
                <h2 className="text-lg font-bold text-gray-900">شحن {selected.size} طلب</h2>
                <button onClick={() => setBulkShipOpen(false)} className="text-gray-400 hover:text-gray-600">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="mb-5">
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  شركة الشحن <span className="text-red-500">*</span>
                </label>
                <div className="grid grid-cols-1 gap-2 max-h-64 overflow-y-auto">
                  {companies.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setBulkShipCompany(c)}
                      className={`flex items-center gap-3 px-4 py-3 rounded-lg text-sm font-medium transition-colors text-right border-2 ${
                        bulkShipCompany?.id === c.id
                          ? 'border-purple-500 bg-purple-50 text-purple-800'
                          : 'border-gray-200 hover:border-gray-300 text-gray-700'
                      }`}
                    >
                      <Truck className={`w-4 h-4 flex-shrink-0 ${bulkShipCompany?.id === c.id ? 'text-purple-600' : 'text-gray-400'}`} />
                      {c.name}
                    </button>
                  ))}
                </div>
              </div>
              {bulkShipError && <p className="error-text mb-3">{bulkShipError}</p>}
              <div className="flex gap-3">
                <button
                  onClick={handleBulkShip}
                  disabled={!bulkShipCompany || bulkShipLoading}
                  className="flex-1 bg-purple-700 hover:bg-purple-800 disabled:opacity-60 text-white font-semibold py-2.5 px-4 rounded-lg transition-colors text-sm"
                >
                  {bulkShipLoading ? 'جاري الحفظ...' : `تأكيد شحن ${selected.size} طلب`}
                </button>
                <button onClick={() => setBulkShipOpen(false)} className="btn-secondary">إلغاء</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Modals ──────────────────────────────────────────────────────────── */}
      {modal.type && modal.order && (
        <div
          className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={(e) => e.target === e.currentTarget && closeModal()}
        >
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto mx-2 sm:mx-0">
            {/* Accept Modal */}
            {modal.type === 'accept' && (
              <div className="p-6">
                <div className="flex items-center justify-between mb-5">
                  <h2 className="text-lg font-bold text-gray-900">قبول الطلب</h2>
                  <button onClick={closeModal} className="text-gray-400 hover:text-gray-600">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                <div className="bg-gray-50 rounded-lg p-3 mb-5 text-sm">
                  <p className="font-semibold text-gray-800">{modal.order.customer_name}</p>
                  <p className="text-gray-500 mt-0.5">{modal.order.order_number} • {formatCurrency(modal.order.total)}</p>
                </div>
                <div className="mb-5">
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">
                    تاريخ التسليم المتوقع <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={deliveryDate}
                    onChange={(e) => setDeliveryDate(e.target.value)}
                    min={new Date().toISOString().split('T')[0]}
                    className="input-field"
                  />
                </div>
                {actionError && <p className="error-text mb-3">{actionError}</p>}
                <div className="flex gap-3">
                  <button
                    onClick={handleAccept}
                    disabled={!deliveryDate || actionLoading}
                    className="flex-1 bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-semibold py-2.5 px-4 rounded-lg transition-colors text-sm"
                  >
                    {actionLoading ? 'جاري الحفظ...' : 'تأكيد القبول'}
                  </button>
                  <button onClick={closeModal} className="btn-secondary">إلغاء</button>
                </div>
              </div>
            )}

            {/* Ship Modal */}
            {modal.type === 'ship' && (
              <div className="p-6">
                <div className="flex items-center justify-between mb-5">
                  <h2 className="text-lg font-bold text-gray-900">شحن الطلب</h2>
                  <button onClick={closeModal} className="text-gray-400 hover:text-gray-600">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                <div className="bg-gray-50 rounded-lg p-3 mb-5 text-sm">
                  <p className="font-semibold text-gray-800">{modal.order.customer_name}</p>
                  <p className="text-gray-500 mt-0.5">{modal.order.order_number} • {formatCurrency(modal.order.total)}</p>
                  {modal.order.estimated_delivery && (
                    <p className="text-gray-500 mt-0.5">التسليم المتوقع: {formatDate(modal.order.estimated_delivery)}</p>
                  )}
                </div>
                <div className="mb-5">
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    شركة الشحن <span className="text-red-500">*</span>
                  </label>
                  <div className="grid grid-cols-1 gap-2">
                    {companies.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedCompany(c)}
                        className={`flex items-center gap-3 px-4 py-3 rounded-lg text-sm font-medium transition-colors text-right ${
                          selectedCompany?.id === c.id
                            ? 'border-purple-500 bg-purple-50 text-purple-800'
                            : 'border-gray-200 hover:border-gray-300 text-gray-700'
                        }`}
                      >
                        <Truck className={`w-4 h-4 flex-shrink-0 ${selectedCompany?.id === c.id ? 'text-purple-600' : 'text-gray-400'}`} />
                        {c.name}
                      </button>
                    ))}
                  </div>
                </div>
                {actionError && <p className="error-text mb-3">{actionError}</p>}
                <div className="flex gap-3">
                  <button
                    onClick={handleShip}
                    disabled={!selectedCompany || actionLoading}
                    className="flex-1 bg-purple-700 hover:bg-purple-800 disabled:opacity-60 text-white font-semibold py-2.5 px-4 rounded-lg transition-colors text-sm"
                  >
                    {actionLoading ? 'جاري الحفظ...' : 'تأكيد الشحن'}
                  </button>
                  <button onClick={closeModal} className="btn-secondary">إلغاء</button>
                </div>
              </div>
            )}

            {/* Detail Modal */}
            {modal.type === 'detail' && (
              <div className="p-6">
                <div className="flex items-center justify-between mb-5">
                  <div className="flex items-center gap-3">
                    <h2 className="text-lg font-bold text-gray-900">تفاصيل الطلب</h2>
                    <OrderStatusBadge status={modal.order.status} />
                  </div>
                  <button onClick={closeModal} className="text-gray-400 hover:text-gray-600">
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="space-y-4 text-sm">
                  <Row label="رقم الأوردر" value={<span className="font-mono font-bold text-pink-700">{modal.order.order_number}</span>} />
                  <Row label="نوع العملية" value={
                    <span className={`text-xs px-2 py-0.5 rounded-full font-semibold border ${ORDER_TYPE_COLORS[(modal.order.order_type ?? 'تسليم') as OrderType]}`}>
                      {modal.order.order_type ?? 'تسليم'}
                    </span>
                  } />
                  {modal.order.source && (
                    <Row label="المصدر" value={
                      <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${modal.order.source === 'اورجانيك' ? 'bg-emerald-100 text-emerald-700' : 'bg-blue-100 text-blue-700'}`}>
                        {modal.order.source}
                      </span>
                    } />
                  )}
                  <Row label="الاسم" value={modal.order.customer_name} />
                  <Row label="الموبايل" value={<span dir="ltr">{modal.order.mobile}</span>} />
                  <Row label="العنوان" value={modal.order.address} />
                  {modal.order.order_type === 'استبدال' ? (
                    <>
                      <div>
                        <p className="text-gray-500 mb-1 font-medium">المنتجات الصادرة</p>
                        <pre className="bg-gray-50 rounded-lg p-3 text-gray-800 whitespace-pre-wrap font-sans text-xs leading-relaxed">
                          {modal.order.products}
                        </pre>
                      </div>
                      {modal.order.returned_products && (
                        <div>
                          <p className="text-red-600 mb-1 font-medium">المنتجات المرتجعة</p>
                          <pre className="bg-red-50 rounded-lg p-3 text-gray-800 whitespace-pre-wrap font-sans text-xs leading-relaxed">
                            {modal.order.returned_products}
                          </pre>
                        </div>
                      )}
                    </>
                  ) : (
                    <div>
                      <p className="text-gray-500 mb-1">المنتجات</p>
                      <pre className="bg-gray-50 rounded-lg p-3 text-gray-800 whitespace-pre-wrap font-sans text-xs leading-relaxed">
                        {modal.order.products}
                      </pre>
                    </div>
                  )}
                  <div className="bg-pink-50 rounded-lg p-4 space-y-1.5">
                    <Row label="إجمالي المنتجات" value={formatCurrency(modal.order.products_total)} />
                    {modal.order.order_type === 'استبدال' && (
                      <Row label="إجمالي المرتجع" value={<span className="text-red-600">- {formatCurrency(modal.order.returned_products_total)}</span>} />
                    )}
                    <Row label="الشحن" value={formatCurrency(modal.order.shipping_cost)} />
                    <Row label="الإجمالي" value={<span className="font-bold">{formatCurrency(modal.order.total)}</span>} />
                    <Row label="المدفوع" value={<span className="text-green-600">{formatCurrency(modal.order.amount_paid)}</span>} />
                    <Row label="الباقي" value={<span className={Number(modal.order.remaining) > 0 ? 'text-orange-600 font-bold' : 'text-green-600 font-bold'}>{formatCurrency(modal.order.remaining)}</span>} />
                  </div>
                  <Row label="طريقة الدفع" value={modal.order.payment_method} />
                  <Row label="ملاحظات" value={modal.order.notes} />
                  {modal.order.estimated_delivery && (
                    <Row label="تاريخ التسليم المتوقع" value={formatDate(modal.order.estimated_delivery)} />
                  )}
                  {modal.order.shipping_company_name && (
                    <Row label="شركة الشحن" value={modal.order.shipping_company_name} />
                  )}
                  <Row label="الموظف" value={modal.order.created_by_name} />
                  <Row label="تاريخ الإضافة" value={formatDate(modal.order.created_at)} />
                  {(modal.order.status === 'ready' || modal.order.status === 'shipped' || modal.order.status === 'returned' || modal.order.migrated) && (
                    <Row label="تم الترحيل" value={
                      <input
                        type="checkbox"
                        checked={!!modal.order.migrated}
                        onChange={e => handleSetMigrated(modal.order!.id, e.target.checked)}
                        className="w-4 h-4 rounded cursor-pointer accent-teal-600"
                      />
                    } />
                  )}
                  {(modal.order.status === 'returned' || modal.order.is_returned) && (
                    <Row label="مرتجع" value={
                      <input
                        type="checkbox"
                        checked={!!modal.order.is_returned}
                        onChange={e => handleSetIsReturned(modal.order!.id, e.target.checked)}
                        className="w-4 h-4 rounded cursor-pointer accent-amber-600"
                      />
                    } />
                  )}

                  {!isEmployee && <OrderSyncPanel key={modal.order.id} order={modal.order} />}

                  {/* Status timeline */}
                  <div className="border-t border-gray-100 pt-4 mt-2">
                    <p className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-1.5">
                      <Clock className="w-4 h-4 text-gray-400" />
                      سجل الحالة
                    </p>
                    {logsLoading ? (
                      <p className="text-xs text-gray-400">جاري التحميل...</p>
                    ) : orderLogs.length === 0 ? (
                      <p className="text-xs text-gray-400 italic">لا يوجد سجل بعد</p>
                    ) : (
                      <div className="space-y-0">
                        {orderLogs.map((log, i) => (
                          <div key={log.id} className="flex gap-3">
                            <div className="flex flex-col items-center pt-0.5">
                              <div className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
                                log.to_status === 'new'       ? 'bg-blue-400' :
                                log.to_status === 'confirmed' ? 'bg-indigo-400' :
                                log.to_status === 'preparing' ? 'bg-orange-400' :
                                log.to_status === 'ready'     ? 'bg-teal-400' :
                                log.to_status === 'shipped'   ? 'bg-purple-400' :
                                log.to_status === 'returned'  ? 'bg-amber-400' :
                                log.to_status === 'delivered' ? 'bg-green-400' :
                                'bg-red-400'
                              }`} />
                              {i < orderLogs.length - 1 && (
                                <div className="w-px flex-1 bg-gray-100 my-1 min-h-[16px]" />
                              )}
                            </div>
                            <div className="pb-3 flex-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-1 text-xs">
                                {log.from_status && (
                                  <>
                                    <span className="text-gray-500">{STATUS_LABELS[log.from_status as OrderStatus] ?? log.from_status}</span>
                                    <span className="text-gray-300">←</span>
                                  </>
                                )}
                                <span className="font-semibold text-gray-800">{STATUS_LABELS[log.to_status as OrderStatus] ?? log.to_status}</span>
                                {log.note && <span className="text-gray-400">({log.note})</span>}
                              </div>
                              <p className="text-[11px] text-gray-400 mt-0.5">
                                {log.changed_by_name} · {formatDate(log.created_at)}
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="text-gray-500 flex-shrink-0">{label}</span>
      <span className="text-gray-900 text-right">{value}</span>
    </div>
  )
}
