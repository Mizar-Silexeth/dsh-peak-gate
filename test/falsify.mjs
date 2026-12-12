// 反向验证：把实现逐条改坏，确认回归测试真的会变红。
// 运行：node test/falsify.mjs
//
// 存在的理由：一条从未红过的测试等于一条没有断言。本轮评审就是靠这种方式
// 抓到一个盲点（隐私关键字搜索测不到"内容被铺进日志"，最终改成字段白名单）。
//
// 只在临时目录里复制+改坏，绝不碰仓库原文件。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SUITE = 'test/session-isolation-timing.test.mjs'

/** [说明, 改坏函数] —— 每条都必须让测试变红，否则测试是瞎的。 */
const CASES = [
  ['去掉重试键里的会话作用域', (t) => t.replace(
    '    retrySessionOfPayload(payload),',
    '    ANON_SESSION,',
  )],
  ['漏掉 dispatch 行（卡住的请求就查不到）', (t) => t.replace(
    /writeTiming\(\(\) => \(\{\s*\n(\s+)at: new Date\(dispatchAt\)/,
    'void 0; (() => ({\n$1at: new Date(dispatchAt)',
  )],
  ['开关关闭时仍构造记录（一个坏时间就会打死请求）', (t) => t.replace(
    '    if (!config.timing.enabled) return',
    '    // guard removed on purpose',
  )],
  ['配置局部更新改成浅合并（改一个子键丢整块）', (t) => t.replace(
    /    timing: \{\n      \.\.\.\(current\.timing \|\| DEFAULT_CONFIG\.timing\),\n      \.\.\.\(p\.timing && typeof p\.timing === 'object' \? p\.timing : \{\}\),\n    \},/,
    '    ',
  )],
  ['每次失败都清空全部退避计数（旧 clear 事故）', (t) => t.replace(
    '    netCycles.set(key, { cycle, sessionId: retrySessionOfPayload(payload) })',
    '    netCycles.clear()\n    netCycles.set(key, { cycle, sessionId: retrySessionOfPayload(payload) })',
  )],
  ['回合结束清掉所有会话的计数（过度清理）', (t) => t.replace(
    /        for \(const \[cycleKey, entry\] of \[\.\.\.netCycles\]\) \{\n          if \(entry && entry\.sessionId === key\) netCycles\.delete\(cycleKey\)\n        \}/,
    '        netCycles.clear()',
  )],
  ['把报文原文长进指纹并整块铺进日志（组合回归）', (t) => t
    .replace('      return { code, messageChars: message.length }',
      '      return { code, messageChars: message.length, message }')
    .replace('        errorFingerprint = fp === null ? null : { code: fp.code, messageChars: fp.messageChars }',
      '        errorFingerprint = fp')],
  ['把请求内容铺进每一行', (t) => t.replace(
    '          chunks,\n          stopReason,',
    '          chunks,\n          echo: JSON.stringify((options && options.messages) || []),\n          stopReason,',
  )],
]

let failures = 0
for (const [name, mutate] of CASES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peak-gate-falsify-'))
  for (const rel of ['lib', 'test']) {
    fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true })
  }
  const file = path.join(dir, 'lib/index.js')
  const original = fs.readFileSync(file, 'utf8')
  const mutated = mutate(original)
  if (mutated === original) {
    console.log(`SKIP  探针没改动任何东西（已过时，需更新）：${name}`)
    failures += 1
    fs.rmSync(dir, { recursive: true, force: true })
    continue
  }
  fs.writeFileSync(file, mutated, 'utf8')

  let red = false
  let evidence = ''
  try {
    execFileSync(process.execPath, ['--test', '--test-timeout=8000', SUITE], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    red = true
    const out = `${error.stdout || ''}${error.stderr || ''}`
    evidence = out.split('\n').filter((l) => l.includes('✖')).slice(0, 2).join(' / ').slice(0, 140)
  }

  console.log(`${red ? 'RED  ' : 'BLIND'}  ${name}${evidence ? `  ← ${evidence}` : ''}`)
  if (!red) failures += 1
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n共 ${CASES.length} 条探针，失效 ${failures} 条`)
if (failures > 0) process.exitCode = 1
