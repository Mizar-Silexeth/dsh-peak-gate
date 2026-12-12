// dsh-peak-gate —— 会话隔离 + 轻量时序埋点 的回归测试
// 运行：node --test test/session-isolation-timing.test.mjs
//
// 覆盖三件事（每一件都对应一次真实故障或一条红线）：
//   1. 重试计数必须按 Session 隔离；回合结束只清自己那一份，别把别人的退避梯子清掉；
//   2. 埋点默认关闭时必须真的不做事（不求值、不写盘、不抛错）；
//   3. 埋点开启时只落时间/机器码/长度，绝不落提示词、工具参数、上游报文原文。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-peak-gate-session-timing-'))
process.env.DSH_HOME = tmp

const timingPath = path.join(tmp, 'timing.jsonl')
fs.writeFileSync(
  path.join(tmp, 'dsh-peak-gate.json'),
  JSON.stringify({
    enabled: false, // 关掉高峰避让，测试不受跑测试的时刻影响
    timing: { enabled: true, path: timingPath },
    netPark: {
      autoRetryMs: 1000,
      maxAutoRetryMs: 1000,
      deepPark: { enabled: false },
      // 记但是永不告警：本文件测的是"按会话记账"，不测告警文案
      staleStep: { enabled: true, minAttempts: 2, minSpanMs: 0 },
      transportDead: { recoverUrl: 'http://127.0.0.1:9/not-a-watchdog' },
    },
  }),
  'utf8',
)

const { apply, __internal } = await import('../lib/index.js')

function makeCtx() {
  const listeners = new Map()
  const routes = new Map()
  const disposers = []
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event) || []
        const at = list.indexOf(fn)
        if (at !== -1) list.splice(at, 1)
      }
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
      tapIndex() {
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  return { ctx, listeners, routes, disposers }
}

/** 按 cordis 的瀑布语义派发：listener(payload, next)，next() 走到链上下一个。 */
function dispatch(listeners, event, payload, fallback) {
  const list = listeners.get(event) || []
  const call = (index) => () => {
    if (index >= list.length) return Promise.resolve(fallback ? fallback() : undefined)
    return Promise.resolve(list[index](payload, call(index + 1)))
  }
  return call(0)()
}

function makeReq(method, body) {
  const handlers = {}
  return {
    method,
    body,
    on(event, fn) {
      handlers[event] = fn
      return this
    },
    fire(event, arg) {
      handlers[event]?.(arg)
    },
  }
}

function callRoute(routes, url, method = 'GET', body) {
  const route = routes.get(url)
  assert.ok(route, `missing route ${url}`)
  const req = makeReq(method, body)
  const res = {
    statusCode: 0,
    body: '',
    writeHead(code) {
      this.statusCode = code
    },
    end(chunk) {
      this.body += chunk === undefined ? '' : String(chunk)
    },
  }
  route.handler(req, res)
  if (method === 'POST' || method === 'PUT') {
    if (body !== undefined) req.fire('data', Buffer.from(JSON.stringify(body)))
    req.fire('end')
  }
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
}

const { ctx, listeners, routes, disposers } = makeCtx()
apply(ctx)

after(() => {
  for (const dispose of disposers.reverse()) {
    try { dispose() } catch { /* best-effort test cleanup */ }
  }
  assert.ok(tmp.startsWith(path.join(os.tmpdir(), 'dsh-peak-gate-session-timing-')))
  fs.rmSync(tmp, { recursive: true, force: true })
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const state = () => callRoute(routes, '/dsh-peak-gate/state.json').json
const onRequestError = (value, next) => dispatch(listeners, 'agent/request-error', value, next)
const nextLine = async () => undefined

/** QUOTA 不在接管白名单里：会记账但立刻交回下游，测试因此不必等退避。 */
function failurePayload(sessionId, failure = { code: 'QUOTA', message: 'fixture' }) {
  return {
    turn: 1,
    step: 1,
    provider: 'tokenrhythm',
    agent: {
      session: { id: sessionId },
      options: { model: 'neohorse-1.5-flash-preview' },
    },
    failure,
  }
}

const timingLines = () => (fs.existsSync(timingPath) ? fs.readFileSync(timingPath, 'utf8').trim().split('\n').filter(Boolean) : [])

const TIMING_ROW_KEYS = [
  'aborted', 'at', 'chunks', 'elapsedMs', 'error', 'failureChars', 'failureCode',
  'gateMs', 'model', 'outcome', 'phase', 'provider', 'purpose',
  'sessionId', 'stopReason', 'streamMs', 'ttftMs',
]

/** state.json 只暴露短 id（与插件对外口径一致），测试要按同一规则对齐。 */
const shortOf = (id) => String(id || '').replace(/^session[:_-]?/iu, '').slice(0, 8)
/**
 * 取某会话当前挂起的重试档位。
 * 注意：必须读统一清单 `parks`（带 sessionId），`network.parked` 那份是按 id 列的
 * 且**不含 sessionId**，两会话并发时无法区分（实测踩过）。
 */
const attemptOf = (sessionId) => {
  const mine = state().parks.find((p) => p.kind === 'network' && p.sessionId === shortOf(sessionId))
  assert.ok(mine, `找不到 ${sessionId} 的挂起记录；当前清单=${JSON.stringify(state().parks.map((p) => [p.kind, p.sessionId, p.attempt]))}`)
  assert.equal(typeof mine.attempt, 'number')
  return mine.attempt
}

// ---------------------------------------------------------------------------
// 1) 会话隔离
// ---------------------------------------------------------------------------

test('retry key is unique per session and stable for one payload', () => {
  const a = __internal.retryKeyOfPayload(failurePayload('session-a'))
  const b = __internal.retryKeyOfPayload(failurePayload('session-b'))
  const a2 = __internal.retryKeyOfPayload(failurePayload('session-a'))
  assert.notEqual(a, b, '不同会话必须不同键')
  assert.equal(a, a2, '同一会话同一步必须同一键')
})

test('a session id containing the old "|" separator cannot impersonate another session', () => {
  // 旧实现用 `|` 拼键并做前缀删除；构造 'a' 与 'a|b' 会互相命中。
  const short = __internal.retryKeyOfPayload(failurePayload('a'))
  const long = __internal.retryKeyOfPayload(failurePayload('a|b'))
  assert.ok(!long.startsWith(short), '键必须不可被前缀解析，否则清一个会话会误删另一个')
})

test('stale-step bookkeeping is per session: a turn end clears itself but not others', async () => {
  const a = 'session-clear-self'
  const b = 'session-preserve-other'

  // A 记满 2 次 → 触发一次告警
  await onRequestError(failurePayload(a), nextLine)
  await onRequestError(failurePayload(a), nextLine)
  const afterA = state().network.staleStep.alerts
  assert.ok(afterA >= 1, 'A 达到阈值应当告警一次')

  // B 先记 1 次（还没到阈值）
  await onRequestError(failurePayload(b), nextLine)

  // A 的回合结束
  dispatch(listeners, 'agent/turn-stopping', { agent: { session: { id: a } }, turn: 1 }, async () => undefined)

  // 方向一：A 被清过，所以要重新累计 2 次才再告警 —— 第 1 次不得新增告警
  await onRequestError(failurePayload(a), nextLine)
  assert.equal(state().network.staleStep.alerts, afterA, 'A 回合结束后应从零重新计数')
  await onRequestError(failurePayload(a), nextLine)
  assert.equal(state().network.staleStep.alerts, afterA + 1, 'A 重新累计到阈值应再次告警')

  // 方向二：B 之前那 1 次必须还在 —— 再 1 次即到阈值并告警
  const beforeB = state().network.staleStep.alerts
  await onRequestError(failurePayload(b), nextLine)
  assert.equal(state().network.staleStep.alerts, beforeB + 1, '别的会话的计数不得被 A 的回合结束清掉')
})

test('same turn/step/provider in two sessions count independently', async () => {
  const slow = (sessionId) => failurePayload(sessionId, { code: 'TRANSPORT', message: 'fixture transport failure' })
  const first = onRequestError(slow('session-alpha'), nextLine)
  await sleep(40)
  assert.equal(attemptOf('session-alpha'), 1)
  callRoute(routes, '/dsh-peak-gate/wake', 'POST')
  await first

  const second = onRequestError(slow('session-beta'), nextLine)
  await sleep(40)
  assert.equal(state().network.parked[0].attempt, 1, '另一个会话必须是第 1 次，不能继承别人的次数')
  callRoute(routes, '/dsh-peak-gate/wake', 'POST')
  await second

  const again = onRequestError(slow('session-alpha'), nextLine)
  await sleep(40)
  assert.equal(attemptOf('session-alpha'), 2, '同一会话继续爬自己的梯子')
  callRoute(routes, '/dsh-peak-gate/wake', 'POST')
  await again
})

test('a turn end resets its own ladder but leaves another session climbing', async () => {
  const transport = (sessionId) => failurePayload(sessionId, { code: 'TRANSPORT', message: 'fixture' })
  const parkOnce = async (sessionId) => {
    const pending = onRequestError(transport(sessionId), nextLine)
    await sleep(30)
    const attempt = attemptOf(sessionId)
    callRoute(routes, '/dsh-peak-gate/wake', 'POST')
    await pending
    return attempt
  }

  const a = 'session-ladder-a'
  const b = 'session-ladder-b'
  // 同 turn/step/provider —— 正是旧实现会串号的那一组
  assert.equal(await parkOnce(a), 1)
  assert.equal(await parkOnce(b), 1)
  const aSecond = await parkOnce(a)
  const bSecond = await parkOnce(b)
  assert.ok(aSecond >= 2, `A 应爬到 >=2，实际 ${aSecond}`)
  assert.ok(bSecond >= 2, `B 应爬到 >=2，实际 ${bSecond}`)

  dispatch(listeners, 'agent/turn-stopping', { agent: { session: { id: a } }, turn: 1 }, async () => undefined)

  // 方向一：A 结束回合后归零重来（清理确实通电）
  assert.equal(await parkOnce(a), 1, 'A 回合结束后应从第 1 档重新开始')
  // 方向二：B 没结束，必须继续往上爬，不能被清成 1，也不能被全局 clear 波及
  const bAfter = await parkOnce(b)
  assert.ok(bAfter > bSecond, `B 的退避梯子不得被 A 的回合结束打断：期望 >${bSecond}，实际 ${bAfter}`)
})

// ---------------------------------------------------------------------------
// 2) 埋点关闭 = 真的不做事
// ---------------------------------------------------------------------------

test('timing disabled → no new rows and a live route cannot kill a request', async () => {
  const offPath = path.join(tmp, 'off-timing.jsonl')
  const before = timingLines().length
  callRoute(routes, '/dsh-peak-gate/config.json', 'PUT', { timing: { enabled: false, path: offPath } })
  assert.equal(state().timing.enabled, false)
  const streamFn = (listeners.get('llm/stream') || [])[0]
  // 连发 5 条：关闭态下不得因为埋点求值抛错（曾实测 5 条请求全死在 RangeError）
  let ok = 0
  for (let i = 0; i < 5; i += 1) {
    for await (const _c of streamFn(
      { sessionId: 'session-off', provider: 'p', model: 'm', messages: [] },
      async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    )) { ok += 1 }
  }
  assert.ok(ok >= 5, '关闭埋点后请求仍必须正常完成')
  await sleep(40)
  assert.equal(timingLines().length, before, '关闭时不得新增任何一行')
  assert.equal(fs.existsSync(offPath), false, '关闭时不得创建日志文件')
  callRoute(routes, '/dsh-peak-gate/config.json', 'PUT', { timing: { enabled: true, path: timingPath } })
})

// ---------------------------------------------------------------------------
// 3) 埋点开启 = 只落时间与机器码
// ---------------------------------------------------------------------------

test('an enabled request leaves dispatch + complete rows carrying no content', async () => {
  const sessionId = 'session-timing'
  const before = timingLines().length
  const streamListener = (listeners.get('llm/stream') || [])[0]
  const stream = streamListener(
    { sessionId, provider: 'tokenrhythm', model: 'neohorse-1.5-flash-preview', messages: [] },
    async function* () {
      await sleep(5)
      yield { type: 'text-delta', text: 'x-timing-sentinel 用户原文与工具参数' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )
  for await (const _chunk of stream) { /* drain */ }
  await sleep(60)

  const lines = timingLines()
  assert.equal(lines.length, before + 2, '一次请求必须留下 dispatch + complete 两行')
  const [startRow, endRow] = lines.slice(-2).map((l) => JSON.parse(l))

  assert.equal(startRow.phase, 'dispatch')
  assert.equal(startRow.outcome, 'in-flight')
  assert.equal(startRow.ttftMs, null, 'dispatch 行还不该有首字耗时')

  assert.equal(endRow.phase, 'complete')
  assert.equal(endRow.sessionId, sessionId)
  assert.equal(endRow.provider, 'tokenrhythm')
  assert.equal(endRow.model, 'neohorse-1.5-flash-preview')
  assert.equal(endRow.stopReason, 'stop')
  assert.equal(endRow.outcome, 'complete')
  assert.equal(endRow.aborted, false)
  assert.equal(endRow.error, null)
  assert.ok(endRow.chunks >= 1)
  // 收紧：必须是数字，不能是"恰好为 null 也通过"的宽断言
  assert.equal(typeof endRow.gateMs, 'number', 'gateMs 缺失说明闸门计时没通电')
  assert.equal(typeof endRow.ttftMs, 'number', 'ttftMs 缺失说明首字计时没通电')
  assert.equal(typeof endRow.streamMs, 'number')

  // 字段白名单：日志只允许这些键。任何新增字段（无论来源）都会先让这里变红，
  // 从而逼写日志的人正视'会不会带出内容'这个问题——这是比逐关键字搜索更硬的隐私防线。
  assert.deepEqual(Object.keys(endRow).sort(), TIMING_ROW_KEYS, 'complete 行出现了未审计过的字段')

  const dumped = lines.slice(-2).join('\n')
  assert.ok(!dumped.includes('x-timing-sentinel'), '隐私红线：埋点带出了模型可见内容')
})

test('an error finish records the machine code but never the message text', async () => {
  const LEAK = 'Received arguments:\n{"command":"cat ~/private/diary.md"}'
  const before = timingLines().length
  const streamListener = (listeners.get('llm/stream') || [])[0]
  for await (const _c of streamListener(
    { sessionId: 'session-leak', provider: 'p', model: 'm', messages: [] },
    async function* () {
      yield { type: 'text-delta', text: 'partial' }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: LEAK } } }
    },
  )) { /* drain */ }
  await sleep(60)

  const lines = timingLines()
  assert.equal(lines.length, before + 2)
  const endRow = JSON.parse(lines.at(-1))
  assert.equal(endRow.stopReason, 'error')
  assert.equal(endRow.failureCode, 'MALFORMED_RESPONSE', '必须留住机器码，否则无法分诊')
  assert.ok(endRow.failureChars > 0, '长度指纹用于判断报文规模')
  assert.ok(!lines.slice(-2).join('\n').includes('diary.md'), '隐私红线：上游报文原文落盘了')
  assert.ok(!('failureMessage' in endRow) && !('message' in endRow))
  // finish 路径的两个字段是标量而非对象：证伪实测证明"给指纹加字段"这条路必须被形状断言堵死
  assert.equal(typeof endRow.failureCode, 'string')
  assert.equal(typeof endRow.failureChars, 'number')
})

test('a thrown error keeps the machine code but never the message text', async () => {
  // 上游确实会把请求内容抄进错误文本：llm-pi-ai 的 MALFORMED_RESPONSE 文本本身就带
  // "Received arguments:\n<原始工具参数>"（repair-completed-arguments.ts:12）。
  // 这条走 throw 路径，与上一条的 finish 路径是两条独立通道，必须各自守住。
  const LEAK = 'invalid JSON\n\nReceived arguments:\n{"command":"cat ~/private/diary.md"}'
  const thrown = Object.assign(new Error(LEAK), { code: 'MALFORMED_RESPONSE' })
  const before = timingLines().length
  const streamListener = (listeners.get('llm/stream') || [])[0]
  await assert.rejects(async () => {
    for await (const _c of streamListener(
      { sessionId: 'session-throw', provider: 'p', model: 'm', messages: [] },
      async function* () {
        yield { type: 'text-delta', text: 'partial' }
        throw thrown
      },
    )) { /* drain */ }
  }, /Received arguments/)

  await sleep(60)
  const rows = timingLines()
  assert.equal(rows.length, before + 2, '异常路径同样要留下 dispatch + complete')
  const endRow = JSON.parse(rows.at(-1))
  assert.equal(endRow.phase, 'complete')
  assert.equal(endRow.outcome, 'error')
  assert.equal(endRow.error.code, 'MALFORMED_RESPONSE', '必须留住机器码，否则无法分诊')
  assert.ok(endRow.error.messageChars > 0, '长度指纹用于判断报文规模')
  assert.ok(!rows.slice(-2).join('\n').includes('diary.md'), '隐私红线：抛错路径把上游报文原文落盘了')
  assert.deepEqual(Object.keys(endRow).sort(), TIMING_ROW_KEYS, '异常 complete 行出现了未审计过的字段')
  assert.deepEqual(Object.keys(endRow.error).sort(), ['code', 'messageChars'], '指纹必须只有这两个字段')
})

test('a stalled request still leaves its dispatch row (the case we most need)', async () => {
  const sessionId = 'session-stalled'
  const before = timingLines().length
  const streamListener = (listeners.get('llm/stream') || [])[0]
  const stream = streamListener(
    { sessionId, provider: 'tokenrhythm', model: 'neohorse-1.5-flash-preview', messages: [] },
    () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
  )
  const iterator = stream[Symbol.asyncIterator]()
  void iterator.next() // 不 await：此刻请求正卡在首字之前
  await sleep(40)

  const lines = timingLines()
  assert.equal(lines.length, before + 1, '挂住的请求必须已经留痕，否则永远查不到它卡在哪一步')
  const row = JSON.parse(lines.at(-1))
  assert.equal(row.phase, 'dispatch')
  assert.equal(row.sessionId, sessionId)
  assert.equal(row.stopReason, null)
  assert.equal(row.outcome, 'in-flight')
  // ⚠️ 不要 await iterator.return()：生成器正 await 一个永不落地的 chunk，
  // return() 会被排在那个 await 之后永不结算（与上游 llm-pi-ai 里
  // "被放弃的需求会永久挂住"同源）。真卡死的请求就只有 dispatch 行，
  // 这正是这个测试要断言的结论，不该为了收尾把测试自己也挂死。
  void iterator.return?.()
})

test('a consumer that quits early is distinguishable from a clean short stream', async () => {
  const sessionId = 'session-abort'
  const controller = new AbortController()
  const streamListener = (listeners.get('llm/stream') || [])[0]
  const stream = streamListener(
    { sessionId, provider: 'p', model: 'm', messages: [], signal: controller.signal },
    async function* () {
      yield { type: 'text-delta', text: 'one' }
      await sleep(1000)
      yield { type: 'text-delta', text: 'two' }
    },
  )
  const iterator = stream[Symbol.asyncIterator]()
  await iterator.next()
  controller.abort()
  await iterator.return?.()
  await sleep(60)
  const row = JSON.parse(timingLines().at(-1))
  assert.equal(row.phase, 'complete')
  assert.equal(row.aborted, true, '必须能区分"被中止"与"上游只发了一个短流就收尾"')
  assert.equal(row.outcome, 'closed-early')
})

// ---------------------------------------------------------------------------
// 4) 配置面
// ---------------------------------------------------------------------------

test('timing switch round-trips through the live config API and is bounded', () => {
  const enabled = state().timing
  assert.equal(enabled.enabled, true)
  const customPath = enabled.path

  // 局部热更新别的块，不得丢掉 timing 开关
  const other = callRoute(routes, '/dsh-peak-gate/config.json', 'PUT', { netPark: { autoRetryMs: 1000 } })
  assert.equal(other.json.state.timing.enabled, true, '热更新 netPark 不得顺带关掉 timing（R79 配置通电判据）')
  assert.equal(other.json.state.timing.path, customPath)

  // 局部热更新 timing 的一个子键，不得把同块其它字段打回默认
  const shrunk = callRoute(routes, '/dsh-peak-gate/config.json', 'PUT', { timing: { maxBytes: 1 } })
  assert.equal(shrunk.json.state.timing.enabled, true, 'PATCH maxBytes 不得把 enabled 打回 false')
  assert.equal(shrunk.json.state.timing.path, customPath, 'PATCH maxBytes 不得丢自定义 path')
  assert.ok(shrunk.json.state.timing.maxBytes >= 65_536, 'maxBytes 必须有下限，防止被设成 1 字节后疯狂轮转')

  // GET /config.json 必须能回读全部三键（否则改了看不见）
  const got = callRoute(routes, '/dsh-peak-gate/config.json').json.config.timing
  assert.equal(got.enabled, true)
  assert.equal(got.path, customPath)
  assert.ok(got.maxBytes >= 65_536)

  // 落盘与运行态必须一致（本机有过"改了文件没生效"的事故）
  const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'dsh-peak-gate.json'), 'utf8')).timing
  assert.equal(onDisk.enabled, true)
  assert.equal(onDisk.path, customPath)
  assert.ok(onDisk.maxBytes >= 65_536)
})
