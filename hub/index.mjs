#!/usr/bin/env node
/**
 * hubd MCP server, stdio: a thin shell over the engine (hub/engine.mjs).
 *
 * A session lives for days and must not be restarted in the middle of a turn, and a server that
 * held hubd's code in its own process kept running the code it started with: an update's guards
 * never applied to it (task 389). So the process the client talks to holds no logic. It keeps the
 * client's pipe and the session's identity, and passes each line to an engine process running the
 * hubd installed now. When the installed version changes, the next engine starts on the new code,
 * new calls go to it, and the old one finishes the calls it holds and exits. The client sees one
 * server the whole time.
 *
 * Keep this file small and its protocol plain: it is the one part of hubd a running session does
 * not pick up from an update.
 *
 * Over HTTP, for `hubd commons`, or with HUBD_NO_SHELL=1, the engine runs in this process as before.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sessionId, subscriberId } from './lib/session.mjs';

// `hubd --embed <dir>`: the host names the hub's folder; the engine begins a hub there if it is empty
{
  const i = process.argv.indexOf('--embed');
  if (i !== -1) {
    const dir = process.argv[i + 1];
    if (!dir || dir.startsWith('--')) { process.stderr.write('hubd: --embed needs the folder of the hub\n'); process.exit(2); }
    process.env.HUBD_DIR = path.resolve(dir); process.env.HUBD_EMBED = '1';
    process.argv.splice(i, 2);
  }
}

const direct = process.env.HUBD_ENGINE === '1' || process.env.HUBD_NO_SHELL === '1' || process.argv.includes('--http') ||
  !!process.env.HUBD_HTTP_PORT || process.argv[2] === 'commons';

if (direct) {
  await import('./engine.mjs');
} else {
  const ENGINE = fileURLToPath(new URL('./engine.mjs', import.meta.url));
  const PKG = new URL('../package.json', import.meta.url);
  const installed = () => { try { return JSON.parse(fs.readFileSync(PKG, 'utf8')).version || null; } catch { return null; } };
  const identity = { HUBD_SESSION_AS: sessionId() || 'none', HUBD_SUBSCRIBER_AS: subscriberId() || 'none' };
  const out = (line) => process.stdout.write(line + '\n');

  let initMsg = null;          // the client's initialize, said again to every engine after the first
  let current = null;          // the engine new calls go to
  const engines = new Set();
  let inputDone = false;

  const start = (restarted) => {
    const version = installed();
    const child = spawn(process.execPath, [...process.execArgv, ENGINE, ...process.argv.slice(2)], {
      env: { ...process.env, ...identity, HUBD_ENGINE: '1', ...(restarted ? { HUBD_ENGINE_RESTARTED: '1' } : {}) },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const e = { child, version, pending: new Set(), muted: new Set(), alive: true };
    engines.add(e);
    readline.createInterface({ input: child.stdout, terminal: false }).on('line', (line) => {
      let id;
      try { id = JSON.parse(line).id; } catch { out(line); return; }
      if (id !== undefined && e.muted.has(id)) { e.muted.delete(id); return; }   // the replayed initialize
      if (id !== undefined) e.pending.delete(id);
      out(line);
      settle(e);
    });
    // 'close', not 'exit': by then every line the engine wrote has been read and passed on
    child.on('close', () => {
      e.alive = false;
      engines.delete(e);
      // an engine that died with calls in hand: each gets an error, never silence
      for (const id of e.pending) out(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'hubd engine exited during the call; call again' } }));
      e.pending.clear();
      if (current === e) current = null;
    });
    if (restarted && initMsg) {
      const replay = { ...initMsg, id: `shell-init-${Date.now()}` };
      e.muted.add(replay.id);
      send(e, replay);
      send(e, { jsonrpc: '2.0', method: 'notifications/initialized' });
    }
    return e;
  };
  const send = (e, msg) => { try { e.child.stdin.write(JSON.stringify(msg) + '\n'); } catch {} };
  // an engine that is no longer current ends once its last call is answered
  const settle = (e) => { if (e !== current && !e.pending.size && e.alive) { try { e.child.stdin.end(); } catch {} } };

  // a new engine once the installed hubd is not the one the current engine runs; looked at on a
  // call and on a slow tick, so an idle session's engine (its reactions) moves on too
  let lookedAt = 0;
  const fresh = () => {
    if (Date.now() - lookedAt < 5000 && current) return current;
    lookedAt = Date.now();
    const v = installed();
    if (current && v && v !== current.version) {
      const old = current;
      current = start(true);
      settle(old);
    }
    return current || (current = start(!!initMsg));   // after a crash: a new engine, told the client's initialize
  };
  setInterval(() => { if (current && !inputDone) fresh(); }, 30000).unref();

  current = start(false);
  readline.createInterface({ input: process.stdin, terminal: false }).on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { out(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); return; }
    if (msg && msg.method === 'initialize') initMsg = msg;
    // a cancellation goes to the engine that holds the call it names
    const reqId = msg && msg.method === 'notifications/cancelled' && msg.params ? msg.params.requestId : undefined;
    const holder = reqId !== undefined ? [...engines].find(x => x.pending.has(reqId)) : null;
    const e = holder || fresh();
    if (msg && msg.id !== undefined && msg.method) e.pending.add(msg.id);
    send(e, msg);
  }).on('close', () => {
    inputDone = true;
    // no process.exit: the shell ends by itself once the engines have exited and stdout is written
    for (const e of engines) { try { e.child.stdin.end(); } catch {} }
  });
}
