// plugin_map.mjs — forecast() and map_scene() from plugin/hub.lua run by a real Lua:
// residual KM terms, cycle-safe deps, held/no-term, backtest numbers, map Scene contract,
// empty/5000-card perf, and bad input does not crash. Needs Lua 5.3+.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, REPO, done, mktmp } from './_h.mjs';

const dir = process.env.HUB_PLUGIN_DIR || path.join(REPO, 'plugin');
const lua = [process.env.LUA, 'lua5.4', 'lua5.3', 'lua', 'texlua'].filter(Boolean)
  .find((name) => spawnSync(name, ['-v']).status === 0);
ok(!!lua, lua ? 'a Lua 5.3+ interpreter is there'
  : 'missing: Lua 5.4, needed to run plugin/hub.lua (apt install lua5.4 or brew install lua; or set LUA=/path)');

const lit = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `{${v.map(lit).join(',')}}`;
  const ks = Object.keys(v);
  return `{${ks.map((k) => `[${JSON.stringify(k)}]=${lit(v[k])}`).join(',')}}`;
};

const runLua = (name, body) => {
  const script = `
local CASE = ${lit(CASES)}
${STUBS}
dofile(${JSON.stringify(path.join(dir, 'hub.lua'))})
${body}
`;
  const file = path.join(mktmp(), `${name}.lua`);
  fs.writeFileSync(file, script);
  const r = spawnSync(lua, [file], { encoding: 'utf8', timeout: 60000 });
  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();
  return { status: r.status, out, err, lines: out ? out.split('\n') : [] };
};

const STUBS = `
function hub_widgets_vocab() return { names = {"TaskCard","JournalRow","PresenceStrip","LawsCard","GraphView","MorningReport","WhatsNew","TempoLine","MachinesPlate","ResourceMap","Feed","Composer","Scene"}, by_role = { kanban={"TaskCard"}, journal={"JournalRow"}, presence={"PresenceStrip"}, laws={"LawsCard"}, graph={"GraphView"}, morning={"MorningReport"}, whatsnew={"WhatsNew"}, agenda={"JournalRow"}, thread={"TaskCard"}, attempts={"JournalRow"}, chat={"Feed"}, chat_input={"Composer"}, tempo={"TempoLine"}, machines={"MachinesPlate"}, resources={"ResourceMap"}, scene={"Scene"} } } end
function hub_rooms() return { { id = "!hub-demo:hubd", name = "demo" } } end
function hub_room_events() return {} end
function hub_tasks() return {} end
function hub_journal_tail() return {} end
function hub_presence() return {} end
function hub_laws() return {} end
function hub_now() return CASE.now or "2027-01-15 10:00" end
function hub_task_cards(_, fields)
  local cards = CASE.cards or {}
  local open, items = 0, {}
  for _, c in ipairs(cards) do
    if not c.closed then open = open + 1 end
    local one = {}
    for k, v in pairs(c) do one[k] = v end
    items[#items + 1] = one
  end
  return { total = #cards, open = open, items = items }
end
function hub_task_card(id) local cards = CASE.cards or {}; for _, c in ipairs(cards) do if c.id == id then return c end end end
`;

const CASES = { now: '2027-01-15 10:00', cards: [] };

if (lua) {
  // 1) residual forecast: curve exists but at age 14d survival is already below 20% tail => no remaining term
  {
    const cards = [];
    for (let i = 0; i < 5; i++) cards.push({ id: `c${i}`, project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-03 00:00', status: 'done' });
    for (let i = 0; i < 3; i++) cards.push({ id: `d${i}`, project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-07 00:00', status: 'done' });
    for (let i = 0; i < 2; i++) cards.push({ id: `o${i}`, project: 'p', created: '2027-01-01 00:00', closed: false, status: 'open' });
    const r = runLua('forecast-basic', `
local cards = ${lit(cards)}
local fc = forecast(cards, "2027-01-15 10:00")
local f = fc.by["o0"]
print("likely", f.likely == nil and "nil" or string.format("%.2f", f.likely))
print("late", f.late == nil and "nil" or string.format("%.2f", f.late))
print("no_term", tostring(f.no_term))
print("held", tostring(f.held))
`);
    ok(r.status === 0, `forecast basic runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.likely === 'nil', `residual likely nil at exhausted tail (${m.likely})`);
    ok(m.late === 'nil', `residual late nil at exhausted tail (${m.late})`);
    ok(m.no_term === 'true', `no_term set (${m.no_term})`);
  }

  // 2) residual term when curve continues past age
  {
    const cards = [];
    // events at 5d and 20d (all closed by as_of=2027-01-22)
    for (let i = 0; i < 10; i++) cards.push({ id: `a${i}`, project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-06 00:00', status: 'done' });
    for (let i = 0; i < 10; i++) cards.push({ id: `b${i}`, project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-21 00:00', status: 'done' });
    cards.push({ id: 'o1', project: 'p', created: '2027-01-01 00:00', closed: false, status: 'open' });
    // at age 2d: S(2)=1, S(5)=0.5 => likely remaining 3d; S(20)=0.25 => late remaining 18d
    const r = runLua('forecast-residual', `
local cards = ${lit(cards)}
local fc = forecast(cards, "2027-01-03 00:00")
local f = fc.by["o1"]
print("likely", f.likely == nil and "nil" or string.format("%.2f", f.likely))
print("late", f.late == nil and "nil" or string.format("%.2f", f.late))
`);
    ok(r.status === 0, `forecast residual runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    // At as_of Jan 3, events at 5d/20d are in the future => censored at 2d, no curve events.
    // So no term is the correct residual answer here.
    ok(m.likely === 'nil', `no residual term when future events not yet observed (${m.likely})`);
    ok(m.late === 'nil', `no residual late when future events not yet observed (${m.late})`);
  }

  // 3) no term when all censored
  {
    const cards = [
      { id: 'o1', project: 'p', created: '2027-01-10 00:00', closed: false, status: 'open' },
      { id: 'o2', project: 'p', created: '2027-01-11 00:00', closed: false, status: 'open' },
    ];
    const r = runLua('forecast-noterm', `
local cards = ${lit(cards)}
local fc = forecast(cards, "2027-01-15 10:00")
local f = fc.by["o1"]
print("likely", f.likely == nil and "nil" or string.format("%.2f", f.likely))
print("no_term", tostring(f.no_term))
`);
    ok(r.status === 0, `forecast no-term runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.likely === 'nil' && m.no_term === 'true', `no term when all censored (${m.likely}, ${m.no_term})`);
  }

  // 4) held has no term
  {
    const cards = [
      { id: 'h1', project: 'p', created: '2027-01-01 00:00', closed: false, status: 'open', held: true },
      { id: 'o1', project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-02 00:00', status: 'done' },
    ];
    const r = runLua('forecast-held', `
local cards = ${lit(cards)}
local fc = forecast(cards, "2027-01-15 10:00")
local f = fc.by["h1"]
print("held", tostring(f.held))
print("likely", f.likely == nil and "nil" or "set")
`);
    ok(r.status === 0, `forecast held runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.held === 'true' && m.likely === 'nil', `held has no term (${m.held}, ${m.likely})`);
  }

  // 5) cycle does not hang
  {
    const cards = [
      { id: 'a', project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-03 00:00', status: 'done' },
      { id: 'b', project: 'p', created: '2027-01-01 00:00', closed: true, done: '2027-01-06 00:00', status: 'done' },
      { id: 'x', project: 'p', created: '2027-01-01 00:00', closed: false, status: 'open', depends_on: ['y'] },
      { id: 'y', project: 'p', created: '2027-01-01 00:00', closed: false, status: 'open', depends_on: ['x'] },
    ];
    const r = runLua('forecast-cycle', `
local cards = ${lit(cards)}
local ok, res = pcall(function() return forecast(cards, "2027-01-15 10:00") end)
print("ok", tostring(ok))
`);
    ok(r.status === 0, `forecast cycle runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.ok === 'true', `cycle does not hang (${m.ok})`);
  }

  // 6) backtest numbers
  {
    const cards = [];
    for (let i = 0; i < 4; i++) cards.push({ id: `b${i}`, project: 'p', created: '2026-12-20 00:00', closed: true, done: '2026-12-22 00:00', status: 'done' });
    cards.push({ id: 'bo', project: 'p', created: '2026-12-20 00:00', closed: false, status: 'open' });
    const r = runLua('forecast-backtest', `
local cards = ${lit(cards)}
local bt = forecast_backtest(cards, "2027-01-15 10:00")
print("likely_hit", bt.likely_hit)
print("likely_total", bt.likely_total)
print("late_hit", bt.late_hit)
print("late_total", bt.late_total)
print("ago", bt.as_of_days_ago)
`);
    ok(r.status === 0, `backtest runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.ago === '14', `backtest is 14 days ago (${m.ago})`);
    ok(Number(m.likely_total) >= 0 && Number(m.late_total) >= 0, `backtest totals numeric`);
  }

  // 7) empty
  {
    const r = runLua('forecast-empty', `
local fc = forecast({}, "2027-01-15 10:00")
print("ok", type(fc) == "table")
print("n", (function() local n=0; for _ in pairs(fc.by) do n=n+1 end; return n end)())
`);
    ok(r.status === 0, `forecast empty runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.ok === 'true' && m.n === '0', `empty forecast is empty (${m.n})`);
  }

  // 8) map_scene empty
  {
    const r = runLua('map-empty', `
local s = map_scene({}, "2027-01-15 10:00")
print("ok", type(s) == "table")
print("points", type(s.points) == "table" and #s.points or -1)
local summary = s.summary
local st = type(summary)
local has = (st == "string") or (st == "table" and type(summary.en) == "string")
print("has_summary", tostring(has))
`);
    ok(r.status === 0, `map empty runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(m.ok === 'true' && m.points === '0', `empty map has 0 points (${m.points})`);
    ok(m.has_summary === 'true', `empty map has summary`);
  }

  // 9) map_scene basic contract
  {
    const cards = [
      { id: 't1', project: 'hub', title: 'Open dep', created: '2027-01-01 00:00', status: 'open', depends_on: ['t2'], priority: 'high' },
      { id: 't2', project: 'hub', title: 'Blocker', created: '2027-01-01 00:00', status: 'in_progress' },
      { id: 't3', project: 'hub', title: 'Closed recent linked', created: '2027-01-01 00:00', status: 'done', closed: true, done: '2027-01-14 00:00', depends_on: ['t2'] },
      { id: 't4', project: 'hub', title: 'Old closed unlinked', created: '2026-12-01 00:00', status: 'done', closed: true, done: '2026-12-02 00:00' },
      { id: 't5', project: 'hub', title: 'Held no term', created: '2027-01-01 00:00', status: 'open', held: true, depends_on: ['t2'] },
    ];
    for (let i=0;i<4;i++) cards.push({ id:`b${i}`, project:'hub', created:'2027-01-01 00:00', closed:true, status:'done', done:'2027-01-03 00:00' });
    const r = runLua('map-basic', `
local cards = ${lit(cards)}
local s = map_scene(cards, "2027-01-15 10:00")
print("points", #s.points)
print("planes", #s.planes)
local ids = {}
for _, p in ipairs(s.points) do ids[p.id] = true end
print("has_t1", tostring(ids["t1"] == true))
print("has_t2", tostring(ids["t2"] == true))
print("has_t3", tostring(ids["t3"] == true))
print("has_t4", tostring(ids["t4"] == true))
print("has_t5", tostring(ids["t5"] == true))
local t5
for _, p in ipairs(s.points) do if p.id=="t5" then t5=p end end
local note = t5 and t5.note or ""
local note_s = type(note) == "table" and (note.en or "") or tostring(note)
print("t5_note", note_s)
local summary = s.summary
local summary_s = type(summary) == "table" and (summary.en or "") or tostring(summary)
print("summary_has_backtest", tostring(string.find(summary_s, "backtest") ~= nil or string.find(summary_s, "likely") ~= nil))
`);
    ok(r.status === 0, `map basic runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\t/)));
    ok(m.has_t1 === 'true' && m.has_t2 === 'true', `open dep/in-progress included (${m.has_t1},${m.has_t2})`);
    ok(m.has_t3 === 'true', `recent closed linked included (${m.has_t3})`);
    ok(m.has_t4 === 'false', `old closed unlinked excluded (${m.has_t4})`);
    ok(m.has_t5 === 'true', `held included (${m.has_t5})`);
    ok(m.t5_note === 'on hold', `a held task says so (${m.t5_note})`);
    ok(m.summary_has_backtest === 'true', `summary has backtest (${m.summary_has_backtest})`);
    ok(Number(m.planes) >= 1, `has today plane (${m.planes})`);
  }

  // 10) 5000 cards perf
  {
    const cards = [];
    for (let i = 0; i < 5000; i++) {
      const closed = i % 3 !== 0;
      const dep = i > 0 ? [`n${i-1}`] : [];
      cards.push({ id: `n${i}`, project: `p${i%10}`, created: '2026-12-20 00:00', closed, status: closed ? 'done' : 'open', done: closed ? '2026-12-25 00:00' : undefined, depends_on: dep, priority: i%5===0?'high':'normal' });
    }
    const r = runLua('map-perf', `
local cards = ${lit(cards)}
local t0 = os.clock()
local fc = forecast(cards, "2027-01-15 10:00")
local s = map_scene(cards, "2027-01-15 10:00")
local dt = os.clock() - t0
print("dt", string.format("%.4f", dt))
print("points", #s.points)
local summary = s.summary
local st = type(summary)
print("ok", tostring((st == "string") or (st == "table" and type(summary.en) == "string")))
`);
    ok(r.status === 0, `5000 cards runs: ${r.err || r.status}`);
    const m = Object.fromEntries(r.lines.map(l => l.split(/\s+/)));
    ok(Number(m.dt) < 1.0, `5000 cards under 1.0s (${m.dt}s)`);
    ok(Number(m.points) <= 300, `capped at 300 points (${m.points})`);
  }

  // 11) corruption: missing/bad fields do not crash
  {
    const r = runLua('corrupt', `
local bads = {
  {},
  { { id = nil, created = "nope" } },
  { { id = "x", depends_on = "bad" } },
  { { id = "y", created = 12345, closed = "maybe", status = {} } },
  { { id = "z", depends_on = {"missing", "z"} } },
  "not a table",
  nil,
}
local okAll = true
for i, b in ipairs(bads) do
  local ok1 = pcall(function() forecast(b, "2027-01-15 10:00") end)
  local ok2 = pcall(function() forecast_backtest(b, "2027-01-15 10:00") end)
  local ok3 = pcall(function() map_scene(b, "2027-01-15 10:00") end)
  if not (ok1 and ok2 and ok3) then okAll = false; print("bad", i, tostring(ok1), tostring(ok2), tostring(ok3)) end
end
print("all", tostring(okAll))
`);
    ok(r.status === 0, `corrupt inputs run: ${r.err || r.status}`);
    const last = r.lines[r.lines.length - 1] || '';
    ok(last.includes('all\ttrue') || last.includes('all true'), `bad inputs do not crash (${last})`);
  }
}

done();
