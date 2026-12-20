/**
 * MCP server for the online order dashboard, built for the bookkeeper (المحاسب).
 *
 * The ERP books online sales from this dashboard: shipped orders become one
 * اونلاين invoice a day, refused/returned orders become a return invoice,
 * couriers owe the COD they collected, and prepaid transfers land in a wallet.
 * Every tool here answers one of those questions. All tools are read-only:
 * status changes stay in the dashboard, where they run the Shopify/Meta sync
 * and notify employees.
 *
 * Mounted at /api/mcp/<MCP_TOKEN> (see app/api/mcp/[token]/route.ts).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { Order, STATUS_LABELS, OrderStatus, PAYMENT_METHODS } from '@/lib/types'

const TZ = 'Africa/Cairo'

const INSTRUCTIONS = `\
This server reads the Lady Fashion ONLINE order dashboard (orders from Instagram DMs
and Shopify). It is read-only. The owner speaks Egyptian Arabic; answer in Egyptian
Arabic, short and clear, amounts in ج (EGP). Dates are Cairo dates, YYYY-MM-DD.

Statuses: new جديد → confirmed مؤكد → preparing جاري التجهيز → ready جاهز → shipped مشحون
→ delivered تم التسليم, or returned مرتجع (refused at the door), or cancelled ملغي.
Order number prefixes: SH = Shopify, others (C, F, J…) = entered by staff.

For the ERP books (Lady Fashion ERP connector):
- shipped_orders for a day → ONE create_invoice, channel اونلاين, location المخزن الرئيسي,
  no wallet, note = the order numbers. Use its product rollup; map names to ERP codes
  with search_products and ask when a color or size is unclear.
- returned_orders → ONE create_invoice with is_return=true, same channel/location.
  return_received tells you whether the piece is physically back.
- cancelled_orders with was_shipped=true were already invoiced: they need a return too.
- courier_report → what each shipping company owes (COD) and what is still with them.
- prepaid_payments → transfers received before shipping (money already in a wallet).
Return rate (معدل المرتجع) = returned ÷ (delivered + returned) and success rate = 100 − return rate;
cancelled orders are left out of both.`

// ── Supabase ────────────────────────────────────────────────────────────────

function db(): SupabaseClient {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

const PAGE = 1000

/** Runs a query builder page by page, past PostgREST's 1000-row cap. */
async function pageAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const all: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    if (!data?.length) break
    all.push(...data)
    if (data.length < PAGE) break
  }
  return all
}

async function ordersByIds(sb: SupabaseClient, ids: string[]): Promise<Order[]> {
  const out: Order[] = []
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from('orders').select('*').in('id', ids.slice(i, i + 200))
    if (error) throw new Error(error.message)
    out.push(...((data ?? []) as Order[]))
  }
  return out
}

interface LogRow {
  order_id: string
  order_number: string
  from_status: string | null
  to_status: string
  changed_by_name: string
  note: string | null
  created_at: string
}

async function logsInRange(sb: SupabaseClient, toStatus: string, r: Range): Promise<LogRow[]> {
  return pageAll<LogRow>((a, b) => sb.from('order_status_logs')
    .select('order_id, order_number, from_status, to_status, changed_by_name, note, created_at')
    .eq('to_status', toStatus).gte('created_at', r.fromIso).lt('created_at', r.toIso)
    .order('created_at', { ascending: true }).range(a, b))
}

// ── Dates (Cairo) ───────────────────────────────────────────────────────────

function cairoParts(d: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d)
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value)
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') }
}

function todayCairo(): string {
  const p = cairoParts(new Date())
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`
}

/** UTC instant of 00:00 Cairo time on the given YYYY-MM-DD. */
function cairoMidnight(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d)
  const p = cairoParts(new Date(guess))
  const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - guess
  return new Date(guess - offset)
}

function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** Cairo date and time of a timestamp, e.g. "2026-12-20 14:05". */
function cairoStamp(iso: string | null | undefined): string | null {
  if (!iso) return null
  const p = cairoParts(new Date(iso))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`
}

interface Range { from: string; to: string; fromIso: string; toIso: string }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function range(from?: string, to?: string): Range {
  const f = (from || to || todayCairo()).trim()
  const t = (to || from || todayCairo()).trim()
  if (!DATE_RE.test(f) || !DATE_RE.test(t)) throw new Error('التاريخ لازم يكون بالشكل YYYY-MM-DD')
  if (f > t) throw new Error('تاريخ البداية بعد تاريخ النهاية')
  return { from: f, to: t, fromIso: cairoMidnight(f).toISOString(), toIso: cairoMidnight(addDays(t, 1)).toISOString() }
}

const dateArgs = {
  from_date: z.string().optional().describe('YYYY-MM-DD (Cairo). Default: today.'),
  to_date: z.string().optional().describe('YYYY-MM-DD, inclusive. Default: same as from_date.'),
}

// ── Orders → plain data ─────────────────────────────────────────────────────

// Sizes as staff and Shopify write them (S, M, XL, 2XL, FREE, 38, فري…).
const SIZE_RE = /^(x{0,3}s|m|x{0,3}l|\dx{1,2}l|\d{2}|free|one size|فري|فرى)$/i

interface Item { name: string; color: string; size: string; price: number }

/**
 * Parses the order's products text ("name\nاللون …\nالمقاس …\nالسعر …" blocks,
 * one block per piece). Older Shopify orders have color and size swapped, so a
 * "color" that looks like a size is swapped back.
 */
function parseItems(text: string | null | undefined): Item[] {
  if (!text || text.trim() === '-') return []
  return text.trim().split(/\n\s*\n+/).map(block => {
    const lines = block.split('\n').map(l => l.trim())
    let color = (lines[1] || '').replace(/^اللون\s*/, '').trim()
    let size = (lines[2] || '').replace(/^المقاس\s*/, '').trim()
    if (SIZE_RE.test(color) && !SIZE_RE.test(size)) [color, size] = [size, color]
    const price = parseFloat((lines[3] || '').replace(/^السعر\s*/, '').replace(/[^\d.]/g, '')) || 0
    return { name: lines[0] || '', color, size, price }
  }).filter(i => i.name)
}

/** Pieces grouped by name + color + size + price, with their quantity. */
function rollup(items: Item[]) {
  const map = new Map<string, Item & { qty: number }>()
  for (const i of items) {
    const key = [i.name, i.color, i.size, i.price].join('|')
    const row = map.get(key)
    if (row) row.qty++
    else map.set(key, { ...i, qty: 1 })
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar') || b.qty - a.qty)
}

const num = (x: unknown) => Math.round(Number(x || 0) * 100) / 100
const label = (s: string) => STATUS_LABELS[s as OrderStatus] ?? s

/** Money and product fields the books need, without the customer's contact details. */
function brief(o: Order) {
  return {
    order_number: o.order_number,
    status: label(o.status),
    order_type: o.order_type,
    created: cairoStamp(o.created_at),
    customer_name: o.customer_name,
    items: parseItems(o.products),
    items_count: o.items_count,
    products_total: num(o.products_total),
    shipping_cost: num(o.shipping_cost),
    total: num(o.total),
    amount_paid: num(o.amount_paid),
    remaining_cod: num(o.remaining),
    payment_method: o.payment_method,
    shipping_company: o.shipping_company_name,
    source: o.source,
    notes: o.notes && o.notes !== '-' ? o.notes : '',
    ...(o.order_type !== 'تسليم' || o.returned_products
      ? { returned_items: parseItems(o.returned_products), returned_products_total: num(o.returned_products_total) }
      : {}),
  }
}

function full(o: Order) {
  return {
    ...brief(o),
    mobile: o.mobile,
    address: o.address,
    city: o.customer_city ?? null,
    email: o.customer_email ?? null,
    created_by: o.created_by_name,
    estimated_delivery: o.estimated_delivery,
    delivered_at: cairoStamp(o.delivered_at),
    refused_at: cairoStamp(o.refused_at),
    return_received: !!o.is_returned,
    migrated: o.migrated,
    shopify_order: o.shopify_order_name ?? null,
    updated: cairoStamp(o.updated_at),
  }
}

function totals(list: Order[]) {
  return {
    orders: list.length,
    pieces: list.reduce((s, o) => s + parseItems(o.products).length, 0),
    products_total: num(list.reduce((s, o) => s + Number(o.products_total), 0)),
    shipping_total: num(list.reduce((s, o) => s + Number(o.shipping_cost), 0)),
    total: num(list.reduce((s, o) => s + Number(o.total), 0)),
    amount_paid: num(list.reduce((s, o) => s + Number(o.amount_paid), 0)),
    remaining_cod: num(list.reduce((s, o) => s + Number(o.remaining), 0)),
  }
}

function groupBy<T>(list: T[], key: (x: T) => string) {
  const out: Record<string, T[]> = {}
  for (const x of list) (out[key(x) || 'غير محدد'] ??= []).push(x)
  return out
}

const PRE_SHIP = ['new', 'confirmed', 'preparing', 'ready']

function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
}

function guarded<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args))
    } catch (e) {
      return { ...json({ error: e instanceof Error ? e.message : String(e) }), isError: true }
    }
  }
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const

// ── Server ──────────────────────────────────────────────────────────────────

export function buildServer(): McpServer {
  const server = new McpServer(
    { name: 'Lady Fashion Online Dashboard', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  )

  server.registerTool('get_options', {
    title: 'Options',
    description: "Today's Cairo date, order statuses (with Arabic labels), shipping companies and payment methods. Call first when you need names.",
    annotations: READ_ONLY,
  }, guarded(async () => {
    const { data, error } = await db().from('shipping_companies').select('name').order('name')
    if (error) throw new Error(error.message)
    return {
      today: todayCairo(),
      statuses: STATUS_LABELS,
      order_types: ['تسليم', 'استرجاع', 'استبدال'],
      shipping_companies: (data ?? []).map(r => r.name),
      payment_methods: PAYMENT_METHODS,
    }
  }))

  server.registerTool('shipped_orders', {
    title: 'Shipped orders (for the daily online invoice)',
    description: 'Orders handed to a shipping company in the date range (by the time they were marked مشحون). '
      + 'Returns each order with its pieces, a product rollup (name + color + size → qty) for ONE اونلاين invoice, '
      + 'and totals. Orders whose shipping was undone are listed separately and left out of the rollup.',
    inputSchema: { ...dateArgs, shipping_company: z.string().optional().describe('Only this shipping company') },
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date, shipping_company }: { from_date?: string; to_date?: string; shipping_company?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const logs = await logsInRange(sb, 'shipped', r)
    const shippedAt = new Map<string, LogRow>()
    for (const l of logs) shippedAt.set(l.order_id, l)   // latest wins (ascending order)
    let orders = await ordersByIds(sb, [...shippedAt.keys()])
    if (shipping_company) orders = orders.filter(o => (o.shipping_company_name ?? '').includes(shipping_company))
    const undone = orders.filter(o => PRE_SHIP.includes(o.status))
    const kept = orders.filter(o => !PRE_SHIP.includes(o.status))
      .sort((a, b) => a.order_number.localeCompare(b.order_number, 'en', { numeric: true }))
    return {
      range: { from: r.from, to: r.to },
      totals: totals(kept),
      order_numbers: kept.map(o => o.order_number).join('، '),
      product_rollup: rollup(kept.flatMap(o => parseItems(o.products))),
      by_shipping_company: Object.fromEntries(Object.entries(groupBy(kept, o => o.shipping_company_name ?? ''))
        .map(([k, v]) => [k, totals(v)])),
      orders: kept.map(o => ({ ...brief(o), shipped_at: cairoStamp(shippedAt.get(o.id)?.created_at) })),
      shipping_undone: undone.map(o => ({ order_number: o.order_number, current_status: label(o.status) })),
    }
  }))

  server.registerTool('delivered_orders', {
    title: 'Delivered orders',
    description: 'Orders confirmed delivered (تم التسليم) in the date range, with COD the couriers collected, grouped by shipping company.',
    inputSchema: { ...dateArgs, shipping_company: z.string().optional() },
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date, shipping_company }: { from_date?: string; to_date?: string; shipping_company?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    let orders = await pageAll<Order>((a, b) => sb.from('orders').select('*').eq('status', 'delivered')
      .gte('delivered_at', r.fromIso).lt('delivered_at', r.toIso).order('delivered_at').range(a, b))
    if (shipping_company) orders = orders.filter(o => (o.shipping_company_name ?? '').includes(shipping_company))
    return {
      range: { from: r.from, to: r.to },
      totals: totals(orders),
      by_shipping_company: Object.fromEntries(Object.entries(groupBy(orders, o => o.shipping_company_name ?? ''))
        .map(([k, v]) => [k, totals(v)])),
      orders: orders.map(o => ({ ...brief(o), delivered_at: cairoStamp(o.delivered_at) })),
    }
  }))

  server.registerTool('returned_orders', {
    title: 'Returns (for the online return invoice)',
    description: 'Orders refused at the door and marked مرتجع in the date range, plus exchange/return orders '
      + '(استبدال / استرجاع) delivered in the range whose customer sent pieces back. Gives a rollup of the '
      + 'returned pieces for ONE return invoice. return_received = the piece is physically back in the warehouse.',
    inputSchema: dateArgs,
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date }: { from_date?: string; to_date?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const refused = await pageAll<Order>((a, b) => sb.from('orders').select('*').eq('status', 'returned')
      .gte('refused_at', r.fromIso).lt('refused_at', r.toIso).order('refused_at').range(a, b))
    const exchanges = await pageAll<Order>((a, b) => sb.from('orders').select('*').eq('status', 'delivered')
      .in('order_type', ['استرجاع', 'استبدال'])
      .gte('delivered_at', r.fromIso).lt('delivered_at', r.toIso).order('delivered_at').range(a, b))
    const exchangeItems = exchanges.flatMap(o => parseItems(o.returned_products))
    return {
      range: { from: r.from, to: r.to },
      refused: {
        totals: totals(refused),
        received_back: refused.filter(o => o.is_returned).length,
        not_received_yet: refused.filter(o => !o.is_returned).map(o => o.order_number),
        product_rollup: rollup(refused.flatMap(o => parseItems(o.products))),
        orders: refused.map(o => ({
          ...brief(o), refused_at: cairoStamp(o.refused_at), return_received: !!o.is_returned,
        })),
      },
      exchanges_and_returns: {
        orders: exchanges.length,
        returned_pieces: exchangeItems.length,
        returned_value: num(exchanges.reduce((s, o) => s + Number(o.returned_products_total), 0)),
        product_rollup: rollup(exchangeItems),
        orders_list: exchanges.map(o => ({ ...brief(o), delivered_at: cairoStamp(o.delivered_at) })),
      },
      all_returned_rollup: rollup([...refused.flatMap(o => parseItems(o.products)), ...exchangeItems]),
    }
  }))

  server.registerTool('cancelled_orders', {
    title: 'Cancelled orders',
    description: 'Orders cancelled (ملغي) in the date range. was_shipped=true means it had been shipped first, '
      + 'so it was already on an online invoice and needs a return entry in the books.',
    inputSchema: dateArgs,
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date }: { from_date?: string; to_date?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const logs = await logsInRange(sb, 'cancelled', r)
    const cancelledAt = new Map(logs.map(l => [l.order_id, l]))
    const orders = (await ordersByIds(sb, [...cancelledAt.keys()])).filter(o => o.status === 'cancelled')
    const shippedIds = new Set<string>()
    const ids = orders.map(o => o.id)
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await sb.from('order_status_logs').select('order_id')
        .eq('to_status', 'shipped').in('order_id', ids.slice(i, i + 200))
      if (error) throw new Error(error.message)
      for (const row of data ?? []) shippedIds.add(row.order_id)
    }
    const list = orders.map(o => ({
      ...brief(o),
      cancelled_at: cairoStamp(cancelledAt.get(o.id)?.created_at),
      cancelled_by: cancelledAt.get(o.id)?.changed_by_name ?? '',
      was_shipped: shippedIds.has(o.id),
    }))
    return {
      range: { from: r.from, to: r.to },
      count: list.length,
      value: num(orders.reduce((s, o) => s + Number(o.total), 0)),
      shipped_then_cancelled: list.filter(o => o.was_shipped).map(o => o.order_number),
      orders: list,
    }
  }))

  server.registerTool('courier_report', {
    title: 'Courier collections',
    description: 'Per shipping company: COD collected on orders delivered in the range (what the courier owes us), '
      + 'orders refused in the range, and orders still out with the courier right now (مشحون) with their COD value.',
    inputSchema: dateArgs,
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date }: { from_date?: string; to_date?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const delivered = await pageAll<Order>((a, b) => sb.from('orders').select('*').eq('status', 'delivered')
      .gte('delivered_at', r.fromIso).lt('delivered_at', r.toIso).range(a, b))
    const refused = await pageAll<Order>((a, b) => sb.from('orders').select('*').eq('status', 'returned')
      .gte('refused_at', r.fromIso).lt('refused_at', r.toIso).range(a, b))
    const out = await pageAll<Order>((a, b) => sb.from('orders').select('*').eq('status', 'shipped').range(a, b))
    const companies = new Set([...delivered, ...refused, ...out].map(o => o.shipping_company_name || 'غير محدد'))
    const of = (list: Order[], c: string) => list.filter(o => (o.shipping_company_name || 'غير محدد') === c)
    const report = [...companies].sort().map(c => {
      const d = of(delivered, c), f = of(refused, c), s = of(out, c)
      return {
        shipping_company: c,
        delivered: d.length,
        cod_collected: num(d.reduce((x, o) => x + Number(o.remaining), 0)),
        shipping_charged_to_customers: num(d.reduce((x, o) => x + Number(o.shipping_cost), 0)),
        refused: f.length,
        refused_value: num(f.reduce((x, o) => x + Number(o.total), 0)),
        still_out: s.length,
        still_out_cod: num(s.reduce((x, o) => x + Number(o.remaining), 0)),
        still_out_orders: s.map(o => o.order_number),
      }
    })
    return {
      range: { from: r.from, to: r.to },
      totals: {
        delivered: delivered.length,
        cod_collected: num(delivered.reduce((x, o) => x + Number(o.remaining), 0)),
        refused: refused.length,
        still_out: out.length,
        still_out_cod: num(out.reduce((x, o) => x + Number(o.remaining), 0)),
      },
      by_shipping_company: report,
    }
  }))

  server.registerTool('prepaid_payments', {
    title: 'Prepaid payments',
    description: 'Orders created in the date range with money paid in advance (amount_paid > 0), grouped by payment method. '
      + 'This money reached a wallet before shipping; the courier collects only the remaining.',
    inputSchema: dateArgs,
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date }: { from_date?: string; to_date?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const orders = await pageAll<Order>((a, b) => sb.from('orders').select('*').gt('amount_paid', 0)
      .gte('created_at', r.fromIso).lt('created_at', r.toIso).order('created_at').range(a, b))
    return {
      range: { from: r.from, to: r.to },
      total_paid: num(orders.reduce((s, o) => s + Number(o.amount_paid), 0)),
      by_payment_method: Object.fromEntries(Object.entries(groupBy(orders, o => o.payment_method))
        .map(([k, v]) => [k, { orders: v.length, amount_paid: num(v.reduce((s, o) => s + Number(o.amount_paid), 0)) }])),
      orders: orders.map(o => ({
        order_number: o.order_number, created: cairoStamp(o.created_at), customer_name: o.customer_name,
        payment_method: o.payment_method, total: num(o.total), amount_paid: num(o.amount_paid),
        remaining_cod: num(o.remaining), status: label(o.status),
      })),
    }
  }))

  server.registerTool('orders_summary', {
    title: 'Orders summary',
    description: 'Orders CREATED in the date range: counts and values by status, success and return rate '
      + '(both over delivered + returned, cancelled left out), by source, by shipping company, by payment method, '
      + 'and the top products. Same numbers as the dashboard reports page.',
    inputSchema: { ...dateArgs, top: z.number().int().min(1).max(50).optional().describe('How many top products (default 10)') },
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date, top }: { from_date?: string; to_date?: string; top?: number }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const orders = await pageAll<Order>((a, b) => sb.from('orders').select('*')
      .gte('created_at', r.fromIso).lt('created_at', r.toIso).order('created_at').range(a, b))
    const by = groupBy(orders, o => o.status)
    const n = (s: string) => by[s]?.length ?? 0
    const resolved = n('delivered') + n('returned') + n('cancelled')
    const shippedOut = n('delivered') + n('returned')
    const counts: Record<string, number> = {}
    for (const o of orders) for (const i of parseItems(o.products)) counts[i.name] = (counts[i.name] || 0) + 1
    return {
      range: { from: r.from, to: r.to },
      totals: totals(orders),
      by_status: Object.fromEntries(Object.entries(by).map(([k, v]) => [label(k), totals(v)])),
      // Same base as the reports page: delivered + returned, so the two add up to 100%.
      success_rate_pct: shippedOut ? 100 - Math.round((n('returned') / shippedOut) * 100) : null,
      return_rate_pct: shippedOut ? Math.round((n('returned') / shippedOut) * 100) : null,
      in_progress: orders.length - resolved,
      by_source: Object.fromEntries(Object.entries(groupBy(orders, o => o.source ?? '')).map(([k, v]) => [k, v.length])),
      by_shipping_company: Object.fromEntries(Object.entries(groupBy(orders.filter(o => o.shipping_company_name), o => o.shipping_company_name ?? ''))
        .map(([k, v]) => [k, v.length])),
      by_payment_method: Object.fromEntries(Object.entries(groupBy(orders, o => o.payment_method)).map(([k, v]) => [k, v.length])),
      top_products: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, top ?? 10)
        .map(([name, pieces]) => ({ name, pieces })),
    }
  }))

  server.registerTool('get_order', {
    title: 'Get order',
    description: 'One order by its number (e.g. SH120, C45): customer, address, pieces, money, shipping company and its full status history.',
    inputSchema: { order_number: z.string().describe('Order number, e.g. SH120') },
    annotations: READ_ONLY,
  }, guarded(async ({ order_number }: { order_number: string }) => {
    const sb = db()
    const { data, error } = await sb.from('orders').select('*').ilike('order_number', order_number.trim()).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return { error: `مفيش اوردر رقم ${order_number}` }
    const o = data as Order
    const { data: logs } = await sb.from('order_status_logs')
      .select('from_status, to_status, changed_by_name, note, created_at').eq('order_id', o.id).order('created_at')
    return {
      ...full(o),
      history: (logs ?? []).map(l => ({
        at: cairoStamp(l.created_at), from: l.from_status ? label(l.from_status) : null,
        to: label(l.to_status), by: l.changed_by_name, note: l.note,
      })),
    }
  }))

  server.registerTool('search_orders', {
    title: 'Search orders',
    description: 'Find orders by customer name, phone or order number, optionally filtered by status and created date. Newest first.',
    inputSchema: {
      query: z.string().optional().describe('Name, phone or order number (part is fine)'),
      status: z.enum(['new', 'confirmed', 'preparing', 'ready', 'shipped', 'returned', 'delivered', 'cancelled']).optional(),
      ...dateArgs,
      limit: z.number().int().min(1).max(200).optional().describe('Default 30'),
    },
    annotations: READ_ONLY,
  }, guarded(async ({ query, status, from_date, to_date, limit }: {
    query?: string; status?: string; from_date?: string; to_date?: string; limit?: number
  }) => {
    const sb = db()
    let q = sb.from('orders').select('*').order('created_at', { ascending: false }).limit(limit ?? 30)
    if (status) q = q.eq('status', status)
    if (from_date || to_date) {
      const r = range(from_date, to_date)
      q = q.gte('created_at', r.fromIso).lt('created_at', r.toIso)
    }
    const text = (query ?? '').trim().replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    if (text) {
      const safe = text.replace(/[%,()*]/g, ' ').trim()
      const digits = safe.replace(/\D/g, '')
      const ors = [`order_number.ilike.%${safe}%`, `customer_name.ilike.%${safe}%`]
      if (digits.length >= 4) ors.push(`mobile.ilike.%${digits.slice(-9)}%`)
      q = q.or(ors.join(','))
    }
    const { data, error } = await q
    if (error) throw new Error(error.message)
    const orders = (data ?? []) as Order[]
    return {
      count: orders.length,
      orders: orders.map(o => ({ ...brief(o), mobile: o.mobile, return_received: !!o.is_returned })),
    }
  }))

  server.registerTool('status_changes', {
    title: 'Status changes log',
    description: 'Every status change in the date range (who changed which order to what, and when). Use it to reconcile the books with what happened.',
    inputSchema: {
      ...dateArgs,
      to_status: z.enum(['new', 'confirmed', 'preparing', 'ready', 'shipped', 'returned', 'delivered', 'cancelled']).optional(),
    },
    annotations: READ_ONLY,
  }, guarded(async ({ from_date, to_date, to_status }: { from_date?: string; to_date?: string; to_status?: string }) => {
    const r = range(from_date, to_date)
    const sb = db()
    const rows = await pageAll<LogRow>((a, b) => {
      let q = sb.from('order_status_logs')
        .select('order_id, order_number, from_status, to_status, changed_by_name, note, created_at')
        .gte('created_at', r.fromIso).lt('created_at', r.toIso)
      if (to_status) q = q.eq('to_status', to_status)
      return q.order('created_at').range(a, b)
    })
    const counts: Record<string, number> = {}
    for (const l of rows) counts[label(l.to_status)] = (counts[label(l.to_status)] || 0) + 1
    return {
      range: { from: r.from, to: r.to },
      count: rows.length,
      by_new_status: counts,
      changes: rows.map(l => ({
        at: cairoStamp(l.created_at), order_number: l.order_number,
        from: l.from_status ? label(l.from_status) : null, to: label(l.to_status),
        by: l.changed_by_name, note: l.note,
      })),
    }
  }))

  return server
}

export const __test = { parseItems, rollup, range, cairoMidnight, todayCairo }
