// clean.mjs — the publish gate on a repository of its own: a \u{...} escape is read as what it
// spells, a denied word hidden that way is red everywhere, and another language only the product's
// translation file may spell so.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ok, REPO, done, mktmp } from './_h.mjs';

const gate = fs.readFileSync(path.join(REPO, 'tests/check_clean.sh'), 'utf8');
// a made-up word, denied for this run only
const word = 'zyxqprivname';
const hash = crypto.createHash('sha256').update(word).digest('hex').slice(0, 16);
const script = gate.slice(gate.indexOf("<<'PY'"), gate.indexOf('\nPY\n')).split('\n').slice(1).join('\n')
  .replace('DENY_IN_WORDS = {', `DENY_IN_WORDS = {\n    ${word.length}: {'${hash}'},`);
const esc = (text) => [...text].map((c) => `\\u{${c.codePointAt(0).toString(16)}}`).join('');
const other = String.fromCodePoint(0x43d, 0x43e);

function red(file, text) {
  const dir = mktmp();
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text + '\n');
  for (const args of [['init', '-q'], ['add', '-A']]) spawnSync('git', args, { cwd: dir });
  const r = spawnSync('python3', ['-'], { cwd: dir, input: script, encoding: 'utf8', env: { ...process.env, MSG_FILE: '' } });
  return r.status !== 0 && r.stdout.includes(file);
}

ok(!red('plugin/hub.lua', 'local x = "plain"'), 'a plain file passes');
ok(red('plugin/hub.lua', `local x = "${other}"`), 'another language written out is red in the translation file too');
ok(red('plugin/hub.lua', `local x = words("a", "${esc(word)}")`), 'a denied word spelled in escapes is red in the translation file');
ok(red('hub/a.mjs', `const x = '${esc(word)}';`), 'and in any other file');
ok(!red('plugin/hub.lua', `local x = words("New", "${esc(other)}")`), 'a translation in escapes passes in the translation file');
ok(red('hub/a.mjs', `const x = '${esc(other)}';`), 'the same escapes elsewhere are red');
ok(!red('hub/a.mjs', `const x = '${esc('ok')}';`), 'an escape of a Latin letter is no finding');
done();
