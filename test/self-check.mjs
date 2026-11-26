import assert from 'node:assert/strict'

import { classifyTurnEnd, describeQuestion, parseRecipients } from '../src/index.js'

assert.deepEqual(parseRecipients('a@x.com, b@y.com;c@z.com\n d@w.com'), ['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com'])
assert.deepEqual(parseRecipients(''), [])
assert.deepEqual(parseRecipients(undefined), [])

assert.equal(classifyTurnEnd({ kind: 'completed' }).kind, 'completed')
assert.equal(classifyTurnEnd({ kind: 'error', error: { message: 'x', code: 'UNKNOWN' } }).kind, 'failed')
assert.equal(classifyTurnEnd({ kind: 'max-tokens' }).kind, 'max-tokens')
assert.equal(classifyTurnEnd({ kind: 'interrupted' }).kind, 'interrupted')
assert.equal(classifyTurnEnd({ kind: 'blocked' }).kind, 'blocked')
assert.equal(classifyTurnEnd({ kind: 'forked' }).kind, 'forked')
assert.equal(classifyTurnEnd({ kind: 'aborted', reason: { kind: 'user' } }).kind, 'stopped')
assert.equal(classifyTurnEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'policy' } }).kind, 'stopped')
assert.equal(classifyTurnEnd({ kind: 'aborted', reason: { kind: 'legacy' } }).kind, 'stopped')
assert.equal(classifyTurnEnd(undefined).kind, 'ended')

// --- question formatting ---------------------------------------------------
assert.equal(
  describeQuestion('{"questions":[{"header":"确认","question":"要现在合并吗？","options":[{"label":"合并"},{"label":"再等等"}]}]}'),
  '要现在合并吗？（可选：合并 / 再等等）',
)
assert.equal(
  describeQuestion('{"questions":[{"question":"第一个"},{"question":"第二个"}]}'),
  '第一个\n第二个',
)
assert.equal(describeQuestion('{"questions":[]}'), '任务提了一个问题，请回到这条对话作答。')
assert.equal(describeQuestion('not json'), '', 'unparseable arguments produce no line rather than raw JSON')
assert.equal(describeQuestion(undefined), '')
assert.doesNotMatch(describeQuestion('{"questions":[{"question":"q"}]}'), /[{}]|[|[]/u, 'no JSON punctuation leaks through')

console.log('task-alerts self-check ok')