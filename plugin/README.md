# The hub plugin

The hub as an application shows it: the view of the whole hub and of one project, and the actions
a person takes from it (add a task, set its status, report, say who is here), written in Lua for
[mrgd](https://github.com/bzdOS/mrgd), which runs it in a sandbox over the hub's own files. This
directory is the source of the plugin.

| file | what it is |
|---|---|
| `manifest.toml` | the package: name, version, rooms and rights, widget set, entry module |
| `hub.lua` | the views and the actions |
| `widgets.md` | the widget names the views ask the client's widget library to draw |

## How an application gets it

The application ships with a copy of this directory and passes it to mrgd when it opens
a hub.

A newer version is picked up at run time, without a new build of the application: mrgd reads
`plugins/hub/` in the hub itself (the same three files, brought there by the hub's replication),
checks the package in the sandbox and switches to it if it works. It is taken only when

- the three files are regular files within their size limits (manifest 64 KiB, module 512 KiB,
  widgets 64 KiB);
- the name is `hub`, the entry is the Lua module `hub`, and the version is strictly newer than
  that of the shipped copy;
- it needs no newer widget set than the build has, and asks for no room or right the shipped copy
  does not ask for;
- it loads and draws the view of the whole hub within the sandbox's limits.

A package from the hub is foreign code: it has no `hub_send`, and it writes only inside an action
it declares with `writes = true`. A package that fails a check is refused and what was running
stays; one that overran the time limit is remembered on that device and not run again.

So a change here reaches running applications only with a higher `version` in `manifest.toml`.
