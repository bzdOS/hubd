#!/usr/bin/env node
/**
 * hubd CLI — the human interface to the hub.
 * Imports the same core functions as the MCP server; never starts an MCP process.
 * Usage: node cli.mjs <cmd>  |  alias hub='node <path>/cli.mjs'
 *
 * This file is the entry alone: it takes the command word, loads the one family of lib/cli/ that registers
 * it, and runs it. The loading is by family and happens here only; inside a module imports are static.
 */
import { args, cmd, die, done, holdOutput, swallowedFlag, writeAllSync } from './lib/cli/args.mjs';
import { COMMANDS, FAMILY_OF } from './lib/cli/registry.mjs';
import { setReadOnly } from './lib/base/env.mjs';
import { requireHubDir } from './lib/base/fs.mjs';

/* Commands that only read. They leave the hub byte-for-byte as they found it: no ensureProtocol(),
 * and the engine's read-only switch on, so a read does not rebuild the task cache or record an
 * environment baseline in passing either. A dry `hub gc` used to delete the stale tmp files it was
 * there to list, and any command at all appended to the tracked .gitignore — a mesh commit made by
 * `hub status`. tests/logic/readonly.mjs snapshots a hub around each of these. A command missing
 * from here still works; it just runs as a writer. */
function readOnlyRun() {
  const sub = args[1], dry = !args.includes('--apply');
  switch (cmd) {
    case undefined: case 'help': case '--help': case 'version': case '--version': case '-v':
    case 'doctor': case 'status': case 'brief': case 'inbox': case 'plan': case 'trajectory': case 'whereami': case 'where':
    case 'log': case 'presence': case 'graph': case 'now': case 'whatnext': case 'agenda': case 'board': case 'recall':
    case 'operator': case 'lint': case 'sections': case 'harvest': case 'prompts': case 'demo': case 'setup':
      return true;
    case 'gc': case 'audit': case 'cards': case 'absorb': return dry;
    case 'usage': return sub !== 'add';
    case 'stats': return true;
    case 'cold': return sub !== 'init' && (sub !== 'move' || dry);
    case 'prep': return true;
    case 'holds': return !['add', 'set', 'drop', 'run'].includes(sub);
    case 'price': return sub === 'list' || (sub === 'pull' && args.includes('--dry'));
    case 'sessions': return args.includes('--dry');
    case 'rules': return !args.includes('--append');
    case 'reflect': return !args.includes('--accept') && !args.includes('--reject');
    case 'resource': case 'res': return sub === 'list' || sub === 'get';
    case 'role': return sub === 'list';
    case 'task': return sub === 'list' || sub === 'get' || (sub === 'pause-text' && dry);
    case 'claim': return sub === 'check';
    case 'card': return sub === 'show';
    case 'queue': return sub === 'status' || (['gc', 'repair', 'dedupe'].includes(sub) && dry);
    case 'plugin': return sub === 'status' || sub === 'check' || sub === 'new';
  }
  return args.includes('--help');
}

/* These work without a hub. doctor is here because it reports what is wrong with one. */
const NEEDS_NO_HUB = new Set(['help', '--help', 'version', '--version', '-v', 'self-update', 'setup', 'demo', 'doctor']);
const reading = readOnlyRun();
const swallowed = FAMILY_OF.has(cmd) && !args.includes('--help') && swallowedFlag();
if (swallowed) die(`flag ${swallowed[0]} needs a value, but the next word is the flag ${swallowed[1]}`);
if (FAMILY_OF.has(cmd) && !NEEDS_NO_HUB.has(cmd) && !args.includes('--help')) {
  try { requireHubDir({ mayCreate: !reading }); } catch (e) { die(e.message); }
}

// A writing command keeps the agent-facing protocol (HUBD.md) current — cheap when already current
// (a stat + version compare), rewritten only after a hubd version change.
if (reading) setReadOnly(true);
else {
  const { ensureProtocol } = await import('./lib/core/env-sync.mjs');
  try { ensureProtocol(); } catch {}
}

/* New mail for this session as the last line on stderr, on whatever way the command ends
 * (lib/queue/notice.mjs); stdout is the answer and stays as it was. */
async function sayMailOnExit() {
  const { mailNotice } = await import('./lib/queue/notice.mjs');
  const { resolveQueueRootInfo } = await import('./lib/queue/files.mjs');
  const said = (flag) => { const i = args.indexOf(flag); return i > 0 ? args[i + 1] : null; };
  process.on('exit', () => {
    try {
      // quiet: a command that has nothing to do with queues must not warn where they would be
      const line = mailNotice({ root: resolveQueueRootInfo({ quiet: true }).root, names: ['--by', '--from', '--agent'].map(said) });
      if (line) writeAllSync(2, line + '\n');
    } catch {}
  });
}

const help = async (only) => (await import('./lib/cli/help.mjs')).printHelp(only);
if (!cmd || cmd === 'help' || cmd === '--help' || args.includes('--help')) {
  await help(cmd === 'help' ? args[1] : cmd === '--help' ? null : cmd);
  done(0);
}
{
  const family = FAMILY_OF.get(cmd);
  if (!family) die('Unknown command: ' + cmd + '. Run hub --help for the list.');
  await import(`./lib/cli/${family}.mjs`);
  const h = COMMANDS.get(cmd).find(x => !x.when || x.when());
  if (!h) { await help(cmd); die(`hub ${cmd}: no such subcommand`); }
  // A refusal from the engine is a message to read, not a stack trace.
  const fail = (e) => die(e && e.message ? e.message : String(e));
  if (reading && !NEEDS_NO_HUB.has(cmd)) holdOutput();
  if (!NEEDS_NO_HUB.has(cmd)) await sayMailOnExit();
  try { const r = h.run(); if (r && typeof r.then === 'function') r.catch(fail); } catch (e) { fail(e); }
}
