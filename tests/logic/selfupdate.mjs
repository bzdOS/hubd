// selfupdate.mjs — a node installs a release from its GitHub release, checked against SHA256SUMS,
// into each prefix it is told; the npm registry and its cache are not in the way.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ok, mktmp, cli, done } from './_h.mjs';
import { selfUpdate, prefixOf, pickAsset, installedAt } from '../../hub/lib/selfupdate.mjs';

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
const err = async (f) => { try { await f(); return ''; } catch (e) { return e.message; } };
ok(/no npm install of @bzdos\/hubd: name the prefix/.test(await err(() => selfUpdate({ runningFile: '/src/hubd/hub/cli.mjs' }))), 'from a checkout: --prefix is asked for');

const dry = await selfUpdate({ version: '9.9.1', prefixes: [P], dry: true });
ok(dry.prefixes[0].status === 'would install' && installedAt(P) === null, 'dry: checks the release, installs nothing');

const a = await selfUpdate({ version: 'v9.9.1', prefixes: [P, Q] });
ok(a.prefixes.every(p => p.status === 'installed') && installedAt(P) === '9.9.1' && installedAt(Q) === '9.9.1', `a version, into two prefixes (${JSON.stringify(a.prefixes.map(p => p.status))})`);
ok((await selfUpdate({ version: '9.9.1', prefixes: [P] })).prefixes[0].status === 'already', 'the same version again: already, nothing run');
const l = await selfUpdate({ prefixes: [P] });
ok(l.version === '9.9.2' && l.prefixes[0].from === '9.9.1' && installedAt(P) === '9.9.2', 'latest: the newest release, over the old one');

// a tarball that is not the one listed is refused before anything is installed
fs.appendFileSync(path.join(R, 'download', 'v9.9.1', 'bzdos-hubd-9.9.1.tgz'), 'x');
ok(/is not the .* SHA256SUMS lists — nothing installed/.test(await err(() => selfUpdate({ version: '9.9.1', prefixes: [Q], force: true }))) && installedAt(Q) === '9.9.1',
  'a tarball whose sha256 differs is refused, nothing installed');
ok(/HTTP|not found/.test(await err(() => selfUpdate({ version: '9.9.7', prefixes: [Q] }))), 'a release that is not there is an error');

const c = cli(['self-update', '9.9.2', '--prefix', Q], { env: { HUBD_RELEASES_URL: process.env.HUBD_RELEASES_URL } });
ok(c.code === 0 && /installed\s+\S+\s+9\.9\.1 → 9\.9\.2/.test(c.out) && /sha256 [0-9a-f]{64}/.test(c.out), `CLI: hub self-update (${c.out.trim().split('\n').pop()})`);

done();
