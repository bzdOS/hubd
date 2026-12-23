// cli/version.mjs — which hubd answers, and installing another one. Alone, so that asking the version loads nothing else.
import { fileURLToPath } from 'node:url';
import { VERSION, HUB } from '../base/env.mjs';
import { selfUpdateTrunk, selfUpdate } from '../selfupdate.mjs';
import { command } from './registry.mjs';
import { done, positionals, die, args, getFlags } from './args.mjs';

const __filename = fileURLToPath(new URL('../../cli.mjs', import.meta.url));   // the command's own file, as a user and a git hook call it

/* Until 0.9.4 there was no way to ask hubd its own version, and the omission had a price: the
 * global `hub` on the machine that develops hubd sat nine releases behind for weeks, and reading
 * `npm ls -g` was the only way to find out. A read-only command (see the dispatch), so asking a
 * possibly-wrong install what it is never writes anything.
 *
 * The path is printed with the number because "which version" and "which copy" are one question:
 * a stale global install and a live source checkout are both called `hub`, and they answer
 * differently. Whichever one printed this line is the one your shell has been running. */
command(['version', '--version', '-v'], () => {
  console.log('hubd ' + VERSION);
  console.log('  running:  ' + __filename);
  console.log('  node:     ' + process.version);
  console.log('  hub base: ' + HUB);
  done(0);
});

/* `hub self-update [<version>|latest] [--prefix <dir>]...` — install a release from its GitHub
 * release: the tarball built from the tag, checked against the release's SHA256SUMS (lib/selfupdate.mjs).
 * Not `upgrade`, which refreshes HUBD.md. */
command('self-update', async () => {
  const usage = 'Usage: hub self-update [<version>|latest] [--prefix <dir>]... [--dry] [--force] [--json]\n' +
    '       hub self-update --trunk [<branch>|<commit>] [--prefix <dir>]... [--dry] [--force] [--json]';
  let pos; try { pos = positionals(1, { values: ['--prefix'], booleans: ['--dry', '--force', '--json', '--trunk'] }); } catch (e) { die(e.message + '\n' + usage); }
  if (pos.length > 1) die(usage);
  const trunk = args.includes('--trunk');
  let r;
  try {
    const o = { prefixes: getFlags('--prefix'), dry: args.includes('--dry'), force: args.includes('--force') };
    r = trunk ? await selfUpdateTrunk({ ref: pos[0] || 'main', ...o }) : await selfUpdate({ version: pos[0] || 'latest', ...o });
  } catch (e) { die(e.message); }
  if (args.includes('--json')) console.log(JSON.stringify(r));
  else {
    console.log(trunk ? `hubd ${r.version} from ${r.url}\n  commit ${r.commit}` : `hubd ${r.version} from ${r.url}\n  sha256 ${r.sha} (as SHA256SUMS lists)`);
    for (const p of r.prefixes) console.log(`  ${p.status.padEnd(13)} ${p.prefix}  ${p.from || 'none'} → ${p.to}${p.error ? '  ' + p.error : ''}`);
    for (const o of r.others || []) console.log(`  ${'second copy'.padEnd(13)} ${o.prefix}  ${o.version}  (a node has one install: remove this copy and point what calls it at the install)`);
  }
  done(r.prefixes.some(p => p.status === 'failed') ? 1 : 0);
});
