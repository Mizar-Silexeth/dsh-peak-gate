// ============================================================================
// dsh-peak-gate —— DSH 请求闸门（高峰避让 + 网络故障挂起 + 按请求放行）
// ============================================================================
//
// 一、高峰避让（原有能力）
// DeepSeek API 官方峰谷政策（2026-08-23 起）：
//   - 工作日（周一~周五）北京时间 09:00–12:00 与 14:00–18:00 为高峰时段（原价）
//   - 其余时间（00:00–09:00、12:00–14:00、18:00–24:00）为低谷时段（5 折）
//   - 周末（周六/周日）全天按低谷价计费，不再区分峰谷
// 拦截 `llm/stream` 瀑布（每次流式模型调用的必经之路）：高峰期间把匹配的
// 请求"挂起不发"，低谷起点自动放行、原样继续。
//
// 二、网络故障挂起（2026-09-23 新增）
// 断网/网络抖动时，DSH 会在重试耗尽后把整轮标记为失败（前端显示
// "本轮运行失败 DeepSeek API request to https://api.deepseek.com failed"），
// 对话就此中断。本插件在 `agent/request-error` 瀑布（每一次"模型请求失败后
// 该不该重试"的决策点）上接管：命中网络类失败时，**不把失败交回上层**，
// 而是把该次请求挂起等待——快速重试间隔到点/用户点「立即重试」时返回
// { kind: 'retry' }，让同一轮对话原地重试；快速重试耗尽后进入深度挂起，
// 只探测网络、不反复打模型请求，网络恢复后自动重试一次。
//
// 三、用户可主动取消挂起
// 徽章出现「立即重试」按钮（=`POST /dsh-peak-gate/wake`）：点击即立刻结束
// 等待并重试连接；若网络仍不通，会再次进入挂起（每次挂起计一次，退避递增）。
//
// 三、用户可主动取消挂起 / 按请求放行（2026-09-23 追加）
// 徽章在有挂起时出现「挂起列表 N」：每条挂起都带身份（取自该请求所属对话的最后一条
// 真人消息；生成标题/压缩上下文等内部调用单独标注），可针对个别对话单独放行——
// `POST /dsh-peak-gate/release` body: {} 全部 / {"kind":"peak"|"network"} 某一类 /
// {"id":"pk-…"} 单独一条。网络挂起放行 = 立刻重试；高峰挂起放行 = 不等了直接发。
//
// 特性：
//   - 会话状态零改动：高峰挂起期间请求尚未发出，不产生任何 API 费用；
//   - 不丢回合：挂起结束后同一请求原样继续，历史与工具结果都在；
//   - 用户中止：请求携带的 AbortSignal 触发时立即放行/退出，不阻塞；
//   - 插件停用/更新：所有挂起立即放行，闸门随插件移除；
//   - 配置热更新：改配置后 ≤15s 内生效（等待循环每 15s 复查一次）；
//   - 安全阀：非网络类失败（鉴权/额度/上下文超限等）**不接管**，仍走原生失败流程。
//
// 配置文件：~/.dsh/dsh-peak-gate.json（不存在时用内置默认值）
//   {
//     "enabled": true,                       // 总开关
//     "match": { "providers": ["deepseek"], "models": [] },  // 空数组=匹配全部
//     "windows": [[9, 12], [14, 18]],        // 工作日高峰（北京时间 [start,end)）
//     "weekendsValley": true,                // 周末全天谷价 → 不拦截
//     "ui": { "position": "chat-top" },      // 徽章位置：chat-top=对话区正上方居中；另支持四角
//     "netPark": {                           // 网络故障挂起
//       "enabled": true,
//       "codes": ["TRANSPORT", "TIMEOUT", "SERVER", "RATE_LIMIT", "EMPTY_RESPONSE"],
//       "match": { "providers": [], "models": [] },          // 空数组=所有 provider
//       "autoRetryMs": 15000,                // 首次自动重试间隔
//       "maxAutoRetryMs": 60000,             // 退避上限
//       "maxAttempts": 12,                   // 快速重试上限；0=使用 deepPark.fastAttemptCap
//       "deepPark": {                        // 快速重试耗尽后的安全挂起
//         "enabled": true,
//         "fastAttemptCap": 12,
//         "healthCheckUrl": "https://www.gstatic.com/generate_204",
//         "healthCheckIntervalMs": 60000,
//         "healthCheckTimeoutMs": 5000
//       }
//     }
//   }
//
// UI：贴在对话区正上方的状态条（/dsh-peak-gate/widget.js，经 tapIndex 注入），
//     配色取宿主皮肤变量（浅色皮肤上是浅色卡片，暗色皮肤自动转深），
//     显示当前时段、放行倒计时、挂起计数、网络挂起与「立即重试」，可一键启停。
// ============================================================================

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-peak-gate'
export const inject = ['webServer']

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CONFIG_PATH = path.join(DSH_HOME, 'dsh-peak-gate.json')
const CONFIG_WRITE_AUDIT_PATH = path.join(DSH_HOME, 'dsh-peak-gate-config-writes.jsonl')
const TIMING_PATH = path.join(DSH_HOME, 'dsh-peak-gate-timing.jsonl')
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  enabled: true,
  // ⚠️ v0.4.2 修复（事故 L-2026-09-24-02）：旧默认值是 ['deepseek']，
  // 而当时的匹配语义是"子串包含" ⇒ deepseek-web（网页版免费通道）也被当成
  // 按量计费的官方通道一起挂起，表现成"高峰期 DSH 突然不出字"，极难排查。
  // 现在两层一起收口：① 默认值收窄为精确的官方 provider 键；
  // ② 匹配语义改为**默认精确相等**（要前缀/子串必须显式写通配符，见 compileMatcher）。
  match: { providers: ['deepseek-official'], models: [] },
  windows: [[9, 12], [14, 18]],
  weekendsValley: true,
  // 默认贴在对话区正上方（三列外壳的中间列居中）；配置文件写四角值仍按四角走。
  ui: { position: 'chat-top' },
  // 「忽略本次」的有效期：该对话在此期间不再被挂起（高峰不拦、网络失败也不接管）。
  // **期间只要该对话还在发请求就自动续期**，静默超过该时长才恢复拦截——
  // 否则高峰窗口有 3 小时，用户每 10 分钟就要重点一次（2026-09-24 用户实测报障）。
  bypassMs: 600_000,
  // 「放行本轮」的有效期：点一次放行后，该对话在本轮对话内不再被挂起；
  // 回合结束（agent/turn-stopping）立即清除，另有该时长兜底（防事件丢失）。
  turnBypassMs: 300_000,
  // 轻量时序埋点：只记录时间、机器码与文本长度，不记录提示词、工具参数或输出内容。
  // 默认关闭；需要排查“首字前/流式中/本地 flush”时显式开启。
  timing: {
    enabled: false,
    path: TIMING_PATH,
    // 落盘体积闸门：超过就轮转成 .1（只留一份历史），本机有过磁盘写满事故。
    maxBytes: 8_000_000,
  },
  // 网络故障挂起：命中即"不失败"，原地等待并重试（详见文件头）。
  netPark: {
    enabled: true,
    // 默认只挂"传输层真断了"的失败：TRANSPORT（连接/浏览器 CDP 死）、TIMEOUT（流空闲超时）、SERVER（5xx）。
    // 不含 RATE_LIMIT / EMPTY_RESPONSE：那两类（尤其免费通道的限流与解析抖动）内置 llm-retry 已经在重试，
    // 再挂起会把会话冻住、明显打扰用户（2026-09-27 实测：用户因此把插件整个停用）。需要就自己加回 codes。
    codes: ['TRANSPORT', 'TIMEOUT', 'SERVER'],
    // 判据（2026-09-26 实测）：传输层"已死"与网络"抖动"必须分开对待——
    // 前者退避重试救不了（当天实测空转 12 次），该停下并交给看门狗修通道。
    transportDead: {
      enabled: true,
      patterns: [
        'CDP 已关闭',
        'CDP 未连接',
        'CDP 连接超时',
        '没有 chat.deepseek.com 页面目标',
        '浏览器没有在期限内打开调试端口',
        '浏览器代发传输层已释放',
      ],
      // 0 = 不因死通道放弃挂起（宁可等看门狗修好通道，也不打断对话；想放弃就在徽章点
      // 「忽略本次」）。>0 时连续失败到该次数就停止挂起、把失败交回原生流程。
      retryLimit: 0,
      recoverUrl: 'http://127.0.0.1:3080/plugins/web-transport-watchdog/recover?reason=peak-gate',
    },
    match: { providers: [], models: [] },
    autoRetryMs: 15000,
    maxAutoRetryMs: 60000,
    maxAttempts: 0,
    // 深度挂起：快速重试耗尽后不再反复打模型请求，而是只做轻量网络探测。
    // 真断网时等待网络恢复；网络可达但模型仍失败时停止自动重试，等主人手动处理。
    deepPark: {
      enabled: true,
      fastAttemptCap: 12,
      healthCheckUrl: 'https://www.gstatic.com/generate_204',
      healthCheckIntervalMs: 60_000,
      healthCheckTimeoutMs: 5_000,
    },
    // 「同一步反复失败到不值得再等」的告警阈值（2026-10-26 用户报障后新增，
    // 详见 noteStaleStep 的长注释）。只有告警，不改重试行为。
    // 两个条件同时满足才报：次数够多、且跨度够长——单看任一条都会误伤正常抖动。
    staleStep: {
      enabled: true,
      minAttempts: 3,
      minSpanMs: 360_000, // 6 分钟
    },
  },
}

/**
 * DSH 已定义的失败码（LlmError code）。出现在这里、但不在用户 `codes` 白名单里的，
 * 一律不接管——避免把鉴权/额度/上下文超限这类"重试也没用"的错误挂起来。
 */
const KNOWN_FAILURE_CODES = new Set([
  'TRANSPORT',
  'TIMEOUT',
  'SERVER',
  'RATE_LIMIT',
  'EMPTY_RESPONSE',
  'QUOTA',
  'INVALID_CREDENTIAL',
  'AUTH',
  'CONTEXT_WINDOW_EXCEEDED',
  'INVALID_REQUEST',
  'CLIENT',
  'ABORTED',
])

/**
 * 失败码未知（第三方 provider / 新错误类型）时的兜底：只按报文里的网络特征判定。
 */
const NETWORK_MESSAGE_PATTERNS = [
  /fetch failed/i,
  /\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPIPE)\b/i,
  /socket hang up/i,
  /network (?:error|is unreachable|is down)/i,
  /(?:连接|网络)(?:失败|中断|异常|不可达|超时)/,
  /requests? to .* failed/i,
]

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function strList(value, fallback, upper) {
  if (!Array.isArray(value)) return fallback
  const out = value
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .map((v) => (upper ? v.trim().toUpperCase() : v.trim().toLowerCase()))
  return out
}

/**
 * 字符串数组：只 trim，**保留大小写**。
 * 用于"报文里包含某串"这类判据——strList 的非 upper 分支会 toLowerCase，
 * 用在大小写敏感的判据上会让匹配永远失败（2026-09-27 踩到，判据形同虚设）。
 */
function strListRaw(value, fallback) {
  if (!Array.isArray(value)) return fallback
  return value.filter((v) => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
}

/** 传输层已死判据配置：**必须在这里清洗**，否则配置开关会被静默丢掉（2026-09-26 踩过）。 */
function sanitizeTransportDead(raw, base) {
  const d = base && typeof base === 'object' ? base : DEFAULT_CONFIG.netPark.transportDead
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    patterns: strListRaw(src.patterns, d.patterns),
    retryLimit: clampInt(src.retryLimit, d.retryLimit, 0, 1000),
    recoverUrl: typeof src.recoverUrl === 'string' ? src.recoverUrl : d.recoverUrl,
  }
}

function sanitizeDeepPark(raw, base) {
  const d = base && typeof base === 'object' ? base : DEFAULT_CONFIG.netPark.deepPark
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    fastAttemptCap: clampInt(src.fastAttemptCap, d.fastAttemptCap, 1, 1000),
    healthCheckUrl: typeof src.healthCheckUrl === 'string' && src.healthCheckUrl.trim()
      ? src.healthCheckUrl.trim()
      : d.healthCheckUrl,
    healthCheckIntervalMs: clampInt(src.healthCheckIntervalMs, d.healthCheckIntervalMs, 1000, 3_600_000),
    healthCheckTimeoutMs: clampInt(src.healthCheckTimeoutMs, d.healthCheckTimeoutMs, 1000, 60_000),
  }
}

function sanitizeNetPark(raw, base) {
  const d = base && typeof base === 'object' ? base : DEFAULT_CONFIG.netPark
  const src = raw && typeof raw === 'object' ? raw : {}
  const autoRetryMs = clampInt(src.autoRetryMs, d.autoRetryMs, 1000, 3_600_000)
  const maxAutoRetryMs = Math.max(
    autoRetryMs,
    clampInt(src.maxAutoRetryMs, d.maxAutoRetryMs, 1000, 3_600_000),
  )
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    codes: strList(src.codes, d.codes, true),
    transportDead: sanitizeTransportDead(src.transportDead, d.transportDead),
    deepPark: sanitizeDeepPark(src.deepPark, d.deepPark),
    match: {
      providers: strList(src.match && src.match.providers, d.match.providers, false),
      models: strList(src.match && src.match.models, d.match.models, false),
    },
    autoRetryMs,
    maxAutoRetryMs,
    maxAttempts: clampInt(src.maxAttempts, d.maxAttempts, 0, 100_000),
    // ⚠️ 白名单式重建：这里漏一个键，配置就"存进去了却没通电"（R79 的经典陷阱，
    // 本文件 2026-09-27 已在 transportDead 上踩过一次）。
    staleStep: sanitizeStaleStep(src.staleStep, d.staleStep),
  }
}

/** 「同一步反复失败」告警阈值：既然只用于告警，取值越界也不影响控制流。 */
function sanitizeStaleStep(raw, base) {
  const d = base && typeof base === 'object' ? base : { enabled: true, minAttempts: 3, minSpanMs: 360_000 }
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    minAttempts: clampInt(src.minAttempts, d.minAttempts, 1, 1000),
    minSpanMs: clampInt(src.minSpanMs, d.minSpanMs, 0, 86_400_000),
  }
}

function sanitizeTiming(raw, base) {
  const d = base && typeof base === 'object' ? base : DEFAULT_CONFIG.timing
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    path: typeof src.path === 'string' && src.path.trim() ? src.path.trim() : d.path,
    maxBytes: clampInt(src.maxBytes, d.maxBytes, 65_536, 536_870_912),
  }
}

function sanitizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  let windows = DEFAULT_CONFIG.windows
  if (Array.isArray(src.windows)) {
    const cleaned = src.windows
      .filter((w) => Array.isArray(w) && w.length === 2 && w.every((n) => Number.isFinite(n)))
      .map((w) => [Math.max(0, Math.min(24, Math.floor(w[0]))), Math.max(0, Math.min(24, Math.floor(w[1])))])
      .filter((w) => w[0] < w[1])
    if (cleaned.length) windows = cleaned
  }
  const providers = Array.isArray(src.match && src.match.providers)
    ? src.match.providers.filter((p) => typeof p === 'string').map((p) => p.toLowerCase())
    : DEFAULT_CONFIG.match.providers
  const models = Array.isArray(src.match && src.match.models)
    ? src.match.models.filter((m) => typeof m === 'string').map((m) => m.toLowerCase())
    : DEFAULT_CONFIG.match.models
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    match: { providers, models },
    windows,
    weekendsValley: typeof src.weekendsValley === 'boolean' ? src.weekendsValley : DEFAULT_CONFIG.weekendsValley,
    ui: { position: (src.ui && src.ui.position) || DEFAULT_CONFIG.ui.position },
    bypassMs: clampInt(src.bypassMs, DEFAULT_CONFIG.bypassMs, 1_000, 86_400_000),
    turnBypassMs: clampInt(src.turnBypassMs, DEFAULT_CONFIG.turnBypassMs, 1_000, 86_400_000),
    timing: sanitizeTiming(src.timing, DEFAULT_CONFIG.timing),
    netPark: sanitizeNetPark(src.netPark, DEFAULT_CONFIG.netPark),
  }
}

/** 局部热更新：把 patch 深合并进当前配置后再清洗（netPark/match/ui 均为一层嵌套）。 */
function mergeConfig(current, patch) {
  const p = patch && typeof patch === 'object' ? patch : {}
  const netPatch = p.netPark && typeof p.netPark === 'object' ? p.netPark : {}
  return sanitizeConfig({
    ...current,
    ...p,
    match: { ...current.match, ...(p.match && typeof p.match === 'object' ? p.match : {}) },
    ui: { ...current.ui, ...(p.ui && typeof p.ui === 'object' ? p.ui : {}) },
    // ⚠️ 嵌套块必须深合并：`...p` 在 `...current` 之后展开，局部 PATCH 一个子键
    // 会把整块换掉（实测 `PUT {"timing":{"maxBytes":1}}` 让 enabled 退回 false、
    // 自定义 path 退回默认）。netPark/match/ui 早就为此各写了一段，新加块却漏了。
    timing: {
      ...(current.timing || DEFAULT_CONFIG.timing),
      ...(p.timing && typeof p.timing === 'object' ? p.timing : {}),
    },
    netPark: {
      ...current.netPark,
      ...netPatch,
      match: {
        ...current.netPark.match,
        ...(netPatch.match && typeof netPatch.match === 'object' ? netPatch.match : {}),
      },
      transportDead: {
        ...current.netPark.transportDead,
        ...(netPatch.transportDead && typeof netPatch.transportDead === 'object' ? netPatch.transportDead : {}),
      },
      deepPark: {
        ...current.netPark.deepPark,
        ...(netPatch.deepPark && typeof netPatch.deepPark === 'object' ? netPatch.deepPark : {}),
      },
    },
  })
}

function loadConfig() {
  try {
    return sanitizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')))
  } catch {
    return sanitizeConfig(null)
  }
}

function saveConfig(cfg) {
  try {
    fs.mkdirSync(DSH_HOME, { recursive: true })
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    return true
  } catch (err) {
    console.error(`[dsh-peak-gate] 配置写入失败: ${(err && err.message) || err}`)
    return false
  }
}

/**
 * 配置落盘取证（2026-12-12 本机新增，L-2026-12-12-63）。
 * 起因：主人 12-09 调好的 netPark 参数（快速重试 3s/上限 12/健康端点 favicon.ico/超时 10s/codes 含 PI_AI_ERROR）
 * 在 4 分钟内被不明写者两次整片打回出厂值——运行态没坏，坏的是盘上文件，下次重启就会照错值装配。
 * 这个件只记**来源**（方法/Origin/Referer/UA/远端地址/补丁里出现了哪些顶层键/字节数），
 * 不记配置值本身；带体积闸门 256KB，超了直接不再追加（本机有磁盘写满事故 R610–R615，绝不做无界写入）。
 */
function auditConfigWrite(req, patch, ok) {
  try {
    let size = 0
    try {
      size = fs.statSync(CONFIG_WRITE_AUDIT_PATH).size
    } catch {}
    if (size > 262144) return
    const headers = (req && req.headers) || {}
    const line = {
      at: new Date().toISOString(),
      method: (req && req.method) || null,
      ok: !!ok,
      patchKeys: Object.keys(patch || {}).sort(),
      bytes: JSON.stringify(patch || {}).length,
      origin: headers.origin || null,
      referer: headers.referer || null,
      ua: headers['user-agent'] || null,
      remote: (req && req.socket && req.socket.remoteAddress) || null,
    }
    fs.appendFileSync(CONFIG_WRITE_AUDIT_PATH, JSON.stringify(line) + '\n', 'utf8')
  } catch {}
}

// ---------------------------------------------------------------------------
// 峰谷判定（北京时间 UTC+8，无夏令时）
// ---------------------------------------------------------------------------

/** 把任意时间戳映射为"北京墙钟"，按 UTC 字段读取即为北京日历/时刻。 */
function beijingDate(ts) {
  return new Date(ts + 8 * 3600 * 1000)
}

function isPeakAt(ts, cfg) {
  const bj = beijingDate(ts)
  const dow = bj.getUTCDay() // 0=周日 6=周六
  if (cfg.weekendsValley && (dow === 0 || dow === 6)) return false
  const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes()
  for (const [s, e] of cfg.windows) {
    if (minutes >= s * 60 && minutes < e * 60) return true
  }
  return false
}

/** 下一个"非高峰"时刻（毫秒时间戳）；最多向前扫描 72 小时。 */
function nextReleaseAt(ts, cfg) {
  const step = 60 * 1000
  const limit = 72 * 60
  for (let t = ts + step, i = 0; i < limit; i++, t += step) {
    if (!isPeakAt(t, cfg)) return t
  }
  return ts + 72 * 3600 * 1000
}

/** 北京时间 HH:MM（用于展示）。 */
function hhmm(ts) {
  const bj = beijingDate(ts)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`
}

/**
 * 把一条配置模式编译成判定函数（v0.4.2）。
 *
 * 语义（**默认精确**；模糊匹配必须显式写通配符）：
 *   `deepseek-official` → 精确相等（默认行为）
 *   `deepseek-*`        → 前缀匹配
 *   `*flash*`           → 子串匹配
 *   `re:^deepseek-`     → 正则（编译失败则永不匹配，不抛异常、不静默放大）
 *
 * ⚠️ 为什么必须改（事故 L-2026-09-24-02）：
 *   旧实现无条件用 `String.includes()`，配上默认值 `['deepseek']`，会把
 *   `deepseek-web`（网页版免费通道）也一起吃掉 —— 高峰期被静默挂起，
 *   用户看到的是"DSH 突然不出字"，日志里只有一条"高峰避让"，完全指不到根因。
 *   根子在于：**配置写的是"这个键"，执行的是"含这几个字"**，语义不对齐。
 *
 * 判定一律按小写比较（配置在 sanitize 阶段已经小写化）。
 */
export function compileMatcher(pattern) {
  const p = String(pattern ?? '').trim().toLowerCase()
  if (!p) return () => false
  if (p.startsWith('re:')) {
    let re
    try {
      re = new RegExp(p.slice(3))
    } catch {
      return () => false
    }
    return (value) => re.test(value)
  }
  if (!p.includes('*')) return (value) => value === p // 默认：精确相等
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  const re = new RegExp(`^${escaped}$`)
  return (value) => re.test(value)
}

/** 一组模式里任意一条命中即算命中；空数组 = 全部命中（沿用旧语义）。 */
function matchAny(patterns, value) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true
  return patterns.some((pattern) => compileMatcher(pattern)(value))
}

function matchesGate(options, cfg) {
  const provider = String((options && options.provider) || '').toLowerCase()
  const model = String((options && options.model) || '').toLowerCase()
  const match = (cfg && cfg.match) || {}
  return matchAny(match.providers, provider) && matchAny(match.models, model)
}

// ---------------------------------------------------------------------------
// 网络故障判定与退避（纯逻辑，单测覆盖）
// ---------------------------------------------------------------------------

/**
 * 该失败是否应当"挂起等待"而不是"交回失败流程"。
 * @param failure DSH LlmFailure：{ code, message, status?, providerRetryAfterMs? }
 * @param cfg 已清洗的配置
 */
function shouldParkFailure(failure, cfg) {
  const code = String((failure && failure.code) || '').toUpperCase()
  const net = (cfg && cfg.netPark) || DEFAULT_CONFIG.netPark
  if (!net.enabled) return false
  if (code && net.codes.includes(code)) return true
  // 已知但不在白名单（鉴权/额度/上下文超限/主动中止…）：绝不接管。
  if (KNOWN_FAILURE_CODES.has(code)) return false
  // 失败码未知：只有报文带网络特征才接管。
  const message = String((failure && failure.message) || '')
  return NETWORK_MESSAGE_PATTERNS.some((re) => re.test(message))
}

/**
 * 第 cycle 次挂起等待多久再重试：指数退避（autoRetryMs 起），封顶 maxAutoRetryMs；
 * provider 给了 Retry-After 时至少等它。
 */
function computeNetDelay(cfg, cycle, failure) {
  const net = (cfg && cfg.netPark) || DEFAULT_CONFIG.netPark
  const base = Math.max(1000, net.autoRetryMs)
  const cap = Math.max(base, net.maxAutoRetryMs)
  const exp = Math.min(base * 2 ** Math.max(0, cycle - 1), cap)
  const after = failure && Number.isFinite(failure.providerRetryAfterMs) ? failure.providerRetryAfterMs : 0
  return Math.min(Math.max(exp, after), cap)
}

/**
 * Retry/stale counters must be scoped to one Session. The old key omitted the
 * Session id, so every conversation on the same turn/step/provider shared one
 * counter and could push another conversation into deep park.
 *
 * 键分隔符用 `\u0000` 而不是 `|`：DSH 的 `prepare(id)` 不校验 id 字符集
 * （core/session/src/index.ts:1250 直接 brandString），用可打印分隔符时
 * `'a'` 与 `'a|b'` 会互相前缀命中。清理一律按 entry.sessionId 等值比较，
 * 键只负责唯一性，从不反解。
 */
/** 取不到 session id 时的统一兜底键；必须与 sessionKeyOfPayload 的 fallback 同值，否则该键永不清理。 */
const ANON_SESSION = ''
const RETRY_KEY_SEP = '\u0000'
function retrySessionOfPayload(payload) {
  const id = payload?.agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : ANON_SESSION
}
function retryKeyOfPayload(payload) {
  return [
    retrySessionOfPayload(payload),
    String(payload?.turn),
    String(payload?.step),
    String(payload?.provider),
  ].join(RETRY_KEY_SEP)
}

/** 挂起计数器上限：超了按插入序淘汰单个最旧键，绝不全局 clear（见 nextNetCycle）。 */
const NET_CYCLE_CAP = 400
const STALE_STEP_CAP = 400
const EMPTY_CYCLE = Object.freeze({ cycle: 0, sessionId: '' })

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

function apply(ctx) {
  let config = loadConfig()
  const stats = {
    parkedCalls: 0, // 累计高峰挂起次数（去重：同一请求只计一次）
    lastPark: null, // 最近一次高峰挂起 { at, releaseAt, releaseText, provider, model }
    lastSeen: null, // 最近一次经过闸门的请求 { ts, provider, model }（用于核对匹配规则）
    network: {
      parks: 0, // 累计网络挂起次数
      deepParks: 0, // 累计进入深度挂起的次数
      lastDeepPark: null, // 最近一次深度挂起快照
      lastPark: null, // 最近一次网络挂起快照
      transportDeadHits: 0, // 累计判定为"传输层已死"（而非网络抖动）的次数
      lastTransportDead: null, // 最近一次死通道详情 { at, hit, message }
      staleStepAlerts: 0, // 累计「本轮反复失败已建议换 provider」次数
      lastStaleStep: null, // 最近一次这类告警快照
    },
  }
  const activePeakParks = new Set() // 正在高峰挂起的请求（带身份，可单独放行）
  const activeNetParks = new Set() // 正在等待网络恢复的请求
  const bypasses = new Map() // sessionId → { until, label }：「忽略本次」免拦名单（滑动续期）
  const turnBypass = new Map() // sessionId → { until, label }：「放行本轮」免拦名单（回合结束即清）
  const netCycles = new Map() // retryKey → { cycle, sessionId }：同一 Session + turn/step/provider 的连续挂起计数
  const recentRequests = new Map() // sessionId → 最近一次请求身份（给网络挂起贴标签用）
  // 「本次请求已经反复失败到不值得再等」的告警（2026-10-26，见文件内 staleStep 说明）。
  // key = sessionId|turn|step|provider；value = { attempts, firstAt, lastAt, provider, model, code, message }
  const staleSteps = new Map()
  const disposers = []
  let parkSeq = 0

  // ---- 轻量时序埋点 ----
  //
  // 隐私红线（为什么这里**没有** message 字段）：上游把请求内容抄进错误文本是既有行为，
  // 不是假设——`llm-pi-ai/src/stream.ts:227` 造出 `Tool call "<name>": <argumentsError>`，
  // 而 `repair-completed-arguments.ts:12` 的 `RECEIVED_ARGUMENTS` 常量本身就是
  // `"\n\nReceived arguments:\n" + 原始工具参数 JSON`；providers-hub 各适配器同样把
  // 上游响应体原文 slice 进 message。埋点写的是**磁盘上的长期明文**，所以只留
  // 机器码（code）与长度指纹，绝不落任何自由文本。
  //
  // 可用性红线：本插件挂在每次模型调用的必经之路上。任何一次埋点求值/写盘失败都
  // **绝不能**把健康的请求打死，所以构造与落盘全在 try 内、且先判开关再算时间。
  const safeString = (value, max) => {
    if (typeof value !== 'string') return null
    return value.length > max ? `${value.slice(0, max)}…` : value
  }
  /** 错误/终态 → 只含机器码与文本长度的指纹，永不含文本本身。 */
  const codeFingerprint = (value) => {
    if (value === null || value === undefined) return null
    if (typeof value === 'object') {
      const code = typeof value.code === 'string' ? safeString(value.code, 64) : null
      const message = typeof value.message === 'string' ? value.message : ''
      return { code, messageChars: message.length }
    }
    const text = String(value)
    return { code: null, messageChars: text.length }
  }
  const finishKind = (reason) => {
    if (reason === null || reason === undefined || typeof reason !== 'object') return null
    return safeString(reason.kind, 32)
  }
  let timingWriteChain = Promise.resolve()
  let timingFailureReported = false
  const writeTiming = (build) => {
    // 开关先判：关闭时连 Date/ISO 都不求值（真·零开销、零抛错面）。
    if (!config.timing.enabled) return
    try {
      const line = `${JSON.stringify(build())}\n`
      timingWriteChain = timingWriteChain.then(async () => {
        // 体积闸门：本机有过磁盘写满事故（L-2026-11-25），诊断日志不得无限增长。
        try {
          if (fs.statSync(config.timing.path).size > config.timing.maxBytes) {
            fs.renameSync(config.timing.path, `${config.timing.path}.1`)
          }
        } catch { /* 文件还不存在 = 无需轮转 */ }
        await fs.promises.appendFile(config.timing.path, line, 'utf8')
      }).catch((error) => {
        // 失败方向偏保守：只报一次，之后静默，绝不干扰请求，也不静默腐坏成"以为在记"。
        if (timingFailureReported) return
        timingFailureReported = true
        try {
          console.warn(`[dsh-peak-gate] 时序埋点写入失败（已停用本进程内的后续写入）：${(error && error.message) || error}`)
        } catch { /* logger 也不可用就算了 */ }
      })
    } catch (error) {
      // 构造阶段抛错（非法时间/不可序列化）绝不能顺着 finally 打死请求。
      if (!timingFailureReported) {
        timingFailureReported = true
        try {
          console.warn(`[dsh-peak-gate] 时序埋点记录构造失败：${(error && error.message) || error}`)
        } catch { /* 同上 */ }
      }
    }
  }

  // ---- 「忽略本次」：某个对话在 bypassMs 内完全免拦 ------------------------------
  // 高峰不挂起（直接按原价发）、网络失败也不接管（走原生失败流程）。
  // 用途：正干活的那个对话别被闸门冻住，其它对话照旧省钱/保值。
  function pruneBypasses() {
    const now = Date.now()
    for (const [key, entry] of [...bypasses]) {
      if (!entry || entry.until <= now) bypasses.delete(key)
    }
  }

  /**
   * 查免拦状态，并把"还在活动"的免拦自动续期（滑动窗口）。
   * 返回 'turn'（放行本轮）/ 'ignore'（忽略 N 分钟）/ null（照常拦截）。
   *
   * 为什么要续期：高峰窗口一次 3 小时，若免拦是固定死期，用户每 N 分钟就得重点一次
   * （2026-09-24 实测报障）。改成"只要你还在这个对话里发请求就一直免拦，停手 N 分钟后
   * 自动恢复拦截"——既不用反复点，停止使用后又能立刻回到省钱状态。
   */
  function touchBypass(sessionKey) {
    if (!sessionKey) return null
    const now = Date.now()
    const turn = turnBypass.get(sessionKey)
    if (turn !== undefined) {
      if (turn.until <= now) turnBypass.delete(sessionKey)
      else {
        turn.until = now + config.turnBypassMs
        return 'turn'
      }
    }
    const ignore = bypasses.get(sessionKey)
    if (ignore !== undefined) {
      if (ignore.until <= now) bypasses.delete(sessionKey)
      else {
        ignore.until = now + config.bypassMs
        return 'ignore'
      }
    }
    return null
  }

  /** 是否处于免拦状态（查询时顺带滑动续期）。 */
  function isBypassedNow(sessionKey) {
    return touchBypass(sessionKey) !== null
  }

  /** 「放行」= 本轮不再拦（回合结束即清），见 touchBypass 的说明。 */  function addTurnBypass(sessionKey, label) {
    if (!sessionKey) return false
    turnBypass.set(sessionKey, {
      at: Date.now(),
      until: Date.now() + config.turnBypassMs,
      label: label || '对话请求',
    })
    return true
  }

  /** 「忽略本次」= 该对话限时免拦（滑动续期）。 */
  function addBypass(sessionKey, label) {
    if (!sessionKey) return false
    bypasses.set(sessionKey, {
      at: Date.now(),
      until: Date.now() + config.bypassMs,
      label: label || '对话请求',
    })
    return true
  }

  function clearBypass(sessionKey) {
    pruneBypasses()
    if (sessionKey === undefined) {
      const n = bypasses.size + turnBypass.size
      bypasses.clear()
      turnBypass.clear()
      return n
    }
    let n = 0
    if (bypasses.delete(sessionKey)) n += 1
    if (turnBypass.delete(sessionKey)) n += 1
    return n
  }

  function viewOf(map, mode, now) {
    return [...map.entries()].map(([sessionId, entry]) => ({
      // 内部用完整 id 做键，对外只给短 id（与 parks[].sessionId 一致）
      sessionId: shortSessionId(sessionId),
      key: sessionId,
      mode,
      label: entry.label,
      until: entry.until,
      remainMs: Math.max(0, entry.until - now),
    }))
  }

  function bypassView() {
    pruneBypasses()
    const now = Date.now()
    for (const [key, entry] of [...turnBypass]) {
      if (!entry || entry.until <= now) turnBypass.delete(key)
    }
    return [...viewOf(turnBypass, 'turn', now), ...viewOf(bypasses, 'ignore', now)]
  }

  /** 为一次模型调用建"挂起记录"：带身份信息，支持「针对个别对话放行」。 */
  function makePark(kind, extra) {
    parkSeq += 1
    return {
      id: `${kind === 'peak' ? 'pk' : 'net'}-${Date.now().toString(36)}-${parkSeq}`,
      kind,
      startedAt: Date.now(),
      released: false,
      label: '',
      provider: '',
      model: '',
      sessionId: '',
      sessionKey: '',
      releaseAt: null,
      releaseText: null,
      nextRetryAt: null,
      attempt: 0,
      code: '',
      message: '',
      deepPark: false,
      healthStatus: null,
      awaitingRecovery: false,
      __wake: null,
      ...extra,
    }
  }

  /**
   * 人类可读的请求身份：内部调用（生成会话标题 / 压缩上下文）直接标注；
   * 普通对话取"最后一条真人消息"开头 —— 用来分辨是哪个对话被挂住了。
   */
  function describeRequest(options) {
    const purpose = options && options.purpose
    if (purpose === 'session-title') return '生成会话标题'
    if (purpose === 'compaction') return '压缩上下文'
    const messages = (options && options.messages) || []
    let injected = '' // 插件注入的 user 角色消息（兜底用）
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!message || message.role !== 'user') continue
      const blocks = Array.isArray(message.content) ? message.content : []
      // 工具结果也是 user 角色，不是"人说的话"
      if (blocks.some((b) => b && b.type === 'tool_result')) continue
      let text = ''
      for (const block of blocks) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          text = block.text.replace(/\s+/gu, ' ').trim()
          if (text) break
        }
      }
      if (!text) continue
      const kind = message.source && message.source.kind
      // 只认"真人"消息。DSH 的消息带 source.kind：后台任务完成通知、记忆块、
      // system-reminder 等虽然是 user 角色，却由插件注入（kind='plugin'）。
      // 之前只按 role 取，标签会显示成"background job bash-1…"，用户根本认不出
      // 哪一行才是自己的对话（2026-09-24 实测踩到）。
      if (kind === undefined || kind === 'user') {
        return text.length > 24 ? `${text.slice(0, 24)}…` : text
      }
      if (!injected) injected = text
    }
    // 整个会话里没有真人消息（例如纯后台任务通知唤醒的会话）：如实标注
    if (injected) return `后台通知 · ${injected.slice(0, 20)}${injected.length > 20 ? '…' : ''}`
    return '对话请求'
  }

  function shortSessionId(value) {
    const id = String(value || '')
    return id ? id.replace(/^session[:_-]?/iu, '').slice(0, 8) : ''
  }

  function sessionIdOf(options) {
    try {
      return shortSessionId(options && options.sessionId)
    } catch {
      return ''
    }
  }

  /** 完整 sessionId：内部用来做「忽略本次」的键（短 id 只用于展示）。 */
  function sessionKeyOf(options) {
    try {
      return String((options && options.sessionId) || '')
    } catch {
      return ''
    }
  }

  /** 放行一个挂起：高峰=不等了直接发；网络=马上重连。返回是否真的释放了。 */
  function releasePark(park) {
    if (!park || park.released) return false
    park.released = true
    try {
      if (park.__wake) park.__wake()
    } catch {}
    return true
  }

  // 可中止/可放行的睡眠：
  //  - AbortSignal（用户停止回合）→ 立即结束等待；
  //  - 用户点「放行」→ park.released=true 并唤醒 → 等待循环随即退出；
  //  - 插件 stop/update → 放行全部挂起，不阻塞任何会话。
  function sleep(ms, signal, park) {
    return new Promise((resolve) => {
      let settled = false
      let timer = null
      const done = () => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort)
        if (park && park.__wake === done) park.__wake = null
        resolve()
      }
      const onAbort = done
      if (park) park.__wake = done
      timer = setTimeout(done, ms)
      if (signal) {
        if (signal.aborted) {
          done()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  // 高峰等待循环：每 ≤15s 复查一次（响应配置切换/系统时钟变化/单请求放行），低谷即放行。
  // 返回后由 llm/stream 监听器调用 next() 继续原请求。
  async function waitForValley(options, park) {
    let counted = false
    while (true) {
      if (park.released) return // 用户已手动放行这一个
      if (!config.enabled) return
      if (!matchesGate(options, config)) return
      if (isBypassedNow(park.sessionKey)) return // 「放行本轮」/「忽略本次」：这个对话免拦，直接发
      if (options && options.signal && options.signal.aborted) return // 用户已中止：交下游
      const now = Date.now()
      if (!isPeakAt(now, config)) return
      if (!counted) {
        counted = true
        stats.parkedCalls += 1
        const releaseAt = nextReleaseAt(now, config)
        park.releaseAt = releaseAt
        // 全天高峰（配置里没有低谷）时 releaseAt 是 72 小时兜底值，
        // 显示成"今天 XX:XX 放行"会误导人（2026-09-23 演示时踩到）
        park.noValley = releaseAt - now > 24 * 3600 * 1000
        park.releaseText = park.noValley ? '' : hhmm(releaseAt)
        stats.lastPark = {
          at: now,
          releaseAt,
          releaseText: park.releaseText,
          provider: park.provider,
          model: park.model,
          label: park.label,
        }
        activePeakParks.add(park)
        console.log(
          `[dsh-peak-gate] 高峰避让：挂起 ${park.provider}/${park.model} 请求（${park.label}）` +
            `[会话 ${park.sessionId || '未知'}]，预计 ${park.releaseText} 放行（当前 ${hhmm(now)}）；` +
            `可在徽章里单独放行`,
        )
      }
      const releaseAt = nextReleaseAt(now, config)
      const delay = Math.min(Math.max(releaseAt - now, 1000), 15000)
      await sleep(delay, options && options.signal, park)
      if (park.released) return
    }
  }

  // ---- 闸门一：llm/stream 瀑布（每次模型调用的必经之路）----
  disposers.push(ctx.on('llm/stream', (options, next) => {
    const park = makePark('peak', {
      provider: String((options && options.provider) || ''),
      model: String((options && options.model) || ''),
      sessionId: sessionIdOf(options),
      sessionKey: sessionKeyOf(options),
      label: describeRequest(options),
    })
    try {
      stats.lastSeen = { ts: Date.now(), provider: park.provider, model: park.model, label: park.label }
      // 记下该会话最近一次请求的身份，网络挂起时按 sessionId 取回标签
      if (park.sessionId) {
        recentRequests.set(park.sessionId, {
          label: park.label,
          provider: park.provider,
          model: park.model,
          at: Date.now(),
        })
        if (recentRequests.size > 50) {
          const oldest = [...recentRequests.entries()].sort((a, b) => a[1].at - b[1].at)[0]
          if (oldest) recentRequests.delete(oldest[0])
        }
      }
    } catch {}
    const entryAt = Date.now()
    return (async function* () {
      let dispatchAt = null
      let firstChunkAt = null
      let chunks = 0
      let stopReason = null
      let failureCode = null
      let failureChars = 0
      let errorFingerprint = null
      let outcome = 'complete'
      /** 公共身份字段：只在 writeTiming 的 enabled guard 内被求值（关闭时零成本）。 */
      const identity = () => ({
        sessionId: park.sessionKey || null,
        provider: park.provider || null,
        model: park.model || null,
        purpose: safeString(options && options.purpose, 40),
        // gateMs：本插件闸门（含高峰避让）占用的时间；
        // ttftMs：派发到首个 chunk，即"卡在首字之前"的那一段。
        // preDispatchMs 不记——DSH 的 request/header 只在 initial/resume/变化时落，
        // 拿它当"本地排队时长"会得出几千毫秒的假值（评审 I2）。
        gateMs: dispatchAt === null ? null : dispatchAt - entryAt,
      })
      try {
        try {
          await waitForValley(options, park)
        } finally {
          activePeakParks.delete(park)
          park.__wake = null
        }
        dispatchAt = Date.now()
        // ★ 先落一行 dispatch：只写 end 行的设计会丢掉我们最想看的两种情况——
        //   首字之前挂住、以及被上游永久吊住（那两种永远走不到 finally）。
        writeTiming(() => ({
          at: new Date(dispatchAt).toISOString(),
          phase: 'dispatch',
          ...identity(),
          ttftMs: null,
          streamMs: null,
          elapsedMs: null,
          chunks: 0,
          stopReason: null,
          failureCode: null,
          failureChars: null,
          aborted: false,
          outcome: 'in-flight',
        }))
        for await (const chunk of next()) {
          if (firstChunkAt === null) firstChunkAt = Date.now()
          chunks += 1
          if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') {
            stopReason = finishKind(chunk.reason)
            const fp = chunk.reason !== null && typeof chunk.reason === 'object'
              ? codeFingerprint(chunk.reason.failure)
              : null
            failureCode = fp === null ? null : fp.code
            failureChars = fp === null ? 0 : fp.messageChars
          }
          yield chunk
        }
      } catch (caught) {
        outcome = 'error'
        // ⚠️ 逐字段构造，绝不把 codeFingerprint 的返回值整体铺进日志：
        // 那样一旦将来给指纹加一个自由文本字段，隐私红线就会在无人改测试的情况下破掉
        // （本轮证伪实测：throw 路径确实把 message 原文带进了落盘行）。
        const fp = codeFingerprint(caught)
        errorFingerprint = fp === null ? null : { code: fp.code, messageChars: fp.messageChars }
        if (caught !== null && typeof caught === 'object' && typeof caught.code === 'string') {
          failureCode = safeString(caught.code, 64)
        }
        throw caught
      } finally {
        const endAt = Date.now()
        const aborted = Boolean(options && options.signal && options.signal.aborted)
        // 消费者提前退出（abort / 不 resume 也不 return）时 finish 与 error 都是空的；
        // 不标出来的话那行与"上游正常发了个短流就收尾"长得一模一样（评审 I3）。
        if (aborted && outcome === 'complete') outcome = 'closed-early'
        writeTiming(() => ({
          at: new Date(endAt).toISOString(),
          phase: 'complete',
          ...identity(),
          ttftMs: dispatchAt === null || firstChunkAt === null ? null : firstChunkAt - dispatchAt,
          streamMs: firstChunkAt === null ? null : endAt - firstChunkAt,
          elapsedMs: endAt - entryAt,
          chunks,
          stopReason,
          failureCode,
          failureChars,
          aborted,
          error: errorFingerprint,
          outcome,
        }))
      }
    })()
  }))

  // -------------------------------------------------------------------------
  // 闸门二：agent/request-error 瀑布（"这次失败要不要重试"的决策点）
  // -------------------------------------------------------------------------

  /** 从请求失败载荷里取模型名（展示与匹配用，取不到就留空）。 */
  function modelOf(payload) {
    try {
      const opts = payload && payload.agent && payload.agent.options
      return String((opts && opts.model) || '')
    } catch {
      return ''
    }
  }

  /** 从请求失败载荷里取完整 sessionId（「忽略本次」的键）。 */
  function sessionKeyOfPayload(payload) {
    try {
      return String((payload && payload.agent && payload.agent.session && payload.agent.session.id) || '')
    } catch {
      return ''
    }
  }

  /** 同一 Session + turn/step/provider 的连续网络挂起计数（重试成功后回合推进，键自然变化）。 */
  function nextNetCycle(payload) {
    const key = retryKeyOfPayload(payload)
    const cycle = ((netCycles.get(key) || EMPTY_CYCLE).cycle || 0) + 1
    netCycles.set(key, { cycle, sessionId: retrySessionOfPayload(payload) })
    // ⚠️ 绝不能一把 clear()：键里含 sessionId 后键数量按会话数倍增，全局清会把
    // **别人正在爬的退避梯子**清零（评审实测 attempt 4→1），按 capExceeded 判据
    // 等于反向解除深度挂起、把已经故障的通道重新打成快重试风暴。
    // 这里按插入序淘汰**最旧的那一个键**，且永不动当前请求自己那条。
    if (netCycles.size > NET_CYCLE_CAP) {
      for (const oldest of netCycles.keys()) {
        if (oldest !== key) {
          netCycles.delete(oldest)
          break
        }
      }
    }
    return cycle
  }

  /** 等待唤醒：定时到点 / 用户点「立即重试」/ 用户中止回合 / 插件卸载，都算唤醒。 */
  function waitForWake(park, ms, signal) {
    return new Promise((resolve) => {
      let settled = false
      let timer = null
      const finish = (reason) => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort)
        park.__wake = null
        resolve(reason)
      }
      const onAbort = () => finish('abort')
      // 「取消挂起」= 立即结束等待并重试连接（走 manual 分支）。
      park.__wake = () => finish('manual')
      timer = setTimeout(() => finish('timer'), ms)
      if (signal) {
        if (signal.aborted) {
          finish('abort')
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  // 多个深度挂起共享一次短 TTL 探测，避免同一时间几十个会话同时打健康检查。
  let healthCache = null

  /** 轻量网络探测：任何 <500 响应都说明出口可达；抛错/超时/5xx 视为不可达。 */
  async function probeNetwork(url, timeoutMs, signal) {
    if (signal && signal.aborted) return 'abort'
    if (typeof fetch !== 'function') return false
    if (healthCache && healthCache.url === url && Date.now() - healthCache.at < 5000) {
      return healthCache.healthy
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    if (signal && signal.addEventListener) signal.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await fetch(url, { method: 'GET', signal: controller.signal, cache: 'no-store' })
      const healthy = response.status < 500
      healthCache = { url, at: Date.now(), healthy }
      return healthy
    } catch {
      healthCache = { url, at: Date.now(), healthy: false }
      return false
    } finally {
      clearTimeout(timer)
      if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 深度挂起：快速重试耗尽后停止反复打模型请求，只做轻量网络探测。
   * - 真断网：探测失败 → 一直等；探测恢复 → 自动重试一次。
   * - 网络可达但模型仍失败：不自动重试，等主人点「立即重试」。
   */
  async function deepParkUntilRecovered(payload, park, next) {
    const dp = config.netPark.deepPark
    let sawUnreachable = false
    let lastHealth = null
    park.deepPark = true
    park.delayMs = dp.healthCheckIntervalMs
    stats.network.deepParks += 1
    stats.network.lastDeepPark = {
      at: Date.now(),
      sessionId: park.sessionId,
      provider: park.provider,
      model: park.model,
      code: park.code,
      message: park.message,
    }
    console.log(
      `[dsh-peak-gate] 网络故障进入深度挂起：${park.provider}/${park.model}（${park.label}）—— ` +
        `停止自动重试，改为每 ${Math.round(dp.healthCheckIntervalMs / 1000)}s 探测网络`,
    )
    while (true) {
      if (payload && payload.signal && payload.signal.aborted) return next()
      park.healthStatus = 'checking'
      park.nextRetryAt = Date.now() + dp.healthCheckIntervalMs
      const health = await probeNetwork(dp.healthCheckUrl, dp.healthCheckTimeoutMs, payload && payload.signal)
      if (payload && payload.signal && payload.signal.aborted) return next()
      park.healthStatus = health === true ? 'reachable' : 'unreachable'
      if (health === false) {
        sawUnreachable = true
        park.awaitingRecovery = true
        if (lastHealth !== false) {
          console.log(`[dsh-peak-gate] 深度挂起：网络不可达，继续等待（${park.provider}/${park.model}）`)
        }
      } else if (health === true && sawUnreachable) {
        park.awaitingRecovery = false
        console.log(`[dsh-peak-gate] 深度挂起：网络已恢复，重新发起请求（${park.provider}/${park.model}）`)
        return { kind: 'retry' }
      } else {
        park.awaitingRecovery = false
        if (lastHealth !== true) {
          console.log(
            `[dsh-peak-gate] 深度挂起：网络可达但模型仍失败，停止自动重试，等待人工处理（${park.provider}/${park.model}）`,
          )
        }
      }
      lastHealth = health
      const reason = await waitForWake(park, dp.healthCheckIntervalMs, payload && payload.signal)
      if (reason === 'abort') return next()
      if (reason === 'manual') {
        console.log(`[dsh-peak-gate] 深度挂起：主人立即重试（${park.provider}/${park.model}）`)
        return { kind: 'retry' }
      }
    }
  }

  /**
   * 网络故障挂起：不把失败交回上层，等一会儿再让本轮回合重试。
   * 返回 { kind: 'retry' } → agent loop 原地重试；返回 next() → 交回原生失败流程。
   */
  async function parkForNetwork(payload, failure, next) {
    const net = config.netPark
    const cycle = nextNetCycle(payload)
    // maxAttempts=0 在深度挂起开启时不再表示"无限快速重试"，
    // 而是回退到 deepPark.fastAttemptCap，防止 258/5755 次事故复发。
    const fastCap = net.maxAttempts > 0
      ? net.maxAttempts
      : (net.deepPark.enabled ? net.deepPark.fastAttemptCap : 0)
    const capExceeded = fastCap > 0 && cycle > fastCap
    if (capExceeded && !net.deepPark.enabled) {
      console.log(
        `[dsh-peak-gate] 网络故障挂起：本回合已达上限 ${fastCap} 次，交回正常失败流程`,
      )
      return next()
    }
    const model = modelOf(payload)
    const delayMs = capExceeded ? net.deepPark.healthCheckIntervalMs : computeNetDelay(config, cycle, failure)
    const now = Date.now()
    const sessionId = (() => {
      try {
        return shortSessionId(payload && payload.agent && payload.agent.session && payload.agent.session.id)
      } catch {
        return ''
      }
    })()
    const sessionKey = sessionKeyOfPayload(payload)
    const recent = sessionId ? recentRequests.get(sessionId) : null
    const park = makePark('network', {
      startedAt: now,
      attempt: cycle,
      nextRetryAt: now + delayMs,
      delayMs,
      code: String((failure && failure.code) || ''),
      provider: String((payload && payload.provider) || ''),
      model,
      sessionId,
      sessionKey,
      label: (recent && recent.label) || '对话请求',
      message: String((failure && failure.message) || '').slice(0, 300),
      deepPark: capExceeded,
    })
    stats.network.parks += 1
    stats.network.lastPark = {
      at: park.startedAt,
      attempt: park.attempt,
      code: park.code,
      provider: park.provider,
      model: park.model,
      sessionId: park.sessionId,
      label: park.label,
      message: park.message,
      delayMs,
      deepPark: capExceeded,
    }
    activeNetParks.add(park)
    try {
      if (capExceeded) {
        return await deepParkUntilRecovered(payload, park, next)
      }
      console.log(
        `[dsh-peak-gate] 网络中断挂起：${park.provider}/${park.model} ${park.code}（${park.label}）—— 第 ${cycle} 次，` +
          `${Math.round(delayMs / 1000)}s 后自动重试（可在徽章里立即重试）`,
      )
      const reason = await waitForWake(park, delayMs, payload && payload.signal)
      if (reason === 'abort') {
        // 用户已中止回合：不重试，交回流程让本轮正常收尾。
        return next()
      }
      console.log(
        `[dsh-peak-gate] 网络挂起结束（${reason === 'manual' ? '用户立即重试' : '自动重试'}）：` +
          `${park.provider}/${park.model} 重新发起请求`,
      )
      return { kind: 'retry' }
    } finally {
      activeNetParks.delete(park)
    }
  }

  /** 每个对话的"传输层已死"连续计数（成功/回合结束后清零）。 */
  const transportDeadCounts = new Map()

  /** 判据：这条失败是不是"传输层已死"（而不是网络抖动）。 */
  function classifyTransportDead(failure) {
    // ⚠️ 配置在 netPark.transportDead 下（不是顶层）；曾因路径写错 + 清洗丢键，
    // 导致整套"死通道"判据静默失效（2026-09-27 修复）。
    const td = transportDeadConfig()
    if (td.enabled === false) return { dead: false, hit: null }
    const message = String((failure && failure.message) || '')
    const patterns = Array.isArray(td.patterns) ? td.patterns : []
    for (const pattern of patterns) {
      if (pattern && message.includes(pattern)) return { dead: true, hit: pattern }
    }
    return { dead: false, hit: null }
  }

  /** 死通道判据配置（同时容忍放在 netPark 下或顶层的历史写法）。 */
  function transportDeadConfig() {
    try {
      const fromNetPark = config.netPark && config.netPark.transportDead
      if (fromNetPark && typeof fromNetPark === 'object') return fromNetPark
      const top = config.transportDead
      if (top && typeof top === 'object') return top
    } catch {}
    return DEFAULT_CONFIG.netPark.transportDead
  }

  /** 请看门狗恢复通道（fire-and-forget；看门狗没装就静默跳过）。 */
  function askWatchdogToRecover() {
    const url = transportDeadConfig().recoverUrl
    if (!url || typeof fetch !== 'function') return
    fetch(url, { method: 'POST', signal: AbortSignal.timeout(120000) })
      .then(response => console.log(`[dsh-peak-gate] 已请看门狗恢复传输层：HTTP ${response.status}`))
      .catch(error => console.log(`[dsh-peak-gate] 看门狗恢复请求失败（可忽略）：${(error && error.message) || error}`))
  }

  /**
   * 「这一轮已经不值得再等了」的告警（2026-10-26，用户报障后新增）。
   *
   * ## 为什么需要它（真实事故，不是假想）
   *
   * 2026-10-26 用户报「codearts: sse transport error: terminated」。取会话投影后看到：
   * 同一个 turn 1 / step 57 上，`llm-retry` 打满 5 次、每次都在"思考到一半"被上游掐断，
   * 从 14:08 一路重试到 14:43 —— **整轮 35 分钟没有任何面向用户的输出**，界面上只有转圈。
   * `llm-retry` 的退避本身没问题（0.5s→0.9s→1.9s→4.2s→7.7s），时间全耗在
   * "每次失败前已经等了 1-2 分钟才被切断"上。用户无法得知：① 上游已经坏了；
   * ② 再等下去也不会好；③ 唯一的出路是换 provider。
   *
   * ## 判据为什么不按"重试次数"而是按"同一步的累计失败时长 + 次数"
   *
   * 单看次数会误伤"网络抖一下就恢复"的正常重试；单看时长又会把"一次超时但真实生成很慢"
   * 混进来。两者都要满足才判"死"：默认 ≥3 次 **且** 跨度 ≥6 分钟。
   *
   * ## 边界（必须守住）
   *
   * - **只告警，不改控制流**：返回什么、重试与否仍由 `llm-retry` 与宿主决定。
   *   本插件在这里只让"事实变得可见"，绝不吞掉失败（吞失败是 2026-09-27 已经踩过的坑）。
   * - **计数键含 provider**：换了 provider 就是新的一步，旧的告警自动失效 —— 否则用户换到
   *   健康通道后仍会看到上一家的告警，等于制造新的误导。
   * - **回合结束即清**：`agent/turn-stopping` 里清理，避免跨轮累积。
   *
   * @param payload - `agent/request-error` 载荷（含 turn / step / provider）
   * @param failure - 本次失败的 LlmFailure
   */
  function noteStaleStep(payload, failure) {
    const now = Date.now()
    const provider = String((payload && payload.provider) || '')
    const key = retryKeyOfPayload(payload)
    const threshold = config.netPark.staleStep
    if (threshold.enabled === false) return
    const entry = staleSteps.get(key) || { attempts: 0, firstAt: now, provider, model: modelOf(payload), sessionId: retrySessionOfPayload(payload) }
    entry.attempts += 1
    entry.lastAt = now
    entry.code = String((failure && failure.code) || '')
    entry.message = String((failure && failure.message) || '').slice(0, 200)
    staleSteps.set(key, entry)
    // 上限保护：异常长跑会话里不无限增长。同样**不能全局 clear**：那会把别的
    // 会话「只报一次」的标记清掉，让它们重复刷告警。按插入序淘汰最旧一条。
    if (staleSteps.size > STALE_STEP_CAP) {
      for (const oldest of staleSteps.keys()) {
        if (oldest !== key) {
          staleSteps.delete(oldest)
          break
        }
      }
    }
    const spanMs = now - entry.firstAt
    const stale = entry.attempts >= threshold.minAttempts && spanMs >= threshold.minSpanMs
    if (!stale) return
    // 同一键只报一次（否则每次失败都刷一条，反而淹没信息）。
    if (entry.reportedAt) return
    entry.reportedAt = now
    stats.network.staleStepAlerts += 1
    stats.network.lastStaleStep = {
      at: now,
      turn: payload.turn,
      step: payload.step,
      provider,
      model: entry.model,
      attempts: entry.attempts,
      spanMs,
      code: entry.code,
      message: entry.message,
      sessionId: shortSessionId(sessionKeyOfPayload(payload)),
    }
    console.log(
      `[dsh-peak-gate] 本轮同一步已连续失败 ${entry.attempts} 次、跨度 ${Math.round(spanMs / 1000)}s，` +
        `provider=${provider}（${entry.code}）—— 建议换 provider，不要继续等：` +
        `${entry.message.slice(0, 120)}`,
    )
  }

  async function handleRequestError(payload, next) {
    try {
      const failure = payload && payload.failure
      if (!failure) return next()
      // 网络挂起有**自己的开关**：总开关 enabled 只管高峰避让。
      // 用户在徽章点「停用」是想停避让闸门，不该连带失去"合盖/断网不中断"的保护
      // （2026-09-27 实测：用户点停用后以为插件又失效了）。
      if (!config.netPark.enabled) return next()
      if (payload.signal && payload.signal.aborted) return next()
      // ⚠️ 告警必须放在 shouldParkFailure 之前（2026-10-26）：
      // 该判据只接管 TRANSPORT/TIMEOUT/SERVER 这三种"要挂起"的失败，而本次事故里的
      // `terminated` / HTTP 502 正是这几种；但告警的用途是"让用户知道别再等"，
      // 它必须对**所有**失败都记账，否则换一种错误码就看不见了（R113：修静默失败要横向排查）。
      noteStaleStep(payload, failure)
      if (!shouldParkFailure(failure, config)) return next()
      // 「忽略本次」：这个对话免拦，网络失败也走原生失败流程
      if (isBypassedNow(sessionKeyOfPayload(payload))) return next()
      // 只接管自己该管的 provider/model（netPark.match 默认为空 = 全部）。
      if (!matchesGate({ provider: payload.provider, model: modelOf(payload) }, { match: config.netPark.match })) {
        return next()
      }
      // ⚠️ 挂起之前，必须先把这次失败交回下游链（只是"通知"，不交决定权）：
      // `agent/request-error` 是瀑布，恢复类插件也挂在这条链上——dsh-web-transport-watchdog
      // 就是靠收到"CDP 已关闭 / 没有页面目标"这类信号才去重建浏览器或降级传输的。
      // 我们若直接挂起并返回 retry，等于把失败独吞：恢复插件永远收不到信号 ⇒ 传输层永远
      // 不恢复 ⇒ 只能无限退避重试（2026-09-25 实测连挂 12 次、回合卡死；2026-09-27 用户报障
      // "合盖后对话会断、不会挂起"）。顺序无关：无论谁先注册都能收到。
      const downstream = await next().catch(() => undefined)
      const settledNext = () => Promise.resolve(downstream)
      if (downstream && downstream.kind === 'retry') return downstream

      // 判据（R47）：区分"传输层已死"（重试救不了）与"网络抖动"（重试能救）。
      // 已死的通道要**主动请看门狗修**，而不是自己空转。
      const dead = classifyTransportDead(failure)
      const deadKey = sessionKeyOfPayload(payload) || 'anon'
      const limit = Number(transportDeadConfig().retryLimit) || 0
      if (dead.dead) {
        const attempts = (transportDeadCounts.get(deadKey) || 0) + 1
        transportDeadCounts.set(deadKey, attempts)
        stats.network.transportDeadHits += 1
        stats.network.lastTransportDead = {
          at: Date.now(),
          hit: dead.hit,
          sessionId: shortSessionId(deadKey),
          message: String((failure && failure.message) || '').slice(0, 200),
        }
        console.log(
          `[dsh-peak-gate] 传输层已死（命中「${dead.hit}」）第 ${attempts}${limit > 0 ? `/${limit}` : ''} 次：` +
            `${String((failure && failure.message) || '').slice(0, 140)}`,
        )
        // 第一次就喊人修通道；之后交给看门狗自己的阈值/状态机（避免反复重启浏览器）
        if (attempts === 1) askWatchdogToRecover()
        if (limit > 0 && attempts >= limit) {
          transportDeadCounts.delete(deadKey)
          console.log(
            `[dsh-peak-gate] 传输层连续失败达上限 ${limit} 次（仅在 retryLimit>0 时启用）：停止挂起、交回原生失败`,
          )
          return settledNext()
        }
      } else if (transportDeadCounts.has(deadKey)) {
        transportDeadCounts.delete(deadKey)
      }
      return await parkForNetwork(payload, failure, settledNext)
    } catch (err) {
      console.error(`[dsh-peak-gate] 网络挂起处理异常，交回原生流程: ${(err && err.message) || err}`)
      return next()
    }
  }

  disposers.push(ctx.on('agent/request-error', (payload, next) => handleRequestError(payload, next)))

  // 回合结束 → 立刻清掉「放行本轮」的免拦，回到省钱状态（turnBypassMs 只是事件丢失时的兜底）。
  disposers.push(ctx.on('agent/turn-stopping', (payload) => {
    try {
      const key = sessionKeyOfPayload(payload)
      if (key) transportDeadCounts.delete(key)
      // 跨轮不清会把上一轮的失败算进这一轮（R173：时间序列必须按"分组/序号"重算）。
      // 按 entry.sessionId **等值**比较，不用键前缀匹配：DSH 不校验 session id 的
      // 字符集，前缀匹配存在 'a' 命中 'a<sep>b' 的理论误删（评审 M2）。
      // netCycles 同样要在这里按会话清掉：它记录的是"这一步已经退避到第几档"，
      // 属于本轮事实，留到下一轮会让新回合继承旧退避。
      if (key) {
        for (const [staleKey, entry] of [...staleSteps]) {
          if (entry && entry.sessionId === key) staleSteps.delete(staleKey)
        }
        for (const [cycleKey, entry] of [...netCycles]) {
          if (entry && entry.sessionId === key) netCycles.delete(cycleKey)
        }
      }
      if (key && turnBypass.delete(key)) {
        console.log(`[dsh-peak-gate] 回合结束：${shortSessionId(key)} 的「放行本轮」已恢复拦截`)
      }
    } catch {}
  }))

  // ---- 派发探针：证明 agent 作用域事件确实能到达本插件（自检用，见 state.json.probe）----
  // 监听两个无副作用的普通派发事件：
  //   - tools/result：每次工具调用后触发 → 能在回合中途立刻证明派发链路通；
  //   - agent/status：回合状态翻转时触发。
  // 只要计数在涨，说明作用域派发链路通；网络挂起若"没生效"就该去查 match/codes 配置。
  const probe = { events: 0, lastStatus: null, toolResults: 0, firstAt: 0, lastAt: 0 }
  disposers.push(ctx.on('agent/status', (payload) => {
    probe.events += 1
    probe.lastStatus = String((payload && payload.status) || '')
    probe.lastAt = Date.now()
    if (!probe.firstAt) probe.firstAt = probe.lastAt
  }))
  disposers.push(ctx.on('tools/result', () => {
    probe.events += 1
    probe.toolResults += 1
    probe.lastAt = Date.now()
    if (!probe.firstAt) probe.firstAt = probe.lastAt
  }))

  // 放行挂起中的请求：
  //   - 不传 kind → 全部（高峰 + 网络）；
  //   - kind='peak' / 'network' → 只放行该类；
  //   - id → 只放行指定那一个（「针对个别对话放行」）；
  //   - action='bypass' → 「忽略本次」：放行它，并让**该对话**限时免拦（滑动续期）；
  //   - action='release'（= 按钮「放行本轮」）→ 放行它，并让该对话在本轮内不再被拦；
  //   - **action 省略 → 只放行、不设任何免拦**（2026-10-27 修，见下）。
  //
  // ⚠️⚠️ **为什么「省略 action」必须等于「纯放行」**（本次真实事故 L-2026-10-27-02）：
  //
  // 原实现里「省略 action」走 `addTurnBypass`，语义是「放行本轮」。而
  // `POST /dsh-peak-gate/wake`（徽章上的**「立即重试」**按钮）正是
  // `releaseParks({ kind: 'network' })` —— **不带 action**。于是：
  // 用户点「立即重试」想表达的是「别再等了，现在就打」，实际却顺带把整个对话
  // 设成本轮免拦 ⇒ 下一次失败**不再挂起**、直接判死这一轮。
  //
  // 用户当天两轮报障都是这个形状（会话 `session-2ff6a06b`）：
  //   turn 1：第 3 次挂起于 15:45:21 → 用户 ~15:45:41 点「立即重试」
  //           → 新请求 15:45:45.181 失败（4.2s 后，与上游实测时延一致）
  //           → **再没有第 4 次挂起**（`netPark.maxAttempts: 0` 本可不限次）
  //           → 2ms 后 `turn/end = error`。
  //   turn 2：同一形态（15:58:47 点、15:58:51.476 判死）。
  // ⇒ 用户看到的「本轮运行失败」，有一半是这个按钮推下去的。
  //
  // 修法遵循「一个开关只准管一件事」（R120）：**放行**与**免拦**是两个决定，
  // 只能在 UI 上明确点出来时才施加；`/wake` 这种"只求立刻重打"的入口不再暗改状态。
  // 「放行本轮」按钮仍显式传 `action: 'release'`，行为不变。
  const NO_ACTION = Symbol('release-only')
  function releaseParks({ id, kind, action = NO_ACTION } = {}) {
    const pools = kind === 'peak'
      ? [activePeakParks]
      : kind === 'network'
        ? [activeNetParks]
        : [activePeakParks, activeNetParks]
    let released = 0
    let bypassed = 0
    for (const pool of pools) {
      for (const park of [...pool]) {
        if (id !== undefined && park.id !== id) continue
        // action 省略 ⇒ 纯放行，不碰免拦名单（正是本次修复点）。
        const sticky = action === NO_ACTION
          ? false
          : action === 'bypass'
            ? addBypass(park.sessionKey, park.label)
            : addTurnBypass(park.sessionKey, park.label)
        if (sticky) bypassed += 1
        if (releasePark(park)) {
          // 立刻从"挂起中"清单移除：等待循环的收尾在下一个微任务才跑，
          // 不先删的话，放行响应里的 state 会显示成"还在挂起"（实测踩到）。
          pool.delete(park)
          released += 1
        }
      }
    }
    return { released, bypassed }
  }

  function parkedView(park) {
    return {
      id: park.id,
      kind: park.kind,
      label: park.label,
      provider: park.provider,
      model: park.model,
      sessionId: park.sessionId,
      startedAt: park.startedAt,
      releaseAt: park.releaseAt,
      releaseText: park.releaseText,
      noValley: Boolean(park.noValley),
      nextRetryAt: park.nextRetryAt,
      delayMs: park.delayMs || null,
      attempt: park.attempt || 1,
      code: park.code,
      message: park.message,
      deepPark: Boolean(park.deepPark),
      healthStatus: park.healthStatus || null,
      awaitingRecovery: Boolean(park.awaitingRecovery),
    }
  }

  // ---- 状态快照 ----
  function statePayload() {
    const now = Date.now()
    const peak = isPeakAt(now, config)
    const releaseAt = peak ? nextReleaseAt(now, config) : null
    return {
      ok: true,
      enabled: config.enabled,
      phase: peak ? 'peak' : 'valley',
      tz: 'UTC+8 北京时间',
      now,
      releaseAt,
      releaseText: releaseAt ? hhmm(releaseAt) : null,
      noValley: Boolean(releaseAt && releaseAt - now > 24 * 3600 * 1000),
      parkedCalls: stats.parkedCalls,
      parkedNow: activePeakParks.size,
      lastPark: stats.lastPark,
      lastSeen: stats.lastSeen,
      match: config.match,
      windows: config.windows,
      weekendsValley: config.weekendsValley,
      position: config.ui.position,
      // 统一挂起清单（高峰 + 网络）：每条都能单独放行或「忽略本次」
      parks: [...activePeakParks, ...activeNetParks].map(parkedView),
      // 免拦名单（「放行本轮」+「忽略本次」），可随时恢复
      bypass: bypassView(),
      bypassMs: config.bypassMs,
      turnBypassMs: config.turnBypassMs,
      timing: {
        enabled: config.timing.enabled,
        path: config.timing.path,
        maxBytes: config.timing.maxBytes,
      },
      network: {
        // 网络挂起独立于高峰避让总开关（见 handleRequestError 的说明）
        enabled: config.netPark.enabled,
        codes: config.netPark.codes,
        match: config.netPark.match,
        transportDead: config.netPark.transportDead,
        deepPark: config.netPark.deepPark,
        deepParks: stats.network.deepParks,
        lastDeepPark: stats.network.lastDeepPark,
        transportDeadHits: stats.network.transportDeadHits,
        lastTransportDead: stats.network.lastTransportDead,
        // 「本轮反复失败，别再等」——徽章据此把"建议换 provider"顶到最前
        // （2026-10-26：此前 35 分钟的静默重试在界面上和一个正常慢请求无法区分）。
        staleStep: {
          alerts: stats.network.staleStepAlerts,
          last: stats.network.lastStaleStep,
        },
        parks: stats.network.parks,
        parkedNow: activeNetParks.size,
        parked: [...activeNetParks].map((p) => ({
          id: p.id,
          startedAt: p.startedAt,
          attempt: p.attempt,
          nextRetryAt: p.nextRetryAt,
          delayMs: p.delayMs,
          code: p.code,
          provider: p.provider,
          model: p.model,
          message: p.message,
          deepPark: Boolean(p.deepPark),
          healthStatus: p.healthStatus || null,
          awaitingRecovery: Boolean(p.awaitingRecovery),
        })),
        lastPark: stats.network.lastPark,
        autoRetryMs: config.netPark.autoRetryMs,
        maxAutoRetryMs: config.netPark.maxAutoRetryMs,
        maxAttempts: config.netPark.maxAttempts,
      },
      // 派发链路自检：计数在涨 = agent 作用域事件确实能到达本插件
      probe: {
        agentEvents: probe.events,
        toolResults: probe.toolResults,
        lastStatus: probe.lastStatus,
        firstAt: probe.firstAt,
        lastAt: probe.lastAt,
      },
    }
  }

  // ---- HTTP 路由 ----
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-peak-gate/state.json',
    handler: (req, res) => {
      res.writeHead(200, JSON_HEADERS)
      res.end(JSON.stringify(statePayload()))
    },
  }))

  // 放行 / 忽略挂起中的请求：POST /dsh-peak-gate/release
  //   body 省略 / {}                        → 放行全部（高峰 + 网络）
  //   { "id": "pk-xxx" }                    → 只放行指定那一个（针对个别对话）
  //   { "kind": "peak" | "network" }        → 只放行某一类
  //   { "id": "pk-xxx", "action":"bypass" } → 「忽略本次」：放行它，且该对话在 bypassMs 内免拦
  //   { "action": "bypass", "kind":"peak" } → 这一类全部忽略本次
  //   { "undo": "bypass" }                  → 撤销全部「忽略本次」
  //   { "undo": "bypass", "sessionId":"…" } → 撤销某一个对话的免拦
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-peak-gate/release',
    handler: (req, res) => {
      if (req.method !== 'POST' && req.method !== 'PUT') {
        res.writeHead(405, JSON_HEADERS)
        res.end(JSON.stringify({ ok: false, error: 'use POST' }))
        return
      }
      const chunks = []
      req.on('data', (c) => {
        chunks.push(c)
        if (Buffer.concat(chunks).length > 8192) req.destroy()
      })
      req.on('end', () => {
        let body = {}
        try {
          const raw = Buffer.concat(chunks).toString('utf8').trim()
          if (raw) body = JSON.parse(raw)
        } catch {
          res.writeHead(400, JSON_HEADERS)
          res.end(JSON.stringify({ ok: false, error: 'invalid JSON body' }))
          return
        }
        if (body.undo === 'bypass') {
          // 撤销免拦：按短 id 匹配（对外只暴露短 id），不带 sessionId 就清空全部
          let cleared = 0
          if (typeof body.sessionId === 'string' && body.sessionId) {
            for (const map of [turnBypass, bypasses]) {
              for (const [key] of [...map]) {
                if (shortSessionId(key) === body.sessionId) {
                  map.delete(key)
                  cleared += 1
                }
              }
            }
          } else {
            cleared = clearBypass()
          }
          res.writeHead(200, JSON_HEADERS)
          res.end(JSON.stringify({ ok: true, cleared, state: statePayload() }))
          return
        }
        // ⚠️ **两种按钮要显式区分**（R120：一个开关只准管一件事）：
        //   - `action: 'bypass'` → 「忽略本次」（限时免拦，滑动续期）
        //   - `action: 'release'` → 「放行本轮」（本回合免拦，回合结束即清）
        //   - **省略 action** → 纯放行，不施加任何免拦（见 `releaseParks` 的长注释）。
        //     `/dsh-peak-gate/wake`（「立即重试」）就走这条：它只想立刻重打，
        //     不该暗改免拦状态。
        const { released, bypassed } = releaseParks({
          id: typeof body.id === 'string' && body.id ? body.id : undefined,
          kind: body.kind === 'peak' || body.kind === 'network' ? body.kind : undefined,
          action: body.action === 'bypass'
            ? 'bypass'
            : body.action === 'release'
              ? 'release'
              : undefined,
        })
        if (bypassed > 0) {
          console.log(
            `[dsh-peak-gate] ${body.action === 'bypass' ? '忽略本次' : '放行本轮'}：` +
              `${bypassed} 个对话进入免拦（放行 ${released} 个请求）`,
          )
        }
        res.writeHead(200, JSON_HEADERS)
        res.end(JSON.stringify({ ok: true, released, bypassed, state: statePayload() }))
      })
      req.on('error', () => {})
    },
  }))

  // 取消挂起（立即重试连接）：POST /dsh-peak-gate/wake —— 等价于放行全部网络挂起
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-peak-gate/wake',
    handler: (req, res) => {
      if (req.method !== 'POST' && req.method !== 'PUT') {
        res.writeHead(405, JSON_HEADERS)
        res.end(JSON.stringify({ ok: false, error: 'use POST' }))
        return
      }
      req.on('data', (c) => {})
      req.on('end', () => {
        const { released: woke } = releaseParks({ kind: 'network' })
        res.writeHead(200, JSON_HEADERS)
        res.end(JSON.stringify({ ok: true, woke, state: statePayload() }))
      })
      req.on('error', () => {})
    },
  }))

  // 确认「上游持续失败」告警：POST /dsh-peak-gate/ack-stale
  // 只清掉这条告警（徽章回到常态），不触碰任何重试/挂起状态。
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-peak-gate/ack-stale',
    handler: (req, res) => {
      if (req.method !== 'POST' && req.method !== 'PUT') {
        res.writeHead(405, JSON_HEADERS)
        res.end(JSON.stringify({ ok: false, error: 'use POST' }))
        return
      }
      req.on('data', (c) => {})
      req.on('end', () => {
        stats.network.lastStaleStep = null
        for (const entry of staleSteps.values()) delete entry.reportedAt
        res.writeHead(200, JSON_HEADERS)
        res.end(JSON.stringify({ ok: true, state: statePayload() }))
      })
      req.on('error', () => {})
    },
  }))

  // 读配置 / 热更新配置（UI 开关、时段调整、网络挂起参数）
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-peak-gate/config.json',
    handler: (req, res) => {
      if (req.method !== 'PUT' && req.method !== 'POST') {
        res.writeHead(200, JSON_HEADERS)
        res.end(JSON.stringify({
          ok: true,
          config: {
            enabled: config.enabled,
            match: config.match,
            windows: config.windows,
            weekendsValley: config.weekendsValley,
            ui: config.ui,
            timing: config.timing,
            netPark: config.netPark,
          },
        }))
        return
      }
      const chunks = []
      req.on('data', (c) => {
        chunks.push(c)
        if (Buffer.concat(chunks).length > 8192) req.destroy()
      })
      req.on('end', () => {
        try {
          const patch = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const next = mergeConfig(config, patch)
          const saved = saveConfig(next)
          auditConfigWrite(req, patch, saved)
          if (!saved) {
            res.writeHead(500, JSON_HEADERS)
            res.end(JSON.stringify({ ok: false, error: 'config save failed' }))
            return
          }
          config = next
          // 关掉总开关 = 放行全部；只关网络挂起 = 只放行网络挂起（高峰避让照旧）
          if (!config.enabled) releaseParks()
          else if (!config.netPark.enabled) releaseParks({ kind: 'network' })
          res.writeHead(200, JSON_HEADERS)
          res.end(JSON.stringify({ ok: true, state: statePayload() }))
        } catch (err) {
          res.writeHead(400, JSON_HEADERS)
          res.end(JSON.stringify({ ok: false, error: String((err && err.message) || err) }))
        }
      })
      req.on('error', () => {})
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-peak-gate/widget.js',
    handler: (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(WIDGET_JS)
    },
  }))

  disposers.push(ctx.webServer.tapIndex((html) => {
    if (html.indexOf('/dsh-peak-gate/widget.js') !== -1) return html
    const tag = '<script defer src="/dsh-peak-gate/widget.js"></script>'
    if (html.indexOf('</body>') !== -1) return html.replace('</body>', tag + '</body>')
    return html + tag
  }))

  // ---- 生命周期清理 ----
  ctx.effect(() => () => {
    // 插件停止/更新：立即放行所有挂起请求（高峰 + 网络），闸门随插件移除，不阻塞任何会话
    releaseParks()
    for (const d of disposers) {
      try {
        d()
      } catch {}
    }
  })
}

// ---------------------------------------------------------------------------
// 浏览器徽章（经 /dsh-peak-gate/widget.js 注入；host 侧模板，纯 ES5 写法）
// ---------------------------------------------------------------------------

const WIDGET_JS = [
  "(function () {",
  "  if (window.__dshPeakGate) return",
  "  window.__dshPeakGate = true",
  "  var STATE_URL = '/dsh-peak-gate/state.json'",
  "  var CONFIG_URL = '/dsh-peak-gate/config.json'",
  "  var WAKE_URL = '/dsh-peak-gate/wake'",
  "  var STALE_ACK_URL = '/dsh-peak-gate/ack-stale'",
  "  var RELEASE_URL = '/dsh-peak-gate/release'",
  "  var HIDE_KEY = \"dsh-peak-gate:hidden\"",
  "  var state = null",
  "  var root = null, dot = null, label = null, sub = null, btn = null",
  "  var panel = null, listBtn = null, expanded = false",
  "  var tick = 0",
  "  var fetchTimer = null, tickTimer = null, inFlight = false, generation = 0",
  "",
  "  function sessionHidden() {",
  "    try { return sessionStorage.getItem(HIDE_KEY) === \"1\" } catch (e) { return false }",
  "  }",
  "",
  "  function clearTimers() {",
  "    if (fetchTimer !== null) { clearTimeout(fetchTimer); fetchTimer = null }",
  "    if (tickTimer !== null) { clearInterval(tickTimer); tickTimer = null }",
  "  }",
  "",
  "  function make(tag, cls, text) {",
  "    var n = document.createElement(tag)",
  "    if (cls) n.className = cls",
  "    if (text != null) n.textContent = text",
  "    return n",
  "  }",
  "",
  "  function pad(n) { return n < 10 ? \"0\" + n : String(n) }",
  "  function fmtCountdown(ms) {",
  "    if (ms <= 0) return \"00:00\"",
  "    var s = Math.floor(ms / 1000)",
  "    var m = Math.floor(s / 60)",
  "    s = s % 60",
  "    if (m >= 60) return Math.floor(m / 60) + \"小时\" + pad(m % 60) + \"分\"",
  "    return pad(m) + \":\" + pad(s)",
  "  }",
  "",
  "  function fmtBypassLabel() {",
  "    var ms = (state && state.bypassMs) || 600000",
  "    var min = Math.round(ms / 60000)",
  "    if (min >= 1) return \"忽略 \" + min + \" 分钟\"",
  "    return \"忽略 \" + Math.round(ms / 1000) + \" 秒\"",
  "  }",
  "",
  "  // 配色跟着宿主皮肤走：只取主题变量，取不到才退回浅色值。",
  "  // 之前是硬编码 rgba(18,18,24,0.9) 的黑条，在浅色皮肤上像另一个 App 的报错框。",
  "  var C = {",
  "    fg: \"var(--dsw-alias-label-primary, rgba(0, 0, 0, 0.88))\",",
  "    fg2: \"var(--dsw-alias-label-secondary, rgba(0, 0, 0, 0.62))\",",
  "    fg3: \"var(--dsw-alias-label-tertiary, rgba(0, 0, 0, 0.48))\",",
  "    surface: \"var(--dsw-alias-bg-layer-1, #ffffff)\",",
  "    border: \"var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))\",",
  "    divider: \"var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06))\",",
  "    warn: \"var(--dsw-alias-state-warn-primary, #f59e0b)\",",
  "    warnFg: \"var(--dsw-alias-state-warn-label, #dd8629)\",",
  "    danger: \"var(--dsw-alias-state-error-primary, #ec1313)\",",
  "    ok: \"var(--dsw-alias-state-success-primary, #22c55e)\",",
  "    idle: \"var(--dsw-alias-state-idle-primary, rgba(0, 0, 0, 0.24))\",",
  "    radius: \"var(--dsw-radius-xs, 6px)\",",
  "    radiusPanel: \"var(--dsw-radius-md, 12px)\"",
  "  }",
  "",
  "  function setDot(color) {",
  "    if (!dot) return",
  "    dot.style.background = color",
  "    dot.style.boxShadow = \"none\"",
  "  }",
  "",
  "  // 状态色只薄薄叠一层（底色 9%、描边 28%），保持和皮肤里其它提示条同一个浓度。",
  "  function paintTint(color) {",
  "    if (!root) return",
  "    root.style.background = C.surface",
  "    root.style.borderColor = C.border",
  "    if (!color) return",
  "    root.style.background = \"color-mix(in srgb, \" + color + \" 9%, \" + C.surface + \")\"",
  "    root.style.borderColor = \"color-mix(in srgb, \" + color + \" 28%, transparent)\"",
  "  }",
  "",
  "  // 对话列的几何：DSH 外壳是三列网格（侧栏 | 对话 | 右侧栏）。",
  "  // 这里只认 [data-rightbar-col] 这类稳定锚点属性 + 浏览器解析后的 grid 列宽，",
  "  // 不读 CSS Module 的哈希类名，所以改版升级不容易把徽章甩回角落。",
  "  function findFrame() {",
  "    var anchor = document.querySelector(\"[data-rightbar-col]\") ||",
  "      document.querySelector(\"[data-shell-bottom]\") ||",
  "      document.querySelector(\"[data-shell-overlay]\")",
  "    var node = anchor",
  "    while (node && node !== document.body) {",
  "      try {",
  "        if (window.getComputedStyle(node).display === \"grid\") return node",
  "      } catch (e) {",
  "        return null",
  "      }",
  "      node = node.parentElement",
  "    }",
  "    return null",
  "  }",
  "",
  "  function chatAnchor() {",
  "    var frame = findFrame()",
  "    if (!frame) return { left: Math.round(window.innerWidth / 2), top: 12 }",
  "    var parts = String(window.getComputedStyle(frame).gridTemplateColumns || \"\").split(\" \")",
  "    var widths = []",
  "    for (var i = 0; i < parts.length; i++) {",
  "      var v = parseFloat(parts[i])",
  "      if (!isNaN(v)) widths.push(v)",
  "    }",
  "    var rect = frame.getBoundingClientRect()",
  "    var sidebar = widths.length >= 2 ? widths[0] : 0",
  "    var rightbar = widths.length >= 3 ? widths[2] : 0",
  "    var center = rect.left + sidebar + Math.max(0, rect.width - sidebar - rightbar) / 2",
  "    // macOS/Windows 桌面壳顶部有一条窗口拖拽区，用外壳自己的 --dsh-frame-top-clearance 让开。",
  "    var clearance = 0",
  "    try {",
  "      clearance = parseFloat(window.getComputedStyle(document.documentElement)",
  "        .getPropertyValue(\"--dsh-frame-top-clearance\")) || 0",
  "    } catch (e) { clearance = 0 }",
  "    return { left: Math.round(center), top: Math.round(rect.top + clearance + 8) }",
  "  }",
  "",
  "  function posStyle(pos) {",
  "    var base = { position: \"fixed\", \"z-index\": \"2147483000\" }",
  "    // 四个角的老配置照常可用（本机配置文件里可能写着 bottom-left）。",
  "    // 本地适配（2026-09-07）：bottom 系列抬高到 104px，避开 macOS Dock/系统设置区",
  "    if (pos === \"bottom-right\") return Object.assign(base, { left: \"auto\", right: \"16px\", top: \"auto\", bottom: \"104px\", transform: \"none\" })",
  "    if (pos === \"top-left\") return Object.assign(base, { left: \"16px\", right: \"auto\", top: \"20px\", bottom: \"auto\", transform: \"none\" })",
  "    if (pos === \"top-right\") return Object.assign(base, { left: \"auto\", right: \"16px\", top: \"20px\", bottom: \"auto\", transform: \"none\" })",
  "    if (pos === \"bottom-left\") return Object.assign(base, { left: \"16px\", right: \"auto\", top: \"auto\", bottom: \"104px\", transform: \"none\" })",
  "    var a = chatAnchor()",
  "    base.left = a.left + \"px\"",
  "    base.right = \"auto\"",
  "    base.top = a.top + \"px\"",
  "    base.bottom = \"auto\"",
  "    base.transform = \"translateX(-50%)\"",
  "    return base",
  "  }",
  "",
  "  var ro = null, roTarget = null",
  "",
  "  // 侧栏折叠/拖宽、右侧栏开合都会改列宽：挂个 ResizeObserver 实时跟着走。",
  "  function watchFrame() {",
  "    if (!window.ResizeObserver) return",
  "    var frame = findFrame()",
  "    if (!frame || frame === roTarget) return",
  "    if (ro) { try { ro.disconnect() } catch (e) {} }",
  "    ro = new window.ResizeObserver(function () { reposition() })",
  "    ro.observe(frame)",
  "    roTarget = frame",
  "  }",
  "",
  "  function reposition() {",
  "    if (!root || sessionHidden()) return",
  "    applyStyle(root, posStyle((state && state.position) || \"chat-top\"))",
  "    watchFrame()",
  "  }",
  "",
  "  function applyStyle(n, css) {",
  "    for (var k in css) {",
  "      if (Object.prototype.hasOwnProperty.call(css, k)) n.style[k] = css[k]",
  "    }",
  "  }",
  "",
  "  function mount() {",
  "    if (root || !document.body) return",
  "    root = make(\"div\")",
  "    root.id = \"dsh-peak-gate\"",
  "    applyStyle(root, {",
  "      \"font-family\": \"var(--dsw-font-family, -apple-system, BlinkMacSystemFont, \\\"PingFang SC\\\", \\\"Microsoft YaHei\\\", sans-serif)\",",
  "      \"font-size\": \"12px\",",
  "      \"line-height\": \"1.5\",",
  "      \"padding\": \"5px 7px 5px 12px\",",
  "      \"border-radius\": \"999px\",",
  "      \"background\": \"var(--dsw-alias-bg-layer-1, #ffffff)\",",
  "      \"color\": \"var(--dsw-alias-label-primary, rgba(0, 0, 0, 0.88))\",",
  "      \"border\": \"1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))\",",
  "      \"box-shadow\": \"0 1px 2px rgba(16, 24, 40, 0.06), 0 6px 20px rgba(16, 24, 40, 0.10)\",",
  "      \"display\": \"flex\",",
  "      \"align-items\": \"center\",",
  "      \"gap\": \"8px\",",
  "      \"max-width\": \"calc(100vw - 24px)\",",
  "      \"box-sizing\": \"border-box\",",
  "      \"transition\": \"left .18s var(--ds-ease-in-out, ease), top .18s var(--ds-ease-in-out, ease)\",",
  "      \"user-select\": \"none\",",
  "      \"cursor\": \"default\"",
  "    })",
  "    applyStyle(root, posStyle(\"chat-top\"))",
  "    dot = make(\"span\")",
  "    applyStyle(dot, { width: \"7px\", height: \"7px\", \"border-radius\": \"50%\", background: C.idle, \"flex\": \"none\" })",
  "    label = make(\"span\", null, \"闸门初始化…\")",
  "    applyStyle(label, { \"font-weight\": \"500\", \"white-space\": \"nowrap\", \"flex\": \"none\" })",
  "    sub = make(\"span\", null, \"\")",
  "    applyStyle(sub, {",
  "      color: C.fg2, \"font-variant-numeric\": \"tabular-nums\", \"white-space\": \"nowrap\",",
  "      overflow: \"hidden\", \"text-overflow\": \"ellipsis\", \"min-width\": \"0\"",
  "    })",
  "    btn = make(\"button\", null, \"停用\")",
  "    applyStyle(btn, {",
  "      border: \"1px solid \" + C.border, \"border-radius\": C.radius, background: \"transparent\",",
  "      color: C.fg, \"font-size\": \"11px\", padding: \"1px 8px\", cursor: \"pointer\",",
  "      \"font-family\": \"inherit\", \"flex\": \"none\"",
  "    })",
  "    btn.addEventListener(\"click\", function () {",
  "      if (!state) return",
  "      var st = state.network && state.network.staleStep && state.network.staleStep.last",
  "      if (st) { postAckStale(); return }",
  "      var list = state.parks || []",
  "      var nets = 0, peaks = 0",
  "      for (var i = 0; i < list.length; i++) {",
  "        if (list[i].kind === \"network\") nets += 1; else peaks += 1",
  "      }",
  "      if (nets > 0) { postWake(); return }",
  "      if (peaks > 0) { postRelease({ kind: \"peak\" }); return }",
  "      putConfig({ enabled: !state.enabled }, function () { fetchState() })",
  "    })",
  "    listBtn = make(\"button\", null, \"挂起列表\")",
  "    applyStyle(listBtn, {",
  "      border: \"1px solid \" + C.border, \"border-radius\": C.radius, background: \"transparent\",",
  "      color: C.warnFg, \"font-size\": \"11px\", padding: \"1px 8px\", cursor: \"pointer\",",
  "      \"font-family\": \"inherit\", \"flex\": \"none\", display: \"none\"",
  "    })",
  "    listBtn.addEventListener(\"click\", function () { expanded = !expanded; render(); schedule() })",
  "    panel = make(\"div\")",
  "    applyStyle(panel, {",
  "      position: \"absolute\", left: \"0\",",
  "      \"min-width\": \"330px\", \"max-width\": \"min(460px, calc(100vw - 24px))\",",
  "      background: \"var(--dsw-alias-bg-layer-1, #ffffff)\",",
  "      border: \"1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))\",",
  "      \"border-radius\": \"var(--dsw-radius-md, 12px)\", padding: \"10px 12px\", \"text-align\": \"left\",",
  "      color: \"var(--dsw-alias-label-primary, rgba(0, 0, 0, 0.88))\",",
  "      \"box-shadow\": \"0 2px 4px rgba(16, 24, 40, 0.06), 0 12px 32px rgba(16, 24, 40, 0.16)\",",
  "      display: \"none\"",
  "    })",
  "    var close = make(\"button\", null, \"×\")",
  "    applyStyle(close, {",
  "      border: \"none\", background: \"transparent\", color: C.fg3, cursor: \"pointer\",",
  "      \"font-size\": \"14px\", padding: \"0 2px\", \"line-height\": \"1\", \"flex\": \"none\"",
  "    })",
  "    close.addEventListener(\"click\", function () {",
  "      // 仅隐藏到本次会话结束：刷新后自动回来，避免“叉掉一次就再也找不到开关”",
  "      try { sessionStorage.setItem(HIDE_KEY, \"1\") } catch (e) {}",
  "      clearTimers()",
  "      if (root) root.parentNode && root.parentNode.removeChild(root)",
  "      root = null",
  "    })",
  "    root.appendChild(dot)",
  "    root.appendChild(label)",
  "    root.appendChild(sub)",
  "    root.appendChild(btn)",
  "    root.appendChild(listBtn)",
  "    root.appendChild(close)",
  "    root.appendChild(panel)",
  "    document.body.appendChild(root)",
  "  }",
  "",
  "  function render() {",
  "    if (sessionHidden()) return",
  "    mount()",
  "    if (!root) return",
  "    if (!state) {",
  "      setDot(C.idle)",
  "      paintTint(null)",
  "      label.textContent = \"闸门状态获取失败\"",
  "      sub.textContent = \"\"",
  "      if (listBtn) listBtn.style.display = \"none\"",
  "      if (panel) panel.style.display = \"none\"",
  "      return",
  "    }",
  "    var pos = state.position || \"chat-top\"",
  "    applyStyle(root, posStyle(pos))",
  "    watchFrame()",
  "    root.className = \"\"",
  "    var list = state.parks || []",
  "    var peakParks = [], netParks = []",
  "    for (var i = 0; i < list.length; i++) {",
  "      if (list[i].kind === \"network\") netParks.push(list[i]); else peakParks.push(list[i])",
  "    }",
  "    var parked = peakParks.length",
  "    var count = state.parkedCalls || 0",
  "    var bypInfo = state.bypass && state.bypass.length ? \" · 免拦 \" + state.bypass.length + \" 个对话\" : \"\"",
  "    var stale = state.network && state.network.staleStep && state.network.staleStep.last",
  "    if (stale) {",
  "      root.style.display = \"\"",
  "      root.className = \"dpg-stale\"",
  "      setDot(C.danger)",
  "      paintTint(C.danger)",
  "      label.textContent = \"上游持续失败 · 建议换 provider\"",
  "      var mins = Math.max(1, Math.round((stale.spanMs || 0) / 60000))",
  "      sub.textContent = (stale.provider || \"?\") + \" · 连续 \" + (stale.attempts || 0) + \" 次 / \" + mins + \" 分钟\" +",
  "        (stale.code ? \" · \" + stale.code : \"\")",
  "      btn.textContent = \"知道了\"",
  "      if (panel) panel.style.display = \"none\"",
  "      return",
  "    }",
  "    if (list.length === 0) { root.style.display = \"none\"; if (panel) panel.style.display = \"none\"; return }",
  "    root.style.display = \"\"",
  "    if (listBtn) {",
  "      listBtn.style.display = list.length ? \"\" : \"none\"",
  "      listBtn.textContent = expanded ? \"收起\" : \"挂起列表 \" + list.length",
  "    }",
  "    if (netParks.length > 0) {",
  "      root.className = \"dpg-net\"",
  "      setDot(C.warn)",
  "      paintTint(C.warn)",
  "      var remain = netParks[0].nextRetryAt ? netParks[0].nextRetryAt - Date.now() : 0",
  "      if (netParks[0].deepPark) {",
  "        label.textContent = \"深度挂起 · 已停止自动重试 \" + netParks.length + \" 个请求\"",
  "        sub.textContent = netParks[0].awaitingRecovery",
  "          ? \"网络不可达 · \" + fmtCountdown(remain) + \"后重新探测\"",
  "          : \"网络可达但模型仍失败 · 等待人工重试\"",
  "      } else {",
  "        label.textContent = \"网络中断 · 已挂起 \" + netParks.length + \" 个请求\"",
  "        sub.textContent = \"第 \" + (netParks[0].attempt || 1) + \" 次 · \" + fmtCountdown(remain) + \"后自动重试\" +",
  "          (netParks[0].code ? \" · \" + netParks[0].code : \"\")",
  "      }",
  "      btn.textContent = \"立即重试\"",
  "    } else if (!state.enabled) {",
  "      root.className = \"dpg-off\"",
  "      setDot(C.idle)",
  "      paintTint(null)",
  "      label.textContent = \"高峰避让已停用\"",
  "      var stillProtected = state.network && state.network.enabled",
  "      sub.textContent = (stillProtected ? \"网络保护仍开 · \" : \"\") + (count > 0 ? \"曾挂起 \" + count + \" 次\" : (stillProtected ? \"\" : \"全部停用\"))",
  "      btn.textContent = \"启用避让\"",
  "    } else if (state.phase === \"peak\") {",
  "      root.className = \"dpg-peak\"",
  "      setDot(C.danger)",
  "      paintTint(C.danger)",
  "      label.textContent = parked > 0 ? \"高峰避让 · 挂起中 \" + parked : \"高峰避让中\"",
  "      var remain2 = state.releaseAt ? state.releaseAt - Date.now() : 0",
  "      sub.textContent = state.noValley",
  "        ? \"全天高峰（没有低谷）· 不会自动放行\"",
  "        : (state.releaseText || \"??:??\") + \" 放行 · 距放行 \" + fmtCountdown(remain2)",
  "      if (parked === 0) sub.textContent += bypInfo",
  "      btn.textContent = parked > 0 ? \"全部放行\" : \"停用\"",
  "    } else {",
  "      root.className = \"dpg-valley\"",
  "      setDot(C.ok)",
  "      paintTint(null)",
  "      label.textContent = state.weekendsValley ? \"低谷 / 周末谷价\" : \"低谷时段\"",
  "      var netInfo = state.network && state.network.parks ? \" · 网络挂起 \" + state.network.parks + \" 次\" : \"\"",
  "      sub.textContent = (count > 0 ? \"今日已挂起 \" + count + \" 次\" : \"请求正常\") + netInfo + bypInfo",
  "      btn.textContent = \"停用\"",
  "    }",
  "    renderPanel(pos)",
  "  }",
  "",
  "  function rowEl(p) {",
  "    var row = make(\"div\")",
  "    applyStyle(row, { display: \"flex\", \"align-items\": \"center\", gap: \"8px\", padding: \"6px 0\", \"border-top\": \"1px solid \" + C.divider })",
  "    var info = make(\"div\")",
  "    applyStyle(info, { flex: \"1 1 auto\", \"min-width\": \"0\" })",
  "    var head = make(\"div\", null, (p.kind === \"network\" ? \"[网络] \" : \"[高峰] \") + (p.label || \"对话请求\"))",
  "    applyStyle(head, { overflow: \"hidden\", \"text-overflow\": \"ellipsis\", \"white-space\": \"nowrap\", color: C.fg })",
  "    var metaText = p.model || p.provider || \"\"",
  "    if (p.sessionId) metaText += (metaText ? \" · \" : \"\") + p.sessionId",
  "    if (p.kind === \"network\") {",
  "      metaText += \" · \" + (p.code || \"网络错误\") + \" · 第 \" + (p.attempt || 1) + \" 次 · \"",
  "      if (p.deepPark) {",
  "        metaText += p.awaitingRecovery",
  "          ? \"深度挂起 · 网络不可达 · \" + fmtCountdown((p.nextRetryAt || 0) - Date.now()) + \"后探测\"",
  "          : \"深度挂起 · 网络可达但模型仍失败 · 等待人工重试\"",
  "      } else {",
  "        metaText += fmtCountdown((p.nextRetryAt || 0) - Date.now()) + \"后自动重试\"",
  "      }",
  "    } else {",
  "      metaText += \" · \" + (p.noValley ? \"全天高峰，不会自动放行\" : (p.releaseText || \"低谷\") + \" 自动放行\")",
  "    }",
  "    var meta = make(\"div\", null, metaText)",
  "    applyStyle(meta, { color: C.fg3, \"font-size\": \"11px\", overflow: \"hidden\", \"text-overflow\": \"ellipsis\", \"white-space\": \"nowrap\" })",
  "    info.appendChild(head)",
  "    info.appendChild(meta)",
  "    var act = make(\"button\", null, p.kind === \"network\" ? \"重试\" : \"放行本轮\")",
  "    applyStyle(act, {",
  "      flex: \"none\", border: \"1px solid \" + C.border, \"border-radius\": C.radius, background: \"transparent\",",
  "      color: C.fg, \"font-size\": \"11px\", padding: \"2px 8px\", cursor: \"pointer\", \"font-family\": \"inherit\"",
  "    })",
  "    act.addEventListener(\"click\", function () { postRelease(p.kind === \"network\" ? { id: p.id } : { id: p.id, action: \"release\" }) })",
  "    var skip = make(\"button\", null, fmtBypassLabel())",
  "    applyStyle(skip, {",
  "      flex: \"none\", border: \"1px solid \" + C.border, \"border-radius\": C.radius, background: \"transparent\",",
  "      color: C.warnFg, \"font-size\": \"11px\", padding: \"2px 8px\", cursor: \"pointer\", \"font-family\": \"inherit\"",
  "    })",
  "    skip.addEventListener(\"click\", function () { postRelease({ id: p.id, action: \"bypass\" }) })",
  "    row.appendChild(info)",
  "    row.appendChild(act)",
  "    row.appendChild(skip)",
  "    return row",
  "  }",
  "",
  "  function bypassRowEl(b) {",
  "    var row = make(\"div\")",
  "    applyStyle(row, { display: \"flex\", \"align-items\": \"center\", gap: \"8px\", padding: \"6px 0\" })",
  "    var info = make(\"div\")",
  "    applyStyle(info, { flex: \"1 1 auto\", \"min-width\": \"0\" })",
  "    var head = make(\"div\", null, (b.mode === \"turn\" ? \"[本轮] \" : \"[忽略] \") + (b.label || \"对话请求\"))",
  "    applyStyle(head, { overflow: \"hidden\", \"text-overflow\": \"ellipsis\", \"white-space\": \"nowrap\", color: C.fg2 })",
  "    var meta = make(\"div\", null, \"免拦剩余 \" + fmtCountdown(b.remainMs) + (b.sessionId ? \" · \" + b.sessionId : \"\") + \" · 在用会自动续期\")",
  "    applyStyle(meta, { color: C.fg3, \"font-size\": \"11px\" })",
  "    info.appendChild(head)",
  "    info.appendChild(meta)",
  "    var undo = make(\"button\", null, \"恢复\")",
  "    applyStyle(undo, {",
  "      flex: \"none\", border: \"1px solid \" + C.border, \"border-radius\": C.radius, background: \"transparent\",",
  "      color: C.fg, \"font-size\": \"11px\", padding: \"2px 8px\", cursor: \"pointer\", \"font-family\": \"inherit\"",
  "    })",
  "    undo.addEventListener(\"click\", function () { postRelease({ undo: \"bypass\", sessionId: b.sessionId }) })",
  "    row.appendChild(info)",
  "    row.appendChild(undo)",
  "    return row",
  "  }",
  "",
  "  function renderPanel(pos) {",
  "    if (!panel) return",
  "    var list = (state && state.parks) || []",
  "    if (!expanded || !list.length) {",
  "      panel.style.display = \"none\"",
  "      panel.textContent = \"\"",
  "      return",
  "    }",
  "    panel.style.display = \"block\"",
  "    if (pos !== \"bottom-left\" && pos !== \"bottom-right\") {",
  "      panel.style.top = \"100%\"",
  "      panel.style.bottom = \"\"",
  "      panel.style[\"margin-top\"] = \"8px\"",
  "      panel.style[\"margin-bottom\"] = \"0\"",
  "      // 居中的徽章让列表也贴着徽章正下方居中；角落配置沿用左对齐，避免溢出屏幕外",
  "      if (pos === \"chat-top\" || !pos) {",
  "        panel.style.left = \"50%\"",
  "        panel.style.transform = \"translateX(-50%)\"",
  "      } else {",
  "        panel.style.left = \"0\"",
  "        panel.style.transform = \"none\"",
  "      }",
  "    } else {",
  "      panel.style.bottom = \"100%\"",
  "      panel.style.top = \"\"",
  "      panel.style[\"margin-bottom\"] = \"8px\"",
  "      panel.style[\"margin-top\"] = \"0\"",
  "      panel.style.left = \"0\"",
  "      panel.style.transform = \"none\"",
  "    }",
  "    panel.textContent = \"\"",
  "    var title = make(\"div\", null, \"挂起中的请求（\" + list.length + \"）\")",
  "    applyStyle(title, { \"font-weight\": \"600\", \"margin-bottom\": \"2px\", color: C.fg })",
  "    panel.appendChild(title)",
  "    var hint = make(\"div\", null, \"放行本轮=这个对话这一轮不再被拦（回合结束恢复）；\" + fmtBypassLabel() + \"=限时免拦，你还在用就自动续期\")",
  "    applyStyle(hint, { color: C.fg3, \"font-size\": \"11px\", \"margin-bottom\": \"2px\" })",
  "    panel.appendChild(hint)",
  "    for (var i = 0; i < list.length; i++) panel.appendChild(rowEl(list[i]))",
  "    var foot = make(\"div\")",
  "    applyStyle(foot, { display: \"flex\", \"justify-content\": \"flex-end\", \"margin-top\": \"8px\" })",
  "    var allBtn = make(\"button\", null, \"全部放行\")",
  "    applyStyle(allBtn, {",
  "      border: \"1px solid \" + C.border, \"border-radius\": C.radius, background: \"transparent\",",
  "      color: C.fg, \"font-size\": \"11px\", padding: \"2px 8px\", cursor: \"pointer\", \"font-family\": \"inherit\"",
  "    })",
  "    allBtn.addEventListener(\"click\", function () { postRelease({}) })",
  "    foot.appendChild(allBtn)",
  "    panel.appendChild(foot)",
  "    var byp = (state && state.bypass) || []",
  "    if (byp.length) {",
  "      var sep = make(\"div\", null, \"已免拦 · 不再挂起（\" + byp.length + \"）\")",
  "      applyStyle(sep, { \"border-top\": \"1px solid \" + C.divider, \"margin-top\": \"8px\", \"padding-top\": \"6px\", color: C.ok, \"font-weight\": \"600\" })",
  "      panel.appendChild(sep)",
  "      for (var j = 0; j < byp.length; j++) panel.appendChild(bypassRowEl(byp[j]))",
  "    }",
  "  }",
  "",
  "  function fetchState() {",
  "    if (inFlight || sessionHidden()) return",
  "    inFlight = true",
  "    var requestGeneration = generation",
  "    var finished = false",
  "    var watchdog = setTimeout(function () {",
  "      if (finished) return",
  "      finished = true",
  "      inFlight = false",
  "      schedule()",
  "    }, 15000)",
  "    try {",
  "      fetch(STATE_URL, { cache: \"no-store\" })",
  "        .then(function (r) { return r.json() })",
  "        .then(function (d) { if (!finished && d && d.ok && requestGeneration === generation) state = d })",
  "        .catch(function () {})",
  "        .then(function () {",
  "          if (finished) return",
  "          finished = true",
  "          clearTimeout(watchdog)",
  "          inFlight = false",
  "          render()",
  "          schedule()",
  "        })",
  "    } catch (e) {",
  "      if (!finished) { finished = true; clearTimeout(watchdog); inFlight = false; schedule() }",
  "    }",
  "  }",
  "",
  "  function putConfig(patch, done) {",
  "    generation += 1",
  "    try {",
  "      fetch(CONFIG_URL, {",
  "        method: \"PUT\",",
  "        headers: { \"Content-Type\": \"application/json\" },",
  "        body: JSON.stringify(patch),",
  "      })",
  "        .then(function (r) { return r.json() })",
  "        .then(function (d) { if (d && d.ok && d.state) state = d.state })",
  "        .catch(function () {})",
  "        .then(function () { render(); if (done) done() })",
  "    } catch (e) {}",
  "  }",
  "",
  "  function postRelease(body) {",
  "    generation += 1",
  "    try {",
  "      fetch(RELEASE_URL, {",
  "        method: \"POST\",",
  "        headers: { \"Content-Type\": \"application/json\" },",
  "        body: JSON.stringify(body || {}),",
  "      })",
  "        .then(function (r) { return r.json() })",
  "        .then(function (d) { if (d && d.ok && d.state) state = d.state })",
  "        .catch(function () {})",
  "        .then(function () { render(); fetchState() })",
  "    } catch (e) {}",
  "  }",
  "",
  "  function postAckStale() {",
  "    generation += 1",
  "    try {",
  "      fetch(STALE_ACK_URL, { method: \"POST\" })",
  "        .then(function (r) { return r.json() })",
  "        .then(function (d) { if (d && d.ok && d.state) state = d.state })",
  "        .catch(function () {})",
  "        .then(function () { render(); fetchState() })",
  "    } catch (e) {}",
  "  }",
  "",
  "  function postWake() {",
  "    generation += 1",
  "    try {",
  "      fetch(WAKE_URL, { method: \"POST\" })",
  "        .then(function (r) { return r.json() })",
  "        .then(function (d) { if (d && d.ok && d.state) state = d.state })",
  "        .catch(function () {})",
  "        .then(function () { render(); fetchState() })",
  "    } catch (e) {}",
  "  }",
  "",
  "  // 供设置中心等调用：清除隐藏标记并立即把徽章重新挂回页面",
  "  window.__dshPeakGateShow = function () {",
  "    try { sessionStorage.removeItem(HIDE_KEY) } catch (e) {}",
  "    if (!root) mount()",
  "    fetchState()",
  "    schedule()",
  "  }",
  "",
  "  function schedule() {",
  "    clearTimers()",
  "    if (document.hidden || sessionHidden() || !root) return",
  "    var parked = state && state.parks ? state.parks.length : 0",
  "    var bypass = expanded && state && state.bypass ? state.bypass.length : 0",
  "    var stale = state && state.network && state.network.staleStep && state.network.staleStep.last",
  "    var peak = state && state.enabled && state.phase === \"peak\"",
  "    if (parked > 0 || bypass > 0 || stale || peak) {",
  "      tickTimer = setInterval(function () { render() }, 1000)",
  "    }",
  "    var delay = parked > 0 || stale ? 3000 : (bypass > 0 ? 5000 : (peak ? 15000 : 30000))",
  "    fetchTimer = setTimeout(function () { fetchState() }, delay)",
  "  }",
  "",
  "  function boot() {",
  "    // 兼容旧版把隐藏写进 localStorage 的状态：新逻辑只在会话内隐藏",
  "    try { localStorage.removeItem(HIDE_KEY) } catch (e) {}",
  "    if (sessionHidden()) return",
  "    mount()",
  "    fetchState()",
  "    schedule()",
  "    document.addEventListener(\"visibilitychange\", function () {",
  "      if (document.hidden) clearTimers()",
  "      else { fetchState(); schedule() }",
  "    })",
  "    window.addEventListener(\"resize\", reposition)",
  "  }",
  "",
  "  if (document.readyState === \"loading\") {",
  "    document.addEventListener(\"DOMContentLoaded\", boot)",
  "  } else {",
  "    boot()",
  "  }",
  "})()",
].join('\n')

export { apply }

// 供单元测试使用的纯逻辑导出（loader 只消费 name/inject/apply，多余导出无副作用）
export const __internal = {
  isPeakAt,
  nextReleaseAt,
  hhmm,
  matchesGate,
  compileMatcher,
  sanitizeConfig,
  sanitizeNetPark,
  mergeConfig,
  shouldParkFailure,
  computeNetDelay,
  retryKeyOfPayload,
  KNOWN_FAILURE_CODES,
  DEFAULT_CONFIG,
}
