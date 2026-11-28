'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require('node:path').join(__dirname, '../public/app.js'), 'utf8');
const code = source.slice(source.indexOf('/* ---------------- 批注 ---------------- */'), source.indexOf('/* ---------------- 单条笔记模式'));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function harness() {
  const requests = [], messages = [], buttons = [];
  let badge = null, reminders = 0, bootstraps = 0;
  const document = { activeElement: null, createElement: () => ({ dataset: {}, remove() { badge = null; } }) };
  const input = { value: '', focuses: 0, focus() { this.focuses++; document.activeElement = this; } }, send = {};
  const head = { querySelector: () => ({}), insertBefore(el) { badge = el; } };
  const list = { html: '', closest: () => card, querySelectorAll: () => buttons,
    set innerHTML(value) { this.html = value; buttons.length = 0; for (const match of value.matchAll(/data-cid="(\d+)"/g)) {
      const item = { dataset: { cid: match[1] }, remove() { this.removed = true; } };
      const b = { item, closest: () => item }; buttons.push(b);
    } }, get innerHTML() { return this.html; } };
  const box = { hidden: true, querySelector: (s) => s === 'input' ? input : s === '.comment-list' ? list : send };
  const card = { dataset: { id: '1' }, isConnected: true, querySelector: (s) => s === '.comment-box' ? box : s === '.memo-comment-count' ? badge : s === '.memo-head' ? head : null };
  const state = { memos: [{ id: 1, comments: 0 }] };
  const ctx = vm.createContext({ document, state, card, toast: (s) => messages.push(s), escapeHtml: (s) => String(s).replaceAll('<', '&lt;'), fmtTime: String, fmtRemind: String,
    api(url, opts) { const d = deferred(); requests.push({ ...d, url, opts }); return d.promise; },
    refreshReminderCount: async () => { reminders++; }, refreshBootstrap: async () => { bootstraps++; },
  });
  vm.runInContext(code, ctx);
  return { requests, messages, input, send, list, box, card, document, state, buttons, badge: () => badge, reminders: () => reminders, bootstraps: () => bootstraps,
    run: (s) => vm.runInContext(s, ctx), delete: (b) => b.onclick({ target: b }) };
}
const comment = (id, content = 'text') => ({ id, content, created_at: 1 });
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
test('newest load owns list and count; stale success and failure are ignored', async () => {
  const h = harness(); const old = h.run('loadComments(card)'), latest = h.run('loadComments(card)');
  h.requests[1].resolve({ comments: [comment(2, 'new')] }); await latest;
  h.requests[0].resolve({ comments: [] }); await old;
  assert.match(h.list.innerHTML, /new/); assert.equal(h.state.memos[0].comments, 1); assert.equal(h.badge().textContent, '✎ 1');
  const failed = h.run('loadComments(card)'), current = h.run('loadComments(card)');
  h.requests[3].resolve({ comments: [] }); await current; h.requests[2].reject(Error('old failure')); await failed;
  assert.match(h.list.innerHTML, /还没有批注/); assert.equal(h.badge(), null);
});
test('open focuses immediately; close, focus elsewhere and detached cards cannot be refocused after load', async () => {
  const h = harness(), pending = h.run('toggleCommentBox(card)');
  assert.equal(h.input.focuses, 1); const elsewhere = {}; h.document.activeElement = elsewhere;
  await h.run('toggleCommentBox(card)'); h.requests[0].resolve({ comments: [] }); await pending;
  assert.equal(h.box.hidden, true); assert.equal(h.document.activeElement, elsewhere); assert.equal(h.input.focuses, 1);
  h.card.isConnected = false; const detached = h.run('toggleCommentBox(card)'); h.requests[1].resolve({ comments: [comment(1)] }); await detached;
  assert.equal(h.input.focuses, 1); assert.equal(h.state.memos[0].comments, 0);
});
test('send locks duplicates, preserves replacement draft, updates badge and reminders despite reload failure', async () => {
  const h = harness(); h.input.value = 'old'; const pending = h.run('sendComment(card)'); await h.run('sendComment(card)');
  assert.equal(h.requests.length, 1); assert.equal(h.send.disabled, true); h.input.value = 'new';
  h.requests[0].resolve({ memo: { comments: 1 } }); await flush();
  assert.equal(h.badge().textContent, '✎ 1'); assert.equal(h.state.memos[0].comments, 1); assert.equal(h.reminders(), 1);
  h.requests[1].reject(Error('<offline>')); await pending;
  assert.equal(h.input.value, 'new'); assert.equal(h.send.disabled, false); assert.match(h.list.innerHTML, /批注加载失败.*&lt;offline>/);
  assert.deepEqual(h.messages, ['批注已保存']);
});
test('failed send preserves input and unlocks retry; successful retry clears only unchanged draft', async () => {
  const h = harness(); h.input.value = 'draft'; const pending = h.run('sendComment(card)'); h.requests[0].reject(Error('offline')); await pending;
  assert.equal(h.input.value, 'draft'); assert.equal(h.send.disabled, false); assert.match(h.messages[0], /批注保存失败/);
  const retry = h.run('sendComment(card)'); h.requests[1].resolve({ memo: { comments: 1 } }); await flush(); h.requests[2].resolve({ comments: [comment(1)] }); await retry;
  assert.equal(h.input.value, '');
});
test('delete locks across rerendered buttons, failure retains item/count and permits retry', async () => {
  const h = harness(); h.run('syncCommentCount(card, 1); renderComments(card.querySelector(".comment-box").querySelector(".comment-list"), [{id:1,content:"x"}])');
  const b = h.buttons[0], pending = h.delete(b); await h.delete(b);
  h.run('renderComments(card.querySelector(".comment-box").querySelector(".comment-list"), [{id:1,content:"x"}])');
  await h.delete(h.buttons[0]); assert.equal(h.requests.length, 1);
  h.requests[0].reject(Error('offline')); await pending;
  assert.equal(b.disabled, false); assert.equal(b.item.removed, undefined); assert.equal(h.state.memos[0].comments, 1); assert.match(h.messages[0], /批注删除失败/);
  const retry = h.delete(h.buttons[0]); h.requests[1].resolve({}); await flush();
  assert.equal(h.badge(), null); assert.equal(h.state.memos[0].comments, 0); assert.equal(h.reminders(), 1); assert.equal(h.bootstraps(), 1);
  h.requests[2].reject(Error('reload')); await retry; assert.equal(h.messages.length, 1); assert.match(h.list.innerHTML, /批注加载失败/);
});
test('mutation invalidates older load even when post-mutation reload fails', async () => {
  const h = harness(); const old = h.run('loadComments(card)'); h.input.value = 'draft'; const saved = h.run('sendComment(card)');
  h.requests[1].resolve({ memo: { comments: 1 } }); await flush(); h.requests[2].reject(Error('reload')); await saved;
  h.requests[0].resolve({ comments: [] }); await old;
  assert.equal(h.state.memos[0].comments, 1); assert.match(h.list.innerHTML, /批注加载失败/);
});
