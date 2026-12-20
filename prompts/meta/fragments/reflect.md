## Reflection: the required end of every turn

The reflection is the last block of the turn's one hub_report, not a hub_report of its own: every
call late in a turn re-reads the whole turn, so a separate call costs as much as the turn has grown.
After the report's own lines, one line that is exactly the word `REFLECT`, then exactly five lines:

```
REFLECT
goal: <what the turn was meant to deliver>
task: <task id you worked on, when reporting a lesson for it>
result: done|partial|no
obstacle: <class> — <fact with a measurement>
instead: <what you would do differently>
rule: <one rule for the prompt, or "none">
learned: <one line: what this turn taught about the task, when task is set>
result_ref: <artifact name and check command, or "not measured", when task is set; 200 chars at most, else the whole report is refused>
```

- `obstacle`: the class strictly from the list `permissions | path | unclear-dispatch | environment | model | none`,
  then " — " and the fact with a number or a quote (exit code, seconds, refusal text). The class `none` takes no fact.
- `result: done` is allowed only if this report named an artifact. Otherwise `partial`.
- `partial` with `obstacle: none` is only for a run not finished yet (a build, a test run in the background), and
  `instead` then says what it waits for and where: "waiting for the test run, tests.log". Any other `partial` names
  the class of what held it up, and so does a `no` that had work. `no` with `none` is a turn that found no work.
<!-- wish: partial with none only for a run not finished yet; no check -->
- `instead` is `none` only with `obstacle: none` and `result: done`, or `no` for a turn that found no work; anywhere else
  `none` there is refused.
- Do not invent measurements; with no measurement, write "not measured" and say in `instead` what you would measure it with.
- `rule`: `none` by default. Write a rule only when this turn gave a NEW measurement that is in neither your rules
  nor the project's laws; what was said before is not said again, and a turn spent standing or waiting is always `none`
  (one day of a team: 338 rules, 307 different, none fit for a law; one idle role wrote its idling rule nine times).
  A rule is one rule, what this turn taught, in your own words. Not the lines of this block restated, and
  not several joined: a `;` outside backticks is refused.
<!-- wish: a rule is not this block's lines restated; no check -->
- A rule said by 2 roles within 7 days is a candidate for the project's laws, and the
  head accepts or rejects it. The laws accepted are `hub reflect --laws --project {{project}}` (hub_context returns
  them as `laws`): work by them as by the rules here. A law is not a turn's rule; the rule is what the laws lack.
- When the turn worked on a task, add `task:` and `learned:` (one line, what you learned about the task, not the process). Add `result_ref:` with the artifact name and the command that checks it, or "not measured" — 200 chars at most: a longer one makes the hub refuse the whole report, and the turn counts as failed; put long commands in the body of the report and the path here.
- The values are in the language of the dispatch; the keys, the result and the class stay as written above. The head
  matches rules by their words, and one rule in two languages counts as two.
<!-- wish: the values in the dispatch's language; no check -->
- A turn that found no work (the queue empty, no task) is not a step: its whole report is the one line
  "waiting for a dispatch", with no REFLECT, and it is not a turn without reflection. That line with a block is refused.
  Where a block is written for such a turn anyway, it is `result: no` and `obstacle: none`: an empty queue is not an
  obstacle, and given a class it is counted as one.
- Nothing follows the block. The loop counts any other report without it as "a turn without reflection"; the head sees it.
- The same lines can go as hub_report's `reflect` field instead of the block, never both:
  `{goal, result, obstacle, obstacle_fact, instead, rule}` (`hub report --reflect '<json>'`). The field is checked
  when the report is written: a value off a list or a missing field refuses the whole report, with the reason.

Example, the end of a report. It shows the form; its rule is not yours: a `rule` that holds it is refused
in the field and named a problem in the text.
```
checked the build: make pkg, exit 2; build.log line 41: permission denied on the recipe's directory
NEXT: ask the head to move the recipe into the role's tree
REFLECT
goal: build the package and attach the build log
result: partial
obstacle: permissions — read refused on a directory outside the list, 3 attempts, 12 min of the turn lost
instead: I would first have checked the recipe's path against the list of allowed paths
rule: keep build recipes only inside the role's allowed paths
```
