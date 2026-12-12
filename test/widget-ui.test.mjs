// 徽章 UI 契约测试：位置落在「对话列」正上方居中、配色全部走皮肤变量、
// 侧栏/右栏改宽时实时跟随、四角旧配置仍可用、无外壳锚点时回落到视口居中。
// 不依赖真实浏览器：用最小 DOM 垫片把 widget 源码跑在 vm 里，断言最终 style 与展开方向。
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'

const LIB = path.resolve('lib/index.js')
const src = fs.readFileSync(LIB, 'utf8')
const start = src.indexOf('const WIDGET_JS = [')
const end = src.indexOf('].join', start)
assert.ok(start > 0 && end > start, 'WIDGET_JS 常量必须存在')
const widget = eval(src.slice(start + 'const WIDGET_JS = '.length, end + 1)).join('\n')

const cases = []
function t(name, fn) { cases.push([name, fn]) }

// ---------------------------------------------------------------------------
// DOM 垫片
// ---------------------------------------------------------------------------
function makeEl(tag) {
  const el = {
    tag,
    style: {},
    className: '',
    id: '',
    textContent: '',
    children: [],
    parentNode: null,
    handlers: {},
    appendChild(child) { child.parentNode = el; child.parentElement = el; el.children.push(child); return child },
    removeChild(child) { el.children = el.children.filter((c) => c !== child); return child },
    addEventListener(type, cb) { (el.handlers[type] = el.handlers[type] || []).push(cb) },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1600, height: 1000 } },
  }
  return el
}

function click(el) {
  for (const cb of el.handlers.click || []) cb()
}

function findBy(node, pred) {
  for (const c of node.children || []) {
    if (pred(c)) return c
    const hit = findBy(c, pred)
    if (hit) return hit
  }
  return null
}

/**
 * @param tracks  外壳三列解析后的列宽；null = 页面里没有 DSH 外壳网格
 * @param clearance --dsh-frame-top-clearance；null = 浏览器版（该变量未定义）
 * @param position 宿主 state.json 下发的徽章位置
 */
async function boot({ tracks = '260px 1040px 300px', clearance = '48px', position = 'chat-top', parks } = {}) {
  const body = makeEl('body')
  const frame = makeEl('div')
  const rightbarCol = makeEl('div')
  rightbarCol.parentNode = frame
  frame.appendChild(rightbarCol)

  const grid = { display: 'grid', gridTemplateColumns: tracks || '' }
  const documentElement = makeEl('html')
  const document = {
    body,
    documentElement,
    hidden: false,
    readyState: 'complete',
    addEventListener() {},
    createElement: (tag) => makeEl(tag),
    querySelector(sel) {
      if (sel === '[data-rightbar-col]' && tracks !== null) return rightbarCol
      return null
    },
  }

  const observed = []
  const roCallbacks = []
  class ResizeObserverStub {
    constructor(cb) { roCallbacks.push(cb) }
    observe(el) { observed.push(el) }
    disconnect() {}
  }

  const statePayload = {
    ok: true,
    enabled: true,
    phase: 'peak',
    position,
    parks: parks || [{
      id: 'n1', kind: 'network', label: '测试对话', provider: 'tokenrhythm', model: 'm1',
      code: 'TRANSPORT', attempt: 12, deepPark: true, awaitingRecovery: false,
      nextRetryAt: Date.now() + 60000,
    }],
    bypass: [],
    bypassMs: 600000,
    parkedCalls: 1,
    releaseAt: Date.now() + 60000,
    releaseText: '15:00',
    network: { enabled: true, parks: 1 },
  }

  const sandbox = {
    document,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { removeItem() {} },
    fetch: async () => ({ json: async () => statePayload }),
    setTimeout: () => ({}),
    clearTimeout() {},
    setInterval: () => ({}),
    clearInterval() {},
    console: { log() {} },
  }
  sandbox.window = {
    innerWidth: 1600,
    innerHeight: 1000,
    document,
    addEventListener() {},
    getComputedStyle: (el) => {
      if (el === documentElement) {
        return { getPropertyValue: (name) => (name === '--dsh-frame-top-clearance' && clearance !== null ? clearance : '') }
      }
      if (el === frame) return grid
      return { display: 'block', gridTemplateColumns: '' }
    },
    ResizeObserver: ResizeObserverStub,
  }
  vm.createContext(sandbox)
  vm.runInContext(widget, sandbox)
  for (let i = 0; i < 4; i++) await new Promise((r) => process.nextTick(r))
  const root = findBy(body, (n) => n.id === 'dsh-peak-gate')
  assert.ok(root, '徽章必须挂到 body 上')
  const panel = findBy(root, (n) => n.tag === 'div' && n.style.position === 'absolute')
  return { root, panel, grid, observed, roCallbacks, sandbox }
}

const listBtnOf = (root) => findBy(root, (n) => n.tag === 'button' && /挂起列表|收起/.test(n.textContent))

// ---------------------------------------------------------------------------
t('默认贴在对话列正上方：侧栏 260 + 中列 1040 的中点 = 780px，顶部让开窗口拖拽区', async () => {
  const { root } = await boot({ tracks: '260px 1040px 300px', clearance: '48px' })
  assert.equal(root.style.position, 'fixed')
  assert.equal(root.style.left, '780px')
  assert.equal(root.style.top, '56px')
  assert.equal(root.style.transform, 'translateX(-50%)')
})

t('右侧栏展开时中线跟着左移，不会被右栏压住', async () => {
  const { root } = await boot({ tracks: '260px 840px 500px' })
  assert.equal(root.style.left, '680px') // 260 + (1600-260-500)/2
})

t('浏览器版没有顶部拖拽区时只留 8px 边距', async () => {
  const { root } = await boot({ tracks: '260px 1340px 0px', clearance: null })
  assert.equal(root.style.top, '8px')
  assert.equal(root.style.left, '930px')
})

t('侧栏折叠 → ResizeObserver 回调把徽章推到新中线', async () => {
  const ctx = await boot({ tracks: '260px 1040px 300px' })
  assert.equal(ctx.observed.length, 1, '必须观察外壳网格')
  assert.equal(ctx.observed[0].tag, 'div')
  ctx.grid.gridTemplateColumns = '56px 1544px 0px'
  for (const cb of ctx.roCallbacks) cb()
  assert.equal(ctx.root.style.left, '828px') // 56 + (1600-56)/2
})

t('找不到 DSH 外壳时回落到视口居中，不会堆在左上角', async () => {
  const { root } = await boot({ tracks: null })
  assert.equal(root.style.left, '800px')
  assert.equal(root.style.top, '12px')
})

t('配置写四角时仍按四角走（bottom-left：left 16 / bottom 104，取消居中）', async () => {
  const { root } = await boot({ position: 'bottom-left' })
  assert.equal(root.style.left, '16px')
  assert.equal(root.style.bottom, '104px')
  assert.equal(root.style.top, 'auto')
  assert.equal(root.style.transform, 'none')
})

t('配色跟着皮肤：底色/描边/正文/字体全部取主题变量', async () => {
  const { root } = await boot()
  assert.match(root.style.color, /var\(--dsw-alias-label-primary/)
  assert.match(root.style.border, /var\(--dsw-alias-border-l3/)
  assert.match(root.style['font-family'], /var\(--dsw-font-family/)
})

t('网络挂起态是浅卡片上叠一点琥珀色，状态点不再发光', async () => {
  const { root } = await boot()
  assert.match(root.style.background, /color-mix\(in srgb, var\(--dsw-alias-state-warn-primary, #f59e0b\) 9%/)
  assert.match(root.style.borderColor, /color-mix\(in srgb, var\(--dsw-alias-state-warn-primary, #f59e0b\) 28%/)
  const dot = findBy(root, (n) => n.style['border-radius'] === '50%')
  assert.ok(dot, '必须有状态点')
  assert.match(dot.style.background, /var\(--dsw-alias-state-warn-primary/)
  assert.equal(dot.style.boxShadow, 'none')
})

t('上游持续失败态用皮肤的红，不是原来的 #e5484d', async () => {
  const { root } = await boot({ position: 'chat-top' })
  // staleStep 走不进 boot() 的固定 state，这里直接检查源码分支
  assert.match(widget, /setDot\(C\.danger\)/)
  assert.match(widget, /paintTint\(C\.danger\)/)
  assert.doesNotMatch(widget, /#e5484d/)
  void root
})

t('「挂起列表」在顶部徽章下方展开（top:100%），面板底色跟着皮肤', async () => {
  const { root, panel } = await boot()
  assert.match(panel.style.background, /var\(--dsw-alias-bg-layer-1/)
  assert.match(panel.style['border-radius'], /var\(--dsw-radius-md/)
  click(listBtnOf(root))
  assert.equal(panel.style.display, 'block')
  assert.equal(panel.style.top, '100%')
  assert.equal(panel.style.bottom, '')
  assert.equal(panel.style.left, '50%')
  assert.equal(panel.style.transform, 'translateX(-50%)')
})

t('四角配置下面板朝上展开（bottom:100%），不被裁到屏幕外', async () => {
  const { root, panel } = await boot({ position: 'bottom-left' })
  click(listBtnOf(root))
  assert.equal(panel.style.display, 'block')
  assert.equal(panel.style.bottom, '100%')
  assert.equal(panel.style.top, '')
  assert.equal(panel.style.left, '0')
  assert.equal(panel.style.transform, 'none')
})

t('样式值里不再有硬编码深色（注释里提到旧值不算）', () => {
  const code = widget.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
  const banned = ['#eee', '#ddd', '#bbb', '#9aa', '#888', '#777', '#555', '#333', '#2b2b33',
    'rgba(18,18,24', '#f5a623', '#e5484d', '#30a46c', '#fc9', '#8fc']
  const hit = banned.filter((c) => code.includes(c))
  assert.deepEqual(hit, [], `仍有硬编码深色: ${hit.join(', ')}`)
})

t('列表行与按钮同样走皮肤变量（分隔线/正文/警示色）', async () => {
  const { root, panel } = await boot()
  click(listBtnOf(root))
  const rows = (panel.children || []).filter((n) => n.style['border-top'])
  const buttons = (panel.children || []).flatMap((n) => (n.children || []).filter((c) => c.tag === 'button'))
  assert.ok(rows.length >= 1, '挂起行必须存在')
  assert.match(rows[0].style['border-top'], /var\(--dsw-alias-border-l1/)
  assert.ok(buttons.length >= 2, '每行要有操作按钮')
  for (const b of buttons) {
    assert.match(b.style.border, /var\(--dsw-alias-border-l3/)
    assert.equal(b.style['font-family'], 'inherit')
  }
  assert.doesNotMatch(widget, /#2b2b33/)
})

let pass = 0
for (const [name, fn] of cases) {
  try {
    await fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${String(err.message).split('\n')[0]}`)
    process.exitCode = 1
  }
}
console.log(`\n通过：${pass}/${cases.length} 项`)
if (pass !== cases.length) process.exitCode = 1
