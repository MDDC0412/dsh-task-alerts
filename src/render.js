/**
 * dsh-task-alerts — mail rendering.
 *
 * Turns one notification's facts into the three strings a message carries: the
 * subject, an aligned plain-text body for text-only clients, and a table-based
 * HTML body for the rest. Styling stays inline and table-based because that is
 * what mail clients actually render; the palette is fixed rather than themed,
 * since a mail has no host theme to inherit.
 */

/**
 * Tone per notification kind: the accent bar, pill fill, and pill text.
 * Waiting states reuse the host brand blue so they read as "you are needed".
 */
export const KIND_TONES = {
  'completed': { bar: '#2f9e6a', fill: '#e8f5ee', ink: '#147a4a' },
  'stopped': { bar: '#98a0a8', fill: '#eef0f3', ink: '#596069' },
  'failed': { bar: '#d93a2b', fill: '#fdecea', ink: '#b3261e' },
  'interrupted': { bar: '#d93a2b', fill: '#fdf0ef', ink: '#b3261e' },
  'max-tokens': { bar: '#e39a2b', fill: '#fff4e0', ink: '#8f5600' },
  'blocked': { bar: '#e39a2b', fill: '#fff4e0', ink: '#8f5600' },
  'forked': { bar: '#98a0a8', fill: '#eef0f3', ink: '#596069' },
  'ended': { bar: '#98a0a8', fill: '#eef0f3', ink: '#596069' },
  'waiting-answer': { bar: '#4176e6', fill: '#e9f0ff', ink: '#1e5eb8' },
  'waiting-approval': { bar: '#4176e6', fill: '#e9f0ff', ink: '#1e5eb8' },
}

/** Fallback tone for a kind the table does not name. */
const NEUTRAL = KIND_TONES.ended

/**
 * Escape text for HTML.
 * @param {unknown} value any value.
 * @returns {string} escaped text.
 */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, character => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
  ))
}

/**
 * Escape text and turn its newlines into explicit breaks. Mail clients on the
 * Word rendering engine ignore `white-space: pre-wrap`, so the breaks must be
 * markup rather than CSS.
 * @param {string} text body text.
 * @returns {string} escaped markup.
 */
function escapeBlock(text) {
  return escapeHtml(text).replace(/\n/gu, '<br>')
}

/**
 * Display width of one line, counting wide (CJK) characters as two cells.
 * @param {string} text line text.
 * @returns {number} cell count.
 */
function cellWidth(text) {
  let width = 0
  for (const character of text) {
    width += /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u
      .test(character) ? 2 : 1
  }
  return width
}

/**
 * Clean an excerpt: trim each line's trailing space and collapse long gaps.
 * @param {unknown} excerpt raw assistant text.
 * @returns {string} the text a message shows.
 */
export function tidyExcerpt(excerpt) {
  return String(excerpt ?? '')
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/**
 * The subject line.
 * @param {object} facts notification facts.
 * @returns {string} subject text.
 */
export function renderSubject(facts) {
  if (facts.test === true) return '[DSH 提醒] 测试邮件'
  return `[DSH 提醒] ${facts.workspace} · ${facts.title} · ${facts.label}`
}

/**
 * Aligned plain-text body for clients that show no HTML.
 * @param {object} facts notification facts.
 * @returns {string} the body.
 */
export function renderText(facts) {
  const rows = [
    ['工作区', facts.workspace],
    facts.path === '' ? null : ['目录', facts.path],
    ['对话', facts.title],
    ['会话 ID', facts.sessionId],
    ['时间', facts.time],
    facts.extra === '' ? null : ['说明', facts.extra],
  ].filter(row => row !== null)

  const labelWidth = Math.max(...rows.map(([label]) => cellWidth(label)))
  const meta = rows
    .map(([label, value]) => `${label}${' '.repeat(labelWidth - cellWidth(label) + 2)}${value}`)
    .join('\n')

  const excerpt = tidyExcerpt(facts.excerpt)
  const rule = '─'.repeat(46)

  const parts = [
    facts.label,
    '',
    meta,
  ]
  if (facts.extra === '') {
    // `说明` already sits in the meta block when present.
  }
  parts.push(
    '',
    excerpt === '' ? '（这一轮没有产生可展示的文字输出）' : `最近输出\n${rule}\n${excerpt}\n${rule}`,
    '',
    `—— ${facts.signature}`,
    '这条提醒来自你勾选了提醒的对话；取消勾选即可不再收到。',
  )
  return parts.join('\n')
}

/**
 * One meta row of the HTML table.
 * @param {string} label row label.
 * @param {string} value row value.
 * @returns {string} table row markup.
 */
function metaRow(label, value) {
  return `<tr>`
    + `<td style="padding:6px 0;width:86px;vertical-align:top;white-space:nowrap;font-size:13px;line-height:21px;color:#8b8f96;">${escapeHtml(label)}</td>`
    + `<td style="padding:6px 0;vertical-align:top;font-size:13px;line-height:21px;color:#14171c;word-break:break-word;">${escapeHtml(value)}</td>`
    + `</tr>`
}

/**
 * Table-based HTML body. Inline styles only, one accent bar, no images.
 * @param {object} facts notification facts.
 * @returns {string} a complete HTML document.
 */
export function renderHtml(facts) {
  const tone = KIND_TONES[facts.kind] ?? NEUTRAL
  const excerpt = tidyExcerpt(facts.excerpt)

  const rows = [
    metaRow('工作区', facts.workspace),
    facts.path === '' ? '' : metaRow('目录', facts.path),
    metaRow('会话 ID', facts.sessionId),
    metaRow('时间', facts.time),
    facts.extra === '' ? '' : metaRow('说明', facts.extra),
  ].join('')

  const excerptBlock = excerpt === ''
    ? `<div style="padding:13px 16px;background:#f7f8fa;border-left:3px solid #dfe3e8;border-radius:6px;font-size:13px;line-height:21px;color:#8b8f96;">这一轮没有产生可展示的文字输出。</div>`
    : `<div style="padding:13px 16px;background:#f7f8fa;border-left:3px solid ${tone.bar};border-radius:6px;font-size:13px;line-height:22px;color:#333940;word-break:break-word;">${escapeBlock(excerpt)}</div>`

  return `<div style="margin:0;padding:0;background:#f2f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2f4f6;">
<tr><td align="center" style="padding:28px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border:1px solid #e3e6ea;border-radius:12px;border-collapse:separate;">
    <tr><td style="height:4px;background:${tone.bar};border-radius:12px 12px 0 0;"></td></tr>
    <tr><td style="padding:24px 28px 0;">
      <div style="font-size:12px;line-height:16px;color:#9aa0a8;letter-spacing:.04em;">DSH 任务提醒助手</div>
      <div style="margin-top:11px;">
        <span style="display:inline-block;padding:4px 11px;border-radius:999px;background:${tone.fill};color:${tone.ink};font-size:12px;line-height:18px;font-weight:600;">${escapeHtml(facts.label)}</span>
      </div>
      <div style="margin-top:13px;font-size:19px;line-height:28px;font-weight:600;color:#14171c;word-break:break-word;">${escapeHtml(facts.title)}</div>
    </td></tr>
    <tr><td style="padding:14px 28px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>
    </td></tr>
    <tr><td style="padding:18px 28px 0;">
      <div style="font-size:12px;line-height:17px;color:#8b8f96;margin-bottom:8px;">最近输出</div>
      ${excerptBlock}
    </td></tr>
    <tr><td style="padding:20px 28px 26px;">
      <div style="border-top:1px solid #eceef1;padding-top:14px;font-size:11px;line-height:18px;color:#9aa0a8;">
        这条提醒来自你勾选了提醒的对话；取消勾选即可不再收到。<br>
        —— ${escapeHtml(facts.signature)}
      </div>
    </td></tr>
  </table>
</td></tr>
</table>
</div>`
}