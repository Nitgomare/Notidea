'use strict';
// node --test tools/notebook-test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'notidea-check-'));
const data = path.join(root, 'source');
const dest = path.join(root, 'destination');
let base, child;
before(async () => {
  // Keep credentials, pointer, database and uploads away from the installed app.
  for (const name of ['server.js','db.js','llm.js','version.js','lib','public','prompts']) {
    fs.cpSync(path.join(__dirname, '..', name), path.join(root, name), { recursive: true });
  }
  child = spawn(process.execPath, ['server.js'], {
    cwd: root, stdio: ['ignore','pipe','inherit'], windowsHide: true,
    env: { ...process.env, PORT: '0', HOME: root, APPDATA: root, NOTIDEA_TEST_DIR: '', NOTIDEA_DATA_DIR: data }
  });
  const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
  base = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
});
after(async () => {
  if (child && child.exitCode === null && !child.signalCode) {
    const stopped = once(child, 'exit');
    child.kill();
    await stopped;
  }
  fs.rmSync(root, { force:true, recursive:true, maxRetries:3 });
});
async function api(route, body, method = body ? 'POST' : 'GET', status = 200) {
  const r = await fetch(base + '/api/' + route, { method, headers: { 'content-type':'application/json' }, body:JSON.stringify(body) });
  const text = await r.text();
  assert.equal(r.status, status, route + ' ' + text.slice(0,160));
  return route.endsWith('.ics') ? text : JSON.parse(text);
}
const media = { name:'a.png', mime:'image/png', dataBase64:'YWJj' };
test('an older notebook is recognized by its schema without changing the original', () => {
  const dir = path.join(root,'legacy');
  fs.mkdirSync(dir);
  const source = path.join(dir,'older.db');
  const old = new DatabaseSync(source);
  old.exec(`CREATE TABLE memos(id,slug,content,created_at,updated_at,pinned,source);
    CREATE TABLE tags(id,name);
    CREATE TABLE memo_tags(memo_id,tag_id);
    INSERT INTO memos VALUES (1,'sample','保留的笔记',1,1,0,'local');`);
  old.close();
  fs.writeFileSync(path.join(dir,'other.db'),'unrelated file');
  const bytes = fs.readFileSync(source);
  require('node:child_process').execFileSync(process.execPath,['-e',"require('./lib/data-dir')"],{
    cwd:root, env:{...process.env, APPDATA:root,HOME:root,NOTIDEA_TEST_DIR:'',NOTIDEA_DATA_DIR:dir}
  });
  assert.deepEqual(fs.readFileSync(source),bytes);
  const copy = new DatabaseSync(path.join(dir,'notidea.db'),{ readOnly:true });
  try { assert.equal(copy.prepare('SELECT content FROM memos').get().content,'保留的笔记'); }
  finally { copy.close(); }
});
test('attachment failures leave neither notes nor partial files', async () => {
  await api('memos',{ content:'bad', files:[media,{ ...media, dataBase64:'' }] },'POST',400);
  assert.equal((await api('bootstrap')).stats.total,0);
  assert.deepEqual(fs.readdirSync(path.join(data,'files')),[]);
  const { memo } = await api('memos',{ content:'读书计划 #书架/文学', files:[media] });
  assert.equal(await (await fetch(base + memo.files[0].url)).text(),'abc');
  assert.equal((await api('memos?has=images')).memos.length,1);
  assert.equal((await api('memos?tag=书架')).memos.length,1);
  assert.equal((await api('tags/tree')).tree[0].count,1);
  assert.ok(Object.keys((await api('heatmap')).heatmap).length);
});
test('tag edits keep metadata and treat underscores literally', async () => {
  const { memo } = await api('memos',{ content:'#a_/b #aa/b #a_/c' });
  await api('tags/meta',{ name:'a_/b', icon:'★', pinned:true });
  const { tags } = await api('tags/rename',{from:'a_',to:'分类'});
  assert.equal(tags.find(t=>t.name==='分类/b').icon,'★');
  assert.equal((await api('memos?tag=分类')).memos.length,1);
  await api('tags/delete',{name:'分类'});
  assert.equal((await api('memos/'+memo.id)).memo.content,'#aa/b');
});
test('full collection links, literal search, source filter and pagination', async () => {
  const first = (await api('memos/1')).memo;
  await api('import',{ memos:Array.from({length:210},(_,i)=>({ content:'old '+i,created_at:Date.now()+i })) });
  const { memo } = await api('memos',{ content:'[[#1]] [['+first.slug+']] [[读书计划]]' });
  assert.equal((await api('memos/'+memo.id+'/links')).forward.length,3);
  assert.equal((await api('memos?has=links')).memos[0].id,memo.id);
  const hit = (await api('memos?search=书计')).memos.find(m=>m.content.startsWith('读书'));
  assert.equal(hit.backlinks,1);
  assert.equal((await api('memos?source=import&limit=200&offset=200')).memos.length,10);
  assert.equal((await api('memos?search=%25')).memos.length,0);
  await api('memos/1/comments',{content:'标点 * + " ? 50%'});
  assert.equal((await api('memos?search='+encodeURIComponent('* + " ?'))).memos[0].id,1);
});
test('next Sunday, invalid dates, calendar, completion and deletion', async () => {
  const add = async content => (await api('memos/1/comments',{content})).comment;
  const next = new Date();
  next.setDate(next.getDate() + 13 - (next.getDay()+6)%7);
  next.setHours(15,30,0,0);
  const c = await add('@下周日下午三点半');
  assert.equal(c.remind_at,next.getTime());
  assert.equal((await add('@2026-02-30 12:00')).remind_at,null);
  assert.match(await api('reminders.ics'),/BEGIN:VEVENT/);
  await api('comments/'+c.id+'/done',{});
  assert.equal((await api('reminders')).count,0);
  const d = await add('@明天');
  await api('comments/'+d.id,undefined,'DELETE');
  assert.equal((await api('bootstrap')).reminders,0);
});
test('JSON restores notes and comments once, preserves IDs for links via slugs and rolls back malformed imports', async () => {
  const backup = await api('export');
  assert.equal(backup.memos.find(m=>m.id===1).comments.length,3);
  await api('memos/1',undefined,'DELETE');
  const r = await api('import',backup);
  assert.equal(r.added,1);
  assert.equal(r.commentsAdded,3);
  assert.equal(r.filesMissing,0);
  assert.equal((await api('import',backup)).commentsAdded,0);
  const restored = (await api('memos?search=书计')).memos.find(m=>m.content.startsWith('读书'));
  assert.equal(restored.comments,3);
  assert.equal(restored.files.length,1);
  assert.equal((await api('reminders?done=1')).reminders[0].done,1);
  await api('import',{memos:[{content:'legacy',comments:4}]});
  const total = (await api('bootstrap')).stats.total;
  await api('import',{memos:[{content:'rollback'},{content:'broken',comments:[null]}]},'POST',400);
  assert.equal((await api('bootstrap')).stats.total,total);
});
test('settings, tag suggestions and streamed replies use only the local provider', async () => {
  const provider = require('node:http').createServer((req,res) => {
    req.resume();
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.write('data: {"choices":[{"delta":{"content":"#读"}}]}\n\n');
    res.end('data: {"choices":[{"delta":{"content":"书"}}]}');
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  try {
    const cfg = await api('config',{apiKey:'example-private-token',baseUrl:'http://127.0.0.1:'+provider.address().port,model:'mock'});
    assert.equal(cfg.hasKey,true);
    assert.equal(cfg.apiKey,undefined);
    assert.equal((await api('config',{apiKey:''})).hasKey,true);
    const r = await fetch(base+'/api/ai/tag-suggest',{method:'POST',body:JSON.stringify({content:'读书计划'})});
    const events = await r.text();
    assert.match(events,/"done":true/);
    assert.equal((await api('ai-notes')).notes[0].content,'#读书');
    assert.ok(!JSON.stringify(await api('export')).includes('example-private-token'));
  } finally { provider.close(); }
});
test('moving data protects existing destinations and copies a consistent live database and files', async () => {
  const pointer = path.join(root,'notidea','data-dir.txt');
  const conflict = path.join(root,'occupied');
  fs.mkdirSync(conflict);
  fs.writeFileSync(path.join(conflict,'notidea.db'),'keep');
  await api('data-dir',{dir:conflict,copy:true},'POST',400);
  assert.equal(fs.readFileSync(path.join(conflict,'notidea.db'),'utf8'),'keep');
  assert.equal(fs.existsSync(pointer),false);
  await api('data-dir',{dir:dest,copy:true});
  assert.equal(fs.realpathSync(fs.readFileSync(pointer,'utf8')),fs.realpathSync(dest));
  const db = new DatabaseSync(path.join(dest,'notidea.db'),{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memos').get().n,(await api('bootstrap')).stats.total);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memo_comments').get().n,3);
    assert.equal(fs.readFileSync(path.join(dest,'files',db.prepare('SELECT store_name FROM files').get().store_name),'utf8'),'abc');
  } finally { db.close(); }
});
