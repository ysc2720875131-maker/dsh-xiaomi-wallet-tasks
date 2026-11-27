import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const CLIENT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js')

function fakeReact() {
  // 真实 React 会把子数组摊平，这里做同样的摊平，便于按位置断言渲染结构。
  const createElement = (type, props, ...children) => ({ type, props, children: children.flat(Infinity) })
  return {
    createElement,
    useState: initial => [initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect: () => {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    Fragment: 'Fragment',
  }
}

/** 在浏览器环境下加载客户端 bundle，返回它注册给模块系统的描述符。 */
async function loadClient() {
  const source = await readFile(CLIENT_FILE, 'utf8')
  const loaded = []
  const window = {
    __ModuleLoader__: {
      load(descriptor) {
        loaded.push(descriptor)
      },
    },
  }
  const document = { getElementById: () => null, head: { appendChild() {} }, createElement: () => ({}) }
  new Function('window', 'document', `(() => { ${source} })()`)(window, document)
  assert.equal(loaded.length, 1, '客户端 bundle 必须只注册一个模块')
  const requiredModules = []
  const exports = loaded[0].factory(name => {
    requiredModules.push(name)
    if (name === 'react') return fakeReact()
    throw new Error(`不允许的模块依赖：${name}`)
  })
  return { descriptor: loaded[0], exports, requiredModules, source }
}

test('客户端 bundle 结构：单模块注册、只依赖平台模块、无 ESM 语法', async () => {
  const { descriptor, requiredModules, source } = await loadClient()
  assert.equal(descriptor.id, 'dsh-xiaomi-wallet-tasks')
  assert.equal(typeof descriptor.factory, 'function')
  assert.deepEqual(requiredModules, ['react'])
  assert.equal(/^\s*import\s/m.test(source), false, '客户端 bundle 必须是 CJS factory，不能有 import')
  assert.equal(/^\s*export\s/m.test(source), false, '客户端 bundle 必须是 CJS factory，不能有 export')
})

test('客户端导出名、注入声明符合 DSH 约定', async () => {
  const { exports } = await loadClient()
  assert.equal(exports.name, 'dsh-xiaomi-wallet-tasks')
  assert.deepEqual(exports.inject, ['slots'])
  assert.equal(typeof exports.apply, 'function')
  assert.equal(typeof exports.WalletPanel, 'function')
})

test('apply 把设置页注册进 settings.section', async () => {
  const { exports } = await loadClient()
  let registered = null
  let injectedSlot = null
  const ctx = {
    slots: {
      inject(name, callback) {
        injectedSlot = name
        return callback()
      },
      register(descriptor, component) {
        registered = { descriptor, component }
        return () => {}
      },
    },
  }
  exports.apply(ctx)
  assert.equal(injectedSlot, 'settings.section')
  assert.equal(registered.descriptor.name, 'settings.section')
  assert.equal(registered.descriptor.id, 'xmqb-daily')
  assert.equal(typeof registered.descriptor.order, 'number')
  assert.equal(registered.descriptor.label(), '小米钱包')
  assert.equal(registered.component, exports.WalletPanel)
})

test('apply 在缺少 slots 服务时只记录错误，不抛出', async () => {
  const { exports } = await loadClient()
  const errors = []
  const originalError = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    assert.doesNotThrow(() => exports.apply({}))
  } finally {
    console.error = originalError
  }
  assert.equal(errors.length > 0, true)
})

test('新增账号按钮自动填的 ID 不会撞已有账号', async () => {
  const { exports } = await loadClient()
  assert.equal(exports.suggestAccountId([{ id: 'main' }]), 'acc2')
  assert.equal(exports.suggestAccountId([{ id: 'main' }, { id: 'acc2' }]), 'acc3')
  assert.equal(exports.suggestAccountId([{ id: 'acc2' }, { id: 'acc5' }, { id: 'main' }]), 'acc6')
  assert.equal(exports.suggestAccountId([]), 'acc2')
  assert.equal(exports.suggestAccountId(null), 'acc2')
})

test('页面组件在首次加载时给出可渲染的占位结构', async () => {
  const { exports } = await loadClient()
  const element = exports.WalletPanel()
  assert.equal(typeof element, 'object')
  assert.equal(element.type, 'div')
  assert.equal(element.props.className, 'xmqb-panel')
  const text = element.children.map(child => (child && child.children ? child.children.join('') : '')).join('')
  assert.equal(text.includes('小米钱包每日任务'), true)
})
