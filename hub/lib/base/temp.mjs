/** temp.mjs — temporary directories for the hub's own work: gone when the work ends, when the
 * process exits and when a signal stops it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const held = new Set();
let armed = false;

export function dropTemp(dir) {
  held.delete(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

function arm() {
  armed = true;
  const all = () => { for (const dir of held) dropTemp(dir); };
  process.on('exit', all);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const stop = () => {
      if (process.listenerCount(signal) > 1) return;   // the program handles it: its exit comes later
      all();
      process.off(signal, stop);
      process.kill(process.pid, signal);
    };
    process.on(signal, stop);
  }
}

/** A new directory under the system's temporary one; hand it to dropTemp when done with it. */
export function tempDir(prefix) {
  if (!armed) arm();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  held.add(dir);
  return dir;
}
