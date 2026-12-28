/**
 * plugin.mjs — hub plugin package workflow: scaffold a folder for experiments, check it, publish it
 * into the hub, and report what is installed. The package is foreign code; checks gate what reaches
 * plugins/hub/ and the Lua is run in a sandbox-like stand-in (the same hub_* natives as the tests).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HUB } from './base/env.mjs';
import { readBytes, readDir, readText, replaceFile } from './base/fs.mjs';

const PKG_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin');
const FILES = ['manifest.toml', 'hub.lua', 'widgets.md'];
const LIMITS = { 'manifest.toml': 64 * 1024, 'hub.lua': 512 * 1024, 'widgets.md': 64 * 1024 };
const ALLOWED_FILES = new Set([...FILES, 'README.md', 'AGENTS.md', 'status.json']);

function readPkg(dir = PKG_DIR) {
  const out = {};
  for (const f of FILES) {
    const t = readText(path.join(dir, f));
    if (t == null) throw err(`${f}: missing from ${dir}`);
    out[f] = t;
  }
  return out;
}

function parseString(v) {
  const m = String(v).trim().match(/^"(.*)"$/);
  if (!m) return null;
  return m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseStringArray(v) {
  if (!String(v).trim().startsWith('[')) return null;
  return [...String(v).matchAll(/"([^"]*)"/g)].map(x => x[1]);
}

function parseManifest(text) {
  const t = String(text || '');
  const field = (k) => {
    const m = t.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"\\s*$`, 'm'));
    return m ? m[1] : null;
  };
  const name = field('name');
  const version = field('version');
  const type = (t.match(/^type\s*=\s*"([^"]*)"\s*$/m) || [])[1] || null;
  const module = (t.match(/^module\s*=\s*"([^"]*)"\s*$/m) || [])[1] || null;
  const dataLine = t.match(/^data\s*=\s*(\[.*\])\s*$/m);
  const data = dataLine ? parseStringArray(dataLine[1]) : [];
  const rooms = [];
  const files = [];
  let cur = null;
  for (const raw of t.split('\n')) {
    const line = raw.trim();
    if (line === '[[rooms]]') { cur = { kind: 'room' }; rooms.push(cur); continue; }
    if (line === '[[files]]') { cur = { kind: 'file' }; files.push(cur); continue; }
    if (line.startsWith('[')) { cur = null; continue; }
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    const [, k, v] = m;
    if (!cur) continue;
    if (k === 'rights' || k === 'data') {
      cur[k] = parseStringArray(v) || [];
    } else {
      const s = parseString(v);
      if (s !== null) cur[k] = s;
    }
  }
  return { name, version, type, module, data, rooms, files, raw: t };
}

function semverNums(v) {
  const m = String(v || '').trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

function cmpVer(a, b) {
  const aa = semverNums(a), bb = semverNums(b);
  if (!aa || !bb) return null;
  for (let i = 0; i < 3; i++) { if (aa[i] !== bb[i]) return aa[i] - bb[i]; }
  return 0;
}

function bumpVer(v) {
  const n = semverNums(v);
  if (!n) return null;
  // package uses integer versions today ("10"); keep that shape when there is one number.
  if (/^\d+$/.test(String(v).trim())) return String(n[0] + 1);
  return `${n[0]}.${n[1]}.${n[2] + 1}`;
}

function err(msg, line) {
  const e = new Error(line ? `${msg} (line ${line})` : msg);
  e.code = 1;
  return e;
}

function ensureDir(dir) {
  const st = fs.existsSync(dir) ? fs.statSync(dir) : null;
  if (st && !st.isDirectory()) throw err(`${dir}: not a directory`);
  return st;
}

function listPluginFiles(dir) {
  return readDir(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort();
}

function readPluginText(dir, name) {
  const p = path.join(dir, name);
  const buf = readBytes(p);
  if (buf == null) throw err(`${name}: missing`);
  const limit = LIMITS[name];
  if (limit && buf.length > limit) throw err(`${name}: ${buf.length} bytes, over the ${limit} byte limit`);
  return buf.toString('utf8');
}

function builtIn() {
  const pkg = readPkg(PKG_DIR);
  const manifest = parseManifest(pkg['manifest.toml']);
  return { dir: PKG_DIR, pkg, manifest };
}

function rightsSet(list) { return new Set((list || []).map(String)); }

export function pluginNew(dir) {
  const target = path.resolve(dir);
  const st = ensureDir(target);
  if (st) {
    const entries = readDir(target);
    if (entries.length > 0) throw err(`${target}: directory is not empty (refusing to overwrite)`);
  } else {
    fs.mkdirSync(target, { recursive: true });
  }
  const pkg = readPkg(PKG_DIR);
  for (const f of FILES) replaceFile(path.join(target, f), pkg[f]);
  const manifest = parseManifest(pkg['manifest.toml']);
  const widgets = readText(path.join(PKG_DIR, 'widgets.md')) || '';
  const widgetNames = [...widgets.matchAll(/^- `(\w+)`/gm)].map(m => m[1]);
  const agent = `# Hub plugin workspace

This folder is a local copy of the hub view plugin for experiments.

## Files
- \`manifest.toml\` — package metadata, rights, entry module.
- \`hub.lua\` — the view and actions. It runs in a sandbox and may read/write only through \`hub_*\` natives declared by the host.
- \`widgets.md\` — widget names the view may ask the client to draw.

## How the view is built
- \`hub_widget_view(room_id)\` in \`hub.lua\` builds the view parts in order (tasks, journal, graph, etc.).
- The 3D task map uses the \`Scene\` widget (role \`scene\`): \`points\` (id, at=[x,y,z], size, shape ball|box|ring|flag, color token, label, note, fade), \`lines\` (from/to id or [x,y,z], color, width, dash, arrow, curve), \`planes\`, \`texts\`, \`camera\` (yaw, pitch, zoom, flat, turn), \`legend\`, \`summary\`, \`list\`.
- Each part maps to a widget role/name from \`widgets.md\`; parts with no content or no widget are omitted/fallback.
- Actions offered by the view are declared in \`offered()\` and implemented as \`ACTIONS.<id>\`.

## Widget list (from widgets.md)
${widgetNames.map(n => `- \`${n}\``).join('\n')}

## Runtime feedback
After a folder load the host app writes \`status.json\` here:
- \`at\` — load time
- \`ok\` — true/false
- \`version\` — manifest version loaded
- \`error\` — Lua/load error with line when it failed
- \`took_ms\` — render time in milliseconds

## Commands
- \`hub plugin check <this-folder>\` — validate before publish.
- \`hub plugin publish <this-folder>\` — check, bump version, copy into \`plugins/hub/\` of the hub.
`;
  replaceFile(path.join(target, 'AGENTS.md'), agent);
  return { ok: true, dir: target, files: [...FILES, 'AGENTS.md'] };
}

export function pluginCheck(dir) {
  const target = path.resolve(dir);
  const st = ensureDir(target);
  if (!st) throw err(`${target}: no such directory`);

  const names = listPluginFiles(target);
  const unknown = names.filter(n => !ALLOWED_FILES.has(n));
  if (unknown.length) throw err(`unexpected file(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_FILES].sort().join(', ')})`);

  for (const f of FILES) {
    const p = path.join(target, f);
    if (!fs.existsSync(p)) throw err(`${f}: missing`);
    const sb = fs.statSync(p);
    if (!sb.isFile()) throw err(`${f}: not a regular file`);
    if (sb.size > LIMITS[f]) throw err(`${f}: ${sb.size} bytes, over the ${LIMITS[f]} byte limit`);
  }

  const manifestText = readPluginText(target, 'manifest.toml');
  const manifest = parseManifest(manifestText);
  if (manifest.name !== 'hub') throw err(`manifest.name must be "hub"${manifest.name ? ` (got "${manifest.name}")` : ''}`);
  if (!manifest.version || !semverNums(manifest.version)) throw err(`manifest.version must be one to three numbers${manifest.version ? ` (got "${manifest.version}")` : ''}`);
  if (manifest.type !== 'lua_module') throw err(`entry type must be "lua_module"${manifest.type ? ` (got "${manifest.type}")` : ''}`);
  if (manifest.module !== 'hub') throw err(`entry module must be "hub"${manifest.module ? ` (got "${manifest.module}")` : ''}`);
  if (!manifest.rooms.length) throw err('manifest: at least one [[rooms]] entry is required');
  for (const r of manifest.rooms) {
    if (!r.room) throw err('manifest: room entry missing room');
    if (!r.rights || !r.rights.length) throw err(`manifest: room ${r.room} has no rights`);
  }

  const builtin = builtIn();
  const baseManifest = builtin.manifest;
  const baseData = rightsSet(baseManifest.data || []);
  for (const d of (manifest.data || [])) if (!baseData.has(String(d))) throw err(`manifest: data "${d}" is not in built-in package`);
  const allowedRoomRights = new Map(baseManifest.rooms.map(r => [r.room, rightsSet(r.rights)]));
  const baseRoomData = new Map(baseManifest.rooms.map(r => [r.room, rightsSet(r.data || [])]));
  for (const r of manifest.rooms) {
    if (!allowedRoomRights.has(r.room)) throw err(`manifest: room ${r.room} is not allowed (built-in rooms only)`);
    const want = rightsSet(r.rights);
    const base = allowedRoomRights.get(r.room);
    for (const right of want) if (!base.has(right)) throw err(`manifest: room ${r.room} asks for right "${right}" not in built-in package`);
    const wantData = rightsSet(r.data || []);
    const roomData = baseRoomData.get(r.room) || new Set();
    for (const d of wantData) if (!roomData.has(d)) throw err(`manifest: room ${r.room} asks for data "${d}" not in built-in package`);
  }
  const allowedFiles = new Map(baseManifest.files.map(f => [f.path, rightsSet(f.rights)]));
  for (const f of manifest.files) {
    if (!f.path) throw err('manifest: [[files]] entry missing path');
    if (!allowedFiles.has(f.path)) throw err(`manifest: file access "${f.path}" is not allowed (built-in files only)`);
    const want = rightsSet(f.rights);
    const base = allowedFiles.get(f.path);
    for (const right of want) if (!base.has(right)) throw err(`manifest: file "${f.path}" asks for right "${right}" not in built-in package`);
  }

  const luaText = readPluginText(target, 'hub.lua');
  const widgetsText = readPluginText(target, 'widgets.md');
  const widgetNames = [...widgetsText.matchAll(/^- `(\w+)`/gm)].map(m => m[1]);
  if (!widgetNames.length) throw err('widgets.md: no widget names found');

  // Lua semantic check: load module and render the main view with stand-in natives.
  const lua = findLua();
  if (lua) {
    const probe = luaProbe({ dir: target, lua, widgetNames });
    if (!probe.ok) throw err(probe.error);
  }

  return {
    ok: true,
    dir: target,
    name: manifest.name,
    version: manifest.version,
    files: FILES,
    checkedLua: !!lua,
    lua: lua || null,
  };
}

function findLua() {
  return [process.env.LUA, 'lua5.4', 'lua5.3', 'lua', 'texlua'].filter(Boolean)
    .find((name) => spawnSync(name, ['-v'], { encoding: 'utf8' }).status === 0) || null;
}

function loadStandScript() {
  // stand lives in hub/lib (not plugin/) so it is not copied into plugin workspaces
  const p = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'plugin_stand.lua');
  const t = readText(p);
  if (t == null) throw err(`hub/lib/plugin_stand.lua: missing (needed for plugin check)`);
  return t;
}

function luaProbe({ dir, lua, widgetNames }) {
  const stand = loadStandScript();
  const namesLit = widgetNames.map(n => JSON.stringify(n)).join(', ');
  const script = `
local __hub_dir = ${JSON.stringify(path.resolve(dir))}
local __hub_names = {${namesLit}}
${stand}
-- what the host leaves a plugin: the base of Lua 5.4 without files, processes, loaders and coroutines
local __dofile, __io_stderr, __os_exit = dofile, io.stderr, os.exit
local __pcall, __tostring, __type = pcall, tostring, type
local __left = {}
for name in ("_G _VERSION assert collectgarbage error getmetatable ipairs math next pairs pcall print rawequal rawget "
  .. "rawlen rawset select setmetatable string table tonumber tostring type utf8 warn xpcall"):gmatch("%S+") do
  __left[name] = true
end
for name in pairs(_G) do
  if not __left[name] and not name:find("^hub_") then _G[name] = nil end
end
local ok, err = __pcall(__dofile, __hub_dir .. "/hub.lua")
if not ok then __io_stderr:write(__tostring(err)); __os_exit(2) end
local ok2, view = __pcall(function() return hub_widget_view("!hub-demo:hubd") end)
if not ok2 then __io_stderr:write(__tostring(view)); __os_exit(3) end
if __type(view) ~= "table" then __io_stderr:write("hub_widget_view must return a table"); __os_exit(4) end
`;
  // a file of its own, outside the checked folder: the app watches that one once a second, and
  // texlua does not read a script from stdin
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-plugin-check-'));
  let r;
  try {
    replaceFile(path.join(tmp, 'probe.lua'), script);
    r = spawnSync(lua, [path.join(tmp, 'probe.lua')], { encoding: 'utf8', timeout: 15000 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (r.status === 0) return { ok: true };
  const msg = ((r.stderr || '') + '\n' + (r.stdout || '')).trim().split('\n').find(l => l.trim()) || 'lua check failed';
  const m = msg.match(/:(\d+):\s*(.*)$/);
  return { ok: false, error: m ? `lua: ${m[2]} (line ${m[1]})` : `lua: ${msg}` };
}

export function pluginStatus({ hub = HUB } = {}) {
  const builtin = builtIn();
  const installedDir = path.join(hub, 'plugins', 'hub');
  const installedManifest = readText(path.join(installedDir, 'manifest.toml'));
  const installed = installedManifest != null
    ? (() => { try { return parseManifest(installedManifest); } catch { return null; } })()
    : null;
  const cmp = installed ? cmpVer(installed.version, builtin.manifest.version) : null;
  return {
    builtin: { dir: builtin.dir, version: builtin.manifest.version, name: builtin.manifest.name },
    installed: installed ? { dir: installedDir, version: installed.version, name: installed.name } : { dir: installedDir, version: null, name: null },
    installedNewer: cmp !== null ? cmp > 0 : false,
    builtinNewer: cmp !== null ? cmp < 0 : false,
    same: cmp !== null ? cmp === 0 : false,
  };
}


export function pluginPublish(dir, { hub = HUB } = {}) {
  const target = path.resolve(dir);
  pluginCheck(target);
  const builtin = builtIn();
  const status = pluginStatus({ hub });
  const baseVer = status.installed.version || builtin.manifest.version;
  const next = bumpVer(baseVer);
  if (!next) throw err(`cannot bump version from "${baseVer}"`);
  // ensure next is greater than both installed and builtin
  let version = next;
  const builtinCmp = cmpVer(version, builtin.manifest.version);
  if (builtinCmp !== null && builtinCmp <= 0) {
    const bumped = bumpVer(builtin.manifest.version);
    if (!bumped) throw err(`cannot bump built-in version "${builtin.manifest.version}"`);
    version = bumped;
  }
  const installedCmp = status.installed.version ? cmpVer(version, status.installed.version) : 1;
  if (installedCmp !== null && installedCmp <= 0) {
    const bumped = bumpVer(status.installed.version);
    if (!bumped) throw err(`cannot bump installed version "${status.installed.version}"`);
    version = bumped;
  }

  // write version bump to source manifest and publish atomically as one dir swap.
  const manifestText = readText(path.join(target, 'manifest.toml'));
  if (manifestText == null) throw err('manifest.toml: missing');
  const updatedManifest = manifestText.replace(/^version\s*=\s*"([^"]*)"\s*$/m, `version = "${version}"`);
  if (updatedManifest === manifestText) throw err('manifest.version field not found for bump');
  replaceFile(path.join(target, 'manifest.toml'), updatedManifest);

  const outDir = path.join(hub, 'plugins', 'hub');
  const tmpDir = path.join(hub, 'plugins', `.hub.tmp.${process.pid}.${Date.now()}`);
  fs.mkdirSync(path.join(hub, 'plugins'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    for (const f of FILES) fs.copyFileSync(path.join(target, f), path.join(tmpDir, f));
    replaceFile(path.join(tmpDir, 'manifest.toml'), updatedManifest);
    // .hub.tmp.bak.* (not .hub.bak.*): matches the hub's *.tmp.* ignore rule
    const backup = path.join(hub, 'plugins', `.hub.tmp.bak.${process.pid}.${Date.now()}`);
    let had = false;
    if (fs.existsSync(outDir)) { fs.renameSync(outDir, backup); had = true; }
    try {
      fs.renameSync(tmpDir, outDir);
    } catch (e) {
      if (had) try { fs.renameSync(backup, outDir); } catch {}
      throw e;
    }
    if (had) fs.rmSync(backup, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { ok: true, dir: target, hub, installedDir: outDir, version, previous: status.installed.version, builtinVersion: builtin.manifest.version, files: FILES };
}

// Doctor check: plugins/hub/ must not be ignored by hub gitignore rules.
export function pluginGitignoreIssues(hub = HUB) {
  const issues = [];
  const pluginsDir = path.join(hub, 'plugins', 'hub');
  // git check-ignore: exit 0 means ignored (bad for us), 1 means not ignored.
  const r = spawnSync('git', ['-C', hub, 'check-ignore', '-q', 'plugins/hub/'], { encoding: 'utf8' });
  if (r.status === 0) {
    issues.push({ kind: 'ignored', path: 'plugins/hub/', message: 'plugins/hub/ is ignored by git and will not sync' });
  } else if (r.status !== 1 && r.error) {
    // no git or other issue: do not block doctor on missing git
  }

  // The dangerous line: "hub/" (without leading slash) ignores any hub/ dir anywhere.
  const giPath = path.join(hub, '.gitignore');
  const gi = readText(giPath);
  if (gi != null) {
    const lines = gi.split('\n');
    lines.forEach((line, i) => {
      const raw = line.replace(/\r$/, '');
      const trimmed = raw.trim();
      if (trimmed === 'hub/' || trimmed === 'hub') {
        issues.push({ kind: 'broad-hub-ignore', line: i + 1, text: raw, message: `.gitignore line ${i + 1} ignores "${trimmed}" (matches any hub/ path); use "/hub/" for root-only` });
      }
    });
  }
  return { ok: issues.length === 0, issues, dir: pluginsDir };
}

export function pluginGitignoreFix(hub = HUB) {
  const giPath = path.join(hub, '.gitignore');
  const gi = readText(giPath);
  if (gi == null) return { ok: true, changed: false, file: giPath };
  const eol = gi.includes('\r\n') ? '\r\n' : '\n';
  const lines = gi.split(/\r?\n/);
  let changed = false;
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed === 'hub/' || trimmed === 'hub') {
      changed = true;
      const lead = line.match(/^\s*/)?.[0] || '';
      return lead + '/' + trimmed.replace(/^\//, '');
    }
    return line;
  });
  if (changed) replaceFile(giPath, out.join(eol));
  return { ok: true, changed, file: giPath };
}
