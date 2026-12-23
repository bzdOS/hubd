/**
 * env-sync.mjs — syncing a project folder into its card.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, VERSION, ensureHubDirs, now, slugify } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { appendHistory, atomicWrite, digestOf } from '../base/fs.mjs';
import { gitDiffSummary, gitFacts, projectMetrics } from '../base/git.mjs';
import { cardFrontmatter, cardPath, cardPreservedSections, cardScaffold, markerFiles, readCard } from './cards-read.mjs';
import { ensureLocalIgnores, shippedProtocol } from './env-checks.mjs';
import { cardTrace, journalAppend } from './journal-write.mjs';
import { loadTasks } from './tasks-store.mjs';
import { assertDigestSize, cardLimits, rotateCardOverflow } from './cards-edit.mjs';

/* What a writing command does to a hub before it runs: its directories, the node-local ignore
 * lines in .git/info/exclude (HUB_GITIGNORE says why there and not .gitignore), and HUBD.md when
 * the installed version changed. Read-only commands never call it (cli.mjs). It used to also unlink
 * every .tmp.* older than a minute, which made `hub gc` list none: the dry run deleted them before
 * looking. Stale tmp files are gc's litter class now, removed with --apply like the rest. */
export function ensureProtocol(force) {
  try {
    fs.mkdirSync(HUB, { recursive: true });
    ensureHubDirs();
    ensureLocalIgnores();
  } catch {}
  const body = shippedProtocol();
  if (body == null) return { ok: false };
  const target = path.join(HUB, 'HUBD.md');
  let cur = '';
  try { cur = fs.readFileSync(target, 'utf8'); } catch {}
  const curVer = (cur.match(/hubd-protocol v([0-9][0-9A-Za-z.\-]*)/) || [])[1] || null;
  if (!force && curVer === VERSION) return { ok: true, version: VERSION, wrote: false, current: curVer };
  const stamp = `<!-- hubd-protocol v${VERSION} — GENERATED from the installed hubd; do not edit. Team rules go in AGENTS.md. Refresh: hub upgrade -->\n\n`;
  try { atomicWrite(target, stamp + body); }
  catch { return { ok: false }; }
  return { ok: true, version: VERSION, wrote: true, from: curVer };
}

// The Harvest Protocol prompt (the paste-able block inside the shipped HARVEST.md) — served
// via the MCP `harvest` prompt and `hub harvest`, so the prompt travels with the package and
// nobody has to fetch it from the repo.
export function harvestPrompt() {
  let md;
  try { md = fs.readFileSync(new URL('../../../HARVEST.md', import.meta.url), 'utf8'); }
  catch { return null; }
  const m = md.match(/```[a-z]*\n([\s\S]*?)\n```/);   // first fenced block = the paste-able prompt
  return (m ? m[1] : md).trim();
}

function openTaskCount(slug) {
  try { return loadTasks().tasks.filter(t => t.project === slug && t.status === 'open').length; }
  catch { return 0; }
}

export function runSync(a) {
  const author = requireAuthor(a.agent, 'agent');
  const dir = a.path;
  // Two different mistakes, two different messages — "path does not exist: undefined"
  // told a caller who forgot the argument nothing about what to fix.
  if (!dir) throw new Error('path required: absolute path to the project folder');
  if (!fs.existsSync(dir)) throw new Error('path does not exist: ' + dir);
  const pname = a.name || path.basename(dir);
  const slug = slugify(pname);
  const git = gitFacts(dir);
  const markers = markerFiles(dir);
  const prev = readCard(pname);
  const oldDigest = digestOf(prev);
  const digest = a.digest || oldDigest || '_no digest yet — pass one on the next sync_';

  // Auto-detect project metrics (version, test count) and git diff since last sync.
  // The baseline is the lastCommitAt this function wrote into "## Facts (auto)" last
  // time — read it back from that section only, so a hand-written line elsewhere in
  // the card can't be mistaken for it.
  const prevFacts = prev ? (prev.split('## Facts (auto)')[1] || '') : '';
  const prevLastCommitAt = (prevFacts.match(/last commit: ([^\n]+)/) || [])[1] || null;
  const diff = git ? gitDiffSummary(dir, prevLastCommitAt) : null;
  // Only report movement when we had a real baseline to compare against.
  const hasNew = !!(diff && diff.sinceLastSync && diff.newCommits > 0);
  const metrics = projectMetrics(dir);

  const lim = cardLimits();
  if (a.digest) assertDigestSize(String(a.digest).trim(), lim);
  if (a.digest && oldDigest && a.digest.trim() !== oldDigest) {
    appendHistory(slug, `\n---\n### until ${now()} (sync by ${author})\n${oldDigest}\n`);
  }

  const frontmatter = cardFrontmatter(prev);
  const preserved = cardPreservedSections(prev, new Set(['## Digest', '## Facts (auto)']));
  const ownerBody = prev ? preserved : cardScaffold();   // new card → scaffold template; existing → keep its sections verbatim
  const card = frontmatter +
    `# ${pname}\n\n` +
    `- slug: ${slug}\n- path: ${dir}\n- synced: ${now()} by ${author}\n\n` +
    `## Digest\n\n${digest}\n\n` +
    (ownerBody ? ownerBody + '\n' : '') +
    `## Facts (auto)\n\n` +
    `- open tasks: ${openTaskCount(slug)}\n` +
    (metrics ? Object.entries(metrics).map(([k, v]) => `- ${k}: ${v}`).join('\n') + '\n' : '') +
    (hasNew ? `- since last sync: ${diff.newCommits} commit(s)${diff.filesChanged ? ', ' + diff.filesChanged + ' file(s)' : ''}${diff.insertions !== null ? ', +' + diff.insertions : ''}${diff.deletions !== null ? '/-' + diff.deletions + ' lines' : ''}\n` : '') +
    // A repository without a commit has no date and no log: it says so, not "last commit: " over an empty block.
    (git ? `- branch: ${git.branch} · uncommitted: ${git.dirty} · ` +
      (git.lastCommitAt ? `last commit: ${git.lastCommitAt}\n\n\`\`\`\n${git.last10}\n\`\`\`\n` : 'no commits yet\n') : '- no git\n') +
    (markers.length ? `- markers: ${markers.join(', ')}\n` : '');
  const rot = rotateCardOverflow(card, slug, author, lim);
  atomicWrite(cardPath(pname), rot.text);
  const diffText = hasNew ? ` (${diff.newCommits} new commits, +${diff.insertions || 0}/-${diff.deletions || 0})` : '';
  const digestMoved = !prev || (a.digest && a.digest.trim() !== oldDigest);
  journalAppend({ ts: now(), project: slug, agent: author, kind: 'sync', text: 'synced' + (a.digest ? ' with digest' : '') + diffText,
    card: cardTrace(prev, rot.text, digestMoved ? ['Digest', 'Facts (auto)'] : ['Facts (auto)'], 'sync', rot.moved) });
  return { ok: true, project: slug, card: cardPath(pname), gitSeen: !!git, newCommits: hasNew ? diff.newCommits : 0, metrics,
    ...(rot.moved.length ? { rotated: rot.moved } : {}),
    hint: a.digest ? undefined : 'Card kept old/empty digest — pass digest="..." to write your summary.' };
}
