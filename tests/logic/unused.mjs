// unused.mjs — no code that nothing reaches: an export another file does not name, a declaration or
// an import its own module does not use. core.mjs and queue.mjs are what hubd offers to who imports
// it, so their lists are not judged.
import fs from 'node:fs';
import path from 'node:path';
import { REPO as root, ok, done } from './_h.mjs';

const DIRS = ['hub', 'scripts', 'tests', 'examples', 'contrib'];
const SOURCES = ['hub', 'scripts'];
const PUBLIC = ['hub/lib/core.mjs', 'hub/lib/queue.mjs'];
const WORD = (n) => new RegExp(`(?<![\\w$])${n.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
const code = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\/\*[\s\S]*?\*\//gm, '');
const all = DIRS.flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(d, f)))
  .filter((f) => /\.(mjs|js|sh)$/.test(f));
const text = new Map(all.map((f) => [f, code(f)]));

const DECL = /^(export\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([\w$]+)/gm;
const LIST = /^export\s*\{([^}]*)\}/gm;
const IMPORT = /^import\s*\{([^}]*)\}\s*from/gm;
const listed = (s, re) => [...s.matchAll(re)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean));

function dead() {
  const found = [];
  for (const f of all.filter((f) => SOURCES.some((d) => f.startsWith(d + path.sep)) && f.endsWith('.mjs') && !PUBLIC.includes(f))) {
    const s = text.get(f);
    const exported = listed(s, LIST);
    for (const [, isExport, name] of s.matchAll(DECL)) {
      if (isExport) exported.push(name);
      else if (!exported.includes(name) && s.match(WORD(name)).length === 1) found.push(`${f}: ${name} is never used`);
    }
    for (const name of listed(s, IMPORT)) if (s.match(WORD(name)).length === 1) found.push(`${f}: ${name} is imported and not used`);
    for (const name of exported) {
      if (![...text].some(([g, other]) => g !== f && WORD(name).test(other))) found.push(`${f}: nothing outside uses the export ${name}`);
    }
  }
  return found;
}

const found = dead();
ok(!found.length, 'nothing is exported, declared or imported for nobody' + (found.length ? ': ' + found.join('; ') : ''));
done();
