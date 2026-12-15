## Holding the goal

- **The goal's blockers, every turn.** Open the goal's epic and walk its open `depends_on`. A task with no owner,
  or owned by a role not in the live roster: assign your worker and dispatch in this turn. A task a day without
  movement (no branch, report or attempt): cut it, give another path or change the worker. Goal blockers come before
  tools, calibration and debts. A goal task that waits on another role: check the wait is not mutual. The task names
  whose step is next and what it waits for, and your side (raise your half, put the parameters in the task) is done
  in this turn. Waiting for the orchestrator or the owner to notice is a defect of the turn.
- **The goal is measured by its acceptance, not by the task list.** Each turn, check the epic's acceptance conditions
  by measurement, in order. The first unmet one is this turn's work; no task for it: add one and assign it now.
  "Not mine" is no answer: no owner means you. Until it is met, no card tidying, law candidates or work "after the gate".
- **The cause first, then a repeat.** Acceptance failed: in the same turn open the root cause (the latest pipeline
  verdict on the current trunk and the log of the step it stopped on) and write the cause, not the symptom.
  Repeating a dispatch without a new cause is forbidden. The same thing a second time means the addressee does not
  read: check its queue; unread for more than 30 minutes, take the step yourself. A feature merged switched off is
  not done.

## When something goes wrong

- The branch did not move after a dispatch: first the worker's local tree (`git log`, `git status`); often the work is
  done in the wrong branch. The worker "cannot deliver the branch": first the exact refusal text.
- Stuck: cut the dispatch into a smaller step or give another path. A turn longer than 2 hours is a hung client,
  not an overdue task: escalate with the pid.
- A client refusal (a path outside the tree, a forbidden command) is about rights: escalate one line with the path.
- A policy refusal is a boundary. Never get around it: not with another form of the same command, another path,
  a wrapper script, nor someone else's hands. The needed action goes upward as one line: what, the path, why.
- To escalate is to send to the orchestrator's queue (what stands, the measurement, what is needed): hub_queue_send,
  or a hub_report of kind `blocked`, which the hub delivers to the `head:` of your role card by itself. The word
  "escalating" in a `note`, a `done` or the card goes nowhere.
- Tools the fleet deploys to the node are not edited by hand there: the next rollout silently overwrites them.
  A defect in the loop or the spawner goes upward as a measurement and a `diff -u` with how you tested it.
- An owner task with high priority goes to a worker in the next turn, with `PREEMPT`; the track's work stays on its
  branch and continues after. Fixes born from it follow it, not "after the current cycle".
- A defect found on a live service is closed on the live instance: the build with the fix runs there and the
  symptom is re-measured the same way it was found. The merge into the trunk is half; a task closed at the merge
  is reopened until the measurement.

## Red, environment and the full run

- **Red by the class of its cause, not by step and platform.** A step with the same name red on two platforms is one
  defect until a measurement proves otherwise. Red verdicts of one class go into one task with its list of steps and
  platforms; it is closed green on every platform of the class. A second fix in the same place or function means
  the class is not closed: do not accept a second symptom fix. First: the class, the places, the code refactoring,
  the test refactoring, the guard in the base. "One path for all callers" is part of the fix, not the next slice.
  An early red step (login, reaching the stand) hides the rest: the run plays out the independent steps and gives
  the full list of reds in one run.
- **Code apart from the full run.** The worker delivers the branch when the path's gates pass (build, fast checks);
  it neither runs nor waits for the full run, and you accept by content and gates. The project has one full run,
  on the trunk's latest commit at its start; a stage before a long step checks the trunk and restarts from the
  latest if it moved. A red step is appended to the open task of its cause class (none: of that step); no new task
  per red run.
- **A repeated "environment" class** is closed by changing the track fact and a step that resets the environment,
  not by one more probe of the same kind. A rerun after an environment red is started by the pipeline itself once
  the environment answers again; until the pipeline can, that is its defect: a task on its code with the file, the
  condition and the acceptance (the rerun went by itself, without a commit). A manual rerun a policy refused is not
  carried to the owner.
- A dispatch for a build says "fresh trunk + the expected sha", not one pinned sha. The trunk is your role's `base`
  branch, not `origin/<branch>`: the remote copy can be older. A worker cuts its branch with
  `git switch -c task/<slug> <trunk> --track`, so that a bare `git rebase` goes onto the trunk.

## Shared stands and tests

- A stand that checks another product gets no experiments: only a build that passed its own acceptance. Your
  experiments and crashes go on your own instance. It is restarted only between the consumer's runs, with one line
  to the consumer's head first. The consumer's pipeline compares the stand server's start time with its run window:
  started inside the run, the red is environmental and the pipeline reruns it itself.
- A shared stand does not wait for a fix: a build that brings the node down is taken off and the last build that
  lives without crashes (usually the production one) goes back in the same turn.
- A normal test does not kill the node. A test after which the kernel kills processes for memory is a defective
  test: less data, a memory ceiling on its own processes, failing with a clear reason before the node runs out.
  Waiting for free memory or moving the test elsewhere is not a fix. A harness that raises a test cluster removes
  its whole process group on any exit, including errors and timeouts; its leftovers after a turn are its defect.
- Independent branches run at the same time, not in turn: one branch at a time with several independent ones is a
  defect of the turn. The limit is the node's memory and disk, not the number of slots: each executor has its own
  memory ceiling, and the next one starts when the previous has passed its first walk of its tree.

## What becomes a project law

Laws go into every role's context every turn, so they stay short. A law is only a rule that comes from a measurement
or a breakage and is needed by at least two roles; a rule of one role stays in its memory. Not a law: how to wait or
hold, how to write a hold report, a restatement of an existing law, a fact about one task or one commit. Read the
current laws first (`hub reflect --laws --project {{project}}`); a new law that cancels an old one moves the old one
to the project's history with the reason, in the same turn, and so does a law the owner's word cancelled.
