import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// DSH_HOME must be set before the plugin resolves its state path.
const home = await mkdtemp(join(tmpdir(), 'dta-home-'))
process.env.DSH_HOME = home
process.env.DSH_TASK_ALERTS_SMTP_PASSWORD = 'secret'

const { apply } = await import('../src/index.js')

/** Accept one plain-text message and keep it. */
function startSmtp() {
  const messages = []
  const server = createServer(socket => {
    socket.write('220 fake ESMTP\r\n')
    let inData = false
    let buffer = ''
    let current = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const index = buffer.indexOf('\r\n')
        if (index < 0) return
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            messages.push(current)
            current = ''
            socket.write('250 ok\r\n')
          } else current += line + '\n'
          continue
        }
        const verb = line.split(' ', 1)[0].toUpperCase()
        if (verb === 'EHLO') socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n')
        else if (verb === 'AUTH') socket.write('235 ok\r\n')
        else if (verb === 'MAIL' || verb === 'RCPT') socket.write('250 ok\r\n')
        else if (verb === 'DATA') { inData = true; socket.write('354 go\r\n') }
        else if (verb === 'QUIT') { socket.write('221 bye\r\n'); socket.end() }
        else socket.write('502 no\r\n')
      }
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      messages,
      close: () => server.close(),
      /** Decode the plain-text part of one captured message. */
      bodyOf: index => {
        const text = messages[index]
        const split = text.indexOf('\n\n')
        const payload = text.slice(split + 2).split('\n').filter(l => /^[A-Za-z0-9+/=]+$/u.test(l)).join('')
        return Buffer.from(payload, 'base64').toString('utf8')
      },
      /** Decode the HTML part of one captured multipart message. */
      htmlOf: index => {
        const text = messages[index]
        const boundary = /boundary="([^"]+)"/u.exec(text)?.[1]
        if (boundary === undefined) return ''
        const segment = text.split(`--${boundary}`).find(part => part.includes('text/html')) ?? ''
        const payload = segment.split('\n').filter(l => /^[A-Za-z0-9+/=]+$/u.test(l)).join('')
        return Buffer.from(payload, 'base64').toString('utf8')
      },
      headersOf: index => messages[index].slice(0, messages[index].indexOf('\n\n')),
    }))
  })
}

/** The smallest Context the plugin actually touches. */
function makeContext() {
  const listeners = new Map()
  const routes = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    get(key) {
      if (key === 'credentials') throw new Error('no credentials service')
      if (key === 'sessionTitle') throw new Error('no title service')
      if (key === 'workspaceRegistry') throw new Error('no registry')
      if (key === 'webServer') throw new Error('no server')
      if (key === 'sessions') return { get: id => (id === 'session-watched' ? liveSessions[id] : undefined) }
      return undefined
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    effect(fn) { fn() },
    inject(_deps, callback) {
      const childConnection = { fetch: { register: route => { routes.set(route.path, route.fetch) } } }
      callback({ connection: childConnection, effect() {} })
    },
    /** Deliver one session event the way the Host would. */
    async emit(session, event) {
      liveSessions[session.id] = session
      const listener = listeners.get('session/event')
      assert.ok(listener !== undefined, 'the plugin must observe session/event')
      await listener(session, event)
    },
    /** Call one `/api/task-alerts/*` endpoint the way the browser does. */
    async rpc(endpoint, payload) {
      const handler = routes.get(`/api/task-alerts/${endpoint}`)
      assert.ok(handler !== undefined, `route /api/task-alerts/${endpoint} must be registered`)
      const response = await handler(new Request('http://x/api/task-alerts/' + endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: endpoint, payload: payload ?? {} }),
      }))
      const envelope = await response.json()
      assert.equal(envelope.rpcId, 'r1', 'the envelope must echo the rpc id')
      return envelope.result
    },
  }
  const liveSessions = {}
  return ctx
}

const smtp = await startSmtp()
try {
  await mkdir(join(home), { recursive: true })
  await writeFile(join(home, 'task-alerts.json'), JSON.stringify({
    mail: {
      host: '127.0.0.1', port: smtp.port, secure: false,
      user: 'bot@test.local', from: '', to: 'me@example.com',
    },
    watches: { 'session-watched': { at: 0, title: '勾选的对话' } },
  }), 'utf8')

  const ctx = makeContext()
  apply(ctx)

  const sessionFor = (id, cwd) => ({
    id,
    header: { cwd },
    append() {},
  })

  // A watched session completing a turn must produce exactly one mail.
  await ctx.emit(sessionFor('session-watched', 'C:\\work\\demo'), {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '跑完了，结果在这里。' }] } },
  })
  await ctx.emit(sessionFor('session-watched', 'C:\\work\\demo'), {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })

  // The same turn ending twice must not mail twice.
  await ctx.emit(sessionFor('session-watched', 'C:\\work\\demo'), {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })

  // An unwatched session must stay silent.
  await ctx.emit(sessionFor('session-other', 'C:\\work\\demo'), {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })

  // Let the queued delivery settle.
  for (let i = 0; i < 100 && smtp.messages.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }

  assert.equal(smtp.messages.length, 1, 'exactly one mail for one watched turn ending')
  const body = smtp.bodyOf(0)
  assert.match(body, /^任务完成/mu)
  assert.match(body, /工作区 {3}demo/u)
  assert.match(body, /对话 {5}勾选的对话/u)
  assert.match(body, /最近输出\n─+\n跑完了，结果在这里。/u)
  assert.match(smtp.messages[0], /^Subject: =\?UTF-8\?B\?/mu, 'subject must be RFC 2047 encoded')
  assert.match(smtp.headersOf(0), /multipart\/alternative/u, 'the mail carries an HTML alternative')
  const html = smtp.htmlOf(0)
  assert.match(html, /任务完成/u)
  assert.match(html, /勾选的对话/u)
  assert.match(html, /跑完了，结果在这里。/u)
  assert.match(html, /<table/u, 'the rich part is table-based for mail clients')

  // A watch flag persists across a second apply (a Host restart).
  const stored = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, 'task-alerts.json'), 'utf8'))
  assert.equal(stored.watches['session-watched'].title, '勾选的对话')
  assert.equal(stored.mail.to, 'me@example.com')

  console.log('watcher self-check ok')

  // The waiting branches: a question and an approval each mail once.
  await ctx.emit(sessionFor('session-watched', 'C:\\work\\demo'), {
    type: 'tool/call',
    data: { turn: 2, step: 1, name: 'ask_user_question', arguments: '{"questions":[]}' },
  })
  await ctx.emit(sessionFor('session-watched', 'C:\\work\\demo'), {
    type: 'approval/asked',
    data: { id: 'approval-1', toolName: 'pwsh' },
  })
  for (let i = 0; i < 100 && smtp.messages.length < 3; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(smtp.messages.length, 3, 'one mail each for the question and the approval')
  assert.match(smtp.bodyOf(1), /任务在等你回答/u)
  assert.match(smtp.bodyOf(2), /任务在等你批准/u)
  assert.match(smtp.bodyOf(2), /说明 {5}pwsh 需要你的许可/u)

  // The watch flag round-trips through the Host endpoints the bell calls.
  const other = sessionFor('session-other', 'C:\\work\\demo')
  assert.equal((await ctx.rpc('get', { sessionId: 'session-other' })).value.watched, false)
  assert.equal((await ctx.rpc('set', { sessionId: 'session-other', watched: true })).value.watched, true)
  assert.equal((await ctx.rpc('get', { sessionId: 'session-other' })).value.watched, true)
  assert.equal((await ctx.rpc('set', { sessionId: 'session-other', watched: false })).value.watched, false)
  assert.equal((await ctx.rpc('get', { sessionId: 'session-other' })).value.watched, false)
  assert.equal((await ctx.rpc('set', { sessionId: '', watched: true })).ok, false, 'an empty session id must be refused')

  // Arming through the endpoint makes the next turn end mail.
  await ctx.rpc('set', { sessionId: 'session-other', watched: true })
  assert.equal((await ctx.rpc('get', { sessionId: other.id })).value.mailConfigured, true)
  await ctx.emit(other, { type: 'turn/end', data: { turn: 9, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  for (let i = 0; i < 100 && smtp.messages.length < 4; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(smtp.messages.length, 4, 'arming through the endpoint must mail the next turn end')
  assert.match(smtp.bodyOf(3), /任务被手动停止/u)

  // The mail settings round-trip, and an invalid port is refused.
  const saved = await ctx.rpc('mail-set', {
    host: 'smtp.example.com', port: 587, secure: false, user: 'u@example.com', from: 'from@example.com', to: 'a@x.com, b@y.com',
  })
  assert.equal(saved.ok, true)
  assert.equal((await ctx.rpc('mail-set', { host: 'h', port: 0, to: 'a@x.com' })).ok, false, 'port 0 must be refused')
  assert.equal((await ctx.rpc('mail-set', { host: 'h', port: 70000, to: 'a@x.com' })).ok, false, 'port 70000 must be refused')
  const mail = (await ctx.rpc('mail')).value
  assert.equal(mail.host, 'smtp.example.com', 'a refused edit must not overwrite the saved settings')
  assert.equal(mail.port, 587)
  assert.equal(mail.to, 'a@x.com, b@y.com')
} finally {
  smtp.close()
  await rm(home, { recursive: true, force: true })
}