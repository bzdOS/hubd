-- Stand-in hub_* natives for plugin check / local runs.
-- Real host provides these; the check uses this set so a plugin that only
-- works on an empty hub does not pass. No io/os/require/package/debug/load.
local NAMES = __hub_names or {}
local CASE = __hub_case
local W = {}
for i = 1, #NAMES do W[i] = NAMES[i] end
function hub_widgets_vocab()
  if CASE and CASE.roles then
    local names = {}
    for _, list in pairs(CASE.roles) do for _, n in ipairs(list) do names[#names + 1] = n end end
    return { names = names, by_role = CASE.roles }
  end
  return { names = W, by_role = { kanban = W } }
end
function hub_rooms() return { { id = "!hub-demo:hubd", name = "demo" } } end
function hub_node() return "test-node" end
function hub_now() return "2027-01-03 10:00" end

local CARDS = (CASE and CASE.cards) or {
  { id = "t-1", title = "open task",      status = "open",        closed = false, project = "demo", priority = "high",   assignee = "dev",  created = "2027-01-01 09:00", updated = "2027-01-03 09:00", depends_on = {}, extra = {} },
  { id = "t-2", title = "done task",      status = "done",        closed = true,  project = "demo", priority = "normal", assignee = "dev",  created = "2026-12-20 09:00", updated = "2027-01-02 09:00", done = "2027-01-02 09:00", depends_on = {}, extra = {} },
  { id = "t-3", title = "staged task",    status = "in_progress", closed = false, project = "demo", priority = "high",   assignee = "dev",  created = "2027-01-02 09:00", updated = "2027-01-03 09:00", depends_on = {}, extra = { stage = { at = "review", since = "2027-01-03 09:00" } } },
  { id = "t-4", title = "depends task",   status = "open",        closed = false, project = "demo", priority = "normal", assignee = "dev2", created = "2027-01-02 10:00", updated = "2027-01-03 08:00", depends_on = {"t-1"}, extra = {} },
  { id = "t-5", title = "blocked task",   status = "blocked",     closed = false, project = "demo", priority = "high",   assignee = "dev",  created = "2027-01-01 10:00", updated = "2027-01-03 07:00", depends_on = {"t-3"}, extra = {} },
  { id = "t-6", title = "waiting task",   status = "open",        closed = false, project = "demo", priority = "normal", assignee = nil,   created = "2027-01-03 08:00", updated = "2027-01-03 08:30", depends_on = {}, extra = { waits = { by = "lead", what = "which way", ts = "2027-01-03 09:30" } } },
}

local EVENTS = (CASE and CASE.events) or {
  { ev = "add", id = "t-1", agent = "dev", ts = "2027-01-01 09:00", t = { id = "t-1", text = "open task" } },
  { ev = "add", id = "t-2", agent = "dev", ts = "2026-12-20 09:00", t = { id = "t-2", text = "done task" } },
  { ev = "set", id = "t-2", agent = "dev", ts = "2027-01-02 09:00", patch = { status = "done" } },
  { ev = "add", id = "t-3", agent = "dev", ts = "2027-01-02 09:00", t = { id = "t-3", text = "staged task" } },
  { ev = "add", id = "t-4", agent = "dev2", ts = "2027-01-02 10:00", t = { id = "t-4", text = "depends task" } },
  { ev = "add", id = "t-5", agent = "dev", ts = "2027-01-01 10:00", t = { id = "t-5", text = "blocked task" } },
  { ev = "add", id = "t-6", agent = "dev", ts = "2027-01-03 08:00", t = { id = "t-6", text = "waiting task" } },
}

local TAIL = (CASE and CASE.tail) or {
  { kind = "note", text = "a line of work", agent = "dev", ts = 1798900000 },
  { kind = "note", text = "another line", agent = "dev2", ts = 1798900500 },
}

local PRESENCE = (CASE and CASE.presence) or {
  { agent = "dev", state = "working", fresh = true, task_id = "t-1" },
}

local STORE = {}

function hub_room_events() return EVENTS end
function hub_tasks() return EVENTS end
function hub_journal_tail(room)
  if CASE and CASE.general and room == "!hub-general:hubd" then return CASE.general end
  return TAIL
end
function hub_presence() return PRESENCE end
function hub_laws() return (CASE and CASE.laws) or { "one law" } end
function hub_task_cards(_, fields)
  local open, items = 0, {}
  for _, c in ipairs(CARDS) do
    if not c.closed then open = open + 1 end
    local one = {}
    for k, v in pairs(c) do one[k] = v end
    one.extra = nil
    if CASE and CASE.old then
      one.review = nil
    elseif fields and c.extra then
      one.extra = {}
      for _, key in ipairs(fields) do one.extra[key] = c.extra[key] end
    end
    items[#items + 1] = one
  end
  return { total = #CARDS, open = open, items = items }
end
function hub_task_rows(_, _since, _keys)
  local open, items = 0, {}
  for _, c in ipairs(CARDS) do
    if not c.closed then open = open + 1 end
    items[#items + 1] = { id = c.id, project = c.project, status = c.status, closed = c.closed, created = c.created, done = c.done, updated = c.updated, priority = c.priority, assignee = c.assignee, depends_on = c.depends_on, extra = c.extra }
  end
  return { total = #CARDS, open = open, items = items }
end
function hub_task_card(id)
  for _, c in ipairs(CARDS) do if c.id == id then return c end end
  return nil
end
function hub_local_get(key) return STORE[key] end
function hub_local_set(key, value) STORE[key] = value return true end
function hub_files() return {} end
function hub_file_tail() return nil end
if CASE == nil or CASE.resources ~= nil then
  function hub_resources(_, opts)
    if CASE and CASE.resources then
      if CASE.resources.kinds then
        print("asked", tostring(opts and opts.around), tostring(opts and opts.depth), tostring(opts and opts.query))
      end
      return CASE.resources
    end
    return { total = 0, items = {}, edges = {} }
  end
end
