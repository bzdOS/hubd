// owners.mjs — a project's task is never nobody's: filed without an assignee, it goes to the
// project's live head. A head's sensor wakes it for the tasks on the head, so a blocker filed with
// no assignee sat a night unseen, and an owner's asks two days.
import { ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });

// a hub with no role cards: nothing is guessed and nothing is said
{
  const r = core.runTaskAdd({ project: 'solo', text: 'write the readme', by: 'dev-solo' });
  ok(r.task.assignee === null && !r.warnings, 'no roles at all: the task stays unassigned and nothing is said');
}

role('shop-head', { rank: 'head', project: 'shop', status: 'standby' });
role('shop-dev', { rank: 'worker', project: 'shop', head: '[[shop-head]]' });

// (1) a project with a live head (standby counts): the task is the head's
{
  const r = core.runTaskAdd({ project: 'shop', text: 'the cart loses its coupon on reload', by: 'orchestrator' });
  ok(r.task.assignee === 'shop-head' && (r.warnings || []).some(w => /assigned to shop-head, the head of shop/.test(w)),
    `(1) no assignee: the project's head gets it, and the reply says so (${r.task.assignee})`);
  ok(core.runTaskGet({ id: r.task.id }).task.assignee === 'shop-head', '(1) and the task holds it');
}

// (3) an explicit assignee is kept
{
  const r = core.runTaskAdd({ project: 'shop', text: 'add the coupon test', assignee: 'shop-dev', by: 'shop-head' });
  ok(r.task.assignee === 'shop-dev' && !(r.warnings || []).some(w => /head of shop/.test(w)), '(3) an explicit assignee is kept, nothing said');

  // (4) taking the assignee off an open task hands it back to the head
  const u = core.runTaskUpdate({ id: r.task.id, assignee: '', by: 'shop-head' });
  ok(u.task.assignee === 'shop-head' && (u.warnings || []).some(w => /assigned to shop-head/.test(w)),
    `(4) assignee taken off an open task: back to the head (${u.task.assignee})`);
}

// (2) the head switched off: nobody is guessed, and the caller is told
role('shop-head', { rank: 'head', project: 'shop', status: 'off' });
{
  const r = core.runTaskAdd({ project: 'shop', text: 'the invoice email has no logo', by: 'orchestrator' });
  ok(r.task.assignee === null && (r.warnings || []).some(w => /shop has no live head: nobody holds this task/.test(w)),
    `(2) head off: no assignee, and a warning (${JSON.stringify(r.warnings)})`);
}

// a leading head and a reserve: the leading one (status live) gets it, the standby is the reserve
role('shop-head', { rank: 'head', project: 'shop', status: 'live' });
role('shop-head2', { rank: 'head', project: 'shop', status: 'standby' });
{
  const r = core.runTaskAdd({ project: 'shop', text: 'the gift card balance is off by a cent', by: 'orchestrator' });
  ok(r.task.assignee === 'shop-head' && (r.warnings || []).some(w => /the leading head of shop \(1 on standby\)/.test(w)),
    `live + standby: the leading head gets it, not the reserve (${r.task.assignee})`);
}

// a head card with no status (an alias) does not compete with the one head said to be live
role('shop-alias', { rank: 'head', project: 'shop' });
{
  const r = core.runTaskAdd({ project: 'shop', text: 'the wishlist forgets its sort order', by: 'orchestrator' });
  ok(r.task.assignee === 'shop-head', `live + standby + a head card with no status: the one said live gets it (${r.task.assignee})`);
}
core.runResourceSet({ slug: 'shop-alias', type: 'role', attrs: { status: 'off' }, by: 'owner' });

// two live heads: none is picked
role('shop-head', { rank: 'head', project: 'shop', status: 'live' });
role('shop-head2', { rank: 'head', project: 'shop', status: 'live' });
{
  const r = core.runTaskAdd({ project: 'shop', text: 'refunds take a week', by: 'orchestrator' });
  ok(r.task.assignee === null && (r.warnings || []).some(w => /2 live heads/.test(w)), 'two live heads: neither is guessed');
}

// the CLI says it too
{
  core.runResourceSet({ slug: 'shop-head2', type: 'role', attrs: { rank: 'head', project: 'shop', status: 'off' }, by: 'owner' });
  const r = cli(['task', 'add', 'the search box ignores accents', '-p', 'shop', '--by', 'orchestrator'], { env: { HUBD_DIR: H, HUBD_TEAM_DIR: H } });
  ok(r.code === 0 && /warning: assigned to shop-head, the head of shop/.test(r.out), `CLI: task add names the head it gave the task to (${r.out.trim().split('\n').pop()})`);
}

done();
