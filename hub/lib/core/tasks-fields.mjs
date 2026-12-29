/**\n * tasks-fields.mjs — the fields of a task and what is refused in them: text, acceptance command, closer, deadline, dependencies.\n */
import path from 'node:path';
import { HUB, slugify } from '../base/env.mjs';
import { readObject } from '../base/fs.mjs';
import { canonProject, projectSlugSet } from './cards-read.mjs';
import { ownerRoles, roleOffState, roleRegistry, rulesConfig, sameAuthor } from './rules-read.mjs';
import { authorize } from '../keys.mjs';

/* Canonical task category vocabulary: technical | communicative | decision | chore.
 * `cat` is the single field for this; `kind` is a legacy alias.
 *
 * The vocabulary is closed on purpose. `cat` answers exactly one question — what KIND of
 * work this is — and every number built on it (conversion by type, median time-to-done per
 * kind, the narrative layer's "what does this operator actually finish") only means something
 * while the axis stays four values wide. Left open, it drifted: this hub collected 18 one-off
 * values (build, jail, semmarkup, cost-estimation, ...) across 37 tasks, most of them a bucket
 * of one, and the analytics quietly became noise.
 *
 * An off-enum value is NOT rejected, though — "jail" is real information, it just isn't a
 * category. It moves to `tags`, which is open by design. Nothing a caller said is lost; the
 * axis stays countable. */
export const TASK_CATS = ['technical', 'communicative', 'decision', 'chore'];

export function normalizeCat(cat, tags) {
  const clean = [...new Set((Array.isArray(tags) ? tags : []).map(x => slugify(x)).filter(Boolean))];
  const v = String(cat ?? '').trim().toLowerCase();
  if (!v) return { cat: null, tags: clean, moved: null };
  if (TASK_CATS.includes(v)) return { cat: v, tags: clean, moved: null };
  const tag = slugify(v);
  return { cat: null, tags: clean.includes(tag) ? clean : [...clean, tag], moved: tag };
}

/* A task is its text. One filed over MCP with the field misspelled (`title`) or left out was
 * stored with none and announced as "+ task #oak-6: undefined", an open task nobody can read. */
export function requireTaskText(text) {
  if (typeof text !== 'string' || !text.trim())
    throw new Error('text required: what the task is, in a line or two, e.g. "fix the checkout timeout on carts of 50+ items"');
  /* A text that is nothing but a task id ("pine-1473") was filed to have an open task to hang a
   * done report on, when the task it names was already closed. A report needs no open task: a
   * DONE: line on a closed one is taken as "already closed", and its FACT: lines are written. */
  /* Nor is "#pine-1208 (+ #mac-503)": two ids and the signs between them, filed by a head and
   * closed by the same head twenty minutes later as "an empty task that links". What separates the
   * ids is not words, so the pieces are read without it. */
  const ids = text.trim().split(/[\s,;:.()+&\[\]]+/).filter(Boolean);
  if (ids.length && ids.every(w => TASK_ID_ONLY_RE.test(w))) {
    const id = ids[0].replace(/^#/, '');
    throw new Error(`task text "${text.trim().slice(0, 80)}" is only a task id: a task is the work, in words. ` +
      `To report on #${id} when it is closed, report with a line "DONE: ${id}" (taken as already closed; ` +
      `the report's FACT:/NOTE: lines are written) or name "#${id}" in a note; to work on it again, ` +
      `hub_task_update {id: "${id}", status: "open"}.`);
  }
  /* A branch name alone ("task/render-local-source") was filed twice in one minute as a task by a
   * role that had a branch and no task to push it under. One word with a slash in it is a ref. */
  const words = text.trim().split(/\s+/);
  if (words.length === 1 && words[0].includes('/') && words[0].length <= 200)   // longer is cargo, refused as cargo
    throw new Error(`task text "${words[0].slice(0, 80)}" is only a branch name: a task is the work, in words. ` +
      `Say what the branch is to do and how it is accepted; the branch goes in the text after that.`);
}
/* A task is closed on a ground: what was measured and what it showed. Heads closed sixteen tasks
 * in one minute with nothing said, one of them with two of its five frames made; a rule in their
 * prompt to "close by measurement" did not stop it, so the hub asks for the ground and keeps it on
 * the task and in the journal, where the next reader checks it. */
/* A task's acceptance command (accept): hub sweep runs it, and exit 0 closes the task. It runs on a
 * node, in its assignee's working folder, so who may write one is who may rule on the project: its
 * head, a fleet role, or a role the owner's grant names for this act (authorize, keys.mjs). A
 * command that cannot fail is no acceptance and is refused, and so is more than one line. */
export const TRIVIAL_ACCEPT = /^\s*(true|:|exit(\s+0)?|\/(usr\/)?bin\/true|echo\b.*)\s*;?\s*$/i;
export function checkAccept(cmd, project, by) {
  const c = String(cmd ?? '').trim();
  if (!c) return null;
  if (/[\r\n]/.test(c)) throw new Error('accept: one line, the command that checks the task is done (it runs with sh -c)');
  if (c.length > 1000) throw new Error('accept: over 1000 characters; put the check in a script and name the script');
  if (TRIVIAL_ACCEPT.test(c)) throw new Error(`accept: "${c}" cannot fail, so it accepts nothing; name the check that shows the task is done`);
  const tail = acceptMuteTail(c);
  if (tail) throw new Error(`accept: ${acceptMuteWhy(tail)}`);
  const bashOnly = acceptBashOnly(c);
  if (bashOnly) throw new Error(`accept: ${acceptBashOnlyWhy(bashOnly)}`);
  const right = authorize({ what: 'the accept command of a task', action: 'set-accept', project, by });
  if (!right.ok) throw new Error(right.error);
  return c;
}

/* An accept is a pipeline's exit code, and that is its LAST stage's. `git log A..B | head -1`
 * exits 0 with no branch at all: git failed, head did not, and a sweep closed the task before
 * anyone began it. A last stage that only passes text along (head, cat, wc, sort ...) cannot say
 * no, so such an accept is refused when written and skipped by a sweep if one is on record.
 * Quoted text and $( ) are not pipelines of the accept itself: `test -n "$(git log | head -1)"`
 * is a test, and its answer is test's. (pipefail is no fix: a `grep -q` early exit would kill
 * the writer with SIGPIPE and fail checks that passed.) Returns the filter's name, or null. */
const MUTE_FILTERS = new Set(['head', 'tail', 'cat', 'wc', 'sort', 'uniq', 'cut', 'tr', 'tee', 'sed', 'awk',
  'nl', 'fold', 'rev', 'paste', 'column', 'fmt', 'echo', 'printf', 'true', 'od', 'xxd', 'less', 'more']);
export function acceptMuteTail(cmd) {
  let s = String(cmd || ''), out = '', i = 0;
  // blank out quoted text, $( ), and backticks, nesting included
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') { out += '__'; i += 2; continue; }
    if (ch === "'") { const j = s.indexOf("'", i + 1); const e = j < 0 ? s.length : j + 1; out += '_'.repeat(e - i); i = e; continue; }
    if (ch === '"' || ch === '`' || (ch === '$' && s[i + 1] === '(')) {
      const close = ch === '$' ? ')' : ch; let depth = 0, j = ch === '$' ? i + 2 : i + 1;
      for (; j < s.length; j++) {
        if (s[j] === '\\') { j++; continue; }
        if (ch === '$' && s[j] === '(') depth++;
        else if (s[j] === close) { if (depth === 0) break; depth--; }
      }
      const e = Math.min(j + 1, s.length); out += '_'.repeat(e - i); i = e; continue;
    }
    out += ch; i++;
  }
  // the list's last pipeline: after the last ; && || or &
  const lists = out.split(/;|&&|\|\||&(?!>)/);
  const last = lists[lists.length - 1].trim() ? lists[lists.length - 1] : (lists[lists.length - 2] || '');
  const stages = last.split(/\|(?!\|)/);
  if (stages.length < 2) return null;
  const words = stages[stages.length - 1].trim().split(/\s+/).filter(w => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  while (words.length && /^(command|nice|env|exec|time)$/.test(words[0])) words.shift();
  const name = (words[0] || '').replace(/^.*\//, '');
  return MUTE_FILTERS.has(name) ? name : null;
}
/* A check runs with `sh -c`, and sh is dash on one node and FreeBSD sh on another: `set -o pipefail`
 * stops dash with "Illegal option" (rc 2) and `[[ ]]` is not a command there, so a check written
 * for bash fails on work that is done. Refused when written, unless the check itself calls bash.
 * Returns the construct's name, or null. */
export function acceptBashOnly(cmd) {
  const c = String(cmd || '');
  if (/(^|[\s;&|(])bash\s+(-[a-z]+\s+)*-c\b/.test(c)) return null;
  if (/\bpipefail\b/.test(c)) return 'pipefail';
  if (/(^|[\s;&|(])\[\[\s/.test(c)) return '[[ ]]';
  return null;
}
export const acceptBashOnlyWhy = (what) => `${what} is bash, and the check runs with sh -c (dash on some nodes), where it fails whatever the work; ` +
  "write it for sh, or call bash yourself: bash -c '<command>'";
export const acceptMuteWhy = (tail) => `its last stage, ${tail}, exits 0 whatever came before it, so the command passes even when the check failed; ` +
  'the exit code is the last command\'s: end it with a check that can fail, as `grep -q <pattern>` or `test -n "$(<command> | head -1)"`';

/* Closing a task is its assignee's: a worker that named another role's task on a DONE: line of a
 * side answer closed an owner's task twice in three days, and the rule in its loop text did not
 * stop the tool. Closing takes the assignee, the author, the project's heads, a fleet role, the
 * owner, or a sweep on the accept its head set. A task with no assignee, and a hub with no role
 * cards, close as before. Reopening is not guarded. */
export const SWEEP_CLOSE = Symbol('sweep-close');
export function checkCloser(t, by, a) {
  if (a && a[SWEEP_CLOSE]) return;
  const reg = roleRegistry();
  if (!reg.size || !t.assignee) return;
  if (sameAuthor(by, t.assignee) || sameAuthor(by, t.by)) return;
  if (ownerRoles().some(o => sameAuthor(by, o))) return;
  const set = projectSlugSet(t.project);
  const heads = [...reg.values()].filter(r => r.rank === 'head' && r.status !== 'off' && set.has(r.project)).map(r => r.role);
  if (heads.some(h => sameAuthor(by, h))) return;
  const me = reg.get(slugify(by)) || [...reg.values()].find(r => sameAuthor(by, r.role));
  if (me && me.rank === 'fleet') return;
  /* Said by name, a close by someone else goes through, and the ground says whose task it was (task 386).
   * The refusal below does not offer the flag: it is read by the role that just failed the guard,
   * and the report's own note (doneNotYoursNote) does not either. protocol.md documents `force`
   * for whoever means it. */
  if (a && a.force === true) return `closed by ${by}, not by its assignee ${t.assignee}: `;
  const e = new Error(`task #${t.id} is assigned to ${t.assignee}: ${by} may not close it. Name it as #${t.id} in your report; ${t.assignee} closes it (or its author, its project's head, a fleet role). ` +
    `If what you finished was a dispatch of your own, close that task's id.`);
  e.notYours = t.assignee;
  throw e;
}
/** The stage after `step`, or `{ ignored }` when the step speaks of a commit that is no longer the
 *  one on the task. Only handing a branch in (review) may change the commit. Pure. */
export function nextStage(was, step, ts) {
  const { at, state, sha } = step;
  if (at !== 'review' && was && was.sha && sha && was.sha !== sha)
    return { ignored: `the task stands at ${was.sha.slice(0, 12)}, not ${sha.slice(0, 12)}` };
  if (at === 'work' && !state) return { stage: null };
  const commit = sha || (was && was.sha) || null;
  // the wait is counted from entering the column: queued and running are one wait
  const since = was && was.at === at && was.sha === commit ? was.since : ts;
  return { stage: { at, ...(state ? { state } : {}), ...(commit ? { sha: commit } : {}), since, ts } };
}

/* A worker that judges its own work closed a build task with a file holding the word its own check
 * looked for. Where nothing else stands between the work and "done", the worker's card says
 * `closes: head`: its close is a hand-in, and the head it names closes the task. A task the worker
 * filed itself stays its own. Returns the head, or null. */
export function handsInTo(t, by) {
  const reg = roleRegistry();
  const me = reg.get(slugify(by)) || [...reg.values()].find(r => sameAuthor(by, r.role));
  if (!me || me.rank !== 'worker' || me.attrs.closes !== 'head' || !me.head) return null;
  return sameAuthor(by, t.by) || sameAuthor(by, me.head) || roleOffState(me.head, reg) ? null : me.head;
}
export function checkTextOwner(t, text, by) {
  const reg = roleRegistry();
  if (!reg.size) return;
  if (sameAuthor(by, t.by)) return;
  if (ownerRoles().some(o => sameAuthor(by, o))) return;
  const set = projectSlugSet(t.project);
  const heads = [...reg.values()].filter(r => r.rank === 'head' && r.status !== 'off' && set.has(r.project)).map(r => r.role);
  if (heads.some(h => sameAuthor(by, h))) return;
  // A fleet-rank role rewrites requirements across projects, as it closes them.
  const me = reg.get(slugify(by)) || [...reg.values()].find(r => sameAuthor(by, r.role));
  if (me && me.rank === 'fleet') return;
  const old = String(t.text || '').replace(/\s+$/, '');
  if (String(text).startsWith(old)) return;
  throw new Error(`the text of #${t.id} is its requirement: replacing it is ${t.by || 'its author'}'s` +
    (heads.length ? `, or the head's of ${canonProject(t.project)} (${heads.join(', ')})` : '') + `, not ${by}'s. ` +
    `Progress goes in hub_report (with task) or hub_attempt on the task; to add to the requirement, keep the old text whole and append after it.`);
}

export const CLOSE_WHY_MIN = 12;
export function requireCloseWhy(why, id) {
  const w = typeof why === 'string' ? why.trim().replace(/\s+/g, ' ') : '';
  if (w.length < CLOSE_WHY_MIN || ids_only(w))
    throw new Error(`closing #${id} needs a ground: why, what was checked and what it showed, ` +
      `e.g. why: "ls showcase/ = 5 frames, check_frames.py OK". From the CLI: hub task done ${id} --why "<...>" --by <you>; ` +
      `in a report the report's other lines are the ground, so a DONE: line goes with a FACT: line.`);
  return w.slice(0, 2000);
}
const ids_only = (w) => w.replace(/[.;:]+$/, '').split(/[\s,]+/).filter(Boolean).every(x => TASK_ID_ONLY_RE.test(x) || /^(done|ok|closed|fixed)$/i.test(x));
const TASK_ID_ONLY_RE = /^#?(?:[a-z][a-z0-9]*(?:-[a-z0-9]+)*-)?\d+$/i;

/* A deadline as a task keeps it: a date stays as given, and `+Nd` becomes the date N days from today,
 * on the same UTC calendar "overdue" and "due soon" are counted on. A page or a script that names a
 * date rots once the date passes; one that says "in three days" means the same thing every day. */
export function resolveDeadline(v, nowMs = Date.now()) {
  if (v == null || v === '') return null;
  const m = /^\+(\d{1,4})d$/.exec(String(v).trim());
  return m ? new Date(nowMs + Number(m[1]) * 86400000).toISOString().slice(0, 10) : v;
}



export function dependsOnGuard(db, taskId, deps) {
  const list = Array.isArray(deps) ? deps.map(x => String(x)) : [];
  if (!list.length) return { warnings: [] };
  const byId = new Map(db.tasks.map(t => [String(t.id), t]));
  const warnings = [];
  const strictCfg = (rulesConfig().strict && rulesConfig().strict.taskGraphGuards);
  const warnOnly = strictCfg === false; // explicit strict:false -> warning instead of refusal
  const fail = (msg) => {
    if (warnOnly) { warnings.push(msg); return; }
    throw new Error(msg);
  };
  for (const d of list) {
    if (!byId.has(String(d))) {
      fail(`depends_on: unknown task "${d}" (task ${taskId || '(new)'} cannot depend on a task that does not exist)`);
    }
  }
  if (warnings.length) return { warnings };

  const graph = new Map();
  for (const t of db.tasks) {
    const ds = Array.isArray(t.depends_on) ? t.depends_on.map(x => String(x)) : [];
    if (String(t.id) === String(taskId)) graph.set(String(t.id), list.slice());
    else graph.set(String(t.id), ds);
  }
  if (!graph.has(String(taskId))) graph.set(String(taskId), list.slice());

  const seen = new Set(), stack = new Set(), pathArr = [];
  function dfs(n) {
    if (stack.has(n)) return pathArr.slice(pathArr.indexOf(n)).concat(n);
    if (seen.has(n)) return null;
    seen.add(n); stack.add(n); pathArr.push(n);
    for (const nxt of (graph.get(n) || [])) {
      const c = dfs(String(nxt));
      if (c) return c;
    }
    stack.delete(n); pathArr.pop();
    return null;
  }
  for (const n of graph.keys()) {
    const c = dfs(n);
    if (c && c.map(String).includes(String(taskId))) { fail(`depends_on: cycle ${c.join(' -> ')}`); break; }
  }
  return { warnings };
}


/* Links said in prose and links that point the wrong way. Warnings only: the write goes through.
 *  - the text names an open task and depends_on is empty: if this task waits on it, the hub cannot
 *    know that from prose ("after the merge of X"), and nothing that reads the graph sees the wait;
 *  - a task depends on an epic (tag epic) while not being one: the epic waits on its parts, so the
 *    link belongs on the epic. An epic once held no links at all while a part waited on the epic. */
const EPIC_TAG = 'epic';
const isEpic = (t) => (Array.isArray(t && t.tags) ? t.tags : []).some(x => String(x).toLowerCase().replace(/^#/, '') === EPIC_TAG);
export function linkHints(db, { id, text, deps, tags }) {
  const out = [];
  const byId = new Map(db.tasks.map(t => [String(t.id), t]));
  const list = (Array.isArray(deps) ? deps : []).map(String);
  if (!list.length && text) {
    const named = [...new Set((String(text).match(/#?\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d+\b/gi) || []).map(x => x.replace(/^#/, '')))]
      .filter(x => x !== String(id) && byId.has(x) && byId.get(x).status === 'open');
    if (named.length) out.push(`the text names open task(s) ${named.map(x => '#' + x).join(', ')} and depends_on is empty — if this task waits on one, put it in depends_on: a wait said in prose is seen by no list, plan or sensor`);
  }
  if (!isEpic({ tags })) {
    for (const d of list) if (isEpic(byId.get(d))) out.push(`#${d} is an epic: the epic waits on its parts, not a part on the epic — put #${id || 'this task'} in #${d}'s depends_on instead`);
  }
  return out;
}

/* ── A pause written in words ──
 * The hub does not read a text: a task that says "do not start" is handed out all the same. The words
 * are found to say so to whoever writes them, with the command that does pause. English phrases are
 * built in; a hub written in another language lists its own, as regular expressions, in limits.json
 * pause.phrases (\b there is an ASCII word edge only). */
const PAUSE_PHRASES = [
  "\\bdo(?: not|n't) (?:start|begin|take)(?: (?:this|it|the task|work))? (?:until|before|without|yet)\\b",
  '\\bnot to be started\\b',
  '\\bon hold\\b',
  '\\bpaused (?:until|by|pending)\\b',
];
function pauseRes() {
  let own = null; try { own = readObject(path.join(HUB, 'limits.json'), {})?.pause?.phrases; } catch {}
  return [...PAUSE_PHRASES, ...(Array.isArray(own) ? own : [])].flatMap(p => { try { return p ? [new RegExp(p, 'iu')] : []; } catch { return []; } });
}
/* A text in sentences, each with what follows it, so that joining them gives the text back. A full
 * stop inside a date or a version ends nothing: a sentence ends where a space or a line end follows. */
const sentences = (text) => String(text || '').match(/[^\n]*?(?:[.!?;](?=\s|$)|(?=\n)|$)\s*/g).filter(Boolean);
/** The sentences of `text` that pause it, trimmed. */
export function pausePhrases(text) {
  const res = pauseRes();
  return sentences(text).map(s => s.trim()).filter(s => res.some(re => re.test(s)));
}
/** `text` without those sentences. */
export function stripPause(text) {
  const res = pauseRes();
  return sentences(text).map(s => (res.some(re => re.test(s.trim())) ? (/\n\s*$/.test(s) ? '\n' : '') : s)).join('')
    .replace(/\n{3,}/g, '\n\n').trim();
}
export function pauseWarning(id, text) {
  const [said] = pausePhrases(text);
  return said ? `#${id} is paused in words the hub does not read ("${said.slice(0, 80)}"), so it is handed out as ready: ` +
    `hub task hold ${id} --why "<whose word, and when>" --by <you>` : null;
}
