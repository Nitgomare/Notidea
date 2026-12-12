'use strict';

const $ = (sel) => document.querySelector(sel);
const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || 'HTTP ' + res.status);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
};

const state = {
  filter: { type: 'all' },
  has: '',
  memos: [],
  offset: 0,
  limit: 30,
  hasMore: false,
  search: '',
  tags: [],
  tagTree: [],
  heatmap: {},
  stats: { total: 0, today: 0, days: 0, tags: 0 },
  llm: { hasKey: false },
  tagSort: 'count',
  tagSearch: '',
  collapsed: {},
  pendingFiles: [],
  aiText: '',
  heatMonth: null,
  // 默认折叠；只有用户明确展开过（存了 '1'）才展开
  subnavOpen: false, // 每次启动默认收起
  // 视图：排序 / 来源 / 搜索筛选
  view: { order: '', source: '', since: 0, until: 0, range: '', tagMode: '', tag: '', fhas: [], onThisDay: false },
  selecting: false,
  selected: new Set(),
};

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('out');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('out');
    toastTimer = setTimeout(() => { el.hidden = true; el.classList.remove('out'); }, 250);
  }, 2200);
}

/* 动效辅助：重放一个一次性动画类 */
function replayClass(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}
let bornMemoId = null;

const pad = (n) => String(n).padStart(2, '0');
const pad2 = pad;
const fmtTime = (ms) => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
function dayLabel(ms) {
  const k = dayKey(ms);
  if (k === dayKey(Date.now())) return '今天';
  if (k === dayKey(Date.now() - 86400000)) return '昨天';
  const d = new Date(ms);
  return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
}

/* ---------------- 文本渲染 ---------------- */
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 先转义，再处理 #标签 / [[链接]] / 粗体 / 行内代码 / URL；不把用户内容当 HTML 执行 */
function renderContent(text, highlight = '') {
  // 按原文一次匹配，避免标签或高亮规则再次改写链接属性。
  const tokens = /\[\[([^\]\n]+)\]\]|(https?:\/\/[^\s<>"]+)|`([^`]+)`|\*\*([^*]+)\*\*|#([^<>\s#，。！？、；：,.!?;:()（）\[\]【】"'“”‘’]+)/g;
  let html = '', offset = 0;
  for (const m of String(text).matchAll(tokens)) {
    html += escapeHtml(text.slice(offset, m.index));
    const [, link, url, code, bold, tag] = m;
    if (link) {
      const target = escapeHtml(link.trim());
      html += '<span class="wikilink" data-target="' + target + '">' + target + '</span>';
    } else if (url) html += '<a href="' + escapeHtml(url) + '" target="_blank" rel="noreferrer">' + escapeHtml(url) + '</a>';
    else if (code) html += '<code>' + escapeHtml(code) + '</code>';
    else if (bold) html += '<strong>' + escapeHtml(bold) + '</strong>';
    else html += '<span class="tag" data-tag="' + escapeHtml(tag) + '">#' + escapeHtml(tag) + '</span>';
    offset = m.index + m[0].length;
  }
  html += escapeHtml(text.slice(offset));
  if (highlight) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const match = new RegExp('(' + highlight.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
    for (const node of nodes) {
      const parts = node.data.split(match);
      if (parts.length > 1) node.replaceWith(...parts.map((part, i) => {
        if (!(i % 2)) return part;
        const mark = document.createElement('mark');
        mark.textContent = part;
        return mark;
      }));
    }
    html = template.innerHTML;
  }
  return html;
}

/* ---------------- Markdown 渲染（AI 输出用） ----------------
   先整体转义，再按行组装块级结构；行内只认 **粗体** / *斜体* / `代码` / 链接 / #标签 */
function inlineMd(text) {
  let s = escapeHtml(text);
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/(https?:\/\/[^\s<>"]+)/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>');
  s = s.replace(/#([^<>\s#，。！？、；：,.!?;:()（）\[\]【】]+)/g, '<span class="tag" data-tag="$1">#$1</span>');
  return s;
}

function renderMarkdown(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let list = '';
  let inCode = false;
  let codeBuf = [];
  const closeList = () => { if (list) { out.push('</' + list + '>'); list = ''; } };
  const flushCode = () => { out.push('<pre><code>' + escapeHtml(codeBuf.join('\n')) + '</code></pre>'); codeBuf = []; };
  const cellsOf = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(line)) {
      closeList();
      if (inCode) { flushCode(); inCode = false; } else { inCode = true; }
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }
    if (!line.trim()) { closeList(); continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      closeList();
      const lv = Math.min(m[1].length, 4);
      out.push('<h' + lv + '>' + inlineMd(m[2]) + '</h' + lv + '>');
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { closeList(); out.push('<hr>'); continue; }
    if ((m = line.match(/^\s*>\s?(.*)$/))) { closeList(); out.push('<blockquote>' + inlineMd(m[1]) + '</blockquote>'); continue; }
    // 表格：| a | b |  紧跟一行 | --- | --- |
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const sep = (lines[i + 1] || '').trim();
      if (/^\|?[\s:|-]+\|?$/.test(sep) && sep.indexOf('-') >= 0) {
        closeList();
        const head = cellsOf(line);
        let html = '<table><thead><tr>' + head.map((c) => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          html += '<tr>' + cellsOf(lines[i]).map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>';
          i++;
        }
        i--;
        out.push(html + '</tbody></table>');
        continue;
      }
    }
    if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) {
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push('<li>' + inlineMd(m[1]) + '</li>');
      continue;
    }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push('<li>' + inlineMd(m[1]) + '</li>');
      continue;
    }
    closeList();
    out.push('<p>' + inlineMd(line) + '</p>');
  }
  closeList();
  if (inCode && codeBuf.length) flushCode();
  return out.join('\n');
}

/** 流式输出时按 60ms 节流重绘，避免每个 delta 都全量渲染 */
function makeMdPainter(el) {
  let last = 0;
  return function paint(text, force) {
    const now = Date.now();
    if (!force && now - last < 60) return;
    last = now;
    el.innerHTML = renderMarkdown(text);
    el.scrollTop = el.scrollHeight;
  };
}

/* ---------------- 热力图（按周列，按周列：7 行 × N 周，底部月份） ---------------- */
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const HEAT_WEEKS = 10;
let heatLoadedDays = 154;

function heatMonthStart() {
  if (state.heatOffset == null) state.heatOffset = 0;
  return state.heatOffset;
}

function showHeatTip(cell, x, y) {
  const tip = $('#heat-tip');
  tip.innerHTML = '<b>' + cell.n + '</b> 条笔记 · ' + cell.label;
  tip.hidden = false;
  const rect = tip.getBoundingClientRect();
  const left = Math.min(Math.max(8, x - rect.width / 2), window.innerWidth - rect.width - 8);
  tip.style.left = left + 'px';
  tip.style.top = Math.max(8, y - rect.height - 12) + 'px';
  tip.classList.add('show');
}

function hideHeatTip() {
  const tip = $('#heat-tip');
  tip.classList.remove('show');
  tip.hidden = true;
}

function heatRange() {
  const offset = heatMonthStart();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const mondayIdx = (today.getDay() + 6) % 7;
  const lastMonday = new Date(today); lastMonday.setDate(today.getDate() - mondayIdx - offset * HEAT_WEEKS * 7);
  const start = new Date(lastMonday); start.setDate(lastMonday.getDate() - (HEAT_WEEKS - 1) * 7);
  return { start, today };
}

async function ensureHeatData() {
  const { start } = heatRange();
  const need = Math.ceil((Date.now() - start.getTime()) / 86400000) + 1;
  if (need <= heatLoadedDays) return;
  const days = Math.min(400, need + 7 * HEAT_WEEKS);
  try {
    const { heatmap } = await api('/api/heatmap?days=' + days);
    state.heatmap = Object.assign({}, heatmap, state.heatmap);
    heatLoadedDays = days;
  } catch (e) { /* 忽略，按已有数据画 */ }
}

function renderHeatmap() {
  const grid = $('#heat-grid');
  const months = $('#heat-months');
  const { start, today } = heatRange();
  const todayKey = dayKey(today.getTime());
  const max = Math.max(1, ...Object.values(state.heatmap));
  grid.innerHTML = '';
  grid.style.setProperty('--weeks', HEAT_WEEKS);
  if (months) { months.innerHTML = ''; months.style.setProperty('--weeks', HEAT_WEEKS); }

  let lastMonth = -1;
  for (let w = 0; w < HEAT_WEEKS; w++) {
    for (let r = 0; r < 7; r++) {
      const d = new Date(start); d.setDate(start.getDate() + w * 7 + r);
      const key = dayKey(d.getTime());
      const n = state.heatmap[key] || 0;
      const cell = document.createElement('div');
      cell.className = 'heat-cell day';
      cell.style.setProperty('--i', w * 7 + r);
      if (n > 0) cell.classList.add('l' + Math.min(4, 1 + Math.floor((n / max) * 3.999)));
      if (key === todayKey) cell.classList.add('today');
      if (key > todayKey) cell.classList.add('future');
      if (key === state.filter.value && state.filter.type === 'day') cell.classList.add('picked');
      cell.dataset.key = key;
      cell.dataset.n = n;
      cell.dataset.label = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 周' + WEEK_LABELS[r];
      grid.appendChild(cell);
      // 月份标签：该列包含某月 1 号，或第一列
      if (months && r === 0) {
        const colEnd = new Date(d); colEnd.setDate(d.getDate() + 6);
        const m = (w === 0) ? d.getMonth() : (colEnd.getDate() <= 7 ? colEnd.getMonth() : -1);
        if (m !== -1 && m !== lastMonth) {
          const lab = document.createElement('span');
          lab.textContent = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'][m] + '月';
          lab.style.gridColumn = (w + 1) + ' / span 3';
          months.appendChild(lab);
          lastMonth = m;
        }
      }
    }
  }
  const end = new Date(start); end.setDate(start.getDate() + HEAT_WEEKS * 7 - 1);
  const fmt = (x) => (x.getMonth() + 1) + '.' + x.getDate();
  $('#heat-month').textContent = (start.getFullYear() !== today.getFullYear() ? start.getFullYear() + ' · ' : '') + fmt(start) + ' – ' + fmt(end > today ? today : end);
  $('#heat-next').disabled = heatMonthStart() === 0;
}

function resetHeatHover() {
  $('#heat-grid').querySelectorAll('.heat-cell').forEach((cell) => {
    cell.style.removeProperty('--heat-scale');
    cell.classList.remove('heat-hover');
  });
}
$('#heat-grid').addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') return;
  const grid = e.currentTarget;
  const bounds = grid.getBoundingClientRect();
  const css = getComputedStyle(grid);
  const gapX = parseFloat(css.columnGap) || 0, gapY = parseFloat(css.rowGap) || 0;
  const width = (grid.clientWidth - (HEAT_WEEKS - 1) * gapX) / HEAT_WEEKS;
  const height = (grid.clientHeight - parseFloat(css.paddingBottom || 0) - 6 * gapY) / 7;
  const col = Math.max(0, Math.min(HEAT_WEEKS - 1, Math.floor((e.clientX - bounds.left) / (width + gapX))));
  const row = Math.max(0, Math.min(6, Math.floor((e.clientY - bounds.top) / (height + gapY))));
  [...grid.children].forEach((cell, index) => {
    const dx = Math.abs(Math.floor(index / 7) - col), dy = Math.abs(index % 7 - row);
    const center = dx === 0 && dy === 0;
    const scale = center ? 1.55 : Math.max(dx, dy) === 1 ? (dx && dy ? .85 : .72) : 1;
    cell.style.setProperty('--heat-scale', scale);
    cell.classList.toggle('heat-hover', center);
  });
});
$('#heat-grid').addEventListener('pointerleave', resetHeatHover);
$('#heat').addEventListener('mouseover', (e) => {
  const cell = e.target.closest('.heat-cell.day');
  if (!cell) return;
  const r = cell.getBoundingClientRect();
  showHeatTip({ n: Number(cell.dataset.n) || 0, label: cell.dataset.label }, r.left + r.width / 2, r.top);
});
$('#heat').addEventListener('mouseout', (e) => {
  if (e.target.closest('.heat-cell.day')) hideHeatTip();
});
$('#heat').addEventListener('click', async (e) => {
  const btn = e.target.closest('#heat-prev, #heat-next');
  if (btn) {
    const delta = btn.id === 'heat-prev' ? 1 : -1;
    state.heatOffset = Math.max(0, heatMonthStart() + delta);
    hideHeatTip();
    await ensureHeatData();
    const grid = $('#heat-grid');
    grid.classList.remove('slide-l', 'slide-r');
    void grid.offsetWidth;
    grid.classList.add(delta > 0 ? 'slide-r' : 'slide-l');
    renderHeatmap();
    return;
  }
  const cell = e.target.closest('.heat-cell.day');
  if (!cell || cell.classList.contains('future')) return;
  hideHeatTip();
  setFilter({ type: 'day', value: cell.dataset.key });
});


/* ---------------- 标签树 ---------------- */
function buildTreeView() {
  const q = state.tagSearch.trim().toLowerCase();
  const walk = (nodes, depth) => {
    const out = [];
    for (const n of nodes) {
      const kids = walk(n.children || [], depth + 1);
      const hit = !q || n.name.toLowerCase().includes(q) || kids.length > 0;
      if (!hit) continue;
      out.push({ node: n, depth, kids });
    }
    return out;
  };
  return walk(state.tagTree, 0);
}

// 同一标签在正文和侧栏共用颜色，子标签沿用父标签的颜色。
function tagTone(name) {
  let hash = 0;
  for (const ch of name.split('/')[0]) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return ['iris', 'jade', 'rose', 'blue', 'amber', 'plum'][hash % 6];
}

function tagRow(node, depth) {
  const el = document.createElement('div');
  el.className = 'tag-row';
  el.dataset.name = node.name;
  el.dataset.tone = tagTone(node.name);
  const hasKids = (node.children || []).length > 0;
  const isClosed = state.collapsed[node.name];
  el.innerHTML =
    '<span class="tag-caret">' + (hasKids ? (isClosed ? '▸' : '▾') : '') + '</span>' +
    '<span class="tag-ico">' + (node.icon || (node.pinned ? '📌' : '')) + '</span>' +
    '<span class="tag-name">' + escapeHtml(node.label || node.name) + '</span>' +
    '<span class="tag-count">' + (node.count || 0) + '</span>' +
    '<button class="tag-more" title="标签操作">⋯</button>';
  el.style.paddingLeft = 6 + depth * 12 + 'px';
  if (state.filter.type === 'tag' && state.filter.value === node.name) el.classList.add('active');
  el.querySelector('.tag-name').onclick = (e) => { e.stopPropagation(); setFilter({ type: 'tag', value: node.name }); };
  el.querySelector('.tag-caret').onclick = (e) => {
    e.stopPropagation();
    if (!hasKids) return;
    state.collapsed[node.name] = !isClosed;
    renderTags();
  };
  el.querySelector('.tag-more').onclick = (e) => { e.stopPropagation(); openTagMenu(e.currentTarget, node); };
  return el;
}

function renderTagNodes(nodes, depth, container) {
  for (const item of nodes) {
    container.appendChild(tagRow(item.node, depth));
    if ((item.node.children || []).length && !state.collapsed[item.node.name]) {
      renderTagNodes(item.kids, depth + 1, container);
    }
  }
}

function renderTags() {
  const box = $('#tag-list');
  box.innerHTML = '';
  $('#stat-tags').textContent = state.tags.length;
  const rows = buildTreeView();
  if (!rows.length) {
    box.innerHTML = '<div class="muted small" style="padding:6px 9px">' + (state.tagSearch ? '没有匹配的标签' : '还没有标签') + '</div>';
    return;
  }
  renderTagNodes(rows, 0, box);
}

/* ---------------- 标签操作菜单 ---------------- */
let menuTag = null;
function openTagMenu(anchor, node) {
  menuTag = node;
  const menu = $('#tag-menu');
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const pinBtn = menu.querySelector('[data-act="pin"]');
  pinBtn.textContent = node.pinned ? '取消置顶' : '置顶';
  // 小窗口下放不下就往上翻，并夹在视口内
  const mw = menu.offsetWidth || 190;
  const mh = menu.offsetHeight || 220;
  const vh = window.innerHeight;
  let left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
  let top = r.bottom + 6;
  if (top + mh > vh - 8) top = r.top - mh - 6 >= 8 ? r.top - mh - 6 : Math.max(8, vh - mh - 8);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

document.addEventListener('click', (e) => {
  const menu = $('#tag-menu');
  if (!menu.hidden && !menu.contains(e.target) && !e.target.closest('.tag-more')) menu.hidden = true;
});

$('#tag-menu').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn || !menuTag) return;
  const act = btn.dataset.act;
  const node = menuTag;
  $('#tag-menu').hidden = true;
  try {
    if (act === 'pin') {
      const r = await api('/api/tags/meta', { method: 'POST', body: { name: node.name, pinned: !node.pinned } });
      applyTags(r);
      toast(node.pinned ? '已取消置顶' : '已置顶');
    } else if (act === 'copy') {
      await navigator.clipboard.writeText('#' + node.name);
      toast('已复制 #' + node.name);
    } else if (act === 'edit') {
      openTagEdit(node);
    } else if (act === 'move') {
      openTagEdit(node, true);
    } else if (act === 'delete') {
      if (!confirm('删除标签 #' + node.name + '？\n正文里的这个标签也会被去掉，笔记本身保留。')) return;
      const r = await api('/api/tags/delete', { method: 'POST', body: { name: node.name } });
      applyTags(r);
      if (state.filter.type === 'tag' && state.filter.value.startsWith(node.name)) setFilter({ type: 'all' });
      await loadMemos();
      toast('标签已删除');
    }
  } catch (err) { toast(err.message); }
});

function applyTags(r) {
  if (r.tags) state.tags = r.tags;
  if (r.tagTree) state.tagTree = r.tagTree;
  if (r.stats) state.stats = r.stats;
  if (r.heatmap) state.heatmap = r.heatmap;
  renderTags();
  renderHeatmap();
  renderStats();
}

let editingTag = null;
function openTagEdit(node, focusMove = false) {
  editingTag = node;
  $('#te-name').value = node.name;
  $('#te-icon').value = node.icon || '';
  const sel = $('#te-parent');
  sel.innerHTML = '<option value="">（顶层）</option>';
  for (const t of state.tags) {
    if (t.name === node.name || t.name.startsWith(node.name + '/')) continue;
    const o = document.createElement('option');
    o.value = t.name;
    o.textContent = t.name;
    sel.appendChild(o);
  }
  const cut = node.name.lastIndexOf('/');
  sel.value = focusMove ? '' : (cut > 0 ? node.name.slice(0, cut) : '');
  $('#te-note').textContent = focusMove ? '选一个父标签，整个分支会移过去' : '改名会同时改写所有笔记里的 #标签';
  $('#tag-edit').showModal();
  if (focusMove) sel.focus();
}

let tagSaving = false;
$('#tag-edit form').onsubmit = async (e) => {
  e.preventDefault();
  if (!editingTag || tagSaving) return;
  const name = $('#te-name').value.trim().replace(/^#/, '');
  const icon = $('#te-icon').value.trim();
  const parent = $('#te-parent').value;
  if (!name) { e.preventDefault(); toast('标签名不能为空'); return; }
  const leaf = name.split('/').pop();
  const next = parent ? parent + '/' + leaf : name;
  const tag = editingTag;
  tagSaving = true;
  $('#btn-te-save').disabled = true;
  try {
    if (next !== tag.name) {
      const r = await api('/api/tags/rename', { method: 'POST', body: { from: tag.name, to: next } });
      tag.name = next;
      applyTags(r);
      await loadMemos();
    }
    if (icon !== (tag.icon || '')) {
      const r = await api('/api/tags/meta', { method: 'POST', body: { name: next, icon } });
      applyTags(r);
    }
    if (editingTag === tag) $('#tag-edit').close();
    toast('标签已更新');
  } catch (err) { toast(err.message); }
  finally { tagSaving = false; $('#btn-te-save').disabled = false; }
};

/* ---------------- 笔记列表 ---------------- */
function fileBlock(f) {
  if (f.mime.startsWith('image/')) {
    return '<a class="att-img" href="' + f.url + '" target="_blank"><img src="' + f.url + '" alt="' + escapeHtml(f.name) + '" loading="lazy"></a>';
  }
  if (f.mime.startsWith('video/')) {
    return '<video class="att-video" controls preload="metadata" src="' + f.url + '"></video>';
  }
  return '<audio class="att-audio" controls preload="metadata" src="' + f.url + '"></audio>';
}

function memoNode(m) {
  const el = document.createElement('article');
  el.className = 'memo' + (m.pinned ? ' pinned' : '');
  el.dataset.id = m.id;
  const words = (m.content || '').replace(/\s+/g, '').length;
  const backCount = Array.isArray(m.backlinks) ? m.backlinks.length : Number(m.backlinks || 0);
  const commentCount = Array.isArray(m.comments) ? m.comments.length : Number(m.comments || 0);
  const isEdited = m.updated_at && m.updated_at - m.created_at > 60000;
  const cd = new Date(m.created_at);
  const fullTime = cd.getFullYear() + '-' + pad(cd.getMonth() + 1) + '-' + pad(cd.getDate()) + ' ' + fmtTime(m.created_at);
  el.innerHTML =
    '<span class="memo-check" aria-hidden="true"></span>' +
    '<div class="memo-foot memo-head">' +
      '<span class="memo-time" title="' + cd.toLocaleString() + '">' + fullTime + '</span>' +
      (commentCount ? '<button class="memo-comment-count" data-act="comment-toggle" title="批注">✎ ' + commentCount + '</button>' : '') +
      (backCount ? '<span class="memo-back" title="有几条笔记引用了它">↩ ' + backCount + '</span>' : '') +
      '<span class="memo-words muted small">' + words + ' 字' + (isEdited ? ' · 编辑于 ' + fmtTime(m.updated_at) : '') + '</span>' +
      '<div class="memo-actions">' +
        '<button class="memo-ai" data-act="insight" title="单篇细读 · 用 AI 读这一条笔记">✧<span class="ai-label"> 单篇细读</span></button>' +
        '<button class="memo-dot" data-act="menu" title="更多">⋯</button>' +
      '</div>' +
    '</div>' +
    '<div class="memo-body">' + renderContent(m.content, state.search) + '</div>' +
    (m.comment_hit ? '<div class="comment-hit">批注：' + escapeHtml(String(m.comment_hit).slice(0, 120)) + '</div>' : '') +
    (m.files && m.files.length ? '<div class="att-grid">' + m.files.map(fileBlock).join('') + '</div>' : '') +
    '<div class="comment-box" hidden>' +
      '<div class="comment-list"></div>' +
      '<div class="comment-input">' +
        '<input type="text" placeholder="写一句批注…（回车发送；@明天 / @下周一 可设提醒）" maxlength="2000">' +
        '<button class="mini-btn" data-act="comment-send">发送</button>' +
      '</div>' +
    '</div>' +
    '<div class="related-box" hidden></div>';
  const commentInput = el.querySelector('.comment-input input');
  commentInput.value = commentDrafts.get(m.id) || '';
  commentInput.oninput = () => {
    if (commentInput.value) commentDrafts.set(m.id, commentInput.value);
    else commentDrafts.delete(m.id);
  };
  el.querySelectorAll('.tag[data-tag]').forEach(tag => { tag.dataset.tone = tagTone(tag.dataset.tag); });
  return el;
}

function renderList() {
  const list = $('#memo-list');
  list.innerHTML = '';
  $('#btn-more').hidden = !state.hasMore;
  if (!state.memos.length) {
    const started = state.stats.total > 0;
    list.innerHTML = started
      ? '<div class="empty"><h3>这里还没有笔记</h3><p>试试其他日期、标签或关键词。</p></div>'
      : '<div class="empty"><h3>从一句话开始</h3><p>在上方写下此刻的想法，按 <kbd>Ctrl</kbd> + <kbd>Enter</kbd> 保存。</p></div>';
    return;
  }
  let lastDay = '';
  let idx = 0;
  const animate = (node) => {
    if (idx < 14) { node.classList.add('enter'); node.style.setProperty('--d', idx); }
    idx++;
  };
  for (const m of state.memos) {
    const k = dayKey(m.created_at);
    if (k !== lastDay) {
      lastDay = k;
      const sep = document.createElement('div');
      sep.className = 'day-sep';
      sep.textContent = dayLabel(m.created_at);
      animate(sep);
      list.appendChild(sep);
    }
    const node = memoNode(m);
    if (bornMemoId && m.id === bornMemoId) node.classList.add('born');
    else animate(node);
    list.appendChild(node);
  }
  bornMemoId = null;
  $('#btn-more').hidden = !state.hasMore;
}

function renderStats() {
  const setNum = (sel, v) => {
    const el = $(sel);
    if (!el) return;
    const next = String(v ?? 0);
    if (el.textContent !== next && el.textContent !== '') replayClass(el, 'bump');
    el.textContent = next;
  };
  setNum('#stat-total', state.stats.total);
  setNum('#stat-today', state.stats.today);
  setNum('#stat-days', state.stats.days);
  $('#memo-count').textContent = (state.stats.total ?? 0) + ' 条 · ' + (state.stats.days ?? 0) + ' 天';
}

function fmtRemind(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return '今天 ' + hm;
  const md = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
  return (d.getFullYear() !== now.getFullYear() ? d.getFullYear() + ' 年 ' : '') + md + ' ' + hm;
}

function renderReminders(nowTs) {
  const list = $('#memo-list');
  list.innerHTML = '';
  const items = state.reminders || [];
  if (!items.length) {
    list.innerHTML = '<div class="empty"><h3>没有待办的提醒</h3><p>在批注里写 <code>@明天</code>、<code>@下周一</code> 或 <code>@今晚</code>，就会出现在这里。</p></div>';
    return;
  }
  for (const r of items) {
    const overdue = r.remind_at <= (nowTs || Date.now());
    const row = document.createElement('div');
    row.className = 'reminder enter' + (overdue ? ' overdue' : '');
    row.style.setProperty('--d', Math.min(items.indexOf(r), 14));
    row.dataset.memo = r.memo_id;
    row.dataset.cid = r.id;
    row.innerHTML =
      '<div class="reminder-when">' + (overdue ? '已到时间 · ' : '') + escapeHtml(fmtRemind(r.remind_at)) + '</div>' +
      '<div class="reminder-text">' + escapeHtml(r.content) + '</div>' +
      '<div class="reminder-memo">' + escapeHtml(r.memo_excerpt) + '</div>' +
      '<div class="reminder-acts">' +
        '<button class="mini-btn" data-remind="open">打开笔记</button>' +
        '<button class="mini-btn" data-remind="done">标记完成</button>' +
        '<button class="mini-btn" data-remind="calendar">加入 Windows 日历</button>' +
      '</div>';
    list.appendChild(row);
  }
}

/* 提醒列表的按钮 */
$('#memo-list').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-remind]');
  if (!btn) return;
  const row = ev.target.closest('.reminder');
  if (!row) return;
  if (btn.dataset.remind === 'done') {
    await api('/api/comments/' + row.dataset.cid + '/done', { method: 'POST' });
    toast('已标记完成');
    await loadMemos();
    return;
  }
  if (btn.dataset.remind === 'calendar') {
    try {
      await api('/api/comments/' + row.dataset.cid + '/calendar', { method: 'POST' });
      toast('已交给 Windows 日历，在弹出的窗口里点“保存”即可');
    } catch (e) { toast('加入日历失败：' + e.message); }
    return;
  }
  location.href = '/?memo=' + row.dataset.memo;
});

function renderListTitle() {
  const f = state.filter;
  const hasLabel = { notags: '无标签', images: '有图片', videos: '有视频', audio: '有语音', links: '有链接' }[state.has];
  const title = state.view.onThisDay ? '往年此日' : hasLabel ? '全部笔记 · ' + hasLabel
    : f.type === 'day' ? (() => { const [yy, mm, dd] = String(f.value).split('-').map(Number); return yy + ' 年 ' + mm + ' 月 ' + dd + ' 日'; })()
    : f.type === 'tag' ? '#' + f.value
    : f.type === 'today' ? '今日'
    : f.type === 'pinned' ? '置顶笔记'
    : f.type === 'reminders' ? '提醒'
    : f.type === 'random' ? '随手翻翻'
    : '全部笔记';
  const titleEl = $('#list-title');
  if (titleEl.textContent !== title) { titleEl.textContent = title; replayClass(titleEl, 'swap'); }
  $('#list-sub').textContent = state.search ? '搜索「' + state.search + '」' : '';
  document.querySelectorAll('.nav-item').forEach((a) => a.classList.toggle('active', !state.has && a.dataset.filter === f.type));
  document.querySelectorAll('#subnav a').forEach((a) => a.classList.toggle('active', a.dataset.has === state.has));
  renderTags();
}

/* ---------------- 数据加载 ---------------- */
let memoLoadVersion = 0;
let memoLoading = false;
async function loadMemos({ append = false } = {}) {
  if (append && (memoLoading || !state.hasMore)) return;
  const version = ++memoLoadVersion;
  memoLoading = true;
  $('#btn-more').disabled = true;
  const offset = append ? state.offset : 0;
  const f = { ...state.filter };
  try {
    if (f.type === 'reminders') {
      const data = await api('/api/reminders');
      if (version !== memoLoadVersion) return;
      state.hasMore = false;
      $('#btn-more').hidden = true;
      state.reminders = data.reminders || [];
      $('#stat-reminders').textContent = data.count || 0;
      renderReminders(data.now);
      renderListTitle();
      return;
    }
    const q = new URLSearchParams({ limit: state.limit, offset });
    if (f.type === 'tag') q.set('tag', f.value);
    if (f.type === 'day' && f.value) {
      const [yy, mm, dd] = f.value.split('-').map(Number);
      q.set('since', String(new Date(yy, mm - 1, dd).getTime()));
      q.set('until', String(new Date(yy, mm - 1, dd + 1).getTime()));
    }
    if (state.search) q.set('search', state.search);
    const vw = state.view;
    const hasList = [state.has, ...vw.fhas].filter(Boolean);
    if (vw.tagMode === 'notags') hasList.push('notags');
    if (hasList.length) q.set('has', [...new Set(hasList)].join(','));
    if (vw.order) q.set('order', vw.order);
    if (vw.source) q.set('source', vw.source);
    if (vw.onThisDay) q.set('onThisDay', '1');
    if (vw.tag && vw.tagMode === 'include' && f.type !== 'tag') q.set('tag', vw.tag);
    if (vw.tag && vw.tagMode === 'exclude') q.set('excludeTag', vw.tag);
    if (vw.since && !q.has('since')) q.set('since', String(vw.since));
    if (vw.until && !q.has('until')) q.set('until', String(vw.until));
    if (f.type === 'today') {
      const start = new Date(); start.setHours(0, 0, 0, 0);
      q.set('since', String(Math.max(Number(q.get('since')), start.getTime())));
      q.set('until', String(Math.min(Number(q.get('until')) || Infinity, start.setDate(start.getDate() + 1))));
    }
    if (f.type === 'pinned') q.set('pinned', '1');
    if (f.type === 'random') { q.set('random', '1'); q.set('limit', '8'); }
    let memos = (await api('/api/memos?' + q.toString())).memos;
    if (version !== memoLoadVersion) return;
    const received = memos.length;
    if (f.type === 'random') {
      state.hasMore = false;
    } else {
      state.hasMore = received === state.limit;
    }
    const seen = new Set();
    state.memos = (append ? state.memos.concat(memos) : memos).filter((memo) => {
      if (seen.has(memo.id)) return false;
      seen.add(memo.id);
      return true;
    });
    state.offset = offset + received;
    renderList();
    renderListTitle();
  } catch (e) {
    if (version === memoLoadVersion) toast('加载失败：' + e.message);
  } finally {
    if (version === memoLoadVersion) { memoLoading = false; $('#btn-more').disabled = false; }
  }
}

async function refreshBootstrap() {
  const b = await api('/api/bootstrap');
  state.stats = b.stats;
  state.tags = b.tags;
  state.tagTree = b.tagTree || [];
  state.heatmap = b.heatmap || {};
  state.llm = b.llm;
  state.testMode = !!b.app?.testMode;
  renderStats();
  renderHeatmap();
  renderTags();
  $('#db-path').textContent = b.storage.path;
  if (b.reminders !== undefined) $('#stat-reminders').textContent = b.reminders;
}

async function setFilter(f) {
  const same = state.filter.type === f.type && state.filter.value === f.value;
  const v = state.view;
  const resetAll = f.type === 'all';
  const hasFilters = state.has || v.onThisDay || (resetAll && (state.search || v.source || v.since || v.until || v.tagMode || v.tag || v.fhas.length));
  if (same && !hasFilters && f.type !== 'random') return;
  if (resetAll) {
    clearTimeout(searchTimer);
    state.search = '';
    $('#search').value = '';
    Object.assign(v, { source: '', since: 0, until: 0, range: '', tagMode: '', tag: '', fhas: [], onThisDay: false });
    syncFilterPop();
    syncViewPop();
  }
  state.filter = f;
  state.has = '';
  state.view.onThisDay = false;
  state.offset = 0;
  await loadMemos();
}

/* ---------------- 事件：列表 ---------------- */
$('#memo-list').addEventListener('click', async (ev) => {
  const tagEl = ev.target.closest('.tag');
  if (tagEl) { setFilter({ type: 'tag', value: tagEl.dataset.tag }); return; }

  const wl = ev.target.closest('.wikilink');
  if (wl) {
    const target = wl.dataset.target;
    const card = wl.closest('.memo');
    const { forward } = await api('/api/memos/' + card.dataset.id + '/links');
    const hit = forward.find(link => link.target === target);
    if (!hit) { toast('没有找到这条笔记：' + target); return; }
    location.href = '/?memo=' + hit.id;
    return;
  }

  const link = ev.target.closest('.related-box .rel-chip');
  if (link) {
    const target = link.dataset.id;
    const el = document.querySelector('.memo[data-id="' + target + '"]');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1400);
    } else {
      location.href = '/?memo=' + target;
    }
    return;
  }

  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const card = btn.closest('.memo');
  const act = btn.dataset.act;
  if (act === 'menu') { openMemoMenu(card, btn); return; }
  if (act === 'comment-toggle') { toggleCommentBox(card); return; }
  memoAction(act, card);
});

async function memoAction(act, card) {
  const id = Number(card.dataset.id);
  const memo = state.memos.find((m) => m.id === id);
  if (!memo) return;

  if (act === 'related') {
    const box = card.querySelector('.related-box');
    if (!box.hidden) { box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML = '<span class="muted small">找相似…</span>';
    try {
      const { related } = await api('/api/memos/' + id + '/related?limit=5');
      if (!related.length) { box.innerHTML = '<span class="muted small">还没有足够相似的笔记</span>'; return; }
      box.innerHTML = '<span class="rel-label">相似笔记</span>' + related.map((r) =>
        '<span class="rel-chip" data-id="' + r.id + '" title="相似度 ' + r.score + '">' + escapeHtml(r.excerpt) + '</span>'
      ).join('');
    } catch (e) { box.innerHTML = '<span class="muted small">' + escapeHtml(e.message) + '</span>'; }
    return;
  }

  if (act === 'quote') {
    await navigator.clipboard.writeText('[[' + memo.slug + ']]');
    toast('已复制引用，粘到别的笔记里即可双向链接');
    return;
  }

  if (act === 'del') {
    if (!confirm('删除这条笔记？（本地数据库，不可恢复）')) return;
    await api('/api/memos/' + id, { method: 'DELETE' });
    const gone = document.querySelector('.memo[data-id="' + id + '"]');
    if (gone && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      gone.classList.add('leaving');
      await new Promise((r) => setTimeout(r, 360));
    }
    commentDrafts.delete(id);
    state.memos = state.memos.filter((m) => m.id !== id);
    state.offset = Math.max(0, state.offset - 1);
    renderList();
    await refreshBootstrap();
    toast('已删除');
    return;
  }

  if (act === 'pin') {
    const { memo: next } = await api('/api/memos/' + id, { method: 'PUT', body: { pinned: !memo.pinned } });
    Object.assign(memo, next);
    if (document.body.classList.contains('single-mode')) renderList();
    else await loadMemos();
    toast(next.pinned ? '已置顶' : '已取消置顶');
    return;
  }

  if (act === 'edit') {
    const bodyEl = card.querySelector('.memo-body');
    const ta = document.createElement('textarea');
    ta.className = 'memo-edit';
    ta.value = memo.content;
    bodyEl.replaceWith(ta);
    ta.focus();
    let finished = false;
    const done = async (save) => {
      if (finished) return;
      finished = true;
      if (save && ta.value.trim() && ta.value !== memo.content) {
        ta.readOnly = true;
        try {
          const { memo: next } = await api('/api/memos/' + id, { method: 'PUT', body: { content: ta.value.trim() } });
          Object.assign(memo, next);
        } catch (e) {
          finished = false;
          ta.readOnly = false;
          toast('保存失败：' + e.message);
          return;
        }
        await refreshBootstrap();
        if (!document.body.classList.contains('single-mode')) {
          await loadMemos();
          toast('已保存');
          return;
        }
        toast('已保存');
      }
      renderList();
    };
    ta.addEventListener('blur', () => done(true));
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); done(true); }
    });
    return;
  }

  if (act === 'insight') {
    openInsight(id);
    return;
  }

  if (act === 'copy') {
    await copyText(memo.content);
    toast('已复制内容');
    return;
  }

  if (act === 'share') {
    openShare(memo);
    return;
  }

  if (act === 'copy-link') {
    await copyText(location.origin + '/?memo=' + id);
    toast('链接已复制');
    return;
  }

  if (act === 'open-window') {
    window.open('/?memo=' + id, 'memo-' + id, 'width=760,height=720');
    return;
  }

  if (act === 'float') {
    window.open('/?memo=' + id + '&float=1', 'float-' + id, 'width=400,height=560,menubar=no,toolbar=no,location=no,status=no');
    return;
  }

  if (act === 'export-md') {
    try {
      downloadFile('memo-' + memo.slug + '.md', await memoMarkdown(memo), 'text/markdown');
    } catch (e) { toast('导出失败：' + e.message); }
    return;
  }

  if (act === 'copy-json') {
    await copyText(JSON.stringify((await api('/api/memos/' + memo.id)).memo, null, 2));
    toast('JSON 已复制');
    return;
  }

  if (act === 'comment') {
    toggleCommentBox(card, true);
    return;
  }

  if (act === 'comment-send') {
    await sendComment(card);
    return;
  }
}

/* 批注输入框回车发送 */
document.getElementById('memo-list').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.key === 'Enter' && e.target.matches('.comment-input input')) {
    e.preventDefault();
    sendComment(e.target.closest('.memo'));
  }
});

/* ---------------- 写作 / 附件 ---------------- */
const draft = $('#draft');
const updateHint = () => { $('#draft-hint').textContent = draft.value.trim().length + ' 字'; };
draft.addEventListener('input', updateHint);

function renderPending() {
  const strip = $('#attach-strip');
  strip.innerHTML = '';
  strip.hidden = state.pendingFiles.length === 0;
  state.pendingFiles.forEach((f, idx) => {
    const item = document.createElement('div');
    item.className = 'att-item';
    item.innerHTML = (f.mime.startsWith('image/') ? '<img src="' + f.preview + '">' : '<span class="att-ico">' + (f.mime.startsWith('video/') ? '▷' : '♪') + '</span>') +
      '<button class="att-del" title="移除">✕</button>';
    item.querySelector('.att-del').onclick = () => { state.pendingFiles.splice(idx, 1); renderPending(); };
    strip.appendChild(item);
  });
}

async function addFiles(fileList) {
  for (const file of fileList) {
    if (file.size > 40 * 1024 * 1024) { toast(file.name + ' 超过 40MB'); continue; }
    if (!/^(image|video|audio)\//.test(file.type)) { toast('只支持图片/视频/音频'); continue; }
    const dataBase64 = await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.readAsDataURL(file);
    });
    state.pendingFiles.push({ name: file.name, mime: file.type, dataBase64, preview: 'data:' + file.type + ';base64,' + dataBase64 });
  }
  renderPending();
}

$('#btn-attach').onclick = () => $('#file-input').click();
$('#file-input').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
draft.addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const files = items.filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (files.length) { e.preventDefault(); addFiles(files); }
});
['dragover', 'drop'].forEach((ev) => draft.addEventListener(ev, (e) => {
  e.preventDefault();
  if (ev === 'drop' && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
}));

let memoSaving = false;
async function saveMemo() {
  if (memoSaving) return;
  const original = draft.value;
  const files = state.pendingFiles.slice();
  const remind = draftRemind;
  const viewSnapshot = JSON.stringify([state.filter, state.has, state.search, state.view]);
  const content = original.trim();
  if (!content && !state.pendingFiles.length) { toast('写点什么再保存'); return; }
  const body = { content: content || '（附件）' };
  if (state.pendingFiles.length) body.files = state.pendingFiles.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 }));
  if (draftRemind.at) {
    body.remindAt = draftRemind.at;
    body.calendar = draftRemind.calendar;
    body.remindNote = '⏰ ' + (content.replace(/\s+/g, ' ').slice(0, 40) || '提醒');
  }
  memoSaving = true;
  $('#btn-save').disabled = true;
  try {
    const { memo, stats, tags, tagTree, heatmap } = await api('/api/memos', { method: 'POST', body });
    if (draftRemind === remind) setDraftRemind(0, false);
    if (remind.at) refreshReminderCount();
    if (draft.value === original) draft.value = '';
    state.pendingFiles = state.pendingFiles.filter((file) => !files.includes(file));
    renderPending();
    updateHint();
    state.stats = stats;
    applyTags({ tags, tagTree, heatmap });
    if (viewSnapshot === JSON.stringify([state.filter, state.has, state.search, state.view])) {
      state.filter = { type: 'all' };
      state.has = '';
    }
    bornMemoId = memo && memo.id;
    await loadMemos();
    replayClass($('#composer'), 'saved');
    toast('已保存到本地');
    return memo;
  } catch (e) { toast('保存失败：' + e.message); }
  finally { memoSaving = false; $('#btn-save').disabled = false; }
}
$('#btn-save').onclick = saveMemo;
function focusComposer() { draft.focus({ preventScroll: true }); $('#composer').scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' }); }
draft.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveMemo(); }
});

/* ---------------- 搜索 / 过滤 ---------------- */
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const v = e.target.value.trim();
  searchTimer = setTimeout(() => {
    state.search = v;
    if (v) { state.filter = { type: 'all' }; state.has = ''; }
    loadMemos();
  }, 220);
});

document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;

  // Ctrl+K 搜索
  if (mod && key === 'k') {
    e.preventDefault();
    $('#search').focus();
    $('#search').select();
    return;
  }

  // Ctrl+Shift+N 新建
  if (mod && e.shiftKey && key === 'n') {
    e.preventDefault();
    focusComposer();
    $('#draft').focus();
    return;
  }

  // Alt+Shift+A 唤起 AI 面板
  if (e.altKey && e.shiftKey && key === 'a') {
    e.preventDefault();
    toggleRail();
    return;
  }

  // Esc 每次只关闭最上层，阻止浏览器再次关闭底层 dialog。
  if (e.key === 'Escape') {
    const consume = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    const openDialog = document.activeElement?.closest('dialog[open]') || [...document.querySelectorAll('dialog[open]')].pop();
    const menus = [...document.querySelectorAll('.pop, #tag-menu, #memo-menu')].filter((el) => !el.hidden && !el.classList.contains('closing') && (!openDialog || openDialog.contains(el)));
    const menu = menus.pop();
    if (menu) {
      consume();
      popClose(menu, true);
      $('#btn-view').classList.remove('open');
      const anchor = { 'view-pop': '#btn-view', 'filter-pop': '#btn-filter', 'search-pop': '#search', 'mention-pop': '#draft', 'remind-pop': '#btn-remind' }[menu.id];
      suppressSearchPop = menu.id === 'search-pop';
      try { if (anchor && document.activeElement !== $(anchor)) $(anchor).focus(); }
      finally { suppressSearchPop = false; }
      return;
    }
    if (openDialog) { consume(); openDialog.close(); return; }
    if (APP().classList.contains('side-open') || APP().classList.contains('rail-open')) {
      APP().classList.remove('side-open');
      APP().classList.remove('rail-open');
      syncScrim();
      consume();
      return;
    }
    if (document.body.classList.contains('select-mode')) { consume(); exitSelect(); return; }
    if (document.activeElement === $('#search')) {
      consume();
      clearTimeout(searchTimer);
      $('#search').value = '';
      state.search = '';
      loadMemos();
      $('#search').blur();
    }
  }
});

document.querySelectorAll('.nav-item[data-filter]').forEach((a) => {
  a.addEventListener('click', (e) => { e.preventDefault(); setFilter({ type: a.dataset.filter }); });
});
$('#subnav').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-has]');
  if (!a) return;
  e.preventDefault();
  state.has = state.has === a.dataset.has ? '' : a.dataset.has;
  state.filter = { type: 'all' };
  state.offset = 0;
  loadMemos();
});

/* 子筛选抽屉：可收起，状态记在 localStorage */
function applySubnav() {
  const open = state.subnavOpen;
  $('#subnav').classList.toggle('closed', !open);
  $('#subnav-toggle').textContent = open ? '▾' : '▸';
  $('#nav-all').classList.toggle('has-open-sub', open);
}

applySubnav();
$('#subnav-toggle').addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  state.subnavOpen = !state.subnavOpen;
  applySubnav();
});
$('#nav-all').addEventListener('click', (e) => { e.preventDefault(); });

$('#tag-search').addEventListener('input', (e) => { state.tagSearch = e.target.value; renderTags(); });
$('#btn-tag-sort').onclick = () => {
  state.tagSort = state.tagSort === 'count' ? 'name' : 'count';
  if (state.tagSort === 'name') {
    const sortByName = (nodes) => nodes.slice().sort((a, b) => a.label.localeCompare(b.label, 'zh')).map((n) => ({ ...n, children: sortByName(n.children || []) }));
    state.tagTree = sortByName(state.tagTree);
  } else {
    refreshBootstrap().catch(() => {});
    return;
  }
  renderTags();
  toast(state.tagSort === 'name' ? '按名称排序' : '按数量排序');
};

/* ---------------- 右栏 AI ---------------- */
const APP = () => document.querySelector('.app');
function syncScrim() {
  const scrim = $('#scrim');
  if (!scrim) return;
  // AI 面板是浮动卡片，不需要遮罩；遮罩只服务于窄屏侧栏抽屉
  scrim.hidden = !APP().classList.contains('side-open');
}
function openRail() {
  APP().classList.add('rail-open');
  APP().classList.remove('side-open');
  syncScrim();
  $('#ask-input').focus();
}
function closeRail() { APP().classList.remove('rail-open'); syncScrim(); }
function toggleRail() { if (APP().classList.contains('rail-open')) closeRail(); else openRail(); }
function toggleSide() { APP().classList.toggle('side-open'); syncScrim(); }
$('#btn-rail-close').onclick = closeRail;
$('#btn-ai-fab').onclick = toggleRail;
$('#btn-side').onclick = toggleSide;
$('#scrim').onclick = () => {
  APP().classList.remove('side-open');
  APP().classList.remove('rail-open');
  syncScrim();
};
const btnExpand = $('#btn-expand');
const syncSideExpand = () => { if (btnExpand) btnExpand.hidden = !APP().classList.contains('side-off'); };
$('#btn-collapse').onclick = () => {
  APP().classList.toggle('side-off');
  syncSideExpand();
};
if (btnExpand) {
  btnExpand.onclick = () => { APP().classList.remove('side-off'); syncSideExpand(); };
}
syncSideExpand();

// 对话与洞察共用流式接口。只有完整结束的回复才可保存或带进下一轮。
async function streamAi(skill, payload, signal, onText) {
  const res = await fetch('/api/ai/' + skill, {
    signal, method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'HTTP ' + res.status);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', text = '';
  while (true) {
    const { value, done } = await reader.read();
    signal.throwIfAborted();
    if (done) throw new Error('连接中断，请重试');
    buf += dec.decode(value, { stream: true });
    const events = buf.split('\n\n');
    buf = events.pop();
    for (const event of events) {
      if (!event.startsWith('data:')) continue;
      const data = JSON.parse(event.slice(5));
      if (data.error) throw new Error(data.error);
      if (data.delta) {
        text += data.delta;
        onText(text);
      }
      if (data.done) return { text, memoIds: data.memoIds || [] };
    }
  }
}

const railHistory = [];
const railBody = $('#rail-body');
const welcome = $('#rail-welcome');
const askInput = $('#ask-input');
const sendButton = $('#btn-ai-run');
let railRequest = null;

function setRailRequest(controller) {
  railRequest = controller;
  $('#btn-insight-chat').disabled = !!controller;
  sendButton.textContent = controller ? '停止' : '发送';
  sendButton.title = controller ? '停止生成' : 'Enter 发送，Shift + Enter 换行';
  $('#rail-tabs').querySelectorAll('button').forEach(btn => { btn.disabled = !!controller; });
}

function resetRail() {
  railRequest?.abort();
  setRailRequest(null);
  railHistory.length = 0;
  railBody.replaceChildren(welcome);
  askInput.value = '';
  askInput.focus();
}

function addMessage(role, text) {
  welcome.remove();
  const el = document.createElement('div');
  el.className = 'chat-' + role;
  el.textContent = text;
  railBody.appendChild(el);
  railBody.scrollTop = railBody.scrollHeight;
  return el;
}

async function saveAiMemo(button, title, text) {
  button.disabled = true;
  try {
    await api('/api/memos', { method: 'POST', body: { content: title + '\n' + text } });
    button.hidden = true;
    toast('已存为笔记');
    await refreshBootstrap();
    if (!document.body.classList.contains('single-mode')) await loadMemos();
  } catch (e) { toast(e.message); }
  finally { button.disabled = false; }
}

async function sendTurn(skill = 'ask', label = askInput.value.trim()) {
  if (railRequest || !label) return;
  if (!state.llm.hasKey) { toast('先到设置里填模型 API Key'); $('#btn-settings').click(); return; }
  const isChat = skill === 'ask';
  const history = railHistory.slice(-3).join('\n\n');
  const payload = isChat ? { question: label, history } : {};
  if (isChat) askInput.value = '';
  const controller = new AbortController();
  setRailRequest(controller);
  addMessage('user', label);
  const answer = addMessage('answer', '正在读笔记…');
  answer.classList.add('md');
  const paint = makeMdPainter(answer);
  try {
    const { text } = await streamAi(skill, payload, controller.signal, partial => {
      const follow = railBody.scrollHeight - railBody.scrollTop - railBody.clientHeight < 50;
      paint(partial);
      if (follow) railBody.scrollTop = railBody.scrollHeight;
    });
    if (controller.signal.aborted) return;
    const follow = railBody.scrollHeight - railBody.scrollTop - railBody.clientHeight < 50;
    paint(text, true);
    railHistory.push('我：' + label.slice(0, 500) + '\nAI：' + text.slice(0, 3400));
    const save = document.createElement('button');
    save.className = 'ghost-btn chat-save';
    save.textContent = '存为笔记';
    save.onclick = () => saveAiMemo(save, '#AI/' + (isChat ? '拾念对话' : label), text);
    railBody.appendChild(save);
    if (follow) railBody.scrollTop = railBody.scrollHeight;
  } catch (e) {
    if (railRequest !== controller) return;
    answer.textContent = controller.signal.aborted ? '已停止生成' : '生成失败：' + e.message;
    if (isChat && !askInput.value) askInput.value = label;
  } finally {
    if (railRequest === controller) setRailRequest(null);
  }
}

$('#btn-ai-new').onclick = resetRail;
sendButton.onclick = () => railRequest ? railRequest.abort() : sendTurn();
askInput.onkeydown = e => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  sendTurn();
};
$('#rail-tabs').onclick = e => {
  const btn = e.target.closest('[data-ai]');
  if (!btn) return;
  if (btn.dataset.ai === 'insight') return openInsight();
  sendTurn(btn.dataset.ai, btn.textContent);
};

$('#btn-insight-chat').onclick = () => {
  if (!insightState.text) return;
  dlgInsight.close();
  openRail();
  const title = insightState.title;
  addMessage('user', 'AI 寻迹 · ' + title);
  const answer = addMessage('answer', '');
  answer.classList.add('md');
  answer.innerHTML = renderMarkdown(insightState.text);
  railHistory.push('寻迹 · ' + title + '\n' + insightState.text.slice(0, 4000));
  railBody.scrollTop = railBody.scrollHeight;
};

/* ---------------- 标签建议 ---------------- */
$('#btn-tagsuggest').onclick = async () => {
  const content = draft.value.trim();
  if (!content) { toast('先写内容'); return; }
  if (!state.llm.hasKey) { toast('先到设置里填模型 API Key'); return; }
  try {
    const res = await fetch('/api/ai/tag-suggest', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    let text = '';
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const line of dec.decode(value).split('\u000a')) {
        if (!line.startsWith('data:')) continue;
        try { const j = JSON.parse(line.slice(5).trim()); if (j.delta) text += j.delta; } catch {}
      }
    }
    const tags = (text.match(/#[^\s,#，]+/g) || []).slice(0, 3);
    if (!tags.length) { toast('这个 AI 没给出标签'); return; }
    draft.value = content + (content.endsWith('\u000a') ? '' : '\u000a') + tags.join(' ');
    updateHint();
    toast('已追加建议标签，可自行删改');
  } catch (e) { toast('建议失败：' + e.message); }
};

/* ---------------- 设置 ---------------- */
let settingsSession = 0, settingsEdits = 0, settingsInitialEdits = 0, settingsRequest = 0;
async function timedRequest(path, opts = {}, timeout = 10000) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      api(path, { ...opts, signal: controller.signal }),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('请求超时')); }, timeout); }),
    ]);
  } finally { clearTimeout(timer); }
}
function fillSettings(llm) {
  $('#cfg-base').value = llm.baseUrl || '';
  $('#cfg-model').value = llm.model || '';
  $('#cfg-temp').value = llm.temperature ?? 0.7;
  $('#cfg-key').value = '';
  $('#cfg-note').textContent = llm.hasKey ? '已保存 Key：' + llm.keyHint + '（留空则不修改）' : 'Key 只写入本机 data/llm.json';
}
$('#settings form').addEventListener('input', () => { settingsEdits++; });
$('#settings form').addEventListener('submit', () => { settingsEdits++; });
async function refreshSettings() {
  const session = settingsSession, edits = settingsEdits, request = ++settingsRequest;
  const current = () => $('#settings').open && session === settingsSession && request === settingsRequest;
  $('#cfg-note').onclick = null;
  try {
    const b = await timedRequest('/api/bootstrap');
    if (!current()) return;
    if (edits === settingsEdits && edits === settingsInitialEdits) { state.llm = b.llm; fillSettings(b.llm); }
    else $('#cfg-note').textContent = '配置已刷新，已保留你的编辑内容（Key 留空则不修改）。';
    $('#app-version').textContent = 'v' + ((b.app && b.app.version) || '—');
  } catch (e) {
    if (!current()) return;
    $('#cfg-note').textContent = '配置暂时无法刷新：' + e.message + '。已保留缓存和编辑内容，点击此处重试。';
    $('#cfg-note').onclick = () => refreshSettings();
  }
}
$('#btn-settings').onclick = () => {
  if ($('#settings').open) return;
  settingsSession++;
  settingsInitialEdits = settingsEdits;
  fillSettings(state.llm || {});
  $('#settings').showModal();
  renderUpdateState();
  refreshDataDir();
  return refreshSettings();
};

let updateCheck = 0;
$('#btn-check-update').onclick = async () => {
  if (updateState.locked) return;
  const check = ++updateCheck, revision = updateState.revision;
  const current = () => check === updateCheck && revision === updateState.revision && !updateState.locked;
  const note = $('#update-note');
  note.textContent = '正在检查…';
  $('#btn-do-update').hidden = true;
  try {
    const r = await timedRequest('/api/update/check?force=1');
    if (!current()) return;
    updateState.message = '';
    if (r.error) { note.textContent = '检查失败：' + r.error + '（离线也能正常用）'; return; }
    if (r.manualUpdate) {
      note.innerHTML = (r.hasUpdate ? '发现新版本 v' + escapeHtml(r.latest) + '。' : '当前已是最新版本。') +
        escapeHtml(r.updateNote || 'macOS 请退出后手动替换应用，数据保留。') +
        ' <a href="https://github.com/Nitgomare/Notidea/releases/latest" target="_blank" rel="noreferrer">打开下载页</a>';
      return;
    }
    if (r.hasUpdate) {
      // 新版介绍是 Markdown（release notes），渲染出来，别直接塞纯文本
      var notesHtml = r.notes ? '<div class="md update-notes">' + renderMarkdown(r.notes) + '</div>' : '';
      note.innerHTML = '发现新版本 <b>v' + escapeHtml(r.latest) + '</b>' + notesHtml;
      $('#btn-do-update').hidden = false;
      $('#btn-do-update').textContent = '下载并安装 v' + r.latest;
    } else {
      note.textContent = '已是最新版本（v' + r.current + '）';
    }
  } catch (e) {
    if (current()) note.textContent = '检查失败：' + e.message;
  }
};

const updateState = { locked: false, running: false, message: '', html: false, revision: 0 };
function renderUpdateState() {
  for (const id of ['#btn-do-update', '#up-now']) { const btn = $(id); if (btn) btn.disabled = updateState.locked; }
  $('#btn-check-update').disabled = updateState.locked;
  if (!updateState.message) return;
  for (const id of ['#update-note', '#up-status']) {
    const note = $(id);
    if (note) note[updateState.html ? 'innerHTML' : 'textContent'] = updateState.message;
  }
}
function setUpdateMessage(message, html = false) {
  updateState.message = message; updateState.html = html; renderUpdateState();
}
/** 所有入口共用安装锁；请求结果不明确时不重新提交安装。 */
async function installUpdate(note, btn) {
  if (updateState.locked) { renderUpdateState(); return; }
  updateState.locked = true; updateState.running = true; updateState.revision++;
  setUpdateMessage('正在下载并安装…装好后窗口会自动刷新，请不要关掉它');
  try {
    const r = await timedRequest('/api/update/apply', { method: 'POST' }, 180000);
    if (r.error) {
      updateState.locked = false;
      setUpdateMessage('更新失败：' + escapeHtml(r.error) +
        (r.url ? ' · <a href="' + escapeHtml(r.url) + '" target="_blank" rel="noreferrer">手动下载</a>' : ''), true);
      return;
    }
    setUpdateMessage('已下载 v' + r.latest + '（' + Math.round((r.size || 0) / 1024) + ' KB），正在重启服务…');
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
      if (Date.now() >= deadline) break;
      try {
        const v = await timedRequest('/api/version', { cache: 'no-store' }, Math.min(5000, deadline - Date.now()));
        if (v && v.version === r.latest) {
          setUpdateMessage('已更新到 v' + r.latest + '，正在刷新…');
          setTimeout(() => location.reload(), 600);
          return;
        }
      } catch (err) { /* 服务正在重启，串行等待下一次探测 */ }
    }
    setUpdateMessage('等待服务重启超时，请手动关掉窗口再重新打开应用（数据没动）；为避免重复安装，本次不再提交更新。');
  } catch (e) {
    if (e.status && e.data && e.data.error) {
      updateState.locked = false;
      setUpdateMessage('更新失败：' + escapeHtml(e.message) +
        (e.data.url ? ' · <a href="' + escapeHtml(e.data.url) + '" target="_blank" rel="noreferrer">手动下载</a>' : ''), true);
    } else {
      setUpdateMessage('暂时无法确认更新结果：' + e.message + '。服务可能仍在更新，请稍后重新打开应用；为避免重复安装，本次不再提交更新。');
    }
  } finally { updateState.running = false; renderUpdateState(); }
}

$('#btn-do-update').onclick = () => installUpdate($('#update-note'), $('#btn-do-update'));

$('#btn-shortcut').onclick = async () => {
  const note = $('#shortcut-note');
  note.textContent = '正在创建…';
  try {
    const r = await api('/api/shortcut', { method: 'POST' });
    note.textContent = '已创建：' + r.path;
  } catch (e) {
    note.textContent = '创建失败：' + e.message + '（也可以双击包里的 创建桌面快捷方式.cmd）';
  }
};
/* ---- 数据目录：可自定义，重装/升级不会动它 ---- */
const dataDirState = { dir: '' };
async function refreshDataDir() {
  const session = settingsSession;
  const note = $('#data-dir-note');
  try {
    const d = await timedRequest('/api/data-dir');
    if (session !== settingsSession || !$('#settings').open) return;
    dataDirState.dir = d.dir;
    if (note) {
      const extra = d.env ? '（由环境变量 NOTIDEA_DATA_DIR 指定）' : '';
      note.textContent = d.dir + extra;
      note.title = '指针文件：' + d.config;
    }
  } catch (e) {
    if (note && session === settingsSession && $('#settings').open) note.textContent = '读取失败：' + e.message;
  }
}
$('#btn-data-dir').onclick = async () => {
  let dir = '';
  try {
    if (window.__shell && window.__shell.pickDir) {
      dir = await window.__shell.pickDir(dataDirState.dir);
    } else {
      dir = window.prompt('新的数据目录（留空取消）：', dataDirState.dir || '');
    }
  } catch (e) { /* 取消 */ }
  dir = String(dir || '').trim();
  if (!dir) return;
  if (!window.confirm('把现有笔记复制到：\n' + dir + '\n\n然后重启应用？')) return;
  try {
    const r = await api('/api/data-dir', { method: 'POST', body: { dir, copy: true } });
    await refreshDataDir();
    if (window.__shell && window.__shell.post) {
      window.__shell.post('relaunch');
    } else {
      toast('已切换数据目录，重启应用后生效');
    }
  } catch (e) {
    toast('切换失败：' + e.message);
  }
};
$('#btn-data-open').onclick = async () => {
  try {
    await api('/api/open-data-dir', { method: 'POST' });
  } catch (e) {
    toast('打不开：' + e.message);
  }
};
let configSaving = false;
$('#settings form').onsubmit = async (e) => {
  e.preventDefault();
  if (configSaving) return;
  configSaving = true;
  const session = settingsSession, edits = ++settingsEdits;
  $('#btn-cfg-save').disabled = true;
  try {
    await api('/api/config', {
      method: 'POST',
      body: {
        baseUrl: $('#cfg-base').value,
        model: $('#cfg-model').value,
        apiKey: $('#cfg-key').value,
        temperature: Number($('#cfg-temp').value),
      },
    });
    await refreshBootstrap();
    if (session === settingsSession && edits === settingsEdits) $('#settings').close();
    toast('已保存模型配置');
  } catch (err) { toast('配置保存失败：' + err.message); }
  finally { configSaving = false; $('#btn-cfg-save').disabled = false; }
};
const btnExport = $('#btn-export');
if (btnExport) btnExport.onclick = () => { window.location.href = '/api/export'; };
$('#btn-more').onclick = () => loadMemos({ append: true });

/* ---------------- AI 寻迹 ---------------- */
const dlgInsight = $('#insight');
const insightState = { scope: { days: 30, tag: '' }, selected: 'default', tasks: [], title: '', text: '' };
let scopeVersion = 0;
let insightRequest = null;
let resultFrom = 'picker';

function insightView(view) {
  insightRequest?.abort();
  insightRequest = null;
  for (const id of ['picker', 'history', 'result']) {
    $('#insight-' + id).hidden = id !== view;
  }
  $('#btn-insight-history').hidden = view === 'history';
}

const insightIcons = new Set(['default', 'changes', 'connections', 'decisions', 'open-loops', 'questions']);
function selectTask(id) {
  insightState.selected = id;
  $('#insight-grid').querySelectorAll('button').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.id === id));
  });
}

async function loadInsightScope() {
  const version = ++scopeVersion;
  const scope = { days: Number($('#scope-days').value), tag: $('#scope-tag').value };
  insightState.scope = scope;
  const summary = $('#insight-scope-text');
  summary.textContent = '正在读取…';
  $('#btn-insight-run').disabled = true;
  try {
    const data = await api('/api/insights?' + new URLSearchParams(scope));
    if (version !== scopeVersion) return;
    insightState.tasks = data.perspectives;
    const { count, days, range } = data.summary;
    summary.textContent = count ? count + ' 条笔记 · 覆盖 ' + days + ' 天' : '没有笔记，请调整范围';
    insightState.subtitle = range + ' · ' + count + ' 条笔记';
    const grid = $('#insight-grid');
    grid.replaceChildren();
    for (const task of insightState.tasks) {
      const btn = document.createElement('button');
      btn.className = 'insight-card';
      btn.dataset.id = task.id;
      const icon = insightIcons.has(task.id)
        ? '<svg class="ui-icon"><use href="/icons.svg#' + task.id + '"/></svg>'
        : escapeHtml(task.icon);
      btn.innerHTML = '<span class="insight-ico" aria-hidden="true">' + icon +
        '</span><strong>' + escapeHtml(task.name) + '</strong><p>' + escapeHtml(task.description) + '</p>';
      btn.onclick = () => selectTask(task.id);
      grid.appendChild(btn);
    }
    if (!insightState.tasks.length) { summary.textContent = '没有可用的寻迹主题'; return; }
    selectTask(insightState.tasks.find(p => p.id === insightState.selected)?.id || insightState.tasks[0].id);
    $('#btn-insight-run').disabled = !count;
  } catch (e) {
    if (version === scopeVersion) summary.textContent = '读取失败：' + e.message;
  }
}

function openInsight(memoId = null) {
  insightView('picker');
  const sel = $('#scope-tag');
  sel.innerHTML = '<option value="">不限标签</option>' +
    state.tags.map(t => '<option value="' + escapeHtml(t.name) + '">#' + escapeHtml(t.name) + '</option>').join('');
  sel.value = insightState.scope.tag;
  if (sel.selectedIndex < 0) sel.selectedIndex = 0;
  dlgInsight.showModal();
  loadInsightScope();
  if (memoId) runInsight('单篇细读', '仅此条笔记', { memoId });
}

$('#nav-insight').onclick = e => { e.preventDefault(); openInsight(); };
$('#btn-insight-close').onclick = () => dlgInsight.close();
dlgInsight.onclose = () => {
  if (dlgInsight.open) return;
  insightRequest?.abort();
  scopeVersion++;
};
$('#scope-days').onchange = $('#scope-tag').onchange = loadInsightScope;
$('#btn-insight-run').onclick = () => {
  const task = insightState.tasks.find(p => p.id === insightState.selected);
  if (!task) return;
  runInsight(task.name, insightState.subtitle, {
    perspective: task.id, scope: insightState.scope, focus: $('#insight-focus').value.trim(),
  });
};

function showResult(title, sub, from) {
  resultFrom = from;
  insightView('result');
  insightState.title = title;
  insightState.text = '';
  $('#insight-result-title').textContent = title;
  $('#insight-result-sub').textContent = sub;
  $('#insight-sources').hidden = true;
  $('.insight-result-foot').hidden = true;
  $('#btn-insight-save').hidden = false;
  $('#btn-insight-chat').disabled = !!railRequest;
}

function finishResult(text, ids) {
  insightState.text = text;
  const body = $('#insight-result-body');
  body.innerHTML = renderMarkdown(text);
  body.scrollTop = 0;
  $('.insight-result-foot').hidden = false;
  const sources = $('#insight-sources');
  sources.hidden = !ids.length;
  sources.open = false;
  sources.querySelector('summary').textContent = '核对原文（' + ids.length + ' 条）';
  const list = sources.querySelector('div');
  list.replaceChildren();
  const buttons = ids.map((id, i) => {
    const btn = document.createElement('button');
    btn.textContent = '[' + (i + 1) + ']';
    btn.onclick = async () => {
      const preview = document.createElement('p');
      sources.open = true;
      list.querySelector('[aria-pressed="true"]')?.removeAttribute('aria-pressed');
      btn.setAttribute('aria-pressed', 'true');
      list.firstElementChild.replaceWith(preview);
      list.scrollTop = 0;
      preview.textContent = '读取中…';
      try {
        const { memo } = await api('/api/memos/' + id);
        preview.textContent = memo ? btn.textContent + ' ' + new Date(memo.created_at).toLocaleString() + '\n' + memo.content : '原笔记已删除';
      } catch { preview.textContent = '无法读取原笔记'; }
    };
    list.appendChild(btn);
    return btn;
  });
  const preview = document.createElement('p');
  preview.textContent = '点击编号查看对应笔记的当前内容';
  list.prepend(preview);
  if (!buttons.length) return;

  // 只替换正文中的有效编号，保留链接、代码块和无对应材料的数字。
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement.closest('code, a') && node.data.includes('[')) nodes.push(node);
  }
  for (const node of nodes) {
    const fragment = document.createDocumentFragment();
    let start = 0;
    for (const match of node.data.matchAll(/\[(\d+)\]/g)) {
      const source = buttons[Number(match[1]) - 1];
      if (!source) continue;
      const cite = document.createElement('button');
      cite.className = 'insight-cite';
      cite.textContent = match[0];
      cite.title = '查看原笔记 ' + match[1];
      cite.onclick = () => source.click();
      fragment.append(node.data.slice(start, match.index), cite);
      start = match.index + match[0].length;
    }
    if (start) {
      fragment.append(node.data.slice(start));
      node.replaceWith(fragment);
    }
  }
}

async function runInsight(title, sub, payload) {
  if (!state.llm.hasKey) {
    dlgInsight.close();
    $('#btn-settings').click();
    toast('先到设置里填模型 API Key');
    return;
  }
  showResult(title, sub, 'picker');
  const controller = new AbortController();
  insightRequest = controller;
  const body = $('#insight-result-body');
  body.textContent = '正在读你的笔记…';
  try {
    const result = await streamAi('insight', payload, controller.signal, makeMdPainter(body));
    if (!controller.signal.aborted) finishResult(result.text, result.memoIds);
  } catch (e) {
    if (!controller.signal.aborted) body.textContent = '生成失败：' + e.message;
  } finally {
    if (insightRequest === controller) insightRequest = null;
  }
}

$('#btn-insight-back').onclick = () => insightView(resultFrom);
$('#btn-insight-copy').onclick = async () => {
  try { await navigator.clipboard.writeText(insightState.text); toast('已复制'); }
  catch { toast('复制失败，请手动选中'); }
};
$('#btn-insight-save').onclick = e => saveAiMemo(e.currentTarget, '#AI/寻迹/' + insightState.title, insightState.text);

$('#btn-insight-history').onclick = async () => {
  insightView('history');
  const box = $('#history-list');
  box.textContent = '读取中…';
  try {
    const { notes } = await api('/api/insights/history?limit=30');
    box.replaceChildren();
    if (!notes.length) { box.textContent = '还没有寻迹记录'; return; }
    for (const n of notes) {
      const name = n.name || 'AI 寻迹';
      const date = new Date(n.created_at).toLocaleString();
      const el = document.createElement('button');
      el.className = 'history-item';
      el.innerHTML = '<div class="hi-top"><span class="hi-name">' + escapeHtml(name) +
        '</span><span>' + date + '</span></div><p>' + escapeHtml(n.content.replace(/\s+/g, ' ').slice(0, 90)) + '</p>';
      el.onclick = () => {
        showResult(name, date, 'history');
        finishResult(n.content, n.memo_ids || []);
      };
      box.appendChild(el);
    }
  } catch (e) { box.textContent = '读取失败：' + e.message; }
};
$('#btn-insight-back2').onclick = () => insightView('picker');

/* ---------------- 桌面壳（Electron）：窗口按钮由页面驱动 ---------------- */
const shellBridge = (() => {
  if (window.__shell) {
    return {
      post: (a) => { try { window.__shell.post(a); } catch (e) { /* 忽略 */ } },
      onState: (fn) => { try { window.__shell.onState((s) => fn(!!(s && s.max))); } catch (e) { /* 忽略 */ } },
    };
  }
  if (window.chrome && window.chrome.webview) {
    return {
      post: (a) => { try { window.chrome.webview.postMessage({ type: 'win', action: a }); } catch (e) { /* 忽略 */ } },
      onState: (fn) => window.chrome.webview.addEventListener('message', (e) => {
        const d = e.data || {};
        if (d.type === 'shell') fn(!!d.max);
      }),
    };
  }
  return null;
})();

if (shellBridge) {
  document.body.classList.add('shell');
  if (window.__shell?.platform === 'darwin') {
    document.body.classList.add('mac-shell');
    $('#search').placeholder = '⌘K';
  }
  const ICON_MAX = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.6" y="3.6" width="8.8" height="8.8" rx="2"/></svg>';
  const ICON_RESTORE = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.6" y="5.2" width="8.2" height="8.2" rx="1.8"/><path d="M5.2 5.2V4a1.5 1.5 0 0 1 1.5-1.5h4.6A1.5 1.5 0 0 1 12.8 4v4.6a1.5 1.5 0 0 1-1.5 1.5h-1.1"/></svg>';
  const applyMaxGlyph = (v) => {
    const b = document.querySelector('[data-win="max"]');
    if (b) b.innerHTML = v ? ICON_RESTORE : ICON_MAX;
    document.body.classList.toggle('is-max', !!v);
  };
  const box = $('#win-controls');
  if (box) {
    box.hidden = false;
    box.querySelector('[data-win="min"]').onclick = () => shellBridge.post('minimize');
    box.querySelector('[data-win="max"]').onclick = () => shellBridge.post('maximize');
    box.querySelector('[data-win="close"]').onclick = () => shellBridge.post('close');
  }
  // 拖动 / 双击最大化 / 缩放 / 光标全部由壳（-webkit-app-region + 系统窗口）处理
  shellBridge.onState(applyMaxGlyph);
}
/* ---------------- 启动时自动检查更新 ---------------- */
const UPDATE_SKIP_KEY = 'notidea.skipVer';

async function promptUpdate(r) {
  const dlg = $('#update-prompt');
  if (!dlg) return;
  $('#up-ver').textContent = 'v' + r.latest;
  const notes = $('#up-notes');
  notes.innerHTML = r.notes ? renderMarkdown(r.notes) : '<p class="muted small">（这个版本没有写更新说明）</p>';
  $('#up-status').textContent = '当前版本 v' + r.current;
  const skip = $('#up-skip');
  const later = $('#up-later');
  const now = $('#up-now');
  now.textContent = r.manualUpdate ? '查看更新说明' : '下载并安装';
  skip.onclick = () => {
    try { localStorage.setItem(UPDATE_SKIP_KEY, r.latest); } catch (e) { /* 忽略 */ }
    dlg.close();
  };
  later.onclick = () => dlg.close();
  now.onclick = async () => {
    dlg.close();
    $('#btn-settings').onclick();
    if (r.manualUpdate) { $('#btn-check-update').click(); return; }
    await installUpdate($('#up-status'), now);
  };
  renderUpdateState();
  dlg.showModal();
}

async function autoCheckUpdate() {
  try {
    const skipped = localStorage.getItem(UPDATE_SKIP_KEY) || '';
    const r = await api('/api/update/check');
    if (!r || r.error || !r.hasUpdate) return;
    if (skipped && skipped === r.latest) return;   // 用户选了「跳过此版本」
    await promptUpdate(r);
  } catch (e) { /* 离线/接口异常都不打扰用户 */ }
}
/* ---------------- 启动 ---------------- */
(async function boot() {
  await refreshBootstrap();
  if (!await openFromQuery()) await loadMemos();
  updateHint();
  if (!state.stats.total && !APP().classList.contains('rail-open')) draft.focus();
  if (state.testMode) {
    document.title = '拾念测试版 · Notidea';
    document.body.classList.add('test-mode');
    $('.brand-suffix').textContent = '测试版';
    $('[data-win="close"]').title = '退出测试版';
    $('#btn-check-update').hidden = true;
    $('#btn-shortcut').closest('.update-row').hidden = true;
    $('#btn-data-dir').hidden = true;
    $('#update-note').textContent = '测试版使用独立数据和模型配置，关闭窗口后重新打开即可加载工作区最新代码。';
  } else {
    setTimeout(autoCheckUpdate, 1500);
  }
})();

/* ---------------- 笔记菜单（⋯） ---------------- */
let menuCard = null;

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

function downloadFile(name, text, mime) {
  const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function ensureMemoMenu() {
  let el = document.getElementById('memo-menu');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'memo-menu';
  el.className = 'memo-menu';
  el.hidden = true;
  el.innerHTML =
    '<button data-menu="share">分享念卡</button>' +
    '<button data-menu="edit">编辑</button>' +
    '<button data-menu="copy">复制</button>' +
    '<div class="menu-sep"></div>' +
    '<button data-menu="pin">置顶</button>' +
    '<button data-menu="insight">单篇细读</button>' +
    '<button data-menu="related">相似笔记</button>' +
    '<button data-menu="comment">批注</button>' +
    '<button data-menu="more" class="menu-more">更多<span class="chev">›</span></button>' +
    '<div class="menu-sub" hidden>' +
      '<button data-menu="quote">复制引用 [[链接]]</button>' +
      '<button data-menu="export-md">导出 Markdown</button>' +
      '<button data-menu="copy-json">复制 JSON</button>' +
    '</div>' +
    '<div class="menu-sep"></div>' +
    '<button data-menu="del" class="danger">删除</button>' +
    '<div class="menu-foot" id="memo-menu-foot"></div>';

  el.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-menu]');
    if (!b) return;
    const act = b.dataset.menu;
    if (act === 'more') {
      const sub = el.querySelector('.menu-sub');
      sub.hidden = !sub.hidden;
      return;
    }
    hideMemoMenu();
    if (menuCard) memoAction(act, menuCard);
  });

  document.body.appendChild(el);
  document.addEventListener('click', (ev) => {
    if (el.hidden) return;
    if (ev.target.closest('#memo-menu') || ev.target.closest('[data-act="menu"]')) return;
    hideMemoMenu();
  }, true);
  window.addEventListener('resize', hideMemoMenu);
  document.addEventListener('scroll', (ev) => {
    if (el.hidden) return;
    if (ev.target && ev.target.closest && ev.target.closest('#memo-menu')) return;
    hideMemoMenu();
  }, true);
  return el;
}

function openMemoMenu(card, btn) {
  const menu = ensureMemoMenu();
  menuCard = card;
  const memo = state.memos.find((m) => m.id === Number(card.dataset.id));
  if (!memo) return;
  menu.querySelector('[data-menu="pin"]').textContent = memo.pinned ? '取消置顶' : '置顶';
  const count = Array.isArray(memo.comments) ? memo.comments.length : Number(memo.comments || 0);
  menu.querySelector('[data-menu="comment"]').textContent = count ? '批注（' + count + '）' : '批注';
  const words = (memo.content || '').replace(/\s+/g, '').length;
  const edited = memo.updated_at && memo.updated_at - memo.created_at > 60000;
  menu.querySelector('.menu-sub').hidden = true;
  document.getElementById('memo-menu-foot').textContent = words + ' 字 · ' + (edited ? '编辑于 ' : '写于 ') + fmtTime(edited ? memo.updated_at : memo.created_at);
  menu.hidden = false;

  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth || 200;
  const mh = menu.offsetHeight || 320;
  let left = Math.min(r.right - mw, window.innerWidth - mw - 12);
  if (left < 12) left = 12;
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 12) top = Math.max(12, r.top - mh - 6);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.focus();
}

function hideMemoMenu() {
  const el = document.getElementById('memo-menu');
  if (el) el.hidden = true;
}

/* ---------------- 批注 ---------------- */
const commentLoads = new WeakMap();
const commentDeleting = new Set();

function syncCommentCount(card, count) {
  const id = Number(card.dataset.id);
  count = Math.max(0, Array.isArray(count) ? count.length : Number(count) || 0);
  const memo = state.memos.find((m) => m.id === id);
  if (memo) memo.comments = count;
  let badge = card.querySelector('.memo-comment-count');
  if (!count) { if (badge) badge.remove(); return; }
  if (!badge) {
    const head = card.querySelector('.memo-head');
    if (!head) return;
    badge = document.createElement('button');
    badge.className = 'memo-comment-count';
    badge.dataset.act = 'comment-toggle';
    badge.title = '批注';
    head.insertBefore(badge, head.querySelector('.memo-back, .memo-words'));
  }
  badge.textContent = '✎ ' + count;
}

async function toggleCommentBox(card, forceOpen) {
  const box = card.querySelector('.comment-box');
  if (!box) return;
  if (!forceOpen && !box.hidden) { box.hidden = true; return; }
  box.hidden = false;
  const input = box.querySelector('input');
  if (input && card.isConnected) input.focus();
  await loadComments(card);
}

async function loadComments(card) {
  const id = Number(card.dataset.id);
  const box = card.querySelector('.comment-box');
  const list = box.querySelector('.comment-list');
  const version = (commentLoads.get(card) || 0) + 1;
  commentLoads.set(card, version);
  try {
    const { comments } = await api('/api/memos/' + id + '/comments');
    if (commentLoads.get(card) !== version || !card.isConnected) return;
    renderComments(list, comments);
    syncCommentCount(card, comments.length);
  } catch (e) {
    if (commentLoads.get(card) !== version || !card.isConnected) return;
    list.innerHTML = '<span class="muted small">批注加载失败：' + escapeHtml(e.message) + '（重新展开可重试）</span>';
  }
}

function renderComments(list, comments) {
  if (!comments.length) { list.innerHTML = '<span class="muted small">还没有批注</span>'; return; }
  list.innerHTML = comments.map((c) => {
    const when = c.remind_at && !c.done
      ? '<span class="comment-remind" title="提醒时间">⏰ ' + escapeHtml(fmtRemind(c.remind_at)) + '</span>'
      : (c.remind_at && c.done ? '<span class="comment-remind done">⏰ 已完成</span>' : '');
    return '<div class="comment-item" data-cid="' + c.id + '">' +
      when +
      '<span class="comment-text">' + escapeHtml(c.content) + '</span>' +
      '<span class="comment-time muted small">' + fmtTime(c.created_at) + '</span>' +
      '<button class="comment-del" title="删除批注">✕</button>' +
    '</div>';
  }).join('');
  list.querySelectorAll('.comment-del').forEach((b) => {
    b.onclick = async (ev) => {
      const item = ev.target.closest('.comment-item');
      const cid = item.dataset.cid;
      if (commentDeleting.has(cid)) return;
      const card = list.closest('.memo');
      commentDeleting.add(cid);
      b.disabled = true;
      let deleted = false;
      try {
        const result = await api('/api/comments/' + cid, { method: 'DELETE' });
        if (result?.deleted === false) toast('这条批注已被删除');
        deleted = true;
        commentLoads.set(card, (commentLoads.get(card) || 0) + 1);
        const memo = state.memos.find((m) => m.id === Number(card.dataset.id));
        if (memo) syncCommentCount(card, (Array.isArray(memo.comments) ? memo.comments.length : Number(memo.comments) || 0) - 1);
        item.remove();
        await Promise.all([loadComments(card), refreshReminderCount(), refreshBootstrap()]);
        if (state.search) await loadMemos();
      } catch (e) {
        toast((deleted ? '批注已删除，刷新失败：' : '批注删除失败：') + e.message);
      } finally {
        commentDeleting.delete(cid);
        b.disabled = false;
      }
    };
  });
}

const commentSaving = new Set();
const commentDrafts = new Map();
async function sendComment(card) {
  const id = Number(card.dataset.id);
  if (commentSaving.has(id)) return;
  const box = card.querySelector('.comment-box');
  const input = box.querySelector('input');
  const original = input.value;
  const text = original.trim();
  if (!text) return;
  const button = box.querySelector('[data-act="comment-send"]');
  commentSaving.add(id);
  button.disabled = true;
  let saved = false;
  try {
    const { memo } = await api('/api/memos/' + id + '/comments', { method: 'POST', body: { content: text } });
    saved = true;
    if (input.value === original) input.value = '';
    if (commentDrafts.get(id) === original) {
      commentDrafts.delete(id);
      if (!card.isConnected) {
        const current = document.querySelector('.memo[data-id="' + id + '"] .comment-input input');
        if (current && current.value === original) current.value = '';
      }
    }
    commentLoads.set(card, (commentLoads.get(card) || 0) + 1);
    if (memo) syncCommentCount(card, memo.comments);
    toast('批注已保存');
    await Promise.all([loadComments(card), refreshReminderCount()]);
  } catch (e) { toast((saved ? '批注已保存，刷新失败：' : '批注保存失败：') + e.message); }
  finally { commentSaving.delete(id); button.disabled = false; }
}

/* ---------------- 单条笔记模式（?memo=id / ?memo=id&float=1） ---------------- */
async function openFromQuery() {
  const q = new URLSearchParams(location.search);
  const id = Number(q.get('memo') || 0);
  if (!id) return;
  document.body.classList.add('single-mode');
  if (q.get('float') === '1') document.body.classList.add('float-mode');
  try {
    const { memo } = await api('/api/memos/' + id);
    if (memo) {
      try {
        const links = await api('/api/memos/' + id + '/links');
        memo.backlinks = (links.backlinks || []).length;
      } catch (e) { /* 忽略 */ }
    }
    if (!memo) { toast('笔记不存在'); document.body.classList.remove('single-mode', 'float-mode'); return; }
    state.memos = [memo];
    renderList();
    $('#list-title').textContent = '单条笔记';
    const back = document.createElement('a');
    back.href = '/';
    back.className = 'single-back';
    back.textContent = '← 回到全部笔记';
    document.querySelector('.topbar').prepend(back);
    document.title = '一条笔记 · 拾念';
    return true;
  } catch (e) {
    document.body.classList.remove('single-mode', 'float-mode');
    toast('打开失败：' + e.message);
  }
}

/* ---------------- 分享长图（纯 canvas，本地生成） ---------------- */
const SHARE_W = 1080;
const SHARE_H = 1440;

function wrapLines(ctx, text, maxWidth) {
  const out = [];
  const paras = String(text || '').split(/\r?\n/);
  for (const para of paras) {
    if (!para.trim()) { out.push(''); continue; }
    let line = '';
    for (const ch of para) {
      const next = line + ch;
      if (ctx.measureText(next).width > maxWidth && line) {
        out.push(line);
        line = ch;
      } else {
        line = next;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function openShare(memo) {
  const dlg = $('#share');
  const canvas = $('#share-canvas');
  const measure = document.createElement('canvas').getContext('2d');
  const FONT_BODY = '40px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
  const LINE_H = 62;

  measure.font = FONT_BODY;
  const lines = wrapLines(measure, memo.content, SHARE_W - 2 * 96);

  const imgMeta = (memo.files || []).find((f) => (f.mime || '').startsWith('image/'));
  let img = null;
  let imgW = 0;
  let imgH = 0;
  if (imgMeta) {
    try {
      img = await loadImage(imgMeta.url);
      const maxW = SHARE_W - 2 * 96;
      const maxH = 520;
      const scale = Math.min(maxW / img.width, maxH / img.height);
      imgW = Math.round(img.width * scale);
      imgH = Math.round(img.height * scale);
    } catch (e) { img = null; imgW = 0; imgH = 0; }
  }

  const headerH = 190;
  const bodyH = lines.length * LINE_H + 40;
  const imgBlock = img ? imgH + 54 : 0;
  const tagsH = (memo.tags && memo.tags.length) ? 90 : 40;
  const footerH = 120;
  const height = Math.max(1080, Math.min(1600, headerH + imgBlock + bodyH + tagsH + footerH));
  canvas.width = SHARE_W;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#f7f4ee';
  ctx.fillRect(0, 0, SHARE_W, height);
  ctx.strokeStyle = 'rgba(35,32,28,0.10)';
  ctx.lineWidth = 2;
  ctx.strokeRect(28, 28, SHARE_W - 56, height - 56);

  const d = new Date(memo.created_at);
  ctx.fillStyle = '#1f6f4a';
  ctx.beginPath(); ctx.arc(96, 108, 22, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#f7f4ee';
  ctx.font = 'bold 26px Georgia, "Times New Roman", serif';
  ctx.textAlign = 'center';
  ctx.fillText('f', 96, 118);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#23201c';
  ctx.font = '600 30px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
  ctx.fillText('拾念', 134, 118);

  ctx.fillStyle = '#8b8580';
  ctx.font = '26px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
  const pad2 = (n) => String(n).padStart(2, '0');
  const dateText = d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  ctx.textAlign = 'right';
  ctx.fillText(dateText, SHARE_W - 96, 118);
  ctx.textAlign = 'left';

  let y = headerH;
  if (img) {
    ctx.save();
    roundRect(ctx, 96, y, imgW, imgH, 18);
    ctx.clip();
    ctx.drawImage(img, 96, y, imgW, imgH);
    ctx.restore();
    y += imgH + 54;
  }

  ctx.fillStyle = '#23201c';
  ctx.font = FONT_BODY;
  let ty = y + 46;
  const maxLines = Math.max(1, Math.floor((height - footerH - 40 - ty) / LINE_H));
  const shown = lines.slice(0, maxLines);
  if (lines.length > shown.length && shown.length) {
    shown[shown.length - 1] = shown[shown.length - 1].replace(/.{2}$/, '') + '…';
  }
  for (const line of shown) {
    ctx.fillText(line, 96, ty);
    ty += LINE_H;
  }

  const tags = memo.tags || [];
  if (tags.length) {
    let tx = 96;
    const tagY = height - 150;
    ctx.font = '28px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
    for (const t of tags.slice(0, 6)) {
      const label = '#' + t;
      const w = ctx.measureText(label).width + 34;
      if (tx + w > SHARE_W - 96) break;
      ctx.fillStyle = 'rgba(31,111,74,0.10)';
      roundRect(ctx, tx, tagY - 34, w, 48, 24);
      ctx.fill();
      ctx.fillStyle = '#1f6f4a';
      ctx.fillText(label, tx + 17, tagY);
      tx += w + 14;
    }
  }

  ctx.fillStyle = '#8b8580';
  ctx.font = '24px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
  ctx.fillText('写于 拾念 · 数据都在自己电脑里', 96, height - 84);

  $('#share-hint').textContent = '长图适合发朋友圈；图片只在本机生成，不会上传。';
  dlg.showModal();
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('图片加载失败'));
    im.src = src;
  });
}

async function canvasBlob() {
  const canvas = $('#share-canvas');
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
}

document.addEventListener('DOMContentLoaded', () => {
  const dlg = $('#share');
  if (!dlg) return;
  $('#btn-share-close').onclick = () => dlg.close();
  $('#btn-share-save').onclick = async () => {
    const blob = await canvasBlob();
    if (!blob) return toast('生成失败');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'notidea-' + Date.now() + '.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('已保存');
  };
  $('#btn-share-copy').onclick = async () => {
    try {
      const blob = await canvasBlob();
      if (!blob) throw new Error('生成失败');
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error('浏览器不支持复制图片');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('图片已复制');
    } catch (e) {
      toast('这个环境不能复制图片，请用「保存图片」');
    }
  };
});

/* 动效：主按钮涟漪 + 卡片鼠标光斑 */
document.addEventListener('pointerdown', (e) => {
  const btn = e.target.closest('.primary-btn, .new-btn');
  if (!btn || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const r = btn.getBoundingClientRect();
  const size = Math.max(r.width, r.height);
  const s = document.createElement('span');
  s.className = 'ripple';
  s.style.cssText = 'width:' + size + 'px;height:' + size + 'px;left:' + (e.clientX - r.left - size / 2) + 'px;top:' + (e.clientY - r.top - size / 2) + 'px';
  btn.appendChild(s);
  s.addEventListener('animationend', () => s.remove());
});
document.addEventListener('pointermove', (e) => {
  const card = e.target.closest && e.target.closest('.memo');
  if (!card) return;
  const r = card.getBoundingClientRect();
  card.style.setProperty('--mx', (e.clientX - r.left) + 'px');
  card.style.setProperty('--my', (e.clientY - r.top) + 'px');
}, { passive: true });

/* ================= 顶栏视图菜单 / 搜索 / 筛选 / 工具栏 / 多选 ================= */
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const popCloseTimers = new WeakMap();
function popOpen(el) {
  if (!el) return;
  clearTimeout(popCloseTimers.get(el));
  popCloseTimers.delete(el);
  if (!el.hidden && !el.classList.contains('closing')) return;
  el.classList.remove('closing');
  el.hidden = false;
  replayClass(el, 'opening');
}
function popClose(el, immediate = false) {
  if (!el) return;
  if (immediate || reduceMotion()) {
    clearTimeout(popCloseTimers.get(el));
    popCloseTimers.delete(el);
    el.hidden = true;
    el.classList.remove('closing', 'opening');
    return;
  }
  if (el.hidden || el.classList.contains('closing')) return;
  const current = getComputedStyle(el);
  el.style.setProperty('--pop-close-opacity', current.opacity);
  el.style.setProperty('--pop-close-transform', current.transform);
  el.style.setProperty('--pop-close-filter', current.filter);
  el.classList.remove('opening');
  el.classList.add('closing');
  popCloseTimers.set(el, setTimeout(() => {
    el.hidden = true;
    el.classList.remove('closing');
    popCloseTimers.delete(el);
  }, 180));
}
const POPS = ['#view-pop', '#search-pop', '#filter-pop', '#mention-pop'];
function closePopsExcept(keep) { POPS.forEach((s) => { if (s !== keep) popClose($(s)); }); }

/* 折叠区：高度动画 */
function toggleAcc(root, key, force) {
  const body = root.querySelector('[data-acc-body="' + key + '"]');
  const head = root.querySelector('[data-acc="' + key + '"]');
  if (!body) return;
  const open = force !== undefined ? force : !body.classList.contains('open');
  body.classList.toggle('open', open);
  if (head) head.classList.toggle('open', open);
}

/* ---- 视图菜单：排序 / 来源 / 多选 / 导出 ---- */
const ORDER_LABEL = { '': '创建时间，从新到旧', created_asc: '创建时间，从旧到新', updated_desc: '最近编辑' };
const SOURCE_LABEL = { '': '全部', local: '本地记录', ai: 'AI 生成', import: '导入' };
function syncViewPop() {
  $('#sort-label').textContent = ORDER_LABEL[state.view.order] || ORDER_LABEL[''];
  $('#source-label').textContent = SOURCE_LABEL[state.view.source] || '全部';
  document.querySelectorAll('#view-pop [data-order]').forEach((b) => b.classList.toggle('on', b.dataset.order === state.view.order));
  document.querySelectorAll('#view-pop [data-source]').forEach((b) => b.classList.toggle('on', b.dataset.source === state.view.source));
}
$('#btn-view').onclick = (e) => {
  e.stopPropagation();
  const pop = $('#view-pop');
  if (!pop.hidden && !pop.classList.contains('closing')) { popClose(pop); $('#btn-view').classList.remove('open'); return; }
  closePopsExcept('#view-pop');
  syncViewPop();
  popOpen(pop);
  $('#btn-view').classList.add('open');
};
$('#view-pop').addEventListener('click', (e) => {
  e.stopPropagation();
  const acc = e.target.closest('[data-acc]');
  if (acc) { toggleAcc($('#view-pop'), acc.dataset.acc); return; }
  const ord = e.target.closest('[data-order]');
  if (ord) { state.view.order = ord.dataset.order; syncViewPop(); loadMemos(); return; }
  const src = e.target.closest('[data-source]');
  if (src) { state.view.source = src.dataset.source; syncViewPop(); syncFilterPop(); loadMemos(); return; }
  if (e.target.closest('#btn-multi')) { popClose($('#view-pop')); $('#btn-view').classList.remove('open'); enterSelect(); return; }
  if (e.target.closest('#btn-view-export')) { popClose($('#view-pop')); $('#btn-view').classList.remove('open'); window.location.href = '/api/export'; }
});

/* ---- 搜索框：快捷搜索 + 最近搜索 + 关键词 / AI 模式 ---- */
state.searchMode = 'kw';
const RECENT_KEY = 'recentSearch';
const getRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; } };
function pushRecent(q) {
  if (!q) return;
  const list = [q, ...getRecent().filter((x) => x !== q)].slice(0, 6);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}
function renderRecent() {
  const list = getRecent();
  $('#recent-cap').hidden = !list.length;
  $('#recent-list').innerHTML = list.map((q) => '<button class="opt" data-recent="' + escapeHtml(q) + '">' + escapeHtml(q) + '</button>').join('');
}
function setSearchMode(mode) {
  state.searchMode = mode;
  document.querySelectorAll('#search-mode [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('#search-wrap').classList.toggle('ai-mode', mode === 'ai');
  $('#search').placeholder = mode === 'ai' ? '问一个只有笔记知道的问题，回车提问' : 'Ctrl+K';
}
let suppressSearchPop = false;
$('#search').addEventListener('focus', () => {
  $('#search-wrap').classList.add('focus');
  if (suppressSearchPop) return;
  closePopsExcept('#search-pop');
  renderRecent();
  if (!$('#search').value) popOpen($('#search-pop'));
});
$('#search-wrap').addEventListener('focusout', (e) => {
  if (!$('#search-wrap').contains(e.relatedTarget)) {
    $('#search-wrap').classList.remove('focus');
    popClose($('#search-pop'));
  }
});
$('#search').addEventListener('input', () => {
  if ($('#search').value || document.activeElement !== $('#search')) popClose($('#search-pop'), true);
  else popOpen($('#search-pop'));
}, true);
$('#search').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.key === 'Enter') {
    const q = $('#search').value.trim();
    if (!q) return;
    pushRecent(q);
    if (state.searchMode === 'ai') {
      e.preventDefault();
      openRail();
      if (railRequest) { toast('请先等待当前回答完成'); return; }
      askInput.value = q;
      sendTurn();
    }
  }
});
$('#search-mode').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mode]');
  if (!b) return;
  e.preventDefault();
  setSearchMode(b.dataset.mode);
});
$('#search-pop').addEventListener('click', (e) => {
  e.preventDefault();
  const quick = e.target.closest('[data-quick]');
  if (quick) {
    const k = quick.dataset.quick;
    popClose($('#search-pop'), true);
    $('#search').blur();
    if (k === 'onthisday') { state.view.onThisDay = true; state.filter = { type: 'all' }; state.has = ''; loadMemos(); }
    else setFilter({ type: k });
    return;
  }
  const rec = e.target.closest('[data-recent]');
  if (rec) {
    $('#search').value = rec.dataset.recent;
    $('#search').dispatchEvent(new Event('input', { bubbles: true }));
  }
});

/* ---- 筛选面板 ---- */
function fillFilterTags() {
  const sel = $('#flt-tag');
  const cur = state.view.tag;
  sel.innerHTML = '<option value="">选择标签…</option>' + state.tags.map((t) => '<option value="' + escapeHtml(t.name) + '">#' + escapeHtml(t.name) + '</option>').join('');
  sel.value = cur;
}
const toDateInput = (ms) => { if (!ms) return ''; const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
function syncFilterPop() {
  const v = state.view;
  document.querySelectorAll('#filter-pop [data-range]').forEach((b) => b.classList.toggle('on', b.dataset.range === v.range));
  document.querySelectorAll('#filter-pop [data-tagmode]').forEach((b) => b.classList.toggle('on', b.dataset.tagmode === v.tagMode));
  document.querySelectorAll('#filter-pop [data-fhas]').forEach((b) => b.classList.toggle('on', v.fhas.includes(b.dataset.fhas)));
  document.querySelectorAll('#filter-pop [data-fsource]').forEach((b) => b.classList.toggle('on', b.dataset.fsource === v.source));
  $('#flt-tag').hidden = !(v.tagMode === 'include' || v.tagMode === 'exclude');
  if (v.range !== 'custom') { $('#flt-since').value = toDateInput(v.since); $('#flt-until').value = toDateInput(v.until ? v.until - 86400000 : 0); }
  const active = !!(v.range || v.tagMode || v.fhas.length || v.source || v.onThisDay);
  $('#btn-filter').classList.toggle('active', active);
  $('#list-sub').dataset.filter = active ? '1' : '';
}
function rangeOf(key) {
  const now = new Date(); now.setHours(0, 0, 0, 0);
  const end = now.getTime() + 86400000;
  if (key === 'month') return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), end];
  if (key === 'lastmonth') return [new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(), new Date(now.getFullYear(), now.getMonth(), 1).getTime()];
  const n = Number(key);
  return [end - n * 86400000, end];
}
$('#btn-filter').onclick = (e) => {
  e.stopPropagation();
  const pop = $('#filter-pop');
  if (!pop.hidden && !pop.classList.contains('closing')) { popClose(pop); return; }
  closePopsExcept('#filter-pop');
  fillFilterTags();
  syncFilterPop();
  popOpen(pop);
};
$('#filter-pop').addEventListener('click', (e) => {
  e.stopPropagation();
  const v = state.view;
  const acc = e.target.closest('[data-acc]');
  if (acc) { toggleAcc($('#filter-pop'), acc.dataset.acc); return; }
  const r = e.target.closest('[data-range]');
  if (r) {
    if (v.range === r.dataset.range) { v.range = ''; v.since = 0; v.until = 0; }
    else { v.range = r.dataset.range; [v.since, v.until] = rangeOf(v.range); }
  }
  const tm = e.target.closest('[data-tagmode]');
  if (tm) {
    v.tagMode = v.tagMode === tm.dataset.tagmode ? '' : tm.dataset.tagmode;
    if (v.tagMode === 'notags' || !v.tagMode) v.tag = '';
    syncFilterPop();
    if (v.tagMode === 'include' || v.tagMode === 'exclude') { $('#flt-tag').focus(); }
  }
  const fh = e.target.closest('[data-fhas]');
  if (fh) { const k = fh.dataset.fhas; v.fhas = v.fhas.includes(k) ? v.fhas.filter((x) => x !== k) : [...v.fhas, k]; }
  const fs = e.target.closest('[data-fsource]');
  if (fs) v.source = v.source === fs.dataset.fsource ? '' : fs.dataset.fsource;
  if (e.target.closest('#btn-filter-clear')) {
    Object.assign(v, { source: '', since: 0, until: 0, range: '', tagMode: '', tag: '', fhas: [], onThisDay: false });
  }
  if (r || tm || fh || fs || e.target.closest('#btn-filter-clear')) { syncFilterPop(); syncViewPop(); loadMemos(); }
});
$('#flt-tag').onchange = () => { state.view.tag = $('#flt-tag').value; loadMemos(); };
['#flt-since', '#flt-until'].forEach((s) => $(s).addEventListener('change', () => {
  const a = $('#flt-since').value, b = $('#flt-until').value;
  const v = state.view;
  v.range = (a || b) ? 'custom' : '';
  v.since = a ? new Date(a + 'T00:00:00').getTime() : 0;
  v.until = b ? new Date(b + 'T00:00:00').getTime() + 86400000 : 0;
  syncFilterPop();
  loadMemos();
}));

/* 点外部关闭所有弹层 */
document.addEventListener('click', (e) => {
  if (e.target.closest('.pop') || e.target.closest('#search-wrap') || e.target.closest('#btn-view') || e.target.closest('#btn-filter') || e.target.closest('[data-tool="mention"]')) return;
  closePopsExcept(null);
  $('#btn-view').classList.remove('open');
});

/* ---- 输入框工具栏 ---- */
function wrapSel(before, after = '', placeholder = '') {
  const s = draft.selectionStart, t = draft.selectionEnd;
  const sel = draft.value.slice(s, t) || placeholder;
  draft.setRangeText(before + sel + after, s, t, 'end');
  if (!draft.value.slice(s, t).length && placeholder) {
    draft.selectionStart = s + before.length;
    draft.selectionEnd = s + before.length + sel.length;
  }
  draft.focus();
  updateHint();
}
function prefixLines(fn) {
  const v = draft.value;
  let s = v.lastIndexOf('\n', draft.selectionStart - 1) + 1;
  let t = v.indexOf('\n', draft.selectionEnd); if (t === -1) t = v.length;
  const lines = v.slice(s, t).split('\n').map((l, i) => fn(l, i));
  draft.setRangeText(lines.join('\n'), s, t, 'end');
  draft.focus();
  updateHint();
}
$('#composer-tools').addEventListener('mousedown', (e) => { if (e.target.closest('[data-tool]')) e.preventDefault(); });
$('#composer-tools').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tool]');
  if (!b) return;
  replayClass(b, 'tap');
  const tool = b.dataset.tool;
  if (tool === 'tag') wrapSel('#', '');
  if (tool === 'bold') wrapSel('**', '**', '加粗');
  if (tool === 'ul') prefixLines((l) => (/^- /.test(l) ? l.slice(2) : '- ' + l));
  if (tool === 'ol') prefixLines((l, i) => (/^\d+\. /.test(l) ? l.replace(/^\d+\. /, '') : (i + 1) + '. ' + l));
  if (tool === 'mention') openMention();
});

/* ---- @ 引用笔记 ---- */
let mentionTimer, mentionFromAt = false;
async function fillMention(q) {
  const qs = new URLSearchParams({ limit: 8 });
  if (q) qs.set('search', q);
  let memos = [];
  try { memos = (await api('/api/memos?' + qs.toString())).memos; } catch (e) { /* 忽略 */ }
  const box = $('#mention-list');
  if (!memos.length) { box.innerHTML = '<div class="muted small mention-empty">没有匹配的笔记</div>'; return; }
  box.innerHTML = memos.map((m, i) => '<button class="opt mention-item' + (i === 0 ? ' on' : '') + '" data-slug="' + escapeHtml(m.slug) + '" style="--d:' + i + '">' +
    '<span>' + escapeHtml(String(m.content).replace(/\s+/g, ' ').slice(0, 60)) + '</span><small>' + dayLabel(m.created_at) + '</small></button>').join('');
}
function openMention(fromAt = false) {
  mentionFromAt = fromAt;
  closePopsExcept('#mention-pop');
  $('#mention-q').value = '';
  popOpen($('#mention-pop'));
  fillMention('');
  setTimeout(() => $('#mention-q').focus(), 30);
}
function pickMention(slug) {
  popClose($('#mention-pop'));
  draft.focus();
  if (mentionFromAt) {
    const p = draft.selectionStart;
    if (draft.value[p - 1] === '@') draft.setRangeText('', p - 1, p, 'end');
  }
  wrapSel('[[' + slug + ']] ');
}
$('#mention-q').addEventListener('input', () => { clearTimeout(mentionTimer); mentionTimer = setTimeout(() => fillMention($('#mention-q').value.trim()), 160); });
$('#mention-q').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  const items = [...document.querySelectorAll('#mention-list .mention-item')];
  const idx = items.findIndex((x) => x.classList.contains('on'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!items.length) return;
    const next = (idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items.forEach((x, i) => x.classList.toggle('on', i === next));
    items[next].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (items[idx]) pickMention(items[idx].dataset.slug);
  } else if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    popClose($('#mention-pop')); draft.focus();
  }
});
$('#mention-list').addEventListener('click', (e) => { const b = e.target.closest('.mention-item'); if (b) pickMention(b.dataset.slug); });
draft.addEventListener('input', (e) => { if (e.data === '@') openMention(true); });

/* ---- 多选笔记 ---- */
state.selected = new Set();
function syncSelectBar() {
  $('#select-count').textContent = '已选 ' + state.selected.size + ' 条';
  document.querySelectorAll('.memo').forEach((c) => c.classList.toggle('selected', state.selected.has(Number(c.dataset.id))));
}
function enterSelect() {
  state.selected.clear();
  document.body.classList.add('select-mode');
  popOpen($('#select-bar'));
  syncSelectBar();
}
function exitSelect() {
  document.body.classList.remove('select-mode');
  state.selected.clear();
  syncSelectBar();
  popClose($('#select-bar'));
}
$('#memo-list').addEventListener('click', (e) => {
  if (!document.body.classList.contains('select-mode')) return;
  const card = e.target.closest('.memo');
  if (!card) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const id = Number(card.dataset.id);
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  replayClass(card, 'tick');
  syncSelectBar();
}, true);
$('#sel-all').onclick = () => {
  const all = state.memos.map((m) => m.id);
  if (state.selected.size === all.length) state.selected.clear(); else all.forEach((id) => state.selected.add(id));
  syncSelectBar();
};
$('#sel-pin').onclick = async () => {
  if (!state.selected.size) return toast('先选几条笔记');
  for (const id of state.selected) await api('/api/memos/' + id, { method: 'PUT', body: { pinned: true } });
  toast('已置顶 ' + state.selected.size + ' 条');
  exitSelect(); await loadMemos();
};
async function memoMarkdown(m) {
  const { comments } = await api('/api/memos/' + m.id + '/comments');
  if (!comments.length) return m.content + '\n';
  const stamp = t => new Date(t).toLocaleString('zh-CN', { hour12: false });
  const lines = comments.map(c => {
    const reminder = c.remind_at ? ' · ' + (c.done ? '已完成' : '提醒') + ' ' + stamp(c.remind_at) : '';
    return '- ' + stamp(c.created_at) + reminder + ' — ' + c.content.replace(/\n/g, '\n  ');
  });
  return m.content + '\n\n### 批注\n\n' + lines.join('\n') + '\n';
}
$('#sel-export').onclick = async () => {
  if (!state.selected.size) return toast('先选几条笔记');
  const notes = state.memos.filter(m => state.selected.has(m.id));
  if (notes.length !== state.selected.size) return toast('选中的笔记已变化，请重新选择');
  try {
    const sections = await Promise.all(notes.map(async m => {
      const d = new Date(m.created_at);
      return '## ' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + fmtTime(m.created_at) + '\n\n' + await memoMarkdown(m);
    }));
    downloadFile('notidea-' + notes.length + '-notes.md', sections.join('\n---\n\n'), 'text/markdown;charset=utf-8');
  } catch (e) { toast('导出失败：' + e.message); }
};
$('#sel-del').onclick = async () => {
  if (!state.selected.size) return toast('先选几条笔记');
  if (!confirm('删除选中的 ' + state.selected.size + ' 条笔记？（不可恢复）')) return;
  const ids = [...state.selected];
  ids.forEach((id) => { const c = document.querySelector('.memo[data-id="' + id + '"]'); if (c) c.classList.add('leaving'); });
  if (!reduceMotion()) await new Promise((r) => setTimeout(r, 360));
  for (const id of ids) await api('/api/memos/' + id, { method: 'DELETE' });
  toast('已删除 ' + ids.length + ' 条');
  exitSelect(); await refreshBootstrap(); await loadMemos();
};
$('#sel-done').onclick = exitSelect;
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.key === 'Escape' && document.body.classList.contains('select-mode')) exitSelect();
});

/* ---------------- 写笔记时设提醒 ---------------- */
let draftRemind = { at: 0, calendar: false };
function toLocalInput(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function setDraftRemind(at, calendar) {
  draftRemind = { at: Number(at) || 0, calendar: !!calendar };
  const chip = $('#remind-chip');
  if (!chip) return;
  chip.hidden = !draftRemind.at;
  $('#btn-remind').classList.toggle('on', !!draftRemind.at);
  if (draftRemind.at) {
    $('#remind-chip-text').textContent = '⏰ ' + fmtRemind(draftRemind.at) + (draftRemind.calendar ? ' · 日历' : '');
    replayClass(chip, 'pop-in');
  }
}
async function refreshReminderCount() {
  try { const d = await api('/api/reminders'); $('#stat-reminders').textContent = d.count || 0; } catch (e) { /* 忽略 */ }
}
function quickRemind(k) {
  const d = new Date();
  if (k === 'tonight') { d.setHours(20, 0, 0, 0); if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1); }
  else if (k === 'tomorrow') { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
  else if (k === 'nextweek') { const delta = ((1 - d.getDay()) + 7) % 7 || 7; d.setDate(d.getDate() + delta); d.setHours(9, 0, 0, 0); }
  return d.getTime();
}
if (!POPS.includes('#remind-pop')) POPS.push('#remind-pop');
$('#btn-remind').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('#remind-pop');
  if (!pop.hidden && !pop.classList.contains('closing')) { popClose(pop); return; }
  closePopsExcept('#remind-pop');
  const base = draftRemind.at || quickRemind('tomorrow');
  $('#remind-at').value = toLocalInput(base);
  $('#remind-cal').checked = draftRemind.at ? draftRemind.calendar : false;
  popOpen(pop);
});
$('#remind-pop').addEventListener('click', (e) => {
  e.stopPropagation();
  const q = e.target.closest('[data-rq]');
  if (q) {
    $('#remind-at').value = toLocalInput(quickRemind(q.dataset.rq));
    document.querySelectorAll('#remind-pop [data-rq]').forEach((b) => b.classList.toggle('on', b === q));
    return;
  }
  if (e.target.closest('#remind-ok')) {
    const v = $('#remind-at').value;
    const at = v ? new Date(v).getTime() : 0;
    if (!at) { toast('选一个时间'); return; }
    if (at <= Date.now()) { toast('提醒时间要晚于现在'); return; }
    setDraftRemind(at, $('#remind-cal').checked);
    popClose($('#remind-pop'));
    draft.focus();
  }
});
$('#remind-chip-x').addEventListener('click', (e) => { e.stopPropagation(); setDraftRemind(0, false); toast('已取消提醒'); });

/* 弹窗「取消」：显式关闭，不依赖表单校验 */
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-close-dialog]');
  if (!b) return;
  e.preventDefault();
  const d = b.closest('dialog');
  if (d && d.open) d.close();
});

/* 点对话框外面的遮罩就关掉（AI 寻迹除外：生成中误点会中断请求） */
document.querySelectorAll('dialog.dialog').forEach((d) => {
  if (d.id === 'insight') return;
  let armed = false;
  d.addEventListener('mousedown', (e) => {
    armed = e.target === d;   // 只在遮罩上按下才算，避免框内选字拖到外面松开时误关
  });
  d.addEventListener('click', (e) => {
    if (armed && e.target === d) d.close();
    armed = false;
  });
});

/* 热力图气泡挂到 body 下：侧栏的 backdrop-filter 会把 fixed 元素困在侧栏里被裁切 */
(() => { const t = document.getElementById('heat-tip'); if (t && t.parentElement !== document.body) document.body.appendChild(t); })();
