// cli/registry.mjs — the command table: which family file holds a command, and what that file registers.


/* Which family file (cli/<family>.mjs) registers a command. cli.mjs loads that one file and no other: hub is
 * called by roles and timers all day, and every file it loads is paid for on each call. */
export const FAMILIES = {
  version: ['version', '--version', '-v', 'self-update'],
  ops: ['upgrade', 'init', 'doctor', 'setup', 'secret', 'harvest', 'prompts', 'gc', 'cold', 'sync', 'install-hook', '_commit-hook', 'demo', 'serve'],
  views: ['status', 'brief', 'inbox', 'whereami', 'where', 'board', 'recall', 'reflect', 'rules', 'operator', 'audit', 'lint', 'sense', 'noise'],
  journal: ['log', 'watch', 'reactions', 'report', 'decide', 'next'],
  tasks: ['task', 'attempt', 'goal', 'sweep', 'now', 'whatnext', 'holds', 'prep', 'agenda', 'plan', 'trajectory', 'duty'],
  live: ['claim', 'release', 'heartbeat', 'presence', 'key', 'freeze', 'unfreeze', 'role', 'lead'],
  cards: ['absorb', 'cards', 'card', 'resource', 'res', 'graph', 'section', 'sections'],
  money: ['usage', 'sessions', 'price', 'stats', 'records'],
  queue: ['queue'],
  plugin: ['plugin'],
};
export const FAMILY_OF = new Map(Object.entries(FAMILIES).flatMap(([family, names]) => names.map(n => [n, family])));

/* ── commands ──
 * Every command registers here and runs from the one dispatch in cli.mjs: a name nobody registered is an
 * error, and `hub --help` lists what is (a test holds the help and the table together). `when` picks a
 * subcommand that has a handler of its own; the handlers of one name are tried in the order they were
 * registered. */
export const COMMANDS = new Map();   // name -> [{ when, run }]

export function command(names, when, run) {
  if (!run) { run = when; when = null; }
  for (const n of [].concat(names)) {
    if (!COMMANDS.has(n)) COMMANDS.set(n, []);
    COMMANDS.get(n).push({ when, run });
  }
}
