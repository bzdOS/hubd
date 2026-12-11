// roleoff.mjs — a role the owner switched off takes nothing more. The owner switched a session off
// and the hub went on assigning it tasks and appending to its queue; a head handed an accepted merge
// to that queue and the base stayed red for 40 minutes. `hub role off` hands its open tasks to an
// heir, and from then on an assignee or a queue block addressed to it is refused with the heir's name.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, queueLib, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });
role('shop-head', { rank: 'head', project: 'shop', status: 'live' });
role('shop-dev', { rank: 'worker', project: 'shop', head: '[[shop-head]]' });
role('shop-qa', { rank: 'worker', project: 'shop', head: '[[shop-head]]' });

// before: the role takes tasks and queue blocks as it always did
const t1 = core.runTaskAdd({ project: 'shop', text: 'the cart loses its coupon on reload', assignee: 'shop-dev', by: 'shop-head' }).task.id;
const t2 = core.runTaskAdd({ project: 'shop', text: 'the invoice email has no logo', assignee: 'shop-dev', by: 'shop-head' }).task.id;
const t3 = core.runTaskAdd({ project: 'shop', text: 'ask the owner about refunds', assignee: 'shop-dev', by: 'shop-head' }).task.id;
const t4 = core.runTaskAdd({ project: 'shop', text: 'the wishlist forgets its order', assignee: 'shop-qa', by: 'shop-head' }).task.id;
core.runTaskUpdate({ id: t2, status: 'done', why: 'checked: the logo is in the template, mail sent to a test box shows it', by: 'shop-dev' });
ok(queueLib.queueSendChecked('shop-dev', 'look at the coupon', { from: 'shop-head', root: H, newReader: true }).ok !== false,
  'before: a queue block to the role goes through');
ok(core.roleOffState('shop-dev') === null, 'before: the role is not switched off');

// the switch: a word, an heir, and every open task handed over (but the kept one)
{
  const bad = (a) => { try { core.runRoleOff({ role: 'shop-dev', by: 'owner', ...a }); return ''; } catch (e) { return e.message; } };
  ok(/--heir required/.test(bad({ why: 'owner: off' })), 'off: no heir is refused');
  ok(/--why required/.test(bad({ heir: 'shop-head' })), 'off: no word of the owner is refused');
  ok(/no role "nobody-here"/.test(bad({ heir: 'nobody-here', why: 'owner: off' })), 'off: an heir that is no declared role is refused');
  const r = core.runRoleOff({ role: 'shop-dev', heir: 'shop-head', why: 'owner 11.12: the session is off', keep: [t3], by: 'owner' });
  ok(r.moved.join(',') === String(t1) && r.kept.join(',') === String(t3), `off: the open task goes to the heir, the kept one stays, the closed one is not touched (${r.moved}/${r.kept})`);
  const tk = (id) => core.runTaskGet({ id }).task;
  ok(tk(t1).assignee === 'shop-head' && tk(t3).assignee === 'shop-dev' && tk(t2).assignee === 'shop-dev' && tk(t4).assignee === 'shop-qa',
    'off: the tasks hold it — handed, kept, closed, and another role\'s untouched');
  const st = core.roleOffState('shop-dev');
  ok(st && st.heir === 'shop-head' && st.since && /session is off/.test(st.why), 'off: the card says off, since when, the heir and the word');
  ok(/status: off/.test(fs.readFileSync(path.join(H, 'resources', 'shop-dev.md'), 'utf8')), 'off: written on the role card, which the mesh carries');
}

// while off: nothing may be addressed to it, and the refusal names the heir
{
  const msg = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
  const add = msg(() => core.runTaskAdd({ project: 'shop', text: 'the search box drops accents', assignee: 'shop-dev', by: 'shop-head' }));
  ok(/role shop-dev is switched off since .*address shop-head instead/.test(add), `off: a new task assigned to it is refused with the heir's name (${add})`);
  const upd = msg(() => core.runTaskUpdate({ id: t4, assignee: 'shop-dev', by: 'shop-head' }));
  ok(/switched off/.test(upd) && core.runTaskGet({ id: t4 }).task.assignee === 'shop-qa', 'off: reassigning a task to it is refused, the task stays where it was');
  ok(!msg(() => core.runTaskUpdate({ id: t3, importance: 'high', by: 'shop-head' })), 'off: a task it already holds can still be edited (the assignee is not being set to it)');
  const q = msg(() => queueLib.queueSendChecked('shop-dev', 'merge the accepted branch', { from: 'shop-head', root: H }));
  ok(/switched off.*address shop-head/.test(q), 'off: a queue block to it is refused');
  ok(/switched off/.test(msg(() => queueLib.queueSendChecked('shop-dev', 'hello', { from: 'shop-head', root: H, newReader: true }))), 'off: --new-reader does not get past it');
  ok(/switched off/.test(msg(() => queueLib.queueSend('shop-dev', 'an order from a sensor', { from: 'shop-head', root: H }))), 'off: nor does the raw send a sensor uses');
  const add2 = core.runTaskAdd({ project: 'shop', text: 'the footer has last year in it', by: 'shop-qa' });
  ok(add2.task.assignee === 'shop-head', 'off: an unassigned task goes to the live head as before');
  ok(!msg(() => queueLib.queueSendChecked('shop-qa', 'still on', { from: 'shop-head', root: H, newReader: true })), 'off: other roles are sent to as before');
}

// presence says switched off, not "quiet for a while"
{
  core.runHeartbeat({ agent: 'shop-dev', role: 'shop-dev', status: 'idle' });
  const row = core.runPresence({}).agents.find(a => a.agent === 'shop-dev');
  ok(row && row.off && row.off.heir === 'shop-head', 'presence: the row of a switched-off role carries off and the heir');
  const out = cli(['presence'], { env: { HUBD_DIR: H } }).out;
  ok(/shop-dev\s+shop-dev\s+OFF/.test(out) && /switched off since .*: address shop-head/.test(out), 'presence (CLI): shows OFF and whom to address');
}

// on: lifted only by name, and the tasks stay with the heir
{
  const r = core.runRoleOn({ role: 'shop-dev', by: 'owner' });
  ok(r.ok && core.roleOffState('shop-dev') === null, 'on: the switch is lifted');
  ok(core.runTaskGet({ id: t1 }).task.assignee === 'shop-head', 'on: the handed task stays with the heir');
  const t5 = core.runTaskAdd({ project: 'shop', text: 'the coupon field trims spaces', assignee: 'shop-dev', by: 'shop-head' });
  ok(t5.task.assignee === 'shop-dev', 'on: the role is assigned to as before');
  ok(!/status: off|off_since|heir:/.test(fs.readFileSync(path.join(H, 'resources', 'shop-dev.md'), 'utf8')), 'on: the off attributes leave the card');
  let e = ''; try { core.runRoleOn({ role: 'shop-dev', by: 'owner' }); } catch (x) { e = x.message; }
  ok(/not switched off/.test(e), 'on: a role that is on is said to be so');
}

// the CLI: off lists what it handed over
{
  const r = cli(['role', 'off', 'shop-qa', '--heir', 'shop-head', '--why', 'owner: qa paused', '--by', 'owner'], { env: { HUBD_DIR: H } });
  ok(r.code === 0 && /role shop-qa switched off/.test(r.out) && new RegExp(`handed to shop-head: #${t4}`).test(r.out), `CLI: role off names the tasks it handed over (${r.out.trim()})`);
  const r2 = cli(['task', 'add', 'one more for qa', '-p', 'shop', '--assignee', 'shop-qa', '--by', 'shop-head'], { env: { HUBD_DIR: H } });
  ok(r2.code !== 0 && /switched off/.test(r2.out), 'CLI: task add to it is refused');
  const r3 = cli(['role', 'on', 'shop-qa', '--by', 'owner'], { env: { HUBD_DIR: H } });
  ok(r3.code === 0 && /switched on/.test(r3.out), 'CLI: role on');
}

done();
