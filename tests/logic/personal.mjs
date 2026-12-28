import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'hubd-personal-')); }
function write(p, s) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); }
function read(p) { return fs.readFileSync(p, 'utf8'); }

test('personal paths: no list => no personal, everything allowed', async () => {
  const hub = tmp();
  const { personalPaths, isPersonalPath, isPersonalProject, personalHere, filterPersonalSlugs } = await import('../../hub/lib/base/personal.mjs');
  assert.equal(personalPaths(hub), null);
  assert.equal(isPersonalPath(hub, 'projects/alpha.md'), false);
  assert.equal(isPersonalProject(hub, 'alpha'), false);
  assert.equal(personalHere(hub), false);
  assert.deepEqual(filterPersonalSlugs(hub, ['a','b']), ['a','b']);
});

test('personal paths: list parsed, unreadable is error', async () => {
  const hub = tmp();
  const { personalPaths, isPersonalPath, isPersonalProject } = await import('../../hub/lib/base/personal.mjs');
  write(path.join(hub, 'personal-paths'), '# comment\n\nowner/\nprojects/alpha.md\n');
  assert.deepEqual(personalPaths(hub), ['owner/', 'projects/alpha.md']);
  assert.equal(isPersonalPath(hub, 'owner/notes.txt'), true);
  assert.equal(isPersonalPath(hub, 'owner'), true);
  assert.equal(isPersonalPath(hub, 'projects/alpha.md'), true);
  assert.equal(isPersonalProject(hub, 'alpha'), true);
  assert.equal(isPersonalProject(hub, 'beta'), false);
  assert.equal(isPersonalPath(hub, 'projects/beta.md'), false);
  const hub2 = tmp();
  const dir = path.join(hub2, 'personal-paths');
  fs.mkdirSync(dir, { recursive: true }); // unreadable as file
  assert.throws(() => personalPaths(hub2), /cannot read/);
});

test('personal guard: refusal on node without .personal.git, allowed on node with it', async () => {
  const hub = tmp();
  const { assertPersonalAllowed, personalHere, filterPersonalSlugs } = await import('../../hub/lib/base/personal.mjs');
  write(path.join(hub, 'personal-paths'), 'projects/alpha.md\n');
  assert.equal(personalHere(hub), false);
  assert.throws(() => assertPersonalAllowed(hub, 'alpha'), /personal, not kept on this node/);
  assert.deepEqual(filterPersonalSlugs(hub, ['alpha','beta']), ['beta']);
  fs.mkdirSync(path.join(hub, '.personal.git'));
  assert.equal(personalHere(hub), true);
  assert.equal(assertPersonalAllowed(hub, 'alpha'), 'alpha');
  assert.deepEqual(filterPersonalSlugs(hub, ['alpha','beta']), ['alpha','beta']);
});

test('cards/read-report-task refuse personal project before mutation on non-personal node', async () => {
  const hub = tmp();
  // minimal hub structure
  write(path.join(hub, 'personal-paths'), 'projects/secret.md\n');
  fs.mkdirSync(path.join(hub, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(hub, 'resources'), { recursive: true });
  // personal card exists on disk (simulating leaked presence) but node has no .personal.git
  write(path.join(hub, 'projects', 'secret.md'), '# secret\n\n## Digest\n\nhi\n');
  write(path.join(hub, 'projects', 'public.md'), '# public\n\n## Digest\n\nok\n');
  const env = { ...process.env, HUBD_DIR: hub, HUBD_TEAM_DIR: '', HUBD_QUEUE_DIR: '' };
  // use CLI via node to exercise real code paths
  const cli = path.resolve('hub/hub.mjs');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  let r = run(['card', 'show', 'secret']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /personal, not kept on this node/);
  r = run(['card', 'show', 'public']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /public/);

  r = run(['report', '-p', 'secret', '--agent', 'tester', '-m', 'FACT: x']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /personal, not kept on this node/);
  // card set before mutation
  r = run(['card', 'secret', '-m', 'new digest', '--by', 'tester']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /personal, not kept on this node/);
  // task add
  r = run(['task', 'add', '-p', 'secret', 'do x', '--by', 'tester']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /personal, not kept on this node/);
  // public task add still works
  r = run(['task', 'add', '-p', 'public', 'do x', '--by', 'tester']);
  assert.equal(r.status, 0);
});

test('list/search skip personal on non-personal node', async () => {
  const hub = tmp();
  write(path.join(hub, 'personal-paths'), 'projects/secret.md\n');
  fs.mkdirSync(path.join(hub, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(hub, 'resources'), { recursive: true });
  write(path.join(hub, 'projects', 'secret.md'), '# secret\n\n## Digest\n\nneedle SECRETWORD\n');
  write(path.join(hub, 'projects', 'public.md'), '# public\n\n## Digest\n\nneedle PUBLICWORD\n');
  const env = { ...process.env, HUBD_DIR: hub, HUBD_TEAM_DIR: '', HUBD_QUEUE_DIR: '' };
  const cli = path.resolve('hub/hub.mjs');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  let r = run(['status']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /public/);
  assert.doesNotMatch(r.stdout, /\bsecret\b/);
  r = run(['recall', 'needle']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /PUBLICWORD/);
  assert.doesNotMatch(r.stdout, /SECRETWORD/);
});
