import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { cdpAlive } from '../lib/chrome.js'

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

test('CDP 探测：端口上有 /json/version 就认为浏览器还活着', async t => {
  const server = await listen((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"Browser":"Chrome"}')
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => server.close())
  const port = server.address().port
  assert.equal(await cdpAlive(port), true)
})

test('CDP 探测：端口关闭或不是 CDP 时返回 false', async t => {
  const server = await listen((_req, res) => {
    res.writeHead(500)
    res.end()
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  assert.equal(await cdpAlive(port), false)

  // 非 CDP 服务（一律 500）也不该被当成浏览器。
  const other = await listen((_req, res) => {
    res.writeHead(500)
    res.end()
  })
  t.after(() => other.close())
  assert.equal(await cdpAlive(other.address().port), false)
  assert.equal(await cdpAlive(null), false)
})
