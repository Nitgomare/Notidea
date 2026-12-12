'use strict';
// node --test tools/ai-context-test.js
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'notidea-ai-'));
process.env.NOTIDEA_TEST_DIR = dir;
const db = require('../db');
const llm = require('../llm');
const { buildVars, scopeSummary } = require('../lib/ai-context');
after(() => {
  db.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('single insight excludes unrelated recent notes', () => {
  const memo = db.createMemo('current');
  db.createMemo('unrelated');
  const vars = buildVars('insight', { memoId: memo.id });
  const prompt = llm.buildMessages('insight', vars)[1].content;
  assert.match(prompt, /current/);
  assert.doesNotMatch(prompt, /unrelated/);
  assert.deepEqual(vars.memoIds, [memo.id]);
});

test('scope preview, actual evidence and numbered sources agree', () => {
  db.createMemo('expired #study', { createdAt: Date.now() - 40 * 86400000 });
  const a = db.createMemo('#study ' + 'a'.repeat(26000));
  const b = db.createMemo('second #study');
  const query = { scope: { days: 7, tag: 'study' }, focus: 'reading' };
  assert.equal(scopeSummary(query).count, 2);
  const vars = buildVars('insight', query);
  assert.deepEqual(vars.memoIds, [a.id, b.id]);
  assert.match(vars.memos, /\[2\].*second/);
  assert.doesNotMatch(vars.memos, /expired|unrelated/);
  const tasks = llm.listInsights();
  for (const id of ['default', 'changes', 'connections', 'decisions', 'open-loops', 'questions']) {
    assert.ok(tasks.some(t => t.id === id));
    const [system, user] = llm.buildMessages('insights/' + id, vars);
    assert.match(system.content, /材料编号/);
    assert.match(user.content, /reading/);
    assert.match(user.content, /second/);
  }
  assert.throws(() => buildVars('insight', { scope: { tag: 'empty' } }), /没有笔记/);
});

test('week starts on local Monday and day labels use local midnight', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 5, 2, 0, 10).getTime() });
  db.createMemo('sunday', { createdAt: new Date(2025, 5, 1, 23, 59).getTime() });
  db.createMemo('monday');
  const week = buildVars('weekly-summary', {});
  assert.equal(week.range, '2025-06-02 至 2025-06-02');
  assert.doesNotMatch(week.memos, /sunday/);
  assert.match(week.memos, /monday/);
  assert.equal(buildVars('daily-review', {}).date, '2025-06-02');
});

test('annual review samples both ends of a long year', () => {
  for (let i = 0; i < 170; i++) db.createMemo('entry-' + i, { createdAt: new Date(2023, 0, i + 1).getTime() });
  const vars = buildVars('report-year', { year: 2023 });
  assert.match(vars.memos, /entry-0/);
  assert.match(vars.memos, /entry-169/);
  assert.equal(vars.count, 170);
});

test('chat searches only the question and handles punctuation literally', () => {
  db.createMemo('红色风筝');
  const vars = buildVars('ask', { question: '风筝？ "(*', history: 'unrelated' });
  assert.match(vars.context, /红色风筝/);
  assert.doesNotMatch(vars.context, /unrelated/);
  assert.equal(vars.history, 'unrelated');
});

test('legacy insights remain available after many conversations', () => {
  db.saveAiNote({ kind: 'insights/values', content: 'old' });
  for (let i = 0; i < 201; i++) db.saveAiNote({ kind: 'ask', content: 'reply' });
  assert.equal(db.listAiNotes(30, true)[0].content, 'old');
  assert.equal(llm.retiredInsights.values, '价值澄清');
});
