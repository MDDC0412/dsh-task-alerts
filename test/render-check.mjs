import assert from 'node:assert/strict'

import { KIND_TONES, escapeHtml, renderHtml, renderSubject, renderText, tidyExcerpt } from '../src/render.js'

const facts = {
  test: false,
  kind: 'completed',
  label: '任务完成',
  workspace: '个人本地RAG对话系统开发',
  path: 'F:\\VScode_working_area\\B项目实战\\RAG',
  title: '<script>alert(1)</script> 这条标题必须被转义',
  sessionId: 'session-abc',
  time: '2026-11-26 01:40:00',
  extra: '',
  excerpt: '第一行输出\n第二行   输出\n\n\n第四行输出   ',
  signature: 'DSH 任务提醒助手',
}

// --- subject ---------------------------------------------------------------
assert.equal(renderSubject(facts), '[DSH 提醒] 个人本地RAG对话系统开发 · <script>alert(1)</script> 这条标题必须被转义 · 任务完成')
assert.equal(renderSubject({ ...facts, test: true }), '[DSH 提醒] 测试邮件')

// --- excerpt formatting ----------------------------------------------------
assert.equal(tidyExcerpt('a   \nb\n\n\n\nc'), 'a\nb\n\nc', 'trailing space trimmed, blank runs collapsed')
assert.equal(tidyExcerpt(undefined), '')
assert.equal(tidyExcerpt('  \n\n '), '')

// --- plain text ------------------------------------------------------------
const text = renderText(facts)
assert.match(text, /^任务完成/mu)
assert.match(text, /工作区 {3}个人本地RAG对话系统开发/u, 'labels are padded to one column')
assert.match(text, /会话 ID {2}session-abc/u)
assert.match(text, /对话 {5}<script>/u, 'ASCII label pads by cell width')
assert.match(text, /最近输出\n─{46}\n第一行输出\n第二行   输出\n\n第四行输出\n─{46}/u)
assert.match(text, /DSH 任务提醒助手/u)
assert.doesNotMatch(text, /<div|<table/iu, 'the text part carries no markup')

// The CJK label "工作区" is 6 cells and "会话 ID" is 7, so padding must align.
const labels = text.split('\n').filter(line => /^(工作区|目录|对话|会话 ID|时间)/u.test(line))
const columns = labels.map(line => {
  const match = /^(工作区|目录|对话|会话 ID|时间)( +)/u.exec(line)
  const width = [...match[1]].reduce((sum, ch) => sum + (/[\u4E00-\u9FFF]/u.test(ch) ? 2 : 1), 0)
  return width + match[2].length
})
assert.equal(new Set(columns).size, 1, 'every value must start in the same column')

// --- HTML ------------------------------------------------------------------
const html = renderHtml(facts)
assert.match(html, /<!|<div/u)
assert.doesNotMatch(html, /<script>alert/u, 'the title must be escaped')
assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u)
assert.match(html, /任务完成/u)
assert.match(html, /border-radius:12px/u)
assert.match(html, /第一行输出<br>第二行   输出<br><br>第四行输出/u, 'breaks are markup, not CSS')
assert.doesNotMatch(html, /white-space:pre-wrap/u, 'pre-wrap is ignored by the Word engine')
assert.doesNotMatch(html, /<img|<script |onerror=/iu, 'no images or scripts in the mail')

// A waiting mail uses the brand-blue tone, a failure the red one.
assert.match(renderHtml({ ...facts, kind: 'waiting-answer', label: '任务在等你回答' }), new RegExp(KIND_TONES['waiting-answer'].bar, 'u'))
assert.match(renderHtml({ ...facts, kind: 'failed', label: '任务出错中止' }), new RegExp(KIND_TONES.failed.bar, 'u'))
assert.match(renderHtml({ ...facts, kind: 'mystery', label: '未知' }), new RegExp(KIND_TONES.ended.bar, 'u'), 'unknown kinds fall back')

// Empty excerpt and no extra line still render.
const bare = renderHtml({ ...facts, excerpt: '', extra: '', path: '' })
assert.match(bare, /这一轮没有产生可展示的文字输出/u)
assert.doesNotMatch(bare, /目录/u, 'an empty path drops its row')

// --- escaping --------------------------------------------------------------
assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;')
assert.equal(escapeHtml(undefined), '')

console.log('render self-check ok')