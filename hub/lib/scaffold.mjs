// scaffold.mjs — what a team folder starts with, and a hub begun by itself in an empty folder.
// `hub init` writes the team files; an embedded hub (`hubd --embed`, task 498) is a folder its host
// names, empty the first time: the files, the git repository its sync rides on, and nothing said
// on stdout, which is the MCP channel there.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HUB_GITIGNORE } from './core/env-checks.mjs';


export const AGENTS_MD = `# AGENTS.md — Team Constitution

Your team's rules: roles, project policy, who decides what. This file is YOURS to
write and own. hubd MECHANICS — how to report, claim, queue, the card sections,
resources — live in HUBD.md, which the tool regenerates to match the installed
version. Read HUBD.md for "how"; do not copy its mechanics here (they would go stale).

## Session-start ritual

1. Read AGENTS.md (this file) + HUBD.md (hub mechanics, auto-maintained).
2. Read the top ~20 lines of INBOX.md to catch up.
3. Check your role queue: hub queue wait <your-role> --timeout 10

## The one rule worth repeating: pick the right channel

Report SUBSTANCE, not play-by-play. "I'm on it / in progress" is a transient
\`hub claim\`; a decision / fact / shipped thing / blocker is a durable \`hub report\`;
a trivial step is nothing. Full ritual and prefixes are in HUBD.md.

## Roles & policy

Define your roles, their queues, and decision rights here. Conflicts are resolved
per the rules you write in this section. (Full org template: hubd-company/ in the
hubd repository.)
`;

export const INBOX_MD = `# INBOX — notes between people

Newest on top: prepend yours. One line each: the date, who, what is left and for whom.
Agents read the top on wake-up and report to the hub (\`hub report\`, \`HANDOFF:\` for
where their work stands), not here.
`;

export const QUEUES_README_MD = `# queues/

One file per role PER HOST: \`<role>.<node>.queue.md\` — created on first send.
Each machine appends only to its own file, so mesh-synced nodes never conflict.
(The legacy shared \`<role>.queue.md\` is still read, never written.)

## Message block format

\`\`\`
## YYYY-MM-DD HH:MM \xb7 from <sender>
<message text>
\`\`\`

## Sending and receiving

\`\`\`
hub queue send <role> "<text>" --from <your-role>
hub queue wait <role>
\`\`\`

## Delivery

A role is a competing-worker queue by default: run ONE live \`hub queue wait\`
per role — a message goes to exactly one reader. Roles listed in
\`subscriber-roles.json\` (in the team root, next to this folder) broadcast
instead: every waiting session keeps its own cursor and sees every message.

## State

Read offsets live in \`.qstate/\` — one \`<file>.offset\` per queue file, plus
per-subscriber cursors under \`.qstate/<subscriber>/\`.
Do not commit \`.qstate/\` — it is local consumer state.
`;

export const SPEC_TEMPLATE = `# SPEC_<name> — <one-line goal>

*Assignment for <role>. The executor appends "## Report" (what was done,
deviations, test output); the cto appends "## Acceptance".*

## 30-second context
<why this exists, what it serves; link the PRD or project card>

## Constraints
<what must hold: compatibility, performance, what NOT to touch>

## Data / interfaces (verbatim)
<exact signatures, file paths, formats — no paraphrase>

## Structure
<the approach: files to add/change, in order>

## Acceptance tests (numbered)
1. <observable, checkable outcome>
2. <...>

## What NOT to do
<out of scope; tempting-but-wrong; leave for later>
`;


export const GITIGNORE_ENTRY = HUB_GITIGNORE.join('\n') + '\n';

// the team files, each written only where none is; log(line) says what was done
export function scaffoldTeam(dir, { log = () => {} } = {}) {
  const created = [];
  const ensureFile = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (fs.existsSync(full)) { log('  exists, kept ' + rel); return; }
    fs.writeFileSync(full, content, 'utf8'); created.push(rel); log('  created ' + rel);
  };
  ensureFile('AGENTS.md', AGENTS_MD);
  ensureFile('INBOX.md', INBOX_MD);
  ensureFile('queues/README.md', QUEUES_README_MD);
  ensureFile('specs/SPEC_template.md', SPEC_TEMPLATE);
  // .gitignore: created whole when absent; an existing one is kept and completed with the node-local
  // lines it lacks (a hub made before a line existed would otherwise never get it)
  const giPath = path.join(dir, '.gitignore');
  if (!fs.existsSync(giPath)) {
    fs.writeFileSync(giPath, GITIGNORE_ENTRY, 'utf8'); created.push('.gitignore');
    log('  created .gitignore');
  } else {
    const gi = fs.readFileSync(giPath, 'utf8');
    const missing = HUB_GITIGNORE.filter(e => !gi.split('\n').map(l => l.trim()).includes(e));
    if (missing.length) fs.appendFileSync(giPath, (gi && !gi.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n');
    log('  exists, kept .gitignore' + (missing.length ? ' — added ' + missing.join(' ') : ''));
  }
  return { created };
}

/* An embedded hub begins by itself: a folder its host names that does not exist yet or is empty
 * becomes a team folder with a git repository and a first commit, with no button and no question
 * (the host must not ask its user to set up a hub). A folder that holds anything else is never touched: it may be a hub already
 * (the user's own), or not a hub at all. Without git on the machine the hub still works,
 * unsynced, and says so in `reason`. */
export function beginEmbedded(dir, { node = 'device', git = 'git' } = {}) {
  let entries = null;
  try { entries = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (entries && entries.length) return { begun: false, reason: 'not empty' };
  fs.mkdirSync(dir, { recursive: true });
  const { created } = scaffoldTeam(dir);
  const g = (...a) => spawnSync(git, a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const init = g('init', '-q', '-b', 'main');
  if (init.error || init.status !== 0) return { begun: true, created, git: false, reason: 'git unavailable: ' + String(init.error?.message || init.stderr).trim() };
  // a machine with no git identity still commits: the hub's own, local to this repository
  if (!String(g('config', 'user.email').stdout).trim()) {
    g('config', 'user.name', 'hubd ' + node);
    g('config', 'user.email', node + '@hubd.invalid');
  }
  g('add', '-A');
  const c = g('commit', '-q', '-m', 'hub begun');
  return { begun: true, created, git: c.status === 0, ...(c.status === 0 ? {} : { reason: String(c.stderr).trim() }) };
}
