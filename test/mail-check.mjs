import assert from 'node:assert/strict'
import { createServer } from 'node:net'

import { sendMail } from '../src/mail.js'

/** Minimal SMTP server that records what it was told, then accepts the body. */
function startServer() {
  const transcript = []
  let body = ''
  const server = createServer(socket => {
    socket.write('220 test.local ESMTP\r\n')
    let inData = false
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const index = buffer.indexOf('\r\n')
        if (index < 0) return
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        transcript.push(line)
        if (inData) {
          if (line === '.') {
            inData = false
            socket.write('250 queued\r\n')
          } else {
            body += line + '\n'
          }
          continue
        }
        const verb = line.split(' ', 1)[0].toUpperCase()
        if (verb === 'EHLO') socket.write('250-test.local\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1024\r\n')
        else if (verb === 'AUTH') socket.write('235 ok\r\n')
        else if (verb === 'MAIL' || verb === 'RCPT') socket.write('250 ok\r\n')
        else if (verb === 'DATA') {
          inData = true
          socket.write('354 go ahead\r\n')
        } else if (verb === 'QUIT') {
          socket.write('221 bye\r\n')
          socket.end()
        } else socket.write('502 unsupported\r\n')
      }
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, transcript, readBody: () => body, close: () => server.close() })
    })
  })
}

const fake = await startServer()
try {
  await sendMail(
    { host: '127.0.0.1', port: fake.port, secure: false, user: 'bot@test.local', password: 'secret' },
    {
      from: 'bot@test.local',
      to: ['a@x.com', 'b@y.com'],
      subject: '任务完成 · 工作区 · 对话',
      text: 'hello\n世界',
      html: '<div style="color:#14171c">hello<br>世界</div>',
    },
  )

  const verbs = fake.transcript.map(line => line.split(' ', 1)[0].toUpperCase())
  assert.equal(verbs[0], 'EHLO')
  assert.ok(verbs.includes('AUTH'), 'AUTH must be used when the server offers it')
  assert.equal(verbs.filter(verb => verb === 'MAIL').length, 1)
  assert.equal(verbs.filter(verb => verb === 'RCPT').length, 2)
  assert.ok(verbs.includes('DATA'))

  const body = fake.readBody()
  const subject = /^Subject: (.+)$/mu.exec(body)?.[1] ?? ''
  assert.ok(subject.startsWith('=?UTF-8?B?'), 'a non-ASCII subject must be RFC 2047 encoded')

  // multipart/alternative with both parts, each base64 and independently decodable.
  assert.match(body, /Content-Type: multipart\/alternative; boundary="([^"]+)"/u)
  const boundary = /boundary="([^"]+)"/u.exec(body)[1]
  const segments = body.split(`--${boundary}`).slice(1, -1)
  assert.equal(segments.length, 2, 'exactly the text and html parts')

  const decode = segment => Buffer.from(
    segment.split('\n').filter(line => /^[A-Za-z0-9+/=]+$/u.test(line)).join(''), 'base64',
  ).toString('utf8')

  assert.match(segments[0], /Content-Type: text\/plain; charset=UTF-8/u)
  assert.equal(decode(segments[0]), 'hello\n世界')
  assert.match(segments[1], /Content-Type: text\/html; charset=UTF-8/u)
  assert.equal(decode(segments[1]), '<div style="color:#14171c">hello<br>世界</div>')
  assert.match(body, new RegExp(`--${boundary}--`, 'u'), 'the terminator closes the multipart')

  // Without html the message stays a single plain part.
  const plain = await startServer()
  try {
    await sendMail(
      { host: '127.0.0.1', port: plain.port, secure: false, user: 'bot@test.local', password: 'secret' },
      { from: 'bot@test.local', to: ['a@x.com'], subject: 'plain', text: 'only text' },
    )
    const raw = plain.readBody()
    assert.doesNotMatch(raw, /multipart/u)
    assert.match(raw, /Content-Type: text\/plain; charset=UTF-8/u)
  } finally {
    plain.close()
  }

  console.log('mail self-check ok')
} finally {
  fake.close()
}