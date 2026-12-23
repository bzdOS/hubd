/**
 * git.mjs — the facts read from a project's git repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { HUB } from './env.mjs';

/** git run without a shell: its output as it came; a failure throws. `opts` go to execFileSync (cwd, timeout). */
export const execGit = (args, opts = {}) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });

/** A command's output, or '' if it fails or runs past `timeout` ms. The 8 s default is for the
 *  project repositories a sync or whereami reads, where an answer that comes later is no use. */
export function sh(cmd, cwd, timeout = 8000) {
  try { return execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout }).trim(); }
  catch { return ''; }
}

/** A read of the hub's own git that a verdict is drawn from (doctor's checks). There, '' reads as
 *  "nothing wrong": once, with every core busy, git ls-files took longer than 8 s, and a
 *  case-colliding pair in the index came back as no pair at all. The hub repository is small, so
 *  a slow read is a busy machine, not a big repo; a minute still ends a git that hangs. */
export const hubGit = (cmd) => sh(cmd, HUB, 60000);

/** The branch a checkout is on, named even before its first commit: rev-parse needs a commit to
 *  name HEAD, so a fresh `git init` came back as no branch at all. Detached, it reads "HEAD". */
export function gitBranch(dir) {
  return sh('git symbolic-ref --short -q HEAD', dir) || sh('git rev-parse --abbrev-ref HEAD', dir);
}

export function gitFacts(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return null;
  return {
    branch: gitBranch(dir),
    last10: sh('git log --oneline -10', dir),
    dirty: sh('git status --short', dir).split('\n').filter(Boolean).length,
    lastCommitAt: sh('git log -1 --format=%ci', dir),
  };
}

// gitDiffSummary: compute what changed since the last sync, from git.
// Returns null if git is unavailable.
// Uses the card's stored lastCommitAt (the commit timestamp from the previous
// sync) to find the divergence point. `sinceLastSync` tells the caller which
// question was answered: true → the counts really are "since the last sync"
// (newCommits may legitimately be 0); false → no usable baseline, so commitLog
// is just the last 10 commits as context and the counts mean nothing.
export function gitDiffSummary(dir, prevLastCommitAt) {
  if (!fs.existsSync(path.join(dir, '.git'))) return null;
  // Resolve the baseline: the last commit the previous sync saw. --before is
  // inclusive, so at the stored timestamp this returns that very commit.
  // Only trust a git-shaped timestamp ("%ci" → 2026-07-09 21:57:11 +0100) —
  // the card is user-editable, and this value is interpolated into a shell command.
  let hashAt = '';
  if (prevLastCommitAt && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}$/.test(prevLastCommitAt.trim())) {
    hashAt = sh(`git log -1 --before="${prevLastCommitAt.trim()}" --format=%H`, dir);
  }
  if (!hashAt) {
    // No prior sync (or the baseline commit is gone): show last 10 as context,
    // and flag that these are NOT new commits.
    const recent = sh('git log --oneline -10', dir).split('\n').filter(Boolean);
    return {
      sinceLastSync: false,
      newCommits: 0,
      insertions: null, deletions: null, filesChanged: null,
      commitLog: recent,
    };
  }
  const commitsNew = sh(`git log --oneline ${hashAt}..HEAD`, dir).split('\n').filter(Boolean);
  const statSummary = commitsNew.length ? sh(`git diff --shortstat ${hashAt}..HEAD`, dir) : '';
  // Parse --shortstat output like " 5 files changed, 120 insertions(+), 30 deletions(-)".
  // git omits a clause entirely when its count is zero, so once we have a stat line
  // a missing clause means 0 — null is reserved for "no diff was measured at all".
  const num = (re) => { const m = statSummary.match(re); return m ? parseInt(m[1], 10) : (statSummary ? 0 : null); };
  return {
    sinceLastSync: true,
    newCommits: commitsNew.length,
    insertions: num(/(\d+) insertion/),
    deletions: num(/(\d+) deletion/),
    filesChanged: num(/(\d+) file/),
    commitLog: commitsNew.slice(0, 10),  // cap at 10 for the card
  };
}

// projectMetrics: auto-detect common project health metrics from files.
// Scans for package.json, pyproject.toml, VERSION, Makefile, etc. and
// extracts version, test count where discoverable. Returns {} if nothing found.
export function projectMetrics(dir) {
  const m = {};
  // Version detection
  try {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      const o = JSON.parse(fs.readFileSync(pj, 'utf8'));
      if (o.version) m.version = o.version;
      if (o.name) m.packageName = o.name;
    }
  } catch {}
  try {
    const pp = path.join(dir, 'pyproject.toml');
    if (fs.existsSync(pp)) {
      const text = fs.readFileSync(pp, 'utf8');
      const vm = text.match(/^version\s*=\s*["']([^"']+)["']/m);
      if (vm) m.version = vm[1];
    }
  } catch {}
  try {
    const vf = path.join(dir, 'VERSION');
    if (fs.existsSync(vf) && !m.version) m.version = fs.readFileSync(vf, 'utf8').trim();
  } catch {}
  // Test count: scan for pytest-style test files or count tests in common patterns.
  // Best-effort, never blocks — wrong/missing is fine.
  try {
    let testCount = 0;
    // Python: count "def test_" in test files
    for (const d of ['tests', 'test', '.']) {
      const td = path.join(dir, d);
      if (!fs.existsSync(td)) continue;
      for (const f of fs.readdirSync(td).slice(0, 500)) {
        if (!f.endsWith('.py') || !f.startsWith('test_')) continue;
        try {
          const text = fs.readFileSync(path.join(td, f), 'utf8');
          testCount += (text.match(/^def test_/gm) || []).length;
        } catch {}
      }
      if (testCount > 0) break;
    }
    // JS/TS: count "test(" or "it(" in test files
    if (testCount === 0) {
      for (const d of ['tests', 'test', '__tests__']) {
        const td = path.join(dir, d);
        if (!fs.existsSync(td)) continue;
        for (const f of fs.readdirSync(td).slice(0, 500)) {
          if (!/\.(test|spec)\.(js|mjs|cjs|ts|tsx)$/.test(f)) continue;
          try {
            const text = fs.readFileSync(path.join(td, f), 'utf8');
            testCount += (text.match(/\b(?:it|test)\s*\(/g) || []).length;
          } catch {}
        }
        if (testCount > 0) break;
      }
    }
    if (testCount > 0) m.tests = testCount;
  } catch {}
  return Object.keys(m).length ? m : null;
}
