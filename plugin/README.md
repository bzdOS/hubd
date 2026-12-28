# The hub plugin

The hub as an application shows it: the view of the whole hub and of one project, and the actions
a person takes from it (add a task, set its status, report, say who is here, write in a project's
chat), written in Lua for
[mrgd](https://github.com/bzdOS/mrgd), which runs it in a sandbox over the hub's own files. This
directory is the source of the plugin.

| file | what it is |
|---|---|
| `manifest.toml` | the package: name, version, rooms and rights, widget set, entry module |
| `hub.lua` | the views and the actions |
| `widgets.md` | the widget names the views ask the client's widget library to draw |

## The chat of a project

The view of every project has two tabs: "Tasks", the view as it is without a chat, and "Chat". A
host without the file functions gets the view with no tabs. A queue that `subscriber-roles.json`
lists is read whole by every reader of it; any other queue gives a message to one reader.

- The chat is the queue files `queues/<project>.*.queue.md`, one per machine that writes: the last
  64 KiB of each, merged by time, a block id once, the last 200 messages. History that hubd has
  moved to `queues/archive/` is not shown.
- A message is written into this device's own file, `queues/<project>.<node>.queue.md`, as the
  block `hub queue` reads, under the first name in `owner-roles.json`, or the node's name without
  one. A line that would read as a block header gets a space before it. Ids are `<node>-chat-<N>`,
  a series apart from the ids hubd gives.
- Under a message of the device's own: "sent"; "delivered" once a reader was handed it or saw it
  spelled out on an answer (the `.acks` log beside the queue file, `queues/read/`); "read" once
  it is acked, or a reader has answered the owner after it.
- The number on the tab counts others' messages that came after the tab was last shown on this
  device; what was there before it was first shown counts as read. The mark is the device's own
  state and is not replicated.

The rights on files, all the plugin asks for:

| path | rights | what for |
|---|---|---|
| `queues` | read, append | the chat; append only to this device's own file |
| `owner-roles.json` | read | the name this device writes under |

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
- it needs no newer widget set than the build has, and asks for no room, right or file access the
  shipped copy does not ask for;
- it loads and draws the view of the whole hub within the sandbox's limits.

A package from the hub is foreign code: it has no `hub_send`, and it writes only inside an action
it declares with `writes = true`. A package that fails a check is refused and what was running
stays; one that overran the time limit is remembered on that device and not run again.

So a change here reaches running applications only with a higher `version` in `manifest.toml`.
