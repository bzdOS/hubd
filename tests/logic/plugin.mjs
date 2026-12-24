// plugin.mjs — the hub plugin package (plugin/): the manifest reads and carries a version, the
// vocabulary names widgets, and every action the view offers is one hub.lua defines. Text checks
// only: a machine that runs the suite need not have Lua.
import fs from 'node:fs';
import path from 'node:path';
import { ok, REPO, done } from './_h.mjs';

const read = (f) => fs.readFileSync(path.join(REPO, 'plugin', f), 'utf8');
const manifest = read('manifest.toml');
const lua = read('hub.lua');
const field = (k) => (manifest.match(new RegExp(`^${k} = "([^"]*)"$`, 'm')) || [])[1];

ok(field('name') === 'hub', 'the manifest names the package "hub"');
ok(/^\d+(\.\d+){0,2}$/.test(field('version') || ''), 'the manifest has a version of one to three numbers');
ok(field('module') === 'hub' && field('type') === 'lua_module', 'the entry is the Lua module "hub"');
ok((read('widgets.md').match(/^- `\w+`/gm) || []).length > 0, 'widgets.md names widgets');

const offered = [...(lua.match(/^local function offered\(\)[\s\S]*?^end$/m)?.[0] || '').matchAll(/\bid = "(\w+)"/g)].map((m) => m[1]);
const defined = new Set([...lua.matchAll(/^function ACTIONS\.(\w+)\(/gm)].map((m) => m[1]));
ok(offered.length > 0, 'the view offers actions');
for (const id of offered) ok(defined.has(id), `the offered action ${id} is defined in hub.lua`);
ok(/^function hub_call\(/m.test(lua), 'hub.lua has the hub_call entry');
const get = lua.match(/^function ACTIONS\.task_get\(args\)[\s\S]*?^end$/m)?.[0] || '';
ok(/ev\.cut == true or \(ev\.cut == nil and chars\(of\[key\]\) == OLD_HOST_CUT_CHARS\)/.test(get)
  && /^local OLD_HOST_CUT_CHARS = 400$/m.test(lua) && /out\.complete = not \(cut\.title or cut\.text\)/.test(get),
  'task_get is not complete for a text the host cut: marked cut, or 400 characters unmarked');
ok(Buffer.byteLength(manifest) <= 64 * 1024 && Buffer.byteLength(lua) <= 512 * 1024, 'the package is within the size limits');

done();
