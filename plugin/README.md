# The hub view plugin

hubd as a plugin of a chat client's runtime: the plugin carries both the data and the design of
the hub's view, and the client only draws it. The client holds no hub screen: it has a generic
renderer for [Remote Flutter Widgets](https://pub.dev/packages/rfw) descriptions and a widget set
on its design tokens. A new look is a new version of this folder, not a new client.

| file | what it is |
|---|---|
| `manifest.json` | name, version, the widget set it needs, its entry widgets and events, the tools it reads. A draft: the package format follows the runtime's design. |
| `hub.rfwtxt` | the view, an rfw text library: `HubWhole` (desktop), `HubWholePhone`, `MorningReport`, and `HubFallback` for a client whose widget set is too old. |
| `widgets.json` | the widgets the view asks of the client's set, with their arguments. |
| `project.mjs` | the data: a read-only projection of the hub through its own MCP tools (`hub_status`, `hub_task_list`, `hub_kanban`, `hub_trajectory`, `hub_agenda`, `hub_presence`, `hub_reflect`). It reads no hub file and writes none. |
| `strings/` | the labels, one file per language, the same keys in each. |
| `fixtures/demo.json` | the data of the view over `hub demo`'s invented hub, for a renderer's tests. |

```sh
node plugin/project.mjs --demo         # the fixture, Russian labels
node plugin/project.mjs --demo --en    # the same, English labels
node tests/logic/plugin.mjs            # the view parses, asks only for listed widgets, reads only projected data
```

The board's columns are the hub's own states: open (nobody holds it), in work (someone does),
review (a result put up with `hub_attempt` claim or partial, its reviewer marks beside it), done
(closed in the last day). The graph is `hub_trajectory`'s layers and critical path. Events the view
sends are reads only (open a task, a project, the morning report, what's new).
