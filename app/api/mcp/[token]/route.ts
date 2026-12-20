import { timingSafeEqual } from 'crypto'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { buildServer } from '@/lib/mcp/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * MCP endpoint: https://<dashboard>/api/mcp/<MCP_TOKEN>
 * The long random token in the URL is the credential (same model as the ERP's
 * connector). Without MCP_TOKEN set, or with a short one, the endpoint is off.
 */
function tokenOk(given: string): boolean {
  const expected = (process.env.MCP_TOKEN ?? '').trim()
  if (expected.length < 32) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function handle(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params
  if (!tokenOk(token)) return new Response('Not found', { status: 404 })

  // Stateless: a fresh server per request, so it runs on serverless functions.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  const server = buildServer()
  await server.connect(transport)
  try {
    return await transport.handleRequest(req)
  } finally {
    await server.close()
  }
}

export { handle as GET, handle as POST, handle as DELETE }
