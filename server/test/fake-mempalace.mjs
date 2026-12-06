// A stand-in for Alfred's MemPalace in the end-to-end test: MCP over HTTP (stateless, JSON
// answers), with the two tools alfred-gate uses and a word-match search. GET /__drawers lists
// what was stored. FAKE_MEMPALACE_PORT (default 9960), FAKE_MEMPALACE_TOKEN.
import { createServer } from 'node:http'

const port = Number(process.env.FAKE_MEMPALACE_PORT ?? 9960)
const token = process.env.FAKE_MEMPALACE_TOKEN ?? 'alfred-memory-0123456789'
const drawers = []

createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.method === 'GET' && req.url === '/__drawers') return send(200, drawers)
  if (req.method !== 'POST' || req.url !== '/mcp') return send(404, {})
  if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'bad token' })
  let raw = ''
  for await (const c of req) raw += c
  const msg = JSON.parse(raw)
  if (msg.id === undefined) { res.writeHead(202); return res.end() }
  const reply = result => send(200, { jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-mempalace', version: '1' } })
  if (msg.method !== 'tools/call') return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } })
  const { name, arguments: a } = msg.params
  if (name === 'mempalace_add_drawer') {
    const id = `drawer_${a.wing}_${a.room}_${drawers.length + 1}`
    drawers.push({ id, ...a })
    return reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, drawer_id: id }) }] })
  }
  if (name === 'mempalace_search') {
    const words = String(a.query).toLowerCase().split(/\W+/).filter(w => w.length > 3)
    const hits = drawers.filter(d => d.wing === a.wing && words.some(w => d.content.toLowerCase().includes(w))).slice(0, a.limit ?? 5)
    return reply({ content: [{ type: 'text', text: JSON.stringify({ results: hits.map(h => ({ id: h.id, room: h.room, text: h.content })) }) }] })
  }
  return reply({ content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true })
}).listen(port, '127.0.0.1')
