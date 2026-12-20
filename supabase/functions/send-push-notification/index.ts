import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

interface Payload {
  user_id: string
  title: string
  body: string
  data?: Record<string, string>
}

// deno-lint-ignore no-explicit-any
async function isAllowedCaller(url: string, serviceKey: string, supabase: any, token: string): Promise<boolean> {
  if (!token) return false
  if (token === serviceKey) return true

  // A server key that differs from this function's env copy (e.g. a new
  // sb_secret_ key): it is valid only if it can call an admin-only API.
  const asCaller = createClient(url, token, { auth: { autoRefreshToken: false, persistSession: false } })
  const { error: adminError } = await asCaller.auth.admin.listUsers({ page: 1, perPage: 1 })
  if (!adminError) return true

  // Otherwise it must be a signed-in user whose profile is admin.
  const { data: { user } } = await supabase.auth.getUser(token)
  if (!user) return false
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  return profile?.role === 'admin'
}

serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  const authHeader = req.headers.get('Authorization')
  if (!authHeader) return new Response('Unauthorized', { status: 401 })
  const token = authHeader.replace(/^Bearer\s+/i, '').trim()

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  // The anon key is public (it ships in the website), so a header alone proves
  // nothing. Only the server (service-role / secret key) or a signed-in admin
  // may send pushes.
  if (!(await isAllowedCaller(supabaseUrl, serviceKey, supabase, token))) {
    return new Response('Forbidden', { status: 403 })
  }

  const payload: Payload = await req.json()

  const { data: tokens } = await supabase
    .from('push_tokens')
    .select('token')
    .eq('user_id', payload.user_id)

  if (!tokens?.length) return new Response(JSON.stringify({ sent: 0 }), { headers: { 'Content-Type': 'application/json' } })

  const messages = tokens.map(({ token }) => ({
    to: token,
    sound: 'default',
    title: payload.title,
    body: payload.body,
    data: payload.data ?? {},
  }))

  const res = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(messages),
  })

  const result = await res.json()
  return new Response(JSON.stringify({ sent: messages.length, result }), {
    headers: { 'Content-Type': 'application/json' },
  })
})
