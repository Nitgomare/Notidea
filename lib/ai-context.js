'use strict';
const dbm = require('../db');

const fmtDate = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const dayStart = (offsetDays = 0) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.setDate(d.getDate() + offsetDays);
};

// 保留时间跨度，两端都能进入长周期回顾。长记录共用字符预算。
function excerpts(memos, limit = 150) {
  const picked = memos.length <= limit ? memos : Array.from({ length: limit },
    (_, i) => memos[Math.round(i * (memos.length - 1) / (limit - 1))]);
  if (!picked.length) return '';
  let remaining = 24000;
  let budget = 0;
  const sizes = picked.map(m => m.content.length).sort((a, b) => a - b);
  for (const [i, size] of sizes.entries()) {
    budget = Math.floor(remaining / (sizes.length - i));
    if (size > budget) break;
    remaining -= size;
  }
  return picked.map((m, i) => {
    const text = m.content.length > budget ? m.content.slice(0, budget) + '…' : m.content;
    return '[' + (i + 1) + '] ' + fmtDate(m.created_at) + ' ' + text;
  }).join('\n\n');
}

function insightScope({ scope = {} } = {}) {
  const tag = String(scope.tag || '');
  const days = Math.max(0, Math.floor(Number(scope.days) || 0));
  const limit = Math.min(400, Math.max(1, Math.floor(Number(scope.limit) || 150)));
  const memos = dbm.listMemos({
    tag, since: days ? dayStart(1 - days) : undefined, until: dayStart(1),
    order: 'recent', limit: limit + 1,
  });
  const picked = memos.slice(0, limit).reverse();
  const range = [days ? '最近 ' + days + ' 天' : '不限时间', tag && '#' + tag,
    memos.length > limit && '仅最近 ' + limit + ' 条'].filter(Boolean).join(' · ');
  return { picked, range, tag, days, tags: new Set(picked.flatMap(m => m.tags)).size };
}

function scopeSummary(body = {}) {
  const s = insightScope(body);
  const dates = new Set(s.picked.map((m) => new Date(m.created_at).toDateString()));
  return {
    count: s.picked.length,
    tags: s.tags,
    days: dates.size,
    range: s.range,
    scope: { tag: s.tag, days: s.days },
  };
}

/** 依据 kind 组装提示词变量 */
function reportRange(kind, body) {
  const now = new Date();
  if (kind === 'report-month') {
    const y = Number(body.year) || now.getFullYear();
    const m = Number(body.month) || now.getMonth() + 1;
    const from = new Date(y, m - 1, 1).getTime();
    const to = new Date(y, m, 1).getTime();
    return { from, to, label: y + ' 年 ' + m + ' 月' };
  }
  const y = Number(body.year) || now.getFullYear();
  return { from: new Date(y, 0, 1).getTime(), to: new Date(y + 1, 0, 1).getTime(), label: y + ' 年' };
}

function buildVars(kind, body) {
  const today = fmtDate(Date.now()).slice(0, 10);
  if (kind === 'insight') {
    if (body.memoId) {
      const memo = dbm.getMemo(Number(body.memoId));
      if (!memo) throw new Error('笔记不存在');
      return { content: memo.content, created_at: fmtDate(memo.created_at), memoIds: [memo.id] };
    }
    const s = insightScope(body);
    if (!s.picked.length) throw new Error('这个范围里还没有笔记');
    return {
      count: s.picked.length, range: s.range, tags: s.tags,
      focus: String(body.focus || '').trim().slice(0, 240),
      memos: excerpts(s.picked, s.picked.length), memoIds: s.picked.map(m => m.id),
    };
  }
  if (kind === 'daily-review' || kind === 'weekly-summary') {
    const weekly = kind === 'weekly-summary';
    const start = dayStart(weekly ? -((new Date().getDay() + 6) % 7) : 0);
    const memos = dbm.memosBetween(start, dayStart(1));
    if (!memos.length) throw new Error((weekly ? '本周' : '今天') + '还没有笔记');
    return { date: today, range: fmtDate(start).slice(0, 10) + ' 至 ' + today, memos: excerpts(memos) };
  }
  if (kind === 'random-walk') {
    const memos = dbm.randomMemos(5);
    if (!memos.length) throw new Error('还没有笔记');
    return { memos: excerpts(memos) };
  }
  if (kind === 'tag-suggest') {
    // 草稿还没保存，前端只传 content；兼容旧的 memoId 调用
    const memo = body.memoId ? dbm.getMemo(Number(body.memoId)) : null;
    const content = String(body.content || (memo && memo.content) || '').trim();
    if (!content) throw new Error('笔记内容为空');
    return { content, tags: dbm.listTags().slice(0, 40).map((t) => '#' + t.name).join(' ') || '（暂无）' };
  }
  if (kind === 'report-month' || kind === 'report-year') {
    const { from, to, label } = reportRange(kind, body);
    const memos = dbm.memosBetween(from, to);
    if (!memos.length) throw new Error(label + '还没有笔记');
    return { label, count: memos.length, memos: excerpts(memos) };
  }
  if (kind === 'ask') {
    const q = String(body.question || '').trim();
    if (!q) throw new Error('问题为空');
    const hits = dbm.searchForChat(q);
    const context = hits.length || body.history ? hits : dbm.listMemos({ limit: 10, order: 'recent' });
    return { question: q, history: String(body.history || '').slice(-12000), context: excerpts(context) || '（本次未找到匹配的笔记）' };
  }
  throw new Error('未知的 AI 技能: ' + kind);
}

module.exports = { buildVars, scopeSummary };
