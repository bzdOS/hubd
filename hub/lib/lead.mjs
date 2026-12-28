/**
 * lead.mjs — hub lead: who answers a person in each project's chat, and the names behind it (duty.json).
 */
import { atomicWrite, withLock } from './base/fs.mjs';
import { now, slugify } from './base/env.mjs';
import { requireAuthor } from './base/guard.mjs';
import { canonProject, projectCards } from './core/cards-read.mjs';
import { journalAppend } from './core/journal-write.mjs';
import { refuseOffRole } from './core/rules-read.mjs';
import { handoffMinutes } from './answerer.mjs';
import { assertRole, resolveQueueRoot } from './queue/files.mjs';
import { dutyConfig, dutyFile, openLetters, projectAnswerer } from './queue/letters.mjs';

/** Who answers where, and how many letters wait: one project, or all. */
export function runLead({ project } = {}) {
  const root = resolveQueueRoot(), duty = dutyConfig(), open = openLetters(root);
  const all = projectCards().map(c => c.slug);
  const one = project ? canonProject(project) : null;
  if (one && !all.includes(one)) throw new Error(`no project "${project}": hub status lists them`);
  return { duty: duty.role || null, handoffMin: handoffMinutes(duty),
    projects: (one ? [one] : all).map(p => {
      const letters = open.get(p) || [], who = projectAnswerer(root, p, { letters });
      return { project: p, answers: who.role, as: who.as, handed: who.handed, lead: who.lead ? who.lead.role : null, leadHere: !!who.lead?.here,
        waiting: letters.length, since: letters.length ? letters[0].ts : null };
    }) };
}
export function leadLine(p) {
  const who = p.answers ? `${p.answers} answers${p.as === 'lead' ? '' : p.as === 'duty' ? ' (on duty)' : ' (a session in its folder)'}` : 'nobody is here';
  return who + (p.lead && p.answers !== p.lead ? `, its lead ${p.lead} ${p.leadHere ? 'has not answered' : 'is away'}` : '') +
    (p.waiting ? `; ${p.waiting} letter(s) wait since ${p.since}` : '');
}

/** Name or clear the lead of a project, or the role on duty with the minutes a letter waits for each. */
export function runLeadSet({ project, role, duty, onDuty = false, clear = false, after, scope, by } = {}) {
  const who = requireAuthor(by, 'by');
  const bad = (m) => { throw Object.assign(new Error(m), { usage: true }); };
  if (onDuty ? project : !project) bad(onDuty ? 'one of the two: a project, or --duty' : 'which project?');
  const name = onDuty ? duty : role;
  if (scope != null && !onDuty) bad('--scope goes with --duty');
  if (!!name === clear && !(onDuty && (after != null || scope != null))) bad('a role, or --clear');
  if (name) { assertRole(name); refuseOffRole(name, 'a chat'); }
  const min = after == null ? null : Number(after);
  if (min != null && !(Number.isInteger(min) && min > 0)) bad('--after is a whole number of minutes');
  const projects = scope == null ? null : String(scope).split(',').map(s => s.trim()).filter(Boolean).map(canonProject);
  const slug = onDuty ? null : canonProject(project);
  if (slug && !projectCards().some(c => c.slug === slug)) throw new Error(`no project "${project}": hub status lists them`);
  for (const p of projects || []) if (!projectCards().some(c => c.slug === p)) throw new Error(`no project "${p}": hub status lists them`);
  const said = withLock(dutyFile(), () => {
    const d = dutyConfig();
    if (onDuty) { if (clear) delete d.role; else if (name) d.role = slugify(name); if (min != null) d.handoffMin = min;
      if (projects) { if (projects.length) d.projects = projects; else delete d.projects; } }
    else { d.leads = { ...(d.leads || {}) }; if (clear) delete d.leads[slug]; else d.leads[slug] = slugify(name); }
    atomicWrite(dutyFile(), JSON.stringify(d, null, 1) + '\n');
    return onDuty ? (d.role ? `${d.role} answers where nobody is${d.projects ? ' (' + d.projects.join(', ') + ')' : ''}; a letter is handed on after ${handoffMinutes(d)} min` : `nobody on duty; a letter is handed on after ${handoffMinutes(d)} min`)
      : d.leads[slug] ? `${d.leads[slug]} answers in the chat of ${slug}` : `${slug} has no lead of its own: its head or the live session in its folder answers`;
  });
  journalAppend({ ts: now(), project: slug || 'general', agent: who, kind: 'note', text: `lead: ${said}` });
  return { ok: true, said };
}
