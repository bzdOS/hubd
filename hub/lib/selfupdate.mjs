/* selfupdate.mjs — install a hubd release from its GitHub release, not from the npm registry.
 *
 * A release carries two assets: the npm tarball built from its tag (scripts/pack-release.sh) and
 * SHA256SUMS. `hub self-update [<version>|latest]` reads SHA256SUMS, downloads the tarball, refuses
 * it unless its sha256 is the one listed, and runs `npm install -g --prefix <P> <tarball>` into each
 * prefix: by default the one this hub runs from, or every `--prefix` given (a node often has more
 * than one: the one a timer runs, the one its roles run). Nothing here waits on a registry, its
 * cache, or a publish: a node takes the version the release names, and the release is a tag.
 *
 * `--trunk [<ref>]` installs a commit of the main line instead of a release: GitHub's archive of
 * that commit, packed here with `npm pack` as a release would be, its version marked with the commit
 * (0.9.92-dev.g1a2b3c4), so `hub version` says which commit a node runs. No sums: the commit id is
 * what pins the content. HUBD_TRUNK_URL replaces https://codeload.github.com/bzdOS/hubd/tar.gz, and
 * HUBD_TRUNK_API the commits API a branch name is resolved through.
 *
 * `latest` never goes down: a prefix that runs a newer version than the newest release (a trunk
 * build, a dev version installed by hand) is left as it is and reported "newer here"; a named
 * version, or --force, installs what was asked. A fleet's routine `hub self-update` on a node that
 * runs a trunk build used to put the older release back over it.
 *
 * HUBD_RELEASES_URL replaces https://github.com/bzdOS/hubd/releases (a mirror, or file:// in tests);
 * under it a version is download/v<version>/<asset>, and the newest is latest/download/<asset>. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PKG = '@bzdos/hubd';
export const releasesBase = () => (process.env.HUBD_RELEASES_URL || 'https://github.com/bzdOS/hubd/releases').replace(/\/+$/, '');
const ASSET_RE = /^bzdos-hubd-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/;

/** The npm prefix a file of an installed hubd sits under, or null (a checkout, a bundled copy). */
export function prefixOf(file) {
  const f = path.resolve(file);
  for (const tail of [path.join('lib', 'node_modules', '@bzdos', 'hubd'), path.join('node_modules', '@bzdos', 'hubd')]) {
    const i = f.indexOf(path.sep + tail + path.sep);
    if (i > 0) return f.slice(0, i);
  }
  return null;
}

/** The hubd version installed under a prefix, or null. */
export function installedAt(prefix) {
  for (const p of [path.join(prefix, 'lib', 'node_modules', '@bzdos', 'hubd', 'package.json'), path.join(prefix, 'node_modules', '@bzdos', 'hubd', 'package.json')]) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')).version || null; } catch {}
  }
  return null;
}

async function get(url) {
  if (url.startsWith('file://')) {
    try { return fs.readFileSync(fileURLToPath(url)); } catch { throw new Error(`not found: ${url}`); }
  }
  let res;
  try { res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'hubd-self-update', accept: '*/*' } }); } catch (e) { throw new Error(`could not reach ${url}: ${e.cause?.code || e.message}`); }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}${res.status === 404 ? ' (no such release, or it has no such asset)' : ''}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Which asset SHA256SUMS names, and its sha256. A version asked for must be the one listed. */
export function pickAsset(sums, want) {
  const rows = String(sums).split('\n').map(l => l.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/i)).filter(Boolean)
    .map(m => ({ sha: m[1].toLowerCase(), name: m[2], version: (m[2].match(ASSET_RE) || [])[1] })).filter(r => r.version);
  if (!rows.length) throw new Error('SHA256SUMS names no hubd tarball (bzdos-hubd-<version>.tgz)');
  const r = want ? rows.find(x => x.version === want) : rows[0];
  if (!r) throw new Error(`SHA256SUMS of v${want} names ${rows.map(x => x.name).join(', ')}, not bzdos-hubd-${want}.tgz`);
  return r;
}

/** Fetch, check, install. Returns { version, sha, url, prefixes: [{ prefix, from, to, status, error? }] };
 *  status is installed | already | would install | failed. Throws before installing anything when
 *  the release, its sums, or the tarball's sha256 is wrong. */
/* Every other copy of hubd on this node. A node has one install, and everything that runs hub or
 * hubd (a client's MCP config, a timer, a wrapper) points at it. A second copy is code no rollout
 * reaches: a role that calls it by its path runs what was there before every guard since (09.12: a
 * September hubd under a toolchain prefix closed a defect bare and filed eight tasks whose text was
 * a task id). So an update names every other copy it finds, to be removed. Looked for under
 * HUBD_INSTALL_ROOTS (":"-separated) or the usual roots, a few folders deep, past node_modules. */
const DEFAULT_ROOTS = ['/usr/local', '/usr', '/opt', '/srv', '/root', '/home', os.homedir()];
const SKIP_DIR = new Set(['node_modules', '.git', 'proc', 'sys', 'dev', '.cache', '.npm', 'tmp']);
export function otherInstalls(targets = [], { roots = process.env.HUBD_INSTALL_ROOTS ? process.env.HUBD_INSTALL_ROOTS.split(':').filter(Boolean) : DEFAULT_ROOTS, depth = 4, budget = 20000 } = {}) {
  const skip = new Set(targets.map(t => path.resolve(t)));
  const found = new Map();
  let left = budget;
  const walk = (dir, d) => {
    if (left-- <= 0 || found.has(dir)) return;
    const v = installedAt(dir);
    if (v && !skip.has(dir)) { let real = dir; try { real = fs.realpathSync(dir); } catch {} if (!skip.has(real)) found.set(dir, { prefix: dir, version: v }); }
    if (d >= depth) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) if (e.isDirectory() && !SKIP_DIR.has(e.name) && e.name !== 'lib') walk(path.join(dir, e.name), d + 1);
  };
  for (const r of [...new Set(roots.map(x => path.resolve(x)))]) walk(r, 0);
  const real = new Set([...skip].map(t => { try { return fs.realpathSync(t); } catch { return t; } }));
  return [...found.values()].filter(x => { try { return !real.has(fs.realpathSync(x.prefix)); } catch { return true; } });
}

export async function selfUpdate({ version = 'latest', prefixes = [], dry = false, force = false,
  runningFile = fileURLToPath(import.meta.url), npm = process.platform === 'win32' ? 'npm.cmd' : 'npm' } = {}) {
  const want = version === 'latest' ? null : String(version).replace(/^v/, '');
  if (want && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(want)) throw new Error(`"${version}" is no version: give X.Y.Z, vX.Y.Z or latest`);
  const targets = prefixes.length ? prefixes.map(p => path.resolve(p)) : [prefixOf(runningFile)];
  if (!targets[0]) throw new Error(`this hub runs from ${path.dirname(runningFile)}, which is no npm install of ${PKG}: name the prefix to install into with --prefix <dir>`);
  const base = releasesBase();
  const dir = want ? `${base}/download/v${want}` : `${base}/latest/download`;
  const asset = pickAsset((await get(`${dir}/SHA256SUMS`)).toString('utf8'), want);
  const url = `${base}/download/v${asset.version}/${asset.name}`;
  const buf = await get(url);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== asset.sha) throw new Error(`${asset.name}: sha256 ${sha} is not the ${asset.sha} SHA256SUMS lists — nothing installed`);
  const out = { version: asset.version, sha, url, prefixes: [] };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubd-update-'));
  try {
    const tgz = path.join(tmp, asset.name);
    fs.writeFileSync(tgz, buf);
    out.prefixes = installInto(tgz, asset.version, targets, { dry, force, npm, keepNewer: !want });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  out.others = otherInstalls(targets).filter(x => x.version !== out.version);
  return out;
}

/** Semver order of two versions: -1, 0 or 1. X.Y.Z numerically; at the same X.Y.Z a pre-release
 *  (0.9.93-dev.14) is older than the release, and pre-releases compare part by part, numbers as
 *  numbers. Build metadata (+...) is ignored. */
export function cmpSemver(a, b) {
  const split = (v) => { const [core, pre] = String(v).replace(/\+.*$/, '').split(/-(.*)/s); return [core.split('.').map(n => parseInt(n, 10) || 0), pre ? pre.split('.') : []]; };
  const [ca, pa] = split(a), [cb, pb] = split(b);
  for (let i = 0; i < 3; i++) if ((ca[i] || 0) !== (cb[i] || 0)) return (ca[i] || 0) < (cb[i] || 0) ? -1 : 1;
  if (!pa.length || !pb.length) return pa.length === pb.length ? 0 : (pa.length ? -1 : 1);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
    if (na && nb) { const d = Number(pa[i]) - Number(pb[i]); if (d) return d < 0 ? -1 : 1; continue; }
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function installInto(tgz, version, targets, { dry, force, npm, keepNewer = false }) {
  const rows = [];
  for (const prefix of targets) {
    const from = installedAt(prefix);
    const row = { prefix, from, to: version };
    if (from === version && !force) { rows.push({ ...row, status: 'already' }); continue; }
    if (keepNewer && from && !force && cmpSemver(from, version) > 0) { rows.push({ ...row, status: 'newer here' }); continue; }
    if (dry) { rows.push({ ...row, status: 'would install' }); continue; }
    const r = spawnSync(npm, ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel', 'error', tgz],
      { encoding: 'utf8', env: { ...process.env, NO_UPDATE_NOTIFIER: '1', npm_config_update_notifier: 'false' } });
    const now = installedAt(prefix);
    if (r.status === 0 && now === version) rows.push({ ...row, status: 'installed' });
    else rows.push({ ...row, status: 'failed', error: (r.error ? r.error.message : String(r.stderr || '').trim().split('\n').slice(-3).join(' | ')) || `installed ${now || 'nothing'}` });
  }
  return rows;
}

export const trunkBase = () => (process.env.HUBD_TRUNK_URL || 'https://codeload.github.com/bzdOS/hubd/tar.gz').replace(/\/+$/, '');
const trunkApi = () => (process.env.HUBD_TRUNK_API || 'https://api.github.com/repos/bzdOS/hubd/commits').replace(/\/+$/, '');
/** The version a trunk commit installs as: the tree's own, marked with the commit. */
export const trunkVersion = (base, commit) => `${base}${String(base).includes('-') ? '.' : '-trunk.'}g${String(commit).slice(0, 7)}`;

/** Install a commit of the main line: `ref` is a branch, a tag or a commit id (main by default). */
export async function selfUpdateTrunk({ ref = 'main', prefixes = [], dry = false, force = false,
  runningFile = fileURLToPath(import.meta.url), npm = process.platform === 'win32' ? 'npm.cmd' : 'npm' } = {}) {
  const targets = prefixes.length ? prefixes.map(p => path.resolve(p)) : [prefixOf(runningFile)];
  if (!targets[0]) throw new Error(`this hub runs from ${path.dirname(runningFile)}, which is no npm install of ${PKG}: name the prefix to install into with --prefix <dir>`);
  let commit = String(ref);
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    let j; try { j = JSON.parse((await get(`${trunkApi()}/${encodeURIComponent(commit)}`)).toString('utf8')); } catch (e) { throw new Error(`could not resolve ${ref} to a commit: ${e.message}`); }
    if (!j || !/^[0-9a-f]{40}$/.test(j.sha || '')) throw new Error(`could not resolve ${ref} to a commit`);
    commit = j.sha;
  }
  const url = `${trunkBase()}/${commit}`;
  const buf = await get(url);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubd-trunk-'));
  try {
    fs.writeFileSync(path.join(tmp, 'src.tgz'), buf);
    const x = spawnSync('tar', ['-xzf', 'src.tgz'], { cwd: tmp, encoding: 'utf8' });
    if (x.status !== 0) throw new Error(`${url}: not a tar.gz archive (${String(x.stderr || '').trim().slice(0, 120)})`);
    const top = fs.readdirSync(tmp).filter(n => n !== 'src.tgz' && fs.statSync(path.join(tmp, n)).isDirectory());
    if (top.length !== 1) throw new Error(`${url}: expected one folder in the archive, found ${top.length}`);
    const src = path.join(tmp, top[0]);
    const pj = path.join(src, 'package.json');
    let pkg; try { pkg = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch { throw new Error(`${url}: no package.json at the top`); }
    if (pkg.name !== PKG) throw new Error(`${url}: the package is ${pkg.name}, not ${PKG}`);
    const version = trunkVersion(pkg.version, commit);
    pkg.version = version;
    fs.writeFileSync(pj, JSON.stringify(pkg, null, 2) + '\n');
    const out = { version, commit, url, prefixes: [] };
    if (dry || targets.every(p => installedAt(p) === version && !force)) {
      out.prefixes = installInto(null, version, targets, { dry: true, force, npm });
      out.others = otherInstalls(targets).filter(x => x.version !== version);
      return out;
    }
    const pk = spawnSync(npm, ['pack', '--silent', '--pack-destination', tmp], { cwd: src, encoding: 'utf8', env: { ...process.env, NO_UPDATE_NOTIFIER: '1' } });
    const name = String(pk.stdout || '').trim().split('\n').pop();
    if (pk.status !== 0 || !name || !fs.existsSync(path.join(tmp, name))) throw new Error(`npm pack of ${commit.slice(0, 7)} failed: ${String(pk.stderr || '').trim().slice(-200)}`);
    out.prefixes = installInto(path.join(tmp, name), version, targets, { dry, force, npm });
    out.others = otherInstalls(targets).filter(x => x.version !== version);
    return out;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
