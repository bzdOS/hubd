// plugin_chat.mjs — the chat of a project in plugin/hub.lua, run by a real Lua on a made-up hub in a
// temporary directory. The host's file and state functions are stand-ins that hold what the plugin
// is promised and what it is held to (append to this device's own file only, only inside a writing
// action). What the plugin writes is then read by the hub CLI, and what the CLI writes by the plugin.
// Needs a Lua 5.3+ as plugin_run.mjs does (LUA=/path); without one the suite is red.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, REPO, done, mktmp, cli } from './_h.mjs';

const dir = process.env.HUB_PLUGIN_DIR || path.join(REPO, 'plugin');
const lua = [process.env.LUA, 'lua5.4', 'lua5.3', 'lua', 'texlua'].filter(Boolean)
  .find((name) => spawnSync(name, ['-v']).status === 0);
ok(!!lua, lua ? 'a Lua 5.3+ interpreter is there'
  : 'missing: Lua 5.4, needed to run plugin/hub.lua (apt install lua5.4 or brew install lua; or set LUA=/path)');
if (!lua) done();

const lit = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (Array.isArray(v)) return `{${v.map(lit).join(',')}}`;
  if (typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `[${JSON.stringify(k)}]=${lit(x)}`).join(',')}}`;
  return JSON.stringify(v);
};

const ROOM = '!hub-demo:hubd';
const NOW = '2027-01-03 10:00';
const unix = (ts) => Date.parse(ts.replace(' ', 'T') + 'Z') / 1000;
const block = (ts, from, id, text, task) =>
  `\n## ${ts} \u00b7 from ${from}${id ? ` \u00b7 id ${id}` : ''}${task ? ` \u00b7 task #${task}` : ''}\n${text}\n`;

// One device: a hub directory, a node name and the device's own state, kept between calls.
const device = ({ node = 'cedar', files = {}, host = true } = {}) => {
  const hub = mktmp();
  fs.mkdirSync(path.join(hub, 'queues'), { recursive: true });
  const put = (rel, text) => fs.writeFileSync(path.join(hub, rel), text);
  const add = (rel, text) => fs.appendFileSync(path.join(hub, rel), text);
  for (const [rel, text] of Object.entries(files)) put(rel, typeof text === 'string' ? text : JSON.stringify(text));
  const state = {};
  const call = (what, { now = NOW, expectError = false } = {}) => {
    const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])
      .filter((e) => e.isFile()).map((e) => e.name).sort().map((name) => ({ name, size: 0, at: 0 }));
    const listing = list(path.join(hub, 'queues')), archived = list(path.join(hub, 'queues', 'archive'));
    const marked = list(path.join(hub, 'queues', 'read'));
    const script = `
local ROOT, NODE, LIST, ARCHIVE, READ, STATE = ${lit(hub)}, ${lit(node)}, ${lit(listing)}, ${lit(archived)}, ${lit(marked)}, ${lit(state)}
local MAY_WRITE, MAY_KEEP = false, false
function hub_widgets_vocab() return { names = { "TaskCard" }, by_role = { kanban = { "TaskCard" } } } end
function hub_rooms() return {} end
function hub_room_events() return {} end
function hub_tasks() return {} end
function hub_journal_tail() return {} end
function hub_presence() return {} end
function hub_laws() return {} end
function hub_task_cards() return { total = 0, open = 0, items = {} } end
function hub_now() return ${lit(now)} end
function hub_node() return NODE end
${host ? `
function hub_files(d) if d == "queues/archive" then return ARCHIVE elseif d == "queues/read" then return READ end assert(d == "queues", "undeclared dir " .. d) return LIST end
function hub_file_tail(p, max)
  assert(max <= 256 * 1024, "over the host's cap")
  local f = io.open(ROOT .. "/" .. p, "rb")
  if not f then return nil end
  local all = f:read("a")
  f:close()
  local from = math.max(0, #all - max)
  if from > 0 and all:sub(from, from) ~= "\\n" then from = (all:find("\\n", from + 1, true) or #all) end
  return { text = all:sub(from + 1), from = from, size = #all }
end
function hub_file_append(p, text)
  assert(MAY_WRITE, "append outside a writing action")
  assert(p:match("^queues/[^/]+$") and p:find("." .. NODE .. ".", 1, true), "not this device's file: " .. p)
  assert(#text <= 64 * 1024, "over the host's cap")
  local f = assert(io.open(ROOT .. "/" .. p, "ab"))
  f:write(text)
  f:close()
end
function hub_local_get(k) return STATE[k] end
function hub_local_set(k, v) assert(MAY_WRITE or MAY_KEEP, "state set by a reading call") STATE[k] = v end
` : ''}
dofile(${JSON.stringify(path.join(dir, 'hub.lua'))})

local function json(v)
  if type(v) == "string" then
    return '"' .. v:gsub('[%c"\\\\]', function(c) return string.format("\\\\u%04x", c:byte()) end) .. '"'
  elseif type(v) ~= "table" then
    return tostring(v)
  end
  local out = {}
  if v[1] ~= nil then
    for i, x in ipairs(v) do out[i] = json(x) end
    return "[" .. table.concat(out, ",") .. "]"
  end
  for k, x in pairs(v) do out[#out + 1] = json(k) .. ":" .. json(x) end
  return "{" .. table.concat(out, ",") .. "}"
end
local result
${what.action ? `
for _, a in ipairs(hub_widget_view(${lit(ROOM)}).actions) do
  if a.id == ${lit(what.action)} then MAY_WRITE, MAY_KEEP = a.writes == true, a.keeps == true end
end
result = hub_call(${lit(what.action)}, ${lit(what.args)})
` : `result = hub_widget_view(${lit(what.room || ROOM)})`}
print(json({ result = result, state = STATE }))
`;
    const file = path.join(mktmp(), 'case.lua');
    fs.writeFileSync(file, script);
    const r = spawnSync(lua, [file], { encoding: 'utf8', timeout: 60000 });
    const why = ((r.stderr || '') + (r.stdout || '')).split('\n').find((l) => /error|lua/i.test(l)) || '';
    if (expectError) return { failed: r.status !== 0, why };
    if (r.status !== 0) { ok(false, `the plugin runs: ${why}`); done(); }
    const out = JSON.parse(r.stdout);
    for (const k of Object.keys(state)) delete state[k];
    Object.assign(state, Array.isArray(out.state) ? {} : out.state);
    return out.result;
  };
  const view = (opts) => {
    const v = call({}, opts);
    const widgets = Array.isArray(v.widgets) ? v.widgets : [];
    const feed = widgets.find((w) => w.type === 'Feed');
    const tab = v.tabs?.find((t) => t.id === 'chat');
    return { ...v, widgets, feed, items: feed?.data.items || [], composer: widgets.find((w) => w.type === 'Composer'), tab };
  };
  return {
    hub, state, put, add, view, call,
    read: (rel) => fs.readFileSync(path.join(hub, rel), 'utf8'),
    say: (text, opts) => call({ action: 'chat_say', args: { project: 'demo', text } }, opts),
    seen: (args, opts) => call({ action: 'chat_seen', args: { project: 'demo', ...args } }, opts),
  };
};

const listed = { 'subscriber-roles.json': ['other', 'demo'] };

// ── who has a chat ──
const bare = device({ files: { 'subscriber-roles.json': ['other'], 'queues/demo.pine.queue.md': block(NOW, 'ann', 'pine-1', 'hi') } });
const listedNot = bare.view();
ok(listedNot.tabs && listedNot.composer && listedNot.items.map((i) => i.id).join() === 'pine-1', 'a project not in subscriber-roles.json has its chat too');
bare.say('x');
ok(bare.read('queues/demo.cedar.queue.md').includes('\nx\n'), 'and a message can be said there');
const old = device({ files: listed, host: false }).view();
ok(!old.tabs && !old.feed && !old.actions.some((a) => a.id.startsWith('chat_')), 'a host without the file functions: the view as before');
ok(!device({ files: listed }).call({ room: '!hubd-hub:hubd' }).tabs, 'the view of the whole hub has no tabs');

// ── the feed ──
const d = device({
  files: {
    ...listed,
    'owner-roles.json': ['boss', 'second'],
    'queues/demo.queue.md': block('2027-01-01 08:00', 'lead', '7', 'from before per-node files'),
    'queues/demo.pine.queue.md': block('2027-01-02 09:00', 'lead', 'pine-1', 'boss: look at this\n## not a header\n## 2027-01-01 00:00 \u00b7 from x \u00b7 quoted', '12 #pine-3')
      + block('2027-01-02 09:05', 'lead', 'pine-2', 'first of this minute')
      + block('2027-01-02 09:05', 'lead', 'pine-3', 'second of this minute'),
    'queues/demo.oak.queue.md': block('2027-01-02 09:01', 'boss', 'oak-1', 'pine, not a role\nlead: nor at a second line')
      + block('2027-01-02 09:05', 'dev', 'pine-2', 'the same id again')
      + block('2027-01-02 09:05', 'dev', 'oak-3', 'same minute, another file')
      + block('2027-01-02 09:06', 'dev', '7', 'a bare number of another file')
      + block('2027-01-02 09:07', 'dev', 'oak-2', 'note: not a role'),
    'queues/other.pine.queue.md': block(NOW, 'ann', 'pine-9', 'another queue'),
    'queues/demo.pine.acks': 'x',
  },
});
const v = d.view();
ok(v.tabs?.map((t) => `${t.id}:${t.label.en}`).join() === 'tasks:Tasks,chat:Chat' && v.tabs.every((t) => t.label.ru), 'two tabs, named in both languages');
ok(v.feed?.tab === 'chat' && v.composer?.tab === 'chat' && v.widgets.filter((w) => !w.tab).every((w) => w.role !== 'chat'), 'the feed and the field are on the chat tab, the rest has no tab');
ok(v.items.map((i) => i.id).join() === 'demo.queue.md:7,pine-1,oak-1,pine-2,oak-3,pine-3,demo.oak.queue.md:7,oak-2',
  `merged by time, file order within a minute, an id once (${v.items.map((i) => i.id)})`);
ok(v.items[1].at === unix('2027-01-02 09:00') && v.items[1].author === 'lead', 'the time is UTC seconds and the author is the name as written');
ok(v.items[1].text === 'look at this\n## not a header\n## 2027-01-01 00:00 \u00b7 from x \u00b7 quoted', 'a line that is no whole header stays in the text');
ok(v.items[1].to === 'boss' && v.items[1].note === '#12, #pine-3', `to and the task numbers (${v.items[1].to}, ${v.items[1].note})`);
ok(!v.items.find((i) => i.id === 'oak-1').to && !v.items.find((i) => i.id === 'oak-2').to, 'no "to" without a role name and a colon or comma at the start');
ok(v.items[1].text.startsWith('look at this\n'), `the addressee is told beside the text, not twice in it (${v.items[1].text.split('\n')[0]})`);
ok(fs.readFileSync(path.join(d.hub, 'queues/demo.pine.queue.md'), 'utf8').includes('boss: look at this'), 'the queue file keeps the line as written');
ok(v.items.find((i) => i.id === 'oak-2').text === 'note: not a role', 'a word that names no role stays in the text');
const addressed = device({ files: { ...listed, 'owner-roles.json': ['boss'], 'queues/demo.pine.queue.md': block(NOW, 'lead', 'pine-1', 'boss, ship it') + block(NOW, 'lead', 'pine-2', 'boss:') + block(NOW, 'lead', 'pine-3', '\u043f\u043b\u0430\u043d: \u0432\u044b\u043a\u0430\u0442\u0438\u0442\u044c') } }).view().items;
ok(addressed.map((i) => i.text).join('|') === 'ship it|boss:|\u043f\u043b\u0430\u043d: \u0432\u044b\u043a\u0430\u0442\u0438\u0442\u044c' && !addressed[2].to, `a comma too; nothing but the name stays; a person's word stays (${addressed.map((i) => i.text).join('|')})`);
ok(v.items.filter((i) => i.own).map((i) => i.id).join() === 'oak-1', 'own is what the device writes under: the first owner role');
ok(v.composer.on.onSend.action === 'chat_say' && v.composer.on.onSend.args.project === 'demo' && v.composer.data.field === 'text'
  && v.composer.data.max > 0 && v.composer.data.hint.ru && v.feed.data.empty.ru, 'the field calls chat_say for the project');
const say = v.actions.find((a) => a.id === 'chat_say'), seen = v.actions.find((a) => a.id === 'chat_seen');
ok(say?.writes === true && !say.on && seen?.writes === false && seen.keeps === true, 'chat_say writes, chat_seen only keeps');
const none = device({ files: listed }).view();
ok(none.feed && !none.feed.data.items && !none.tab.badge && none.composer, 'an empty chat: the words for it and the field');

// ── under an own message: sent, delivered, read ──
const own = (id, minute, text, task) => block(`2027-01-02 09:0${minute}`, 'boss', id, text, task);
const logged = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const marks = device({
  files: {
    ...listed, 'owner-roles.json': ['boss'],
    'queues/demo.cedar.queue.md': own('cedar-chat-1', 1, 'one', '12') + own('cedar-chat-2', 2, 'two') + own('cedar-chat-3', 3, 'three') + own('cedar-chat-4', 4, 'four'),
    'queues/demo.cedar.acks': logged([{ id: 'cedar-chat-1', status: 'acked' }, { id: 'cedar-chat-2', status: 'delivered' }, { seen: 'cedar-chat-3', ts: NOW, by: 'lead' }]),
  },
});
let notes = marks.view().items.map((i) => i.note);
ok(notes.map((n) => n.en).join('|') === '#12 \u00b7 read|delivered|delivered|sent',
  `acked is read; handed out, or seen on an answer, is delivered; else sent (${notes.map((n) => n.en).join('|')})`);
ok(notes[0].ru === '#12 \u00b7 \u043f\u0440\u043e\u0447\u0438\u0442\u0430\u043d\u043e' && notes[1].ru === '\u0434\u043e\u0441\u0442\u0430\u0432\u043b\u0435\u043d\u043e' && notes[3].ru === '\u043e\u0442\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043e', 'and in Russian');
fs.mkdirSync(path.join(marks.hub, 'queues/read'));
marks.put('queues/read/demo.pine.json', JSON.stringify({ files: { 'demo.cedar.queue.md': { mark: '## 2027-01-02 09:04 \u00b7 from boss \u00b7 id cedar-chat-4', off: 1, at: NOW } } }, null, 1));
ok(marks.view().items.map((i) => i.note.en).join('|') === '#12 \u00b7 read|delivered|delivered|delivered', "a reader's mark: that block and all before were handed out");
marks.add('queues/demo.pine.queue.md', block('2027-01-02 09:05', 'lead', 'pine-1', 'boss: done'));
ok(marks.view().items.filter((i) => i.own).every((i) => i.note.en.endsWith('read')), 'an answer to the owner: everything before it was read');

// ── the last 200, out of the tail of a file ──
const many = device({
  files: { ...listed, 'queues/demo.pine.queue.md': Array.from({ length: 1500 }, (_, i) => block('2027-01-02 09:00', 'lead', `pine-${i + 1}`, `message ${i + 1}`)).join('') },
}).view().items;
ok(many.length === 200 && many[0].id === 'pine-1301' && many[199].id === 'pine-1500', `the last 200 (${many.length}, ${many[0]?.id})`);
const long = device({
  files: { ...listed, 'queues/demo.pine.queue.md': block('2027-01-02 09:00', 'lead', 'pine-1', 'x'.repeat(70000)) + block('2027-01-02 09:01', 'lead', 'pine-2', 'after') },
}).view().items;
ok(long.map((i) => i.id).join() === 'pine-2', 'a block the tail cuts is left out');

// ── the read mark ──
const r = device({ files: { ...listed, 'queues/demo.pine.queue.md': block('2027-01-02 09:00', 'lead', 'pine-1', 'old') } });
r.add('queues/demo.pine.queue.md', block(NOW, 'lead', 'pine-2', 'same minute as the first showing'));
let at = r.view();
ok(!at.tab.badge && at.tab.shown.action === 'chat_seen' && at.tab.shown.args.project === 'demo', 'before the tab was shown there is no count');
ok(Object.keys(r.state).length === 0, 'drawing the view keeps nothing');
r.add('queues/demo.pine.queue.md', block(NOW, 'lead', 'pine-3', 'came after that view was drawn'));
r.call({ action: at.tab.shown.action, args: at.tab.shown.args });
ok(r.view().tab.badge === 1, 'what came after the shown view counts, in the same minute too');
r.seen({});
ok(!r.view().tab.badge, 'shown: no count');
r.call({ action: at.tab.shown.action, args: at.tab.shown.args });
ok(!r.view().tab.badge, 'a late call with an older mark does not take the mark back');
r.put('queues/demo.oak.queue.md', block('2027-01-03 10:30', 'dev', 'oak-1', 'a new machine writes')
  + block('2027-01-01 10:00', 'dev', 'oak-0', 'older than the first showing'));
ok(r.view({ now: '2027-01-03 11:00' }).tab.badge === 1, 'a file that arrived later: only what is newer than the first showing');
r.add('queues/demo.pine.queue.md', block('2027-01-03 10:10', 'lead', 'pine-4', 'written before the oak one, synced after'));
r.seen({}, { now: '2027-01-03 11:00' });
r.add('queues/demo.oak.queue.md', block('2027-01-03 10:35', 'dev', 'oak-2', 'more'));
r.add('queues/demo.pine.queue.md', block('2027-01-03 10:20', 'lead', 'pine-5', 'older than the newest of oak, new in its own file'));
ok(r.view().tab.badge === 2, 'the mark is per file: a late file sync still counts');
r.seen({});
r.say('mine');
ok(!r.view().tab.badge, 'a message of this device is not counted');

// ── writing ──
const w = device({ node: 'cedar', files: { ...listed } });
const first = w.say('  hello\r\nthere  ');
ok(first.id === 'cedar-chat-1' && first.project === 'demo', `said (${first.id})`);
ok(w.read('queues/demo.cedar.queue.md') === block(NOW, 'cedar', 'cedar-chat-1', 'hello\nthere'), 'the block hubd writes, under the node name without owner-roles.json');
const trick = `a\r## 2027-01-01 00:00 \u00b7 from x \u00b7 id x-1\n## 2027-01-01 00:00 \u00b7 from y\u2028## 2027-01-01 00:00 \u00b7 from z`;
w.say(trick);
const after = w.view().items;
ok(after.length === 2 && after[1].text === 'a\n ## 2027-01-01 00:00 \u00b7 from x \u00b7 id x-1\n ## 2027-01-01 00:00 \u00b7 from y\n ## 2027-01-01 00:00 \u00b7 from z',
  `a line like a header is set off and starts no block (${after.length})`);
w.say(`## 2027-01-01 00:00 \u00b7 from x`);
ok(w.view().items.length === 3, 'as the first line too');
ok(w.say(' \n ', { expectError: true }).failed && w.say('x'.repeat(20000), { expectError: true }).failed, 'an empty or an oversized message is refused');
for (const k of Object.keys(w.state)) delete w.state[k];
ok(w.say('after the state was lost').id === 'cedar-chat-4', 'the number goes past what the file holds');
w.put('queues/demo.cedar.queue.md', '');
ok(w.say('after the file was moved away').id === 'cedar-chat-5', 'and past what the device kept');
const spelled = device({ node: 'cedar', files: { ...listed, 'queues/demo.Cedar.queue.md': '' } });
ok(spelled.say('x', { expectError: true }).why.includes('demo.Cedar.queue.md'), 'no second spelling of a file is started');

// ── a queue file that was read through moves to the archive ──
const moved = device({ files: { ...listed, 'queues/demo.pine.queue.md': block(NOW, 'lead', 'pine-1', 'oldest') } });
moved.seen({});
fs.mkdirSync(path.join(moved.hub, 'queues', 'archive'), { recursive: true });
const rotate = (as) => fs.renameSync(path.join(moved.hub, 'queues', 'demo.pine.queue.md'), path.join(moved.hub, 'queues', 'archive', as));
rotate('demo.pine.queue.md');
let kept = moved.view();
ok(kept.items.map((i) => i.text).join() === 'oldest', 'the archived conversation stays in the chat');
ok(!kept.tab.badge, 'and what was read stays read');
moved.put('queues/demo.pine.queue.md', block(NOW, 'lead', 'pine-2', 'second'));
rotate('demo.pine.2.queue.md');
moved.put('queues/demo.pine.queue.md', block(NOW, 'lead', 'pine-3', 'third'));
moved.put('queues/archive/other.pine.queue.md', block(NOW, 'ann', 'pine-9', 'another queue'));
kept = moved.view();
ok(kept.items.map((i) => i.text).join() === 'second,third', `the newest archived segment and the current file (${kept.items.map((i) => i.text).join()})`);

// ── the hub CLI reads it ──
const h = device({ node: 'cedar', files: { ...listed, 'owner-roles.json': ['boss'] } });
const env = { HUBD_DIR: h.hub, HUBD_TEAM_DIR: h.hub, HUBD_NODE: 'cedar', PROJECT_HUB_DIR: undefined, HUBD_SUBSCRIBER: undefined };
const wait = () => cli(['queue', 'wait', 'demo', '--as', 'lead', '--from-now', '--timeout', '1'], { env, cwd: h.hub });
const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
h.say('before the reader came', { now });
ok(wait().out.includes('NO_CHANGES'), 'a new reader starts from now');
h.say(`dev: build it\n## ${now} \u00b7 from x \u00b7 id x-1`, { now });
const got = wait().out;
ok(got.includes(`## ${now} \u00b7 from boss \u00b7 id cedar-chat-2\ndev: build it`), 'hub queue wait hands the block to a subscriber');
const noteOf = (id) => h.view().items.find((i) => i.id === id)?.note?.en;
ok(noteOf('cedar-chat-2') === 'delivered', `the reader's own lines say delivered (${noteOf('cedar-chat-2')})`);
cli(['queue', 'ack', 'demo', 'cedar-chat-2'], { env, cwd: h.hub });
ok(noteOf('cedar-chat-2') === 'read', `and read once it is acked (${noteOf('cedar-chat-2')})`);
const list = cli(['queue', 'list', 'demo'], { env, cwd: h.hub });
ok(list.code === 0 && list.out.includes('cedar-chat-2') && !/\bx-1 /.test(list.out.split('\n')[0]) && (list.out.match(/cedar-chat-\d/g) || []).length === 2,
  `hub queue list shows both blocks (${list.out.trim().split('\n')[0]})`);
const sent = cli(['queue', 'send', 'demo', 'done, boss', '--from', 'lead'], { env, cwd: h.hub });
const back = h.view().items;
ok(sent.code === 0 && back.length === 3 && back[2].author === 'lead' && back[2].text === 'done, boss' && !back[2].own, 'the plugin reads what hub queue send writes');
ok(back[2].id === 'cedar-1' && h.say('again', { now }).id === 'cedar-chat-3', `the two series of ids stay apart (${back[2]?.id})`);

done();
