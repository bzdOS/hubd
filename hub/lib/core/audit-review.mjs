/**
 * audit-review.mjs — the lint and audit findings in one read.
 */
import { runLint } from './audit-lint.mjs';
import { runAudit } from './audit-audit.mjs';

/* ── The audit rides on traffic it does not generate ──
 *
 * roles/auditor.md has existed for months and has never been run once. hub_lint and hub_audit both
 * work; nothing calls them, because calling them is a separate decision somebody has to remember to
 * make, and the whole class of thing they catch is the class nobody remembers. A check that depends
 * on being remembered checks nothing.
 *
 * So the findings ride on the two calls a session already makes — hub_brief at the start, and
 * hub_whatsnew on return. Top few only, each quoting the rule it enforces with the date that rule
 * was written, exactly as the filed incidents do: an engine's opinion carries no weight, the
 * reader's own past decision does.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO — and the spec asked for it — is file anything. The proposal
 * was that a finding older than seven days should be applied automatically under the author
 * `auditor-ambient`, one incident per key. That is an agent writing a record that claims a
 * verdict nobody reached, which is the same move as "acknowledged in version X" that this project
 * bans in so many words. A finding that has sat for a week is not thereby decided; it is a finding
 * that has sat for a week, and saying so is the whole of what an instrument may do here.
 * `hub audit --apply` still files, from a human's or an agent's explicit call, with their name on
 * it. That is the difference between a report and a forgery.
 *
 * Read-only. Never throws: it is a passenger on someone else's call, and a passenger that can
 * crash the vehicle is not worth carrying. */
export function runReview(a = {}) {
  const limit = Number.isFinite(a.limit) ? Math.max(0, a.limit) : 3;
  const rank = { high: 0, med: 1, low: 2 };
  let all = [], lintTotal = 0, auditTotal = 0, notes = [];
  try {
    const l = runLint({});
    lintTotal = l.findings.length;
    all = all.concat(l.findings.map(f => ({ ...f, from: 'lint' })));
  } catch (e) { notes.push('lint failed: ' + (e && e.message ? e.message : String(e))); }
  try {
    // `queues` comes from the caller for the same reason runAudit takes it there: queue.mjs
    // imports this file. Without rows the stale-button check is skipped, and runAudit says so in
    // its own notes rather than reading as "no buttons are stale".
    const r = runAudit({ apply: false, days: a.days, queues: a.queues, local: a.local });
    auditTotal = r.findings.length;
    all = all.concat(r.findings.map(f => ({ ...f, from: 'audit' })));
  } catch (e) { notes.push('audit failed: ' + (e && e.message ? e.message : String(e))); }
  all.sort((x, y) => (rank[x.severity] ?? 3) - (rank[y.severity] ?? 3));
  /* One per KIND, not the first N by severity. The plain top-3 filled itself with three copies of
   * button-without-prep — same rule, same wording, three different task numbers — and pushed two
   * other kinds of problem off the list entirely. A reader given three instances of one rule learns
   * less than one given three rules, so each kind appears once with its remaining count beside it. */
  const byId = new Map();
  for (const f of all) if (!byId.has(f.id)) byId.set(f.id, f);
  const top = [...byId.values()].slice(0, limit).map(f => ({
    from: f.from, id: f.id, severity: f.severity, what: f.what, fix: f.fix,
    law: f.law, lawSince: f.lawSince || null, lawDeclared: !!f.lawDeclared,
    project: f.project || null, task: f.task || null, role: f.role || null,
    alsoLikeThis: all.filter(x => x.id === f.id).length - 1,
  }));
  return {
    total: all.length, kinds: byId.size, lint: lintTotal, audit: auditTotal, shown: top.length,
    findings: top, notes,
    // Stated, not implied: the caller sees a short list and must not read it as the whole list.
    hint: all.length > top.length
      ? `${all.length - top.length} more finding(s)` +
        (byId.size > top.length ? ` in ${byId.size - top.length} further kind(s)` : ' of the kinds above') +
        ' — hub lint / hub audit for all of them'
      : null,
  };
}
