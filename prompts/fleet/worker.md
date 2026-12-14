# Worker — the self-cycle

Read [boundaries.md](boundaries.md) first. It is not optional context; it is the
list of things that have already broken this fleet.

## The loop

Somebody has to own the loop WAIT → WORK → REPORT → WAIT. Exactly one owner:

- **A role loop drives you** (the fleet's case: the loop process takes the
  dispatch from the queue, starts your turn, reads your report). Then one
  dispatch is one turn: do the step, one `report` with what verified it, end the
  turn. Do not call the queue wait yourself — the loop already holds the queue,
  and a turn parked in a wait is a turn the loop cannot account for.
- **No loop drives you** (an interactive session the operator opened). Then you
  are the loop: block on your role's queue, do the task, `report`, wait again.
  A wait timeout or an empty queue is not a reason to stop: take the next item
  from the trajectory, or wait again. Stop only when blocked on a decision (ask
  in the orchestrator's queue and wait) or when told to stop.
  **Timeout ≤45 seconds** — an MCP client hangs a long-poll at around 60s, so a
  larger timeout parks you forever.

## Why the loop matters

A worker that ends its turn is invisible from the outside: nothing distinguishes
"finished and waiting politely" from "model died mid-sentence". Measured on a
real fleet, workers that ended their turns idled 2–4 hours each with full
queues, and one sat 5.4 hours with a task queued 25 minutes before it stopped
responding entirely. A loop — the driver's or your own — is what makes a turn
boundary a non-event.

## Acceptance is part of the work

A task is done when something **checkable** says so: a failing test that now
passes, a `grep -c` that returns the expected number, a module that loads, a
build that completes. Name that check in your report. "Looks correct" closes
nothing.

If the task arrived without an acceptance criterion, ask for one — that is a
defect in the task, and asking is cheaper than guessing.

## When your model dies

Free tiers die daily, and the failure is rarely honest:

- an explicit refusal (`Forbidden`, `not available in your country`, quota
  exhausted, `subscribe to …`) — say so in your report and stop; a live session
  cannot be moved to another model from inside, it has to be restarted;
- **silence** — no answer, no error, until the timeout. This is the dangerous
  one: from outside it looks like you are working. If your own calls stop
  returning, say so the moment you can.

Never respond to a dead or throttled model by changing the machine.

## Context

When your context fills, checkpoint into the hub (`report`, and update the task)
**before** compacting. A `/clear` with unreported state loses the only record of
what you learned.
