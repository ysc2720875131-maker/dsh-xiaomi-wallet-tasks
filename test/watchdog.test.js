import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { commandLineUsesProfile } from '../lib/chrome.js'
import { WalletTaskService } from '../lib/service.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function listen() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"Browser":"Chrome"}')
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

/** 只借 watchBrowser 这一个方法，用最小的假 service 代替。 */
function makeService(portProvider) {
  return {
    ctx: { logger: { warn() {}, info() {} } },
    resolveAccountPort: async () => portProvider(),
  }
}

test('profile 匹配：profiles\\main 不会误命中 profiles\\main2', () => {
  const main = 'D:\\xmqb\\profiles\\main'
  assert.equal(commandLineUsesProfile('"chrome.exe" --user-data-dir=D:\\xmqb\\profiles\\main --flag', main), true)
  assert.equal(commandLineUsesProfile('"chrome.exe" --user-data-dir="D:\\xmqb\\profiles\\main"', main), true)
  assert.equal(commandLineUsesProfile('"chrome.exe" --user-data-dir=D:\\xmqb\\profiles\\main2', main), false)
  assert.equal(commandLineUsesProfile('"chrome.exe" --user-data-dir=D:\\xmqb\\profiles\\main-old', main), false)
  // 只是别的参数里出现了同一段文字，也不算。
  assert.equal(commandLineUsesProfile('"chrome.exe" --foo=D:\\xmqb\\profiles\\main\\sub', main), false)
  // 大小写和斜杠归一化后仍能命中。
  assert.equal(commandLineUsesProfile('"chrome.exe" --user-data-dir=d:/xmqb/profiles/MAIN', main), true)
})

test('看门狗：端口换了（预测端口不是管理器实际端口）时按注册表端口继续盯', async t => {
  const server = await listen()
  t.after(() => server.close())
  const job = { id: 'acc', port: 9, startedAt: new Date().toISOString() }
  const controller = new AbortController()
  const service = makeService(() => server.address().port)
  const watcher = WalletTaskService.prototype.watchBrowser.call(service, job, controller, {
    intervalMs: 60,
    missesBeforeAbort: 2,
    graceMs: 10_000,
  })
  await sleep(200)
  watcher.stop()
  assert.equal(job.port, server.address().port, '应改用注册表里的实际端口')
  assert.equal(controller.signal.aborted, false, '浏览器活着时不该中止')
})

test('看门狗：浏览器一直没起来，超过宽限期就收工（不再空等 180 秒）', async () => {
  const job = { id: 'acc', port: 9, startedAt: new Date().toISOString() }
  const controller = new AbortController()
  const service = makeService(() => null)
  const watcher = WalletTaskService.prototype.watchBrowser.call(service, job, controller, {
    intervalMs: 40,
    missesBeforeAbort: 2,
    graceMs: 80,
  })
  await sleep(200)
  watcher.stop()
  assert.equal(job.code, 'browser_not_opened')
  assert.equal(controller.signal.aborted, true)
})

test('看门狗：先见过浏览器、随后被叉掉，连续两次探测失败即中止', async t => {
  const server = await listen()
  const job = { id: 'acc', port: server.address().port, startedAt: new Date().toISOString() }
  const controller = new AbortController()
  const service = makeService(() => job.port)
  const watcher = WalletTaskService.prototype.watchBrowser.call(service, job, controller, {
    intervalMs: 40,
    missesBeforeAbort: 2,
    graceMs: 10_000,
  })
  await sleep(120)
  await new Promise(resolve => server.close(resolve))
  await sleep(200)
  watcher.stop()
  assert.equal(job.code, 'browser_closed')
  assert.equal(controller.signal.aborted, true)
})
