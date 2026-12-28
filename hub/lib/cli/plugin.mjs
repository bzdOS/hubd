// cli/plugin.mjs — hub plugin package workflow: new/check/publish/status.
import path from 'node:path';
import { HUB } from '../base/env.mjs';
import { pluginCheck, pluginGitignoreFix, pluginGitignoreIssues, pluginNew, pluginPublish, pluginStatus } from '../plugin.mjs';
import { command } from './registry.mjs';
import { args, die, done, getFlag, positionals } from './args.mjs';

const USAGE = `Usage:
  hub plugin new <dir>          scaffold a plugin workspace (manifest, hub.lua, widgets.md, AGENTS.md)
  hub plugin check <dir>        validate a plugin package before publish
  hub plugin publish <dir>      check, bump version, install into <hub>/plugins/hub/
  hub plugin status [--json]    show built-in and installed plugin versions`;

command('plugin', () => {
  const sub = args[1];
  if (!sub || sub === '--help' || sub === '-h') { console.log(USAGE); done(0); }
  if (sub === 'new') {
    let pos; try { pos = positionals(2, { booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + USAGE); }
    const dir = pos[0];
    if (!dir) die(USAGE);
    let r; try { r = pluginNew(dir); } catch (e) { console.error(String(e.message || e)); done(1); }
    if (args.includes('--json')) console.log(JSON.stringify(r));
    else {
      console.log(`created plugin workspace in ${r.dir}`);
      for (const f of r.files) console.log(`  ${f}`);
      console.log('next: edit hub.lua, then `hub plugin check ' + dir + '`');
    }
    done(0);
  }
  if (sub === 'check') {
    let pos; try { pos = positionals(2, { booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + USAGE); }
    const dir = pos[0];
    if (!dir) die(USAGE);
    let r; try { r = pluginCheck(dir); } catch (e) { console.error(String(e.message || e)); done(1); }
    if (args.includes('--json')) console.log(JSON.stringify(r));
    else {
      console.log(`ok ${r.name} v${r.version}  (${r.dir})`);
      console.log(`  files: ${r.files.join(', ')}`);
      console.log(`  lua: ${r.checkedLua ? 'loaded and rendered main view (' + path.basename(r.lua) + ')' : 'skipped (no lua interpreter found)'}`);
    }
    done(0);
  }
  if (sub === 'publish') {
    let pos; try { pos = positionals(2, { booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + USAGE); }
    const dir = pos[0];
    if (!dir) die(USAGE);
    let r; try { r = pluginPublish(dir, { hub: HUB }); } catch (e) { console.error(String(e.message || e)); done(1); }
    if (args.includes('--json')) console.log(JSON.stringify(r));
    else {
      console.log(`published ${r.dir} -> ${r.installedDir}`);
      console.log(`  version: ${r.previous || '(none)'} -> ${r.version} (builtin ${r.builtinVersion})`);
      console.log('  files: ' + r.files.join(', '));
    }
    done(0);
  }
  if (sub === 'status') {
    let r; try { r = pluginStatus({ hub: HUB }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`builtin:   ${r.builtin.name} v${r.builtin.version}  (${r.builtin.dir})`);
    console.log(`installed: ${r.installed.name || 'hub'} ${r.installed.version || '(none)'}  (${r.installed.dir})`);
    if (r.installed.version) {
      if (r.same) console.log('status: installed version matches built-in');
      else if (r.installedNewer) console.log('status: installed is newer than built-in');
      else console.log('status: built-in is newer than installed');
    } else {
      console.log('status: no published plugin in hub');
    }
    done(0);
  }
  die(`unknown plugin subcommand: ${sub}\n${USAGE}`);
});
