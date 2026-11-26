/**
 * dsh-task-alerts — minimal SMTP client.
 *
 * Node ships no SMTP transport. A notification needs a handful of plain
 * commands, so this module speaks the subset directly over `node:net` /
 * `node:tls`:
 *
 *   220 greeting → EHLO → [STARTTLS → EHLO] → AUTH → MAIL FROM → RCPT TO →
 *   DATA → 250 → QUIT
 *
 * Bodies are base64 encoded: no dot-stuffing, no line-length limits, no
 * transfer-encoding ambiguity for the Chinese text these mails carry.
 */

import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

/** Every socket operation gives up after this long. */
const TIMEOUT_MS = 20000

/** One SMTP protocol conversation over a single socket. */
class Channel {
  /** @param {import('node:net').Socket} socket connected socket. */
  constructor(socket) {
    this.socket = socket
    this.buffer = ''
    this.lines = []
    this.waiter = null
    this.failure = null
    this.onData = chunk => this.ingest(chunk)
    this.onError = error => this.fail(error)
    this.onClose = () => this.fail(new Error('SMTP 连接被服务器关闭'))
    this.onTimeout = () => this.fail(new Error('SMTP 操作超时'))
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
    socket.on('timeout', this.onTimeout)
    socket.setTimeout(TIMEOUT_MS)
  }

  /** @param {Buffer|string} chunk raw socket bytes. */
  ingest(chunk) {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let index = this.buffer.indexOf('\r\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      if (this.waiter !== null) {
        const waiter = this.waiter
        this.waiter = null
        waiter.resolve(line)
      } else {
        this.lines.push(line)
      }
      index = this.buffer.indexOf('\r\n')
    }
  }

  /** @param {Error} error terminal failure for every current and later read. */
  fail(error) {
    this.failure = error
    const waiter = this.waiter
    this.waiter = null
    if (waiter !== null) waiter.reject(error)
  }

  /** @returns {Promise<string>} one reply line without its terminator. */
  read() {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift())
    if (this.failure !== null) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject } })
  }

  /**
   * Read a complete (possibly multiline) reply.
   * @returns {Promise<{ code: number, lines: string[] }>} the reply.
   */
  async reply() {
    const lines = []
    for (;;) {
      const line = await this.read()
      lines.push(line)
      // `250-item` continues the reply; `250 item`, `250`, and short lines end it.
      if (line.length < 4 || line[3] !== '-') {
        const code = Number.parseInt(line.slice(0, 3), 10)
        if (!Number.isFinite(code)) throw new Error('SMTP 响应格式异常: ' + line)
        return { code, lines }
      }
    }
  }

  /** @param {string} text raw bytes to send verbatim. */
  write(text) {
    this.socket.write(text)
  }

  /**
   * Send one command and require an accepted reply.
   * @param {string} line command text, without CRLF.
   * @param {number[]} accept reply codes that count as success.
   * @returns {Promise<{ code: number, lines: string[] }>} the accepted reply.
   */
  async command(line, accept) {
    this.write(line + '\r\n')
    const got = await this.reply()
    if (!accept.includes(got.code)) {
      throw new Error(`SMTP ${line.split(' ', 1)[0]} 失败 (${got.code}): ${got.lines.join(' ')}`)
    }
    return got
  }

  /** Stop listening to the underlying socket. */
  detach() {
    this.socket.off('data', this.onData)
    this.socket.off('error', this.onError)
    this.socket.off('close', this.onClose)
    this.socket.off('timeout', this.onTimeout)
    this.socket.setTimeout(0)
  }

  /** Detach and destroy the socket. */
  dispose() {
    this.detach()
    this.socket.destroy()
  }
}

/** RFC 2822 date, in UTC. */
function rfc2822Date(date) {
  return date.toUTCString().replace(/GMT$/u, '+0000')
}

/**
 * Encode one header value that may contain non-ASCII text.
 * @param {string} text raw header text.
 * @returns {string} ASCII-safe header text.
 */
function encodeHeaderText(text) {
  const clean = String(text).replace(/[\r\n]+/gu, ' ')
  // eslint-disable-next-line no-control-regex
  if (!/[^\x20-\x7e]/u.test(clean)) return clean
  return '=?UTF-8?B?' + Buffer.from(clean, 'utf8').toString('base64') + '?='
}

/**
 * Base64 one body, wrapped at 76 columns.
 * @param {string} text body text.
 * @returns {string} the encoded body.
 */
function base64Body(text) {
  return Buffer.from(text, 'utf8').toString('base64').match(/.{1,76}/gu)?.join('\r\n') ?? ''
}

/**
 * Build one message for DATA. With `html`, the body becomes
 * `multipart/alternative` so a client picks the rich part and a text-only
 * client still reads the plain one.
 * @param {{ from: string, to: string[], subject: string, text: string, html?: string }} message parts.
 * @returns {string} complete DATA payload, terminator included.
 */
function composeMessage(message) {
  const headers = [
    `From: ${message.from}`,
    `To: ${message.to.join(', ')}`,
    `Subject: ${encodeHeaderText(message.subject)}`,
    `Date: ${rfc2822Date(new Date())}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@dsh-task-alerts>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ]

  let body
  if (typeof message.html === 'string' && message.html !== '') {
    const boundary = `----dsh-task-alerts-${Date.now().toString(36)}`
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body(message.text),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Body(message.html),
      `--${boundary}--`,
    ].join('\r\n')
  } else {
    headers.push('Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64')
    body = base64Body(message.text)
  }

  return headers.join('\r\n') + '\r\n\r\n' + body + '\r\n.\r\n'
}

/**
 * Open the transport a configuration asks for: implicit TLS on port 465 (or
 * when `secure` is explicitly true), plain TCP otherwise.
 * @param {{ host: string, port: number, secure?: boolean }} mail transport settings.
 * @returns {Promise<import('node:net').Socket>} a connected socket.
 */
async function openSocket(mail) {
  const secure = mail.secure === true || mail.port === 465
  const kind = secure ? 'tls' : 'tcp'
  return await new Promise((resolve, reject) => {
    const socket = kind === 'tls'
      ? tlsConnect({ host: mail.host, port: mail.port, servername: mail.host }, () => resolve(socket))
      : netConnect({ host: mail.host, port: mail.port }, () => resolve(socket))
    socket.once('error', reject)
    socket.setTimeout(TIMEOUT_MS, () => {
      socket.destroy()
      reject(new Error('连接 SMTP 服务器超时'))
    })
  })
}

/**
 * Upgrade a plain connection with STARTTLS and return the new channel.
 * @param {Channel} channel plain channel to upgrade.
 * @param {string} host server host for the certificate name.
 */
async function upgradeChannel(channel, host) {
  const raw = channel.socket
  channel.detach()
  const secured = await new Promise((resolve, reject) => {
    const socket = tlsConnect({ socket: raw, servername: host }, () => resolve(socket))
    socket.once('error', reject)
  })
  return new Channel(secured)
}

/**
 * Authenticate with whatever mechanism the server advertises.
 * @param {Channel} channel live channel.
 * @param {string} capabilities EHLO capability reply text.
 * @param {string} user account name.
 * @param {string} password secret.
 */
async function authenticate(channel, capabilities, user, password) {
  const upper = capabilities.toUpperCase()
  if (upper.includes('AUTH') && upper.includes('PLAIN')) {
    const token = Buffer.from(`\u0000${user}\u0000${password}`, 'utf8').toString('base64')
    await channel.command(`AUTH PLAIN ${token}`, [235])
    return
  }
  if (upper.includes('AUTH')) {
    await channel.command('AUTH LOGIN', [334])
    await channel.command(Buffer.from(user, 'utf8').toString('base64'), [334])
    await channel.command(Buffer.from(password, 'utf8').toString('base64'), [235])
    return
  }
  throw new Error('SMTP 服务器未提供 AUTH 认证；请检查端口与加密方式')
}

/**
 * Deliver one message.
 * @param {{ host: string, port: number, secure?: boolean, user?: string, password?: string }} mail transport settings.
 * @param {{ from: string, to: string[], subject: string, text: string, html?: string }} message content.
 * @returns {Promise<void>} resolution once the server accepted the message.
 */
export async function sendMail(mail, message) {
  if (typeof mail?.host !== 'string' || mail.host === '') throw new Error('未配置 SMTP 服务器地址')
  if (!Array.isArray(message.to) || message.to.length === 0) throw new Error('未配置收件邮箱')

  let channel = new Channel(await openSocket(mail))
  try {
    const hello = await channel.reply()
    if (hello.code !== 220) throw new Error(`SMTP 服务器拒绝连接 (${hello.code}): ${hello.lines.join(' ')}`)

    const ehloHost = 'dsh-task-alerts.local'
    let ehlo = await channel.command(`EHLO ${ehloHost}`, [250])

    if (mail.secure !== true && mail.port !== 465 && ehlo.lines.join(' ').toUpperCase().includes('STARTTLS')) {
      await channel.command('STARTTLS', [220])
      channel = await upgradeChannel(channel, mail.host)
      ehlo = await channel.command(`EHLO ${ehloHost}`, [250])
    }

    if (typeof mail.user === 'string' && mail.user !== '') {
      if (typeof mail.password !== 'string' || mail.password === '') {
        throw new Error('SMTP 账号已填写但缺少密码')
      }
      await authenticate(channel, ehlo.lines.join(' '), mail.user, mail.password)
    }

    await channel.command(`MAIL FROM:<${message.from}>`, [250])
    for (const recipient of message.to) await channel.command(`RCPT TO:<${recipient}>`, [250, 251])
    await channel.command('DATA', [354])
    channel.write(composeMessage(message))
    const accepted = await channel.reply()
    if (accepted.code !== 250) {
      throw new Error(`SMTP 未接收正文 (${accepted.code}): ${accepted.lines.join(' ')}`)
    }
    await channel.command('QUIT', [221, 250]).catch(() => {})
  } finally {
    channel.dispose()
  }
}