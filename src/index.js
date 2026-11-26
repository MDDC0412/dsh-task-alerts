/**
 * dsh-task-alerts — Host half.
 *
 * Watches the durable log of every Session the user opted into and sends one
 * mail when that Session stops needing the user's attention: the turn ended
 * (completed, stopped, failed, tokens exhausted), or the run now waits for an
 * answer or an approval.
 *
 * Two decisions worth knowing:
 *
 *  - Everything reported is derived from the Session log. The plugin observes
 *    `session/event`, never polls `agent/status`, and appends no events of its
 *    own, so watching can never alter a transcript.
 *  - Mail settings and watch flags live in one JSON file under the DSH home
 *    rather than in the profile patch: they are user data edited from the
 *    plugin's own settings page, so there is one save path, no restart, and
 *    no secret written into a YAML the user might share.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { sendMail } from './mail.js'
import { renderHtml, renderSubject, renderText } from './render.js'

/** Credential reference holding the SMTP password. */
const PASSWORD_REF = 'DSH_TASK_ALERTS_SMTP_PASSWORD'

/** Shown when the Session has no accepted title yet. */
const UNTITLED = '未命名对话'

/** Characters of the last assistant output carried into a mail. */
const EXCERPT_LIMIT = 1200

/** Upper bound on the dedupe set, pruned oldest-first. */
const SENT_LIMIT = 2000

/**
 * Resolve the DSH home as the rest of the harness does: `$DSH_HOME`, else
 * `~/.dsh`. Written out rather than imported so the plugin keeps `node:`-only
 * runtime imports and behaves the same linked or installed.
 * @returns {string} absolute DSH home.
 */
export function dshHome() {
  const configured = process.env.DSH_HOME
  return configured !== undefined && configured.trim() !== '' ? resolve(configured) : join(homedir(), '.dsh')
}

/** @returns {string} path of this plugin's single durable document. */
export function statePath() {
  return join(dshHome(), 'task-alerts.json')
}

/**
 * Split a user-entered recipient list.
 * @param {string} value comma, semicolon, space or newline separated addresses.
 * @returns {string[]} non-empty addresses.
 */
export function parseRecipients(value) {
  if (typeof value !== 'string') return []
  return value.split(/[,;\s]+/u).map(part => part.trim()).filter(part => part !== '')
}

/**
 * Classify one `turn/end` reason into the line the user reads first.
 * @param {unknown} reason the recorded `TurnEndReason`.
 * @returns {{ kind: string, label: string }} machine kind and Chinese label.
 */
export function classifyTurnEnd(reason) {
  const kind = reason !== null && typeof reason === 'object' ? reason.kind : undefined
  if (kind === 'completed') return { kind: 'completed', label: '任务完成' }
  if (kind === 'error') return { kind: 'failed', label: '任务出错中止' }
  if (kind === 'max-tokens') return { kind: 'max-tokens', label: '输出长度用尽，任务未完成' }
  if (kind === 'interrupted') return { kind: 'interrupted', label: '任务异常中断' }
  if (kind === 'blocked') return { kind: 'blocked', label: '任务被阻止，需要你处理' }
  if (kind === 'forked') return { kind: 'forked', label: '任务在分支点结束' }
  if (kind === 'aborted') {
    const cause = reason?.reason?.kind
    if (cause === 'user') return { kind: 'stopped', label: '任务被手动停止' }
    if (cause === 'parent') return { kind: 'stopped', label: '任务被上级任务停止' }
    if (cause === 'hook') return { kind: 'stopped', label: '任务被拦截规则停止' }
    if (cause === 'disposed') return { kind: 'stopped', label: '会话被销毁，任务中断' }
    return { kind: 'stopped', label: '任务被中断' }
  }
  return { kind: 'ended', label: '任务已结束' }
}

/**
 * Flatten assistant content into plain text.
 * @param {unknown} content message content blocks.
 * @returns {string} concatenated text blocks.
 */
function contentText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** Characters of one question line carried into a mail. */
const QUESTION_LIMIT = 320

/**
 * Turn a raw `ask_user_question` argument blob into the sentence a reader
 * wants. The mail must never show the tool's JSON.
 * @param {unknown} raw the call's raw argument string.
 * @returns {string} readable question text, or '' when nothing usable survives.
 */
export function describeQuestion(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return ''
  }
  const questions = Array.isArray(parsed?.questions) ? parsed.questions : []
  const lines = []
  for (const entry of questions) {
    if (entry === null || typeof entry !== 'object') continue
    const text = typeof entry.question === 'string' ? entry.question.trim() : ''
    if (text === '') continue
    const options = Array.isArray(entry.options)
      ? entry.options
        .map(option => (option !== null && typeof option?.label === 'string' ? option.label.trim() : ''))
        .filter(label => label !== '')
      : []
    lines.push(options.length === 0 ? text : `${text}（可选：${options.join(' / ')}）`)
  }
  if (lines.length === 0) {
    // A question form without readable text still tells the user something.
    return '任务提了一个问题，请回到这条对话作答。'
  }
  return lines.join('\n').slice(0, QUESTION_LIMIT)
}

/**
 * Format one timestamp the way the mail body shows it.
 * @param {Date} date instant to render.
 * @returns {string} `YYYY-MM-DD HH:MM:SS` in local time.
 */
function stamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** @returns {string} the plugin's display name. */
function pluginName() {
  return 'DSH 任务提醒助手'
}

/** @returns {object} an empty durable document. */
function emptyState() {
  return { mail: { host: '', port: 465, secure: true, user: '', from: '', to: '' }, watches: {} }
}

/**
 * Read the durable document, tolerating absence and corruption.
 * @returns {Promise<object>} a normalized document.
 */
async function readState() {
  let text
  try {
    text = await readFile(statePath(), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState()
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return emptyState()
  }
  const blank = emptyState()
  const mail = parsed?.mail !== null && typeof parsed?.mail === 'object' ? parsed.mail : {}
  const watches = parsed?.watches !== null && typeof parsed?.watches === 'object' && !Array.isArray(parsed?.watches)
    ? parsed.watches
    : {}
  return {
    mail: {
      host: typeof mail.host === 'string' ? mail.host : blank.mail.host,
      port: Number.isSafeInteger(mail.port) && mail.port > 0 && mail.port < 65536 ? mail.port : blank.mail.port,
      secure: typeof mail.secure === 'boolean' ? mail.secure : blank.mail.secure,
      user: typeof mail.user === 'string' ? mail.user : blank.mail.user,
      from: typeof mail.from === 'string' ? mail.from : blank.mail.from,
      to: typeof mail.to === 'string' ? mail.to : blank.mail.to,
    },
    watches,
  }
}

/**
 * Register the watcher and its `/api` endpoints.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 */
export function apply(ctx) {
  let state = emptyState()
  let saving = Promise.resolve()
  const ready = readState().then((loaded) => { state = loaded })

  /** Persist the document, serialized so two saves cannot interleave. */
  function save() {
    const snapshot = JSON.parse(JSON.stringify(state))
    saving = saving.then(async () => {
      await mkdir(dirname(statePath()), { recursive: true })
      await writeFile(statePath(), JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 })
    }).catch((error) => {
      ctx.logger?.warn?.(`task-alerts: 保存失败: ${String(error?.message ?? error)}`)
    })
    return saving
  }

  /** Deliveries run one at a time; the last failure is shown on the settings page. */
  let mailQueue = Promise.resolve()
  let lastError = ''
  /** `<sessionId>:<scope>` keys already notified. */
  const sent = new Set()
  /** Last assistant text per Session, used as the mail excerpt. */
  const lastAssistantText = new Map()

  /** @returns {object | undefined} the credentials service, when the profile mounts one. */
  function credentials() {
    try {
      return ctx.get('credentials')
    } catch {
      return undefined
    }
  }

  /**
   * Read one live Session without assuming the store is mounted.
   * @param {string} sessionId Session identity.
   * @returns {object | undefined} the live Session, when there is one.
   */
  function lookupSession(sessionId) {
    try {
      return ctx.sessions?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Read the SMTP password: credentials store first, then the environment.
   * @returns {Promise<string>} the password, or '' when unset.
   */
  async function password() {
    const store = credentials()
    if (store !== undefined) {
      try {
        const hit = await store.resolve(PASSWORD_REF)
        if (typeof hit?.value === 'string' && hit.value !== '') return hit.value
      } catch {
        // An absent entry is not a failure; the environment may still answer.
      }
    }
    const fromEnv = process.env[PASSWORD_REF]
    return typeof fromEnv === 'string' ? fromEnv : ''
  }

  /**
   * Resolve the settings one send or the settings page needs.
   * @returns {Promise<object>} transport settings plus the resolved sender.
   */
  async function mailSettings() {
    await ready
    const mail = state.mail
    return {
      host: mail.host,
      port: mail.port,
      secure: mail.secure,
      user: mail.user,
      password: await password(),
      from: mail.from !== '' ? mail.from : (mail.user !== '' ? mail.user : 'dsh-task-alerts@localhost'),
      to: parseRecipients(mail.to),
    }
  }

  /**
   * Queue one notification mail.
   * @param {string} subject mail subject.
   * @param {{ text: string, html: string }} body plain-text and rich bodies.
   */
  function mail(subject, body) {
    mailQueue = mailQueue.then(async () => {
      const settings = await mailSettings()
      if (settings.host === '' || settings.to.length === 0) {
        lastError = '未配置 SMTP 服务器或收件邮箱'
        return
      }
      try {
        await sendMail(settings, { from: settings.from, to: settings.to, subject, text: body.text, html: body.html })
        lastError = ''
      } catch (error) {
        lastError = String(error?.message ?? error)
        ctx.logger?.warn?.(`task-alerts: 邮件发送失败: ${lastError}`)
      }
    })
  }

  /**
   * Locate the Workspace accounting one Session.
   * @param {string} sessionId Session identity.
   * @param {{ cwd?: string }} header the Session header.
   * @returns {{ title: string, path: string }} display facts.
   */
  function workspaceOf(sessionId, header) {
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined && registry !== null) {
        for (const workspace of registry.list()) {
          if (workspace.sessionIds.includes(sessionId)) return { title: workspace.title, path: workspace.path }
        }
      }
    } catch {
      // A missing registry only costs the human-readable name below.
    }
    const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
    const name = cwd.split(/[\\/]/u).filter(Boolean).at(-1)
    return { title: name ?? '（未归类）', path: cwd }
  }

  /**
   * Read one Session's accepted title.
   * @param {object} session live Session.
   * @returns {string} the title, or {@link UNTITLED}.
   */
  function titleOf(session) {
    try {
      const snapshot = ctx.get('sessionTitle')?.get?.(session)
      if (typeof snapshot?.title === 'string' && snapshot.title !== '') return snapshot.title
    } catch {
      // The title service is optional; the stored watch label is the fallback.
    }
    const watched = state.watches[session.id]
    return typeof watched?.title === 'string' && watched.title !== '' ? watched.title : UNTITLED
  }

  /**
   * Notify about one watched Session, at most once per dedupe key.
   * @param {object} session live Session.
   * @param {string} scope dedupe scope within this Session.
   * @param {{ kind: string, label: string }} kind classification.
   * @param {string} extra optional extra body line.
   */
  function notify(session, scope, kind, extra = '') {
    if (state.watches[session.id] === undefined) return
    const key = `${session.id}:${scope}`
    if (sent.has(key)) return
    sent.add(key)
    if (sent.size > SENT_LIMIT) sent.delete(sent.values().next().value)

    const workspace = workspaceOf(session.id, session.header)
    const facts = {
      test: false,
      kind: kind.kind,
      label: kind.label,
      workspace: workspace.title,
      path: workspace.path,
      title: titleOf(session),
      sessionId: session.id,
      time: stamp(new Date()),
      extra,
      excerpt: (lastAssistantText.get(session.id) ?? '').slice(-EXCERPT_LIMIT),
      signature: pluginName(),
    }

    mail(renderSubject(facts), { text: renderText(facts), html: renderHtml(facts) })
  }

  const offEvent = ctx.on('session/event', async (session, event) => {
    try {
      // The watch flags live in the document, so nothing may be decided before
      // it has been read once.
      await ready
      const data = event?.data
      if (event?.type === 'assistant/message') {
        const text = contentText(data?.message?.content)
        if (text !== '') lastAssistantText.set(session.id, text)
        return
      }
      if (event?.type === 'turn/end') {
        notify(session, `turn:${String(data?.turn)}`, classifyTurnEnd(data?.reason))
        return
      }
      if (event?.type === 'tool/call' && data?.name === 'ask_user_question') {
        notify(
          session,
          `turn:${String(data?.turn)}:question`,
          { kind: 'waiting-answer', label: '任务在等你回答' },
          describeQuestion(data?.arguments),
        )
        return
      }
      if (event?.type === 'approval/asked') {
        const reason = typeof data?.reason === 'string' && data.reason.trim() !== '' ? `：${data.reason.trim()}` : ''
        notify(
          session,
          `approval:${String(data?.id)}`,
          { kind: 'waiting-approval', label: '任务在等你批准' },
          `${String(data?.toolName ?? '某个工具')} 需要你的许可${reason}`,
        )
      }
    } catch (error) {
      ctx.logger?.warn?.(`task-alerts: 处理会话事件失败: ${String(error?.message ?? error)}`)
    }
  })

  // A Session leaving the store keeps its watch flag — the user opted in for the
  // conversation, not for one process lifetime. Only the excerpt cache goes.
  const offDisposed = ctx.on('session/disposed', (session) => {
    lastAssistantText.delete(session.id)
  })
  ctx.effect(() => () => {
    offEvent()
    offDisposed()
  })

  /** @returns {{ ok: true, value: unknown }} a success result. */
  const ok = value => ({ ok: true, value })
  /**
   * @param {string} code stable failure code.
   * @param {string} message human message.
   * @returns {{ ok: false, error: object }} a failure result.
   */
  const fail = (code, message) => ({ ok: false, error: { code, message, details: {} } })

  /** Handlers keyed by endpoint name, served at `/api/task-alerts/<name>`. */
  const handlers = {
    'get': async (payload) => {
      await ready
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const settings = await mailSettings()
      return ok({
        sessionId,
        watched: state.watches[sessionId] !== undefined,
        mailConfigured: settings.host !== '' && settings.to.length > 0,
      })
    },
    'set': async (payload) => {
      await ready
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      if (sessionId === '') return fail('bad-request', '缺少会话标识')
      if (payload?.watched === true) {
        const session = lookupSession(sessionId)
        state.watches[sessionId] = { at: Date.now(), title: session === undefined ? '' : titleOf(session) }
      } else {
        delete state.watches[sessionId]
      }
      await save()
      return ok({ watched: state.watches[sessionId] !== undefined })
    },
    'mail': async () => {
      const settings = await mailSettings()
      return ok({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        user: settings.user,
        from: state.mail.from,
        to: state.mail.to,
        hasPassword: settings.password !== '',
        lastError,
      })
    },
    'mail-set': async (payload) => {
      await ready
      const host = typeof payload?.host === 'string' ? payload.host.trim() : ''
      const port = Number(payload?.port)
      if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return fail('bad-request', '端口必须是 1–65535 的整数')

      const store = credentials()
      if (payload?.clearPassword === true) {
        try {
          await store?.unset(PASSWORD_REF)
        } catch {
          // Clearing an absent secret is the same outcome as a failed clear.
        }
      } else if (typeof payload?.password === 'string' && payload.password !== '') {
        if (store === undefined) {
          return fail('password-store', `当前环境没有凭据存储，无法安全保存密码；请设置环境变量 ${PASSWORD_REF}`)
        }
        try {
          await store.set(PASSWORD_REF, payload.password)
        } catch (error) {
          return fail('password-store', `保存密码失败：${String(error?.message ?? error)}`)
        }
      }

      state.mail = {
        host,
        port,
        secure: payload?.secure === true,
        user: typeof payload?.user === 'string' ? payload.user.trim() : '',
        from: typeof payload?.from === 'string' ? payload.from.trim() : '',
        to: typeof payload?.to === 'string' ? payload.to : '',
      }
      await save()
      return ok({ saved: true })
    },
    'test': async () => {
      const settings = await mailSettings()
      if (settings.host === '' || settings.to.length === 0) return fail('not-configured', '请先填写 SMTP 服务器与收件邮箱')
      const facts = {
        test: true,
        kind: 'completed',
        label: '测试邮件',
        workspace: '（示例工作区）',
        path: 'C:\\work\\demo',
        title: '（示例对话）',
        sessionId: 'session-00000000-0000-0000-0000-000000000000',
        time: stamp(new Date()),
        extra: '',
        excerpt: '这是一封测试邮件。收到它说明 SMTP 配置可用：\n勾选过的对话在任务结束、被中断、或等你回答时，就会发一封这样的邮件。',
        signature: pluginName(),
      }
      try {
        await sendMail(settings, {
          from: settings.from,
          to: settings.to,
          subject: renderSubject(facts),
          text: renderText(facts),
          html: renderHtml(facts),
        })
        lastError = ''
        return ok({ sent: true })
      } catch (error) {
        lastError = String(error?.message ?? error)
        return fail('send-failed', lastError)
      }
    },
  }

  ctx.inject(['connection'], (child) => {
    for (const [name, handler] of Object.entries(handlers)) {
      child.connection.fetch.register({
        path: `/api/task-alerts/${name}`,
        methods: ['POST'],
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return Response.json({ type: 'server-response', rpcId: 'invalid-request', result: fail('bad-request', '请求体不是 JSON') })
          }
          const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request'
          const result = await handler(body?.payload ?? {}).catch(error => fail('internal', String(error?.message ?? error)))
          return Response.json({ type: 'server-response', rpcId, result })
        },
      })
    }
  })

  ctx.logger?.info?.(`${pluginName()}已启动`)
}