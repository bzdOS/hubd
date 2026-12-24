// selfupdate.mjs — a node installs a release from its GitHub release, checked against SHA256SUMS,
// into each prefix it is told; the npm registry and its cache are not in the way.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ok, mktmp, cli, done } from './_h.mjs';
import { selfUpdate, selfUpdateTrunk, trunkVersion, prefixOf, pickAsset, installedAt, cmpSemver } from '../../hub/lib/selfupdate.mjs';

process.env.npm_config_cache = mktmp();   // not the cache in the home of who runs the suite

// a release tree as GitHub serves it: download/v<ver>/<asset>, latest/download/<asset>
const R = mktmp();
const pack = (ver) => {
  const src = mktmp();
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: '@bzdos/hubd', version: ver, files: ['index.js'] }));
  fs.writeFileSync(path.join(src, 'index.js'), '');
  const d = path.join(R, 'download', 'v' + ver); fs.mkdirSync(d, { recursive: true });
  const p = spawnSync('npm', ['pack', '--silent', '--pack-destination', d], { cwd: src, encoding: 'utf8' });
  const name = `bzdos-hubd-${ver}.tgz`;
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(d, name))).digest('hex');
  fs.writeFileSync(path.join(d, 'SHA256SUMS'), `${sha}  ${name}\n`);
  return p.status === 0;
};
ok(pack('9.9.1') && pack('9.9.2'), 'fixture: two releases packed');
fs.mkdirSync(path.join(R, 'latest', 'download'), { recursive: true });
fs.copyFileSync(path.join(R, 'download', 'v9.9.2', 'SHA256SUMS'), path.join(R, 'latest', 'download', 'SHA256SUMS'));
process.env.HUBD_RELEASES_URL = pathToFileURL(R).href;

ok(prefixOf('/opt/x/lib/node_modules/@bzdos/hubd/hub/cli.mjs') === '/opt/x' && prefixOf('/src/hubd/hub/cli.mjs') === null, 'prefixOf: an npm install, and a checkout that is none');
ok(/not bzdos-hubd-1.0.0/.test((() => { try { pickAsset(`${'a'.repeat(64)}  bzdos-hubd-0.9.0.tgz`, '1.0.0'); } catch (e) { return e.message; } })()), 'sums: a version asked for must be the one listed');

const P = mktmp(), Q = mktmp();
// the node's other copies: a toolchain prefix with a September hubd; a link to P is P, no copy
const ROOTS = mktmp();
const OLD = path.join(ROOTS, 'fleet', 'node');
fs.mkdirSync(path.join(OLD, 'lib', 'node_modules', '@bzdos', 'hubd'), { recursive: true });
fs.writeFileSync(path.join(OLD, 'lib', 'node_modules', '@bzdos', 'hubd', 'package.json'), JSON.stringify({ name: '@bzdos/hubd', version: '0.9.17' }));
fs.symlinkSync(P, path.join(ROOTS, 'p-link'));
process.env.HUBD_INSTALL_ROOTS = ROOTS;
const err = async (f) => { try { await f(); return ''; } catch (e) { return e.message; } };
ok(/no npm install of @bzdos\/hubd: name the prefix/.test(await err(() => selfUpdate({ runningFile: '/src/hubd/hub/cli.mjs' }))), 'from a checkout: --prefix is asked for');

const dry = await selfUpdate({ version: '9.9.1', prefixes: [P], dry: true });
ok(dry.prefixes[0].status === 'would install' && installedAt(P) === null, 'dry: checks the release, installs nothing');

const a = await selfUpdate({ version: 'v9.9.1', prefixes: [P, Q] });
ok(a.prefixes.every(p => p.status === 'installed') && installedAt(P) === '9.9.1' && installedAt(Q) === '9.9.1', `a version, into two prefixes (${JSON.stringify(a.prefixes.map(p => p.status))})`);
ok((await selfUpdate({ version: '9.9.1', prefixes: [P] })).prefixes[0].status === 'already', 'the same version again: already, nothing run');
const l = await selfUpdate({ prefixes: [P] });
ok(l.version === '9.9.2' && l.prefixes[0].from === '9.9.1' && installedAt(P) === '9.9.2', 'latest: the newest release, over the old one');
ok(l.others.length === 1 && l.others[0].prefix === OLD && l.others[0].version === '0.9.17',
  `another install on the node, not named, is reported as left as it was; the one installed into, by a link too, is not (${JSON.stringify(l.others)})`);

// a tarball that is not the one listed is refused before anything is installed
fs.appendFileSync(path.join(R, 'download', 'v9.9.1', 'bzdos-hubd-9.9.1.tgz'), 'x');
ok(/is not the .* SHA256SUMS lists — nothing installed/.test(await err(() => selfUpdate({ version: '9.9.1', prefixes: [Q], force: true }))) && installedAt(Q) === '9.9.1',
  'a tarball whose sha256 differs is refused, nothing installed');
ok(/HTTP|not found/.test(await err(() => selfUpdate({ version: '9.9.7', prefixes: [Q] }))), 'a release that is not there is an error');

const c = cli(['self-update', '9.9.2', '--prefix', Q], { env: { HUBD_RELEASES_URL: process.env.HUBD_RELEASES_URL } });
ok(c.code === 0 && /installed\s+\S+\s+9\.9\.1 → 9\.9\.2/.test(c.out) && /sha256 [0-9a-f]{64}/.test(c.out), `CLI: hub self-update (${c.out.trim().split('\n').pop()})`);
ok(new RegExp(`second copy\\s+${OLD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+0\\.9\\.17.*remove this copy`).test(c.out), 'CLI: names the second copy, to be removed');

// the main line: GitHub's archive of a commit, packed here, its version marked with the commit
const T = mktmp(), commit = 'ab12cd3' + '4'.repeat(33);
{
  const top = path.join(T, 'src', 'hubd-' + commit); fs.mkdirSync(top, { recursive: true });
  fs.writeFileSync(path.join(top, 'package.json'), JSON.stringify({ name: '@bzdos/hubd', version: '9.9.3-dev', files: ['index.js'] }));
  fs.writeFileSync(path.join(top, 'index.js'), '');
  fs.mkdirSync(path.join(top, 'tests')); fs.writeFileSync(path.join(top, 'tests', 'big.txt'), 'not shipped');
  spawnSync('tar', ['-czf', path.join(T, commit), '-C', path.join(T, 'src'), 'hubd-' + commit]);
}
process.env.HUBD_TRUNK_URL = pathToFileURL(T).href;
ok(trunkVersion('9.9.3-dev', commit) === '9.9.3-dev.gab12cd3' && trunkVersion('9.9.3', commit) === '9.9.3-trunk.gab12cd3', 'trunk: the version names the commit');
const W = mktmp();
const tr = await selfUpdateTrunk({ ref: commit, prefixes: [W] });
const shipped = path.join(W, 'lib', 'node_modules', '@bzdos', 'hubd');
ok(tr.prefixes[0].status === 'installed' && installedAt(W) === '9.9.3-dev.gab12cd3' && !fs.existsSync(path.join(shipped, 'tests')),
  `trunk: a commit is packed and installed, only what the package ships (${tr.prefixes[0].status} ${installedAt(W)})`);
ok((await selfUpdateTrunk({ ref: commit, prefixes: [W] })).prefixes[0].status === 'already', 'trunk: the same commit again: already');
const ct = cli(['self-update', '--trunk', commit, '--prefix', W, '--dry'], { env: { HUBD_TRUNK_URL: process.env.HUBD_TRUNK_URL } });
ok(ct.code === 0 && new RegExp(`commit ${commit}`).test(ct.out) && /already/.test(ct.out), `CLI: hub self-update --trunk (${ct.out.trim().split('\n').pop()})`);

// latest never goes down: a trunk build newer than the newest release stays; a named version or --force installs
const lw = await selfUpdate({ prefixes: [W] });
ok(lw.prefixes[0].status === 'newer here' && installedAt(W) === '9.9.3-dev.gab12cd3', `latest over a newer trunk build: left as it is (${lw.prefixes[0].status} ${installedAt(W)})`);
const cw = cli(['self-update', '--prefix', W, '--dry'], { env: { HUBD_RELEASES_URL: process.env.HUBD_RELEASES_URL } });
ok(cw.code === 0 && /newer here\s+\S+\s+9\.9\.3-dev\.gab12cd3 → 9\.9\.2/.test(cw.out), `CLI: latest names the newer install (${cw.out.trim().split('\n').pop()})`);
ok((await selfUpdate({ version: '9.9.2', prefixes: [W] })).prefixes[0].status === 'installed' && installedAt(W) === '9.9.2', 'a named version installs, older or not');
ok([['0.9.93-dev.14', '0.9.91', 1], ['0.9.93-dev.14', '0.9.93', -1], ['0.9.10', '0.9.9', 1], ['0.9.93-dev.14', '0.9.93-dev.9', 1],
  ['0.9.92-dev.gab12cd3', '0.9.92-dev.14', 1], ['1.0.0', '1.0.0', 0], ['1.0.0-rc.1', '1.0.0-rc.1.1', -1]].every(([a, b, r]) => cmpSemver(a, b) === r && cmpSemver(b, a) === -r),
  'cmpSemver: numbers as numbers, a pre-release before its release');

done();
