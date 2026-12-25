'use server'

import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { revalidatePath } from 'next/cache'
import { Resend } from 'resend'
import { afterStatusChange } from '@/lib/sync/engine'

function adminClient() {
  return createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

async function logChange(params: {
  orderId: string
  orderNumber: string
  fromStatus: string | null
  toStatus: string
  userId: string
  userName: string
  note?: string
}) {
  const admin = adminClient()
  await admin.from('order_status_logs').insert({
    order_id: params.orderId,
    order_number: params.orderNumber,
    from_status: params.fromStatus,
    to_status: params.toStatus,
    changed_by: params.userId,
    changed_by_name: params.userName,
    note: params.note ?? null,
  })
}

async function fetchOrderMeta(orderId: string) {
  const admin = adminClient()
  const { data } = await admin
    .from('orders')
    .select('order_number, status, created_by')
    .eq('id', orderId)
    .single()
  return data as { order_number: string; status: string; created_by: string } | null
}

const STATUS_LABELS_AR: Record<string, string> = {
  new: 'جديد', confirmed: 'مؤكد', preparing: 'جاري التجهيز', ready: 'جاهز',
  shipped: 'مشحون', returned: 'مرتجع', delivered: 'تم التسليم', cancelled: 'ملغي',
}

async function sendPush(userId: string, title: string, body: string) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return
  await fetch(`${url}/functions/v1/send-push-notification`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ user_id: userId, title, body }),
  }).catch(() => {})
}

async function notifyOrderOwner(params: {
  createdBy: string; orderNumber: string; toStatus: string; note?: string
}) {
  const statusLabel = STATUS_LABELS_AR[params.toStatus] ?? params.toStatus
  const body = params.note ? `${statusLabel} · ${params.note}` : statusLabel
  await sendPush(params.createdBy, `أوردر #${params.orderNumber}`, body)
}

async function notifyAllAdmins(title: string, body: string) {
  const admin = adminClient()
  const { data: admins } = await admin.from('profiles').select('id').eq('role', 'admin')
  if (!admins?.length) return
  await Promise.all(admins.map(a => sendPush(a.id, title, body)))
}

async function sendNewOrderEmail(params: {
  orderNumber: string
  customerName: string
  address: string
  total: number
  products: string
  createdByName: string
  paymentMethod: string
}) {
  const apiKey = process.env.RESEND_API_KEY
  const to = process.env.NOTIFICATION_EMAIL
  if (!apiKey || !to) return

  const resend = new Resend(apiKey)
  const totalFormatted = params.total.toLocaleString('ar-EG')

  await resend.emails.send({
    from: 'Lady Fashion <onboarding@resend.dev>',
    to,
    subject: `طلب جديد #${params.orderNumber} — ${params.customerName} — ${totalFormatted} ج.م`,
    html: `
      <div dir="rtl" style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#f5f4f2;padding:24px;border-radius:12px">
        <h2 style="color:#be185d;margin:0 0 16px">طلب جديد #${params.orderNumber}</h2>
        <table style="width:100%;border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden">
          <tr style="border-bottom:1px solid #f0f0f0">
            <td style="padding:10px 14px;color:#888;font-size:13px">العميل</td>
            <td style="padding:10px 14px;font-weight:600;font-size:13px">${params.customerName}</td>
          </tr>
          <tr style="border-bottom:1px solid #f0f0f0">
            <td style="padding:10px 14px;color:#888;font-size:13px">العنوان</td>
            <td style="padding:10px 14px;font-size:13px">${params.address}</td>
          </tr>
          <tr style="border-bottom:1px solid #f0f0f0">
            <td style="padding:10px 14px;color:#888;font-size:13px">المنتجات</td>
            <td style="padding:10px 14px;font-size:13px;white-space:pre-wrap">${params.products}</td>
          </tr>
          <tr style="border-bottom:1px solid #f0f0f0">
            <td style="padding:10px 14px;color:#888;font-size:13px">الإجمالي</td>
            <td style="padding:10px 14px;font-weight:700;font-size:15px;color:#be185d">${totalFormatted} ج.م</td>
          </tr>
          <tr style="border-bottom:1px solid #f0f0f0">
            <td style="padding:10px 14px;color:#888;font-size:13px">الدفع</td>
            <td style="padding:10px 14px;font-size:13px">${params.paymentMethod}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;color:#888;font-size:13px">بواسطة</td>
            <td style="padding:10px 14px;font-size:13px">${params.createdByName}</td>
          </tr>
        </table>
      </div>
    `,
  }).catch(() => {})
}

// ─────────────────────────────────────────────────────────────────────────────

export async function getNextOrderNumber(prefix: string): Promise<string> {
  const supabase = adminClient()
  const { data } = await supabase
    .from('orders')
    .select('order_number')
    .ilike('order_number', `${prefix}%`)

  let max = 0
  for (const row of data ?? []) {
    const num = parseInt(row.order_number.replace(/^[A-Za-z]+/, ''), 10)
    if (!isNaN(num) && num > max) max = num
  }
  return `${prefix}${max + 1}`
}

export interface CreateOrderPayload {
  order_number: string
  customer_name: string
  mobile: string
  address: string
  products: string
  products_total: number
  shipping_cost: number
  total: number
  amount_paid: number
  remaining: number
  items_count: number
  notes: string
  payment_method: string
  source: string
  order_type: string
  returned_products: string | null
  returned_products_total: number
  /** Optional Shopify order number for hand-entered orders, e.g. "1234" or "#1234". */
  shopify_order_name?: string | null
}

/** "1234" / "#1234" / " #1234 " → "#1234"; empty → null. */
function normalizeShopifyName(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().replace(/^#+/, '').trim()
  return v ? `#${v}` : null
}

/** Drops shopify_order_name when empty so the insert works without the column. */
function withShopifyName(payload: CreateOrderPayload) {
  const { shopify_order_name, ...rest } = payload
  const name = normalizeShopifyName(shopify_order_name)
  return name ? { ...rest, shopify_order_name: name } : rest
}

/** Never let a sync problem break a status change. */
async function syncAfter(changes: Parameters<typeof afterStatusChange>[0]): Promise<string[]> {
  try {
    return await afterStatusChange(changes)
  } catch (e) {
    console.error('afterStatusChange failed', e instanceof Error ? e.message : e)
    return []
  }
}

export async function createOrder(payload: CreateOrderPayload) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'غير مصرح' }

  const { data: profile } = await supabase.from('profiles').select('full_name').eq('id', user.id).single()
  const userName = profile?.full_name ?? ''

  const { data: inserted, error } = await supabase
    .from('orders')
    .insert({ ...withShopifyName(payload), created_by: user.id, created_by_name: userName, status: 'new' })
    .select('id, order_number')
    .single()

  if (error) return { error: error.message }

  await logChange({
    orderId: inserted.id, orderNumber: inserted.order_number,
    fromStatus: null, toStatus: 'new',
    userId: user.id, userName,
  })

  const totalNum = payload.total
  await Promise.all([
    notifyAllAdmins(
      `طلب جديد #${inserted.order_number}`,
      `${payload.customer_name} · ${totalNum.toLocaleString('ar-EG')} ج.م · بواسطة ${userName}`
    ),
    sendNewOrderEmail({
      orderNumber: inserted.order_number,
      customerName: payload.customer_name,
      address: payload.address,
      total: totalNum,
      products: payload.products,
      createdByName: userName,
      paymentMethod: payload.payment_method,
    }),
  ])

  revalidatePath('/dashboard/employee')
  return { success: true }
}

/** The only columns the edit form may change; never status, owner or shipping. */
const EDITABLE_FIELDS = [
  'order_number', 'customer_name', 'mobile', 'address', 'products', 'products_total',
  'shipping_cost', 'total', 'amount_paid', 'remaining', 'items_count', 'notes',
  'payment_method', 'source', 'order_type', 'returned_products', 'returned_products_total',
] as const

/**
 * Edits an order's details. Any employee or admin can edit any order they can
 * see, whoever added it. RLS lets only admins update orders, so the write goes
 * through the service role after the checks, limited to EDITABLE_FIELDS.
 */
export async function updateOrder(orderId: string, payload: CreateOrderPayload) {
  const supabase = await createClient()
  const actor = await getStaff(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  // Read through the user's own client: staff can only edit orders they can see.
  const { data: current } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle()
  if (!current) return { error: 'الطلب غير موجود' }

  const update: Record<string, unknown> = Object.fromEntries(
    EDITABLE_FIELDS.filter(field => field in payload).map(field => [field, payload[field]])
  )
  if ('shopify_order_name' in payload) {
    const name = normalizeShopifyName(payload.shopify_order_name)
    if ((current.shopify_order_name ?? null) !== name) {
      // Number changed: forget the old link so the sync looks it up again.
      Object.assign(update, { shopify_order_name: name, shopify_order_gid: null, shopify_customer_gid: null })
    }
  }

  const { data: updated, error } = await adminClient().from('orders')
    .update(update).eq('id', orderId).select('id')

  if (error) return { error: error.message }
  if (!updated?.length) return { error: NOT_UPDATED }
  revalidatePath('/dashboard/employee')
  revalidatePath('/dashboard/admin')
  return { success: true }
}

/**
 * Marks a new order as confirmed with the customer. Employees and admins can
 * both do this. Only admins may update orders under RLS, so after checking
 * the caller's role and that they can see the order, the write goes through
 * the service role — and only flips 'new' to 'confirmed', nothing else.
 */
export async function confirmOrder(orderId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'غير مصرح' }

  const { data: profile } = await supabase.from('profiles').select('full_name, role').eq('id', user.id).single()
  if (!profile || (profile.role !== 'admin' && profile.role !== 'employee')) return { error: 'غير مصرح' }

  // Read through the user's own client: employees can only confirm orders they can see.
  const { data: order } = await supabase.from('orders')
    .select('id, order_number, status, created_by').eq('id', orderId).maybeSingle()
  if (!order) return { error: 'الطلب غير موجود' }
  if (order.status !== 'new') return { error: 'الطلب ده مش جديد، فمينفعش يتأكد' }

  const { data: updated, error } = await adminClient().from('orders')
    .update({ status: 'confirmed' }).eq('id', orderId).eq('status', 'new').select('id')
  if (error) return { error: error.message }
  if (!updated?.length) return { error: 'حالة الطلب اتغيرت، اعمل تحديث للصفحة' }

  const userName = profile.full_name ?? ''
  await logChange({ orderId, orderNumber: order.order_number, fromStatus: 'new', toStatus: 'confirmed', userId: user.id, userName })
  if (order.created_by && order.created_by !== user.id) {
    await notifyOrderOwner({ createdBy: order.created_by, orderNumber: order.order_number, toStatus: 'confirmed' })
  }

  const warnings = await syncAfter([{ id: orderId, from: 'new', to: 'confirmed' }])
  revalidatePath('/dashboard/admin')
  revalidatePath('/dashboard/employee')
  return { success: true, warnings }
}

// ── Role checks ─────────────────────────────────────────────────────────────
//
// Order writes are admin-only in RLS, so an update from an employee's session
// matches zero rows *without* an error. Every status action below therefore
// checks the role up front and uses .select('id') to log, notify and sync
// only the rows that really changed.

type ServerClient = Awaited<ReturnType<typeof createClient>>

const NOT_ALLOWED = 'غير مصرح'
const NOT_UPDATED = 'الطلب ماتعدلش، اعمل تحديث للصفحة وجرب تاني'
const VALID_STATUSES = new Set(Object.keys(STATUS_LABELS_AR))

async function getStaff(supabase: ServerClient) {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null
  const { data: profile } = await supabase.from('profiles').select('full_name, role').eq('id', user.id).single()
  if (!profile || (profile.role !== 'admin' && profile.role !== 'employee')) return null
  return { id: user.id, name: (profile.full_name ?? '') as string, role: profile.role as 'admin' | 'employee' }
}

async function getAdmin(supabase: ServerClient) {
  const staff = await getStaff(supabase)
  return staff?.role === 'admin' ? staff : null
}

/** Update one order through the admin's own session; error if no row changed. */
async function updateOne(supabase: ServerClient, orderId: string, patch: Record<string, unknown>) {
  const { data, error } = await supabase.from('orders').update(patch).eq('id', orderId).select('id')
  if (error) return error.message
  if (!data?.length) return NOT_UPDATED
  return null
}

export async function acceptOrder(orderId: string, estimatedDelivery: string) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  const meta = await fetchOrderMeta(orderId)
  const err = await updateOne(supabase, orderId, { status: 'preparing', estimated_delivery: estimatedDelivery })
  if (err) return { error: err }

  if (meta) {
    await logChange({ orderId, orderNumber: meta.order_number, fromStatus: meta.status, toStatus: 'preparing', userId: actor.id, userName: actor.name })
    await notifyOrderOwner({ createdBy: meta.created_by, orderNumber: meta.order_number, toStatus: 'preparing' })
  }

  const warnings = await syncAfter([{ id: orderId, from: meta?.status ?? null, to: 'preparing' }])
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}

export async function setMigrated(orderId: string, migrated: boolean) {
  const supabase = await createClient()
  if (!(await getAdmin(supabase))) return { error: NOT_ALLOWED }

  const err = await updateOne(supabase, orderId, { migrated })
  if (err) return { error: err }
  revalidatePath('/dashboard/admin')
  return { success: true }
}

export async function markOrderReady(orderId: string) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  const meta = await fetchOrderMeta(orderId)
  const err = await updateOne(supabase, orderId, { status: 'ready' })
  if (err) return { error: err }

  if (meta) await logChange({ orderId, orderNumber: meta.order_number, fromStatus: meta.status, toStatus: 'ready', userId: actor.id, userName: actor.name })

  const warnings = await syncAfter([{ id: orderId, from: meta?.status ?? null, to: 'ready' }])
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}

export async function shipOrder(orderId: string, shippingCompanyId: string, shippingCompanyName: string) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  const meta = await fetchOrderMeta(orderId)
  const err = await updateOne(supabase, orderId, { status: 'shipped', shipping_company_id: shippingCompanyId, shipping_company_name: shippingCompanyName })
  if (err) return { error: err }

  if (meta) {
    await logChange({ orderId, orderNumber: meta.order_number, fromStatus: meta.status, toStatus: 'shipped', userId: actor.id, userName: actor.name, note: shippingCompanyName })
    await notifyOrderOwner({ createdBy: meta.created_by, orderNumber: meta.order_number, toStatus: 'shipped', note: shippingCompanyName })
  }

  const warnings = await syncAfter([{ id: orderId, from: meta?.status ?? null, to: 'shipped' }])
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}

export async function deliverOrder(orderId: string) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  const meta = await fetchOrderMeta(orderId)
  const err = await updateOne(supabase, orderId, { status: 'delivered' })
  if (err) return { error: err }

  if (meta) {
    await logChange({ orderId, orderNumber: meta.order_number, fromStatus: meta.status, toStatus: 'delivered', userId: actor.id, userName: actor.name })
    await notifyOrderOwner({ createdBy: meta.created_by, orderNumber: meta.order_number, toStatus: 'delivered' })
  }

  const warnings = await syncAfter([{ id: orderId, from: meta?.status ?? null, to: 'delivered' }])
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}

export async function setIsReturned(orderId: string, value: boolean) {
  const supabase = await createClient()
  if (!(await getAdmin(supabase))) return { error: NOT_ALLOWED }

  const err = await updateOne(supabase, orderId, { is_returned: value })
  if (err) return { error: err }
  revalidatePath('/dashboard/admin')
  return { success: true }
}

/** Statuses an employee may still cancel from, before the order is prepared. */
const EMPLOYEE_CANCELLABLE = ['new', 'confirmed']

/**
 * Admins cancel any order. Employees may cancel any order, whoever added it,
 * while it is new or confirmed; since RLS lets only admins update orders, that
 * write goes through the service role after the checks, like confirmOrder.
 */
export async function cancelOrder(orderId: string) {
  const supabase = await createClient()
  const actor = await getStaff(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  let meta: { order_number: string; status: string; created_by: string } | null
  if (actor.role === 'admin') {
    meta = await fetchOrderMeta(orderId)
    const err = await updateOne(supabase, orderId, { status: 'cancelled' })
    if (err) return { error: err }
  } else {
    const { data: order } = await supabase.from('orders')
      .select('order_number, status, created_by').eq('id', orderId).maybeSingle()
    if (!order) return { error: 'الطلب غير موجود' }
    if (!EMPLOYEE_CANCELLABLE.includes(order.status)) return { error: 'الطلب دخل التجهيز، كلمي الأدمن عشان يلغيه' }

    const { data: updated, error } = await adminClient().from('orders')
      .update({ status: 'cancelled' }).eq('id', orderId).in('status', EMPLOYEE_CANCELLABLE).select('id')
    if (error) return { error: error.message }
    if (!updated?.length) return { error: 'حالة الطلب اتغيرت، اعمل تحديث للصفحة' }
    meta = order
  }

  if (meta) {
    await logChange({ orderId, orderNumber: meta.order_number, fromStatus: meta.status, toStatus: 'cancelled', userId: actor.id, userName: actor.name })
    if (meta.created_by && meta.created_by !== actor.id) {
      await notifyOrderOwner({ createdBy: meta.created_by, orderNumber: meta.order_number, toStatus: 'cancelled' })
    }
  }

  const warnings = await syncAfter([{ id: orderId, from: meta?.status ?? null, to: 'cancelled' }])
  revalidatePath('/dashboard/admin')
  revalidatePath('/dashboard/employee')
  return { success: true, warnings }
}

export interface ImportOrderRow {
  order_number: string
  customer_name: string
  mobile: string
  address: string
  products: string
  products_total: number
  shipping_cost: number
  total: number
  amount_paid: number
  remaining: number
  items_count: number
  notes: string
  payment_method: string
  status: string
}

export async function bulkImportOrders(rows: ImportOrderRow[]) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'غير مصرح' }

  const { data: profile } = await supabase.from('profiles').select('full_name, role').eq('id', user.id).single()
  if (profile?.role !== 'admin') return { error: 'غير مصرح' }

  const admin = adminClient()
  const toInsert = rows.map(row => ({
    ...row,
    source: 'اورجانيك',
    order_type: 'تسليم',
    returned_products: null,
    returned_products_total: 0,
    created_by: user.id,
    created_by_name: profile?.full_name ?? '',
  }))

  const { error } = await admin
    .from('orders')
    .upsert(toInsert, { onConflict: 'order_number', ignoreDuplicates: true })

  if (error) return { error: error.message }
  revalidatePath('/dashboard/admin')
  return { success: true, count: toInsert.length }
}

export async function bulkShipOrders(orderIds: string[], companyId: string, companyName: string) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }

  const admin = adminClient()
  const { data: ordersData } = await admin.from('orders').select('id, order_number, status').in('id', orderIds)

  const { data: updatedRows, error } = await supabase
    .from('orders')
    .update({ status: 'shipped', shipping_company_id: companyId, shipping_company_name: companyName })
    .in('id', orderIds)
    .select('id')

  if (error) return { error: error.message }
  const updatedIds = new Set((updatedRows ?? []).map(r => r.id))
  if (!updatedIds.size) return { error: NOT_UPDATED }
  const changed = (ordersData ?? []).filter(o => updatedIds.has(o.id))

  if (changed.length) {
    await admin.from('order_status_logs').insert(
      changed.map(o => ({
        order_id: o.id, order_number: o.order_number,
        from_status: o.status, to_status: 'shipped',
        changed_by: actor.id, changed_by_name: actor.name,
        note: companyName,
      }))
    )
  }

  const warnings = await syncAfter(changed.map(o => ({ id: o.id, from: o.status, to: 'shipped' })))
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}

export async function revertOrdersSnapshot(
  snapshots: Array<{ id: string; status: string; shipping_company_id: string | null; shipping_company_name: string | null }>
) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }
  if (!snapshots.length) return { success: true, warnings: [] }
  if (snapshots.some(s => !VALID_STATUSES.has(s.status))) return { error: 'حالة غير صحيحة' }

  const admin = adminClient()
  const { data: currentOrders } = await admin.from('orders').select('id, order_number, status').in('id', snapshots.map(s => s.id))

  // Only revert orders that exist; an upsert must never create a new row.
  const existing = new Set((currentOrders ?? []).map(o => o.id))
  const toRevert = snapshots.filter(s => existing.has(s.id))
  if (!toRevert.length) return { error: NOT_UPDATED }

  const { error } = await admin.from('orders').upsert(
    toRevert.map(s => ({
      id: s.id, status: s.status,
      shipping_company_id: s.shipping_company_id,
      shipping_company_name: s.shipping_company_name,
    })),
    { onConflict: 'id' }
  )

  if (error) return { error: error.message }

  const targetStatus = new Map(toRevert.map(s => [s.id, s.status]))
  if (currentOrders?.length) {
    await admin.from('order_status_logs').insert(
      currentOrders.map(o => ({
        order_id: o.id, order_number: o.order_number,
        from_status: o.status, to_status: targetStatus.get(o.id) ?? o.status,
        changed_by: actor.id, changed_by_name: actor.name,
        note: 'تراجع',
      }))
    )
  }

  const warnings = await syncAfter((currentOrders ?? []).map(o => ({
    id: o.id, from: o.status, to: targetStatus.get(o.id) ?? o.status,
  })))
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}

export async function bulkUpdateStatus(orderIds: string[], status: string) {
  const supabase = await createClient()
  const actor = await getAdmin(supabase)
  if (!actor) return { error: NOT_ALLOWED }
  if (!VALID_STATUSES.has(status)) return { error: 'حالة غير صحيحة' }

  const admin = adminClient()
  const { data: ordersData } = await admin.from('orders').select('id, order_number, status').in('id', orderIds)

  const { data: updatedRows, error } = await supabase.from('orders').update({ status }).in('id', orderIds).select('id')

  if (error) return { error: error.message }
  const updatedIds = new Set((updatedRows ?? []).map(r => r.id))
  if (!updatedIds.size) return { error: NOT_UPDATED }
  const changed = (ordersData ?? []).filter(o => updatedIds.has(o.id))

  if (changed.length) {
    await admin.from('order_status_logs').insert(
      changed.map(o => ({
        order_id: o.id, order_number: o.order_number,
        from_status: o.status, to_status: status,
        changed_by: actor.id, changed_by_name: actor.name,
      }))
    )
  }

  const warnings = await syncAfter(changed.map(o => ({ id: o.id, from: o.status, to: status })))
  revalidatePath('/dashboard/admin')
  return { success: true, warnings }
}
