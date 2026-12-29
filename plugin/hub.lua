-- plugins/hub/hub.lua — the view over the node's hub state and the actions on it.
-- The host binds the hub_* natives to this node's hub directory at load time.
-- The hub is written only inside an action declared with writes = true; role
-- answers and ✅/❌ reactions leave through the host's hub_send outbox as typed
-- {kind, card, value} payloads, drained by the hub tick. The one state of the
-- plugin's own is how far the chat was read on this device (hub_local_*).
-- Widget names come exclusively from the vocabulary served by
-- hub_widgets_vocab(): a part with nothing to show is left out of the view, and
-- a part with content whose role the vocabulary lacks is served as HubFallback.

-- hub_plugin_overview:start
--   purpose: Aggregate the hub read surface for one project room: room count
--            with id=name list, that room's task-event count and journal-tail
--            length. Proof that the package module executed, plus a single
--            call a caller can render.
--   input:   room_id (string) — project room "!hub-<slug>:hubd".
--   output:  table { rooms: number, room_names: string, events: number,
--            tail: number }.
--   sideEffects: none (reads hub files through the hub_* natives only).
-- hub_plugin_overview:end
function hub_plugin_overview(room_id)
    local rooms = hub_rooms()
    local names = {}
    for i, r in ipairs(rooms) do
        names[i] = r.id .. "=" .. r.name
    end
    local events = hub_room_events(room_id or "")
    local tail = hub_journal_tail(room_id or "")
    return {
        rooms = #rooms,
        room_names = table.concat(names, ","),
        events = #events,
        tail = #tail,
    }
end

-- view_parts:start
--   purpose: The parts of the "HubWhole" view in display order: what happens
--            now first (open tasks, journal), the reference parts last. A role
--            is the semantic group of a vocabulary line (kanban/graph/...);
--            hub_widget_view maps each role to a widget name of the vocabulary
--            and to the data this read surface can supply. The kanban is two
--            parts, one per column, so the journal stands between them.
--   input:   none
--   output:  array of part names; ROLE_OF gives the role of a part that is not
--            its own role
--   sideEffects: none
-- view_parts:end
local VIEW_PARTS = {
    "open", "journal", "closed", "graph", "attempts",
    "morning", "whatsnew", "agenda", "thread", "presence", "laws", "tempo", "machines",
    "resources",
}
local ROLE_OF = { open = "kanban", closed = "kanban" }

-- The view shows who checked in during the last day.
local PRESENT_WITHIN_SECS = 24 * 60 * 60

-- fallback_widget:start
--   purpose: The one widget served for a part that cannot be drawn: it has
--            content but its role has no widget name in the vocabulary. Agreed
--            degradation path of the view.
--   input:   none
--   output:  widget name string
--   sideEffects: none
-- fallback_widget:end
local FALLBACK_WIDGET = "HubFallback"

-- A tapped card of the board calls this action for its task in full; the client
-- adds the card's id and the project.
local OPENS_CARD = { onOpen = { action = "task_get" } }

-- Parts whose role the host's vocabulary parser does not know (it marks them
-- "other"): their widget is found by name.
local OWN_WIDGET = { tempo = "TempoLine", machines = "MachinesPlate", resources = "ResourceMap" }

-- first_widget:start
--   purpose: The widget name the vocabulary assigns to a role (first name of
--            that role group); nil when the role has no names, so the caller
--            serves the fallback widget.
--   input:   vocabulary table from hub_widgets_vocab(), role string
--   output:  widget name string or nil
--   sideEffects: none
-- first_widget:end
local function first_widget(vocab, role)
    local names = vocab and vocab.by_role and vocab.by_role[role]
    if names and names[1] then
        return names[1]
    end
    return nil
end

-- The day a hub stamp falls on, as a count of days.
local function day_of(stamp)
    local y, m, d = tostring(stamp):match("^(%d%d%d%d)%-(%d%d)%-(%d%d)")
    if not y then
        return nil
    end
    y, m, d = tonumber(y), tonumber(m), tonumber(d)
    if m < 3 then
        y, m = y - 1, m + 12
    end
    return 365 * y + y // 4 - y // 100 + y // 400 + (153 * (m - 3) + 2) // 5 + d
end

-- A time of a hub line in minutes: "YYYY-MM-DD HH:MM" (or with a T), or unix
-- seconds or milliseconds.
local function minute_of(stamp)
    if type(stamp) == "number" then
        local seconds = stamp > 1e11 and stamp // 1000 or stamp
        return day_of("1970-01-01") * 1440 + math.floor(seconds / 60)
    end
    local day = day_of(stamp)
    local h, m = tostring(stamp):match("^%d+%-%d+%-%d+[ T](%d%d):(%d%d)")
    return day and day * 1440 + (tonumber(h) or 0) * 60 + (tonumber(m) or 0)
end

-- A word of the plugin in the languages it speaks: the app picks its own.
local function words(en, ru)
    return { en = en, ru = ru }
end

-- The words of what the board names beside its columns; the app has its own for a word not listed.
local PRIORITY_WORDS = {
    high = words("High", "\u{0412}\u{044B}\u{0441}\u{043E}\u{043A}\u{0438}\u{0439}"),
    med = words("Medium", "\u{0421}\u{0440}\u{0435}\u{0434}\u{043D}\u{0438}\u{0439}"),
    low = words("Low", "\u{041D}\u{0438}\u{0437}\u{043A}\u{0438}\u{0439}"),
}
local STATUS_WORDS = {
    blocked = words("Blocked", "\u{0417}\u{0430}\u{0431}\u{043B}\u{043E}\u{043A}\u{0438}\u{0440}\u{043E}\u{0432}\u{0430}\u{043D}\u{0430}"),
}
local KIND_WORDS = {
    task = words("task", "\u{0437}\u{0430}\u{0434}\u{0430}\u{0447}\u{0430}"),
    note = words("note", "\u{0437}\u{0430}\u{043C}\u{0435}\u{0442}\u{043A}\u{0430}"),
    decision = words("decision", "\u{0440}\u{0435}\u{0448}\u{0435}\u{043D}\u{0438}\u{0435}"),
    fact = words("fact", "\u{0444}\u{0430}\u{043A}\u{0442}"),
    lesson = words("lesson", "\u{0443}\u{0440}\u{043E}\u{043A}"),
    done = words("done", "\u{0441}\u{0434}\u{0435}\u{043B}\u{0430}\u{043D}\u{043E}"),
    blocked = words("blocked", "\u{0437}\u{0430}\u{0431}\u{043B}\u{043E}\u{043A}\u{0438}\u{0440}\u{043E}\u{0432}\u{0430}\u{043D}\u{043E}"),
    need = words("need", "\u{043D}\u{0443}\u{0436}\u{043D}\u{043E}"),
    verdict = words("verdict", "\u{0432}\u{0435}\u{0440}\u{0434}\u{0438}\u{043A}\u{0442}"),
    handoff = words("handoff", "\u{043F}\u{0435}\u{0440}\u{0435}\u{0434}\u{0430}\u{0447}\u{0430}"),
    broken = words("broken", "\u{0441}\u{043B}\u{043E}\u{043C}\u{0430}\u{043D}\u{043E}"),
    records = words("record", "\u{0440}\u{0435}\u{043A}\u{043E}\u{0440}\u{0434}"),
}

-- reviews:start
--   purpose: Where the external review of each task stands, for a host that
--            puts no review on the card. A "review" event of kind "need" opens
--            a round and names the projects; the latest "verdict" of each of
--            them after it is that project's word.
--   input:   task events from hub_tasks
--   output:  map task id -> { {project, said = "agree"|"object"|"pending"}... },
--            for the rounds that are not all agreed
--   sideEffects: none
-- reviews:end
local function reviews(events)
    local rounds = {}
    for i, ev in ipairs(events) do
        if ev.ev == "review" and type(ev.r) == "table" then
            rounds[#rounds + 1] = { ev = ev, at = minute_of(ev.ts) or 0, i = i }
        end
    end
    table.sort(rounds, function(a, b)
        if a.at ~= b.at then
            return a.at < b.at
        end
        return a.i < b.i
    end)
    local need, said = {}, {}
    for _, round in ipairs(rounds) do
        local id, r = round.ev.id, round.ev.r
        if r.kind == "need" then
            need[id] = not r.exempt and r.need or nil
            said[id] = {}
        elseif r.kind == "verdict" and r.project then
            said[id] = said[id] or {}
            said[id][r.project] = r.verdict
        end
    end
    local out = {}
    for id, projects in pairs(need) do
        local list, open = {}, false
        for i, project in ipairs(projects) do
            local verdict = said[id][project]
            verdict = (verdict == "agree" or verdict == "object") and verdict or "pending"
            list[i] = { project = project, said = verdict }
            open = open or verdict ~= "agree"
        end
        if open then
            out[id] = list
        end
    end
    return out
end

-- The board's columns, left to right; the app draws what is listed here. An
-- optional one is listed only when a card stands in it.
local BOARD = {
    { id = "open", title = words("Open", "\u{041E}\u{0442}\u{043A}\u{0440}\u{044B}\u{0442}\u{043E}") },
    { id = "work", title = words("In progress", "\u{0412} \u{0440}\u{0430}\u{0431}\u{043E}\u{0442}\u{0435}"), tone = "active" },
    { id = "review", title = words("Awaiting review", "\u{041E}\u{0436}\u{0438}\u{0434}\u{0430}\u{0435}\u{0442} \u{0440}\u{0435}\u{0432}\u{044C}\u{044E}"), tone = "wait" },
    { id = "ci", title = words("Awaiting build and tests", "\u{041E}\u{0436}\u{0438}\u{0434}\u{0430}\u{0435}\u{0442} \u{0441}\u{0431}\u{043E}\u{0440}\u{043A}\u{0438} \u{0438} \u{0442}\u{0435}\u{0441}\u{0442}\u{043E}\u{0432}"), tone = "wait" },
    { id = "merged", title = words("Merged, awaiting release", "\u{0412}\u{043B}\u{0438}\u{0442}\u{043E}, \u{0436}\u{0434}\u{0451}\u{0442} \u{0432}\u{044B}\u{043F}\u{0443}\u{0441}\u{043A}\u{0430}"), tone = "wait", optional = true },
    { id = "dep", title = words("Waits for another task", "\u{0416}\u{0434}\u{0451}\u{0442} \u{0434}\u{0440}\u{0443}\u{0433}\u{0443}\u{044E} \u{0437}\u{0430}\u{0434}\u{0430}\u{0447}\u{0443}"), optional = true },
    { id = "owner", title = words("Waits for you", "\u{0416}\u{0434}\u{0451}\u{0442} \u{0432}\u{0430}\u{0441}"), tone = "bad", optional = true },
    { id = "closed", title = words("Done", "\u{0421}\u{0434}\u{0435}\u{043B}\u{0430}\u{043D}\u{043E}"), tone = "done", done = true },
}

-- The fields of a task the board reads beyond a card's own: a host hands over
-- in `extra` only the ones asked for, and an older one none.
local CARD_FIELDS = { "stage", "waits", "prepared" }

local STAGE_COLUMN = { review = "review", ci = "ci", merged = "merged", work = "work" }

-- mark:start
--   purpose: One mark of a card: its words by language and its tone.
--   input:   English, Russian, tone or nil
--   output:  { text = {en, ru}, tone? }
--   sideEffects: none
-- mark:end
local function mark(en, ru, tone)
    return { text = words(en, ru), tone = tone }
end

-- waited:start
--   purpose: How long since a stamp, in words.
--   input:   stamp of the stage or stop, hub_now() stamp
--   output:  mark, or nil when either time is unreadable
--   sideEffects: none
-- waited:end
local function waited(since, now)
    local from, to = minute_of(since), minute_of(now)
    if not (from and to) then
        return nil
    end
    local min = math.max(0, math.floor(to - from))
    local n, en, ru = min, " min", " \u{043C}\u{0438}\u{043D}"
    if min >= 2880 then
        n, en, ru = math.floor(min / 1440), " d", " \u{0434}\u{043D}"
    elseif min >= 60 then
        n, en, ru = math.floor(min / 60), " h", " \u{0447}"
    end
    return mark("for " .. n .. en, n .. ru)
end

-- card_state:start
--   purpose: Which column an open card stands in and what it is marked with. A
--            stop (the owner, another task) takes the column and keeps the
--            stage's marks; without a stop the stage takes it.
--   input:   host card, busy flag, external review of the task, set of open
--            task ids, whether the hub prepares tasks at all, hub_now() stamp
--   output:  column id or nil (the first column), list of marks
--   sideEffects: none
-- card_state:end
local function card_state(c, busy, review, open_ids, prepares, now)
    local extra = type(c.extra) == "table" and c.extra or {}
    local stage = type(extra.stage) == "table" and extra.stage or nil
    local waits = type(extra.waits) == "table" and extra.waits or nil
    local marks = {}
    local column = stage and STAGE_COLUMN[stage.at]
    if not column and (busy or c.status == "in_progress") then
        column = "work"
    end
    local since = stage and stage.at ~= "work" and stage.since or nil
    if stage then
        if stage.state == "red" then
            marks[#marks + 1] = mark("build red", "\u{0441}\u{0431}\u{043E}\u{0440}\u{043A}\u{0430} \u{043A}\u{0440}\u{0430}\u{0441}\u{043D}\u{0430}\u{044F}", "bad")
        elseif stage.state == "returned" then
            marks[#marks + 1] = mark("returned", "\u{0432}\u{043E}\u{0437}\u{0432}\u{0440}\u{0430}\u{0449}\u{0435}\u{043D}\u{0430}", "warn")
        elseif stage.state == "queued" then
            marks[#marks + 1] = mark("queued", "\u{0432} \u{043E}\u{0447}\u{0435}\u{0440}\u{0435}\u{0434}\u{0438}", "wait")
        elseif stage.state == "running" then
            marks[#marks + 1] = mark("running", "\u{0438}\u{0434}\u{0451}\u{0442}", "wait")
        end
    end
    local blocking = {}
    for _, dep in ipairs(c.depends_on or {}) do
        if open_ids[tostring(dep)] then
            blocking[#blocking + 1] = "#" .. tostring(dep)
        end
    end
    if #blocking > 0 then
        local list = table.concat(blocking, ", ")
        column = "dep"
        marks[#marks + 1] = mark("waits for " .. list, "\u{0436}\u{0434}\u{0451}\u{0442} " .. list)
    end
    if waits and type(waits.what) == "string" then
        local by = tostring(waits.by or "?")
        column, since = "owner", waits.ts
        marks[#marks + 1] = mark(by .. " asks: " .. waits.what, by .. " \u{0441}\u{043F}\u{0440}\u{0430}\u{0448}\u{0438}\u{0432}\u{0430}\u{0435}\u{0442}: " .. waits.what, "warn")
    end
    marks[#marks + 1] = since and waited(since, now) or nil
    for _, one in ipairs(review or {}) do
        if one.said == "object" then
            marks[#marks + 1] = mark("External review: against " .. one.project, "\u{0412}\u{043D}\u{0435}\u{0448}\u{043D}\u{0435}\u{0435} \u{0440}\u{0435}\u{0432}\u{044C}\u{044E}: \u{043F}\u{0440}\u{043E}\u{0442}\u{0438}\u{0432} " .. one.project, "bad")
        elseif one.said == "pending" then
            marks[#marks + 1] = mark("External review: waits " .. one.project, "\u{0412}\u{043D}\u{0435}\u{0448}\u{043D}\u{0435}\u{0435} \u{0440}\u{0435}\u{0432}\u{044C}\u{044E}: \u{0436}\u{0434}\u{0451}\u{0442} " .. one.project, "warn")
        end
    end
    if prepares and extra.prepared == false then
        marks[#marks + 1] = mark("not prepared", "\u{043D}\u{0435} \u{043F}\u{043E}\u{0434}\u{0433}\u{043E}\u{0442}\u{043E}\u{0432}\u{043B}\u{0435}\u{043D}\u{0430}")
    end
    return column, marks
end

-- kanban_data:start
--   purpose: Kanban columns of the room's tasks; the host folds the events into
--            cards (add plus every later patch) and bounds them.
--   input:   hub_task_cards(room_id) -> { total, items }, hub_presence() rows,
--            reviews() of the events, hub_now() stamp
--   output:  table { tasks, columns: { open: {card...}, closed: {card...} },
--            board: { columns } }, card = { id, title, status, updated?,
--            priority?, assignee?, dep?, live?, column?, checks?, marks? };
--            live = a fresh presence row works on the task
--   sideEffects: none
-- kanban_data:end
local function kanban_data(cards, present, review, now)
    local busy = {}
    for _, p in ipairs(present) do
        if p.fresh and p.task_id and p.state ~= "waiting" and p.state ~= "exit" then
            busy[tostring(p.task_id)] = true
        end
    end
    local open_ids, prepares = {}, false
    for _, c in ipairs(cards.items) do
        if not c.closed then
            open_ids[tostring(c.id)] = true
            prepares = prepares or (type(c.extra) == "table" and c.extra.prepared == true)
        end
    end
    local columns, used = { open = {}, closed = {} }, {}
    for _, c in ipairs(cards.items) do
        local col = c.closed and columns.closed or columns.open
        local card = {
            id = c.id,
            title = c.title,
            priority = c.priority,
            assignee = c.assignee,
            dep = c.dep,
            status = c.status,
            updated = c.updated,
            live = busy[c.id],
            priorityWord = PRIORITY_WORDS[c.priority],
            statusWord = STATUS_WORDS[c.status],
        }
        if not c.closed then
            -- the host's card says the review where it can; its events are cut
            local external = c.review or review[c.id]
            local marks
            card.column, marks = card_state(c, busy[c.id], external, open_ids, prepares, now)
            used[card.column or "open"] = true
            if #marks > 0 then
                card.marks = marks
            end
            -- an app that draws no marks still shows the review ones
            if external then
                local checks = {}
                for i, one in ipairs(external) do
                    checks[i] = one.said
                end
                card.checks = checks
            end
        end
        col[#col + 1] = card
    end
    local board = {}
    for _, b in ipairs(BOARD) do
        if not b.optional or used[b.id] then
            board[#board + 1] = { id = b.id, title = b.title, tone = b.tone, done = b.done }
        end
    end
    return { tasks = cards.total, columns = columns, board = { columns = board } }
end

-- kanban_column:start
--   purpose: One column of the kanban as its own part.
--   input:   kanban_data() result, column name
--   output:  the part, or nil for an empty column
--   sideEffects: none
-- kanban_column:end
local function kanban_column(kanban, column)
    local cards = kanban.columns[column]
    if #cards == 0 then
        return nil
    end
    local part = { tasks = kanban.tasks, columns = { [column] = cards }, board = kanban.board }
    -- the board shows what is done; an older client folds the column as before
    if column == "closed" then
        part.collapsed = false
    end
    return part
end

-- graph_data:start
--   purpose: Task graph of the room: a node per task id and an edge for every
--            dependency a task event declares (depends_on), plus the length of
--            the longest dependency chain (critical path; 0 without edges).
--            Cycles are cut by a visiting set. "items" describes the nodes an
--            edge touches and "critical" names the tasks of the longest chain.
--   input:   task cards from hub_task_cards(room_id).items
--   output:  table { nodes: {id...}, edges: {{from, to}...}, critical_path: number,
--            items: {{id, title?, state}...}, critical: {id...} }
--   sideEffects: none
-- graph_data:end
local function graph_data(cards)
    local nodes, edges = {}, {}
    for _, card in ipairs(cards) do
        nodes[#nodes + 1] = card.id
        for _, dep in ipairs(card.depends_on or {}) do
            edges[#edges + 1] = { from = dep, to = card.id }
        end
    end
    local adj = {}
    for _, e in ipairs(edges) do
        adj[e.from] = adj[e.from] or {}
        adj[e.from][#adj[e.from] + 1] = e.to
    end
    local memo, visiting = {}, {}
    local function longest(n)
        if memo[n] then
            return memo[n]
        end
        if visiting[n] then
            return 0
        end
        visiting[n] = true
        local best = 0
        for _, m in ipairs(adj[n] or {}) do
            local d = longest(m)
            if d > best then
                best = d
            end
        end
        visiting[n] = nil
        memo[n] = best + 1
        return memo[n]
    end
    local critical = 0
    for _, n in ipairs(nodes) do
        local d = longest(n)
        if d > critical then
            critical = d
        end
    end
    local chain, items = {}, {}
    if #edges == 0 then
        critical = 0
    else
        local from, left = nodes, critical
        while left > 0 do
            local at
            for _, n in ipairs(from) do
                if longest(n) == left then
                    at = n
                    break
                end
            end
            if not at then
                break
            end
            chain[#chain + 1] = at
            from, left = adj[at] or {}, left - 1
        end
        local known = {}
        for _, card in ipairs(cards) do
            known[card.id] = card
        end
        local seen = {}
        for _, e in ipairs(edges) do
            for _, id in ipairs({ e.from, e.to }) do
                if not seen[id] then
                    seen[id] = true
                    local c = known[id]
                    items[#items + 1] = {
                        id = id,
                        title = c and c.title or nil,
                        state = c and (c.closed and "done" or c.status == "in_progress" and "work") or "open",
                    }
                end
            end
        end
    end
    return { nodes = nodes, edges = edges, critical_path = critical, items = items, critical = chain }
end

-- forecast:start
--   purpose: Kaplan-Meier life curve per project over tasks created in the last
--            60 days (closed = event, open = censored). Term is the REMAINING
--            days from now (or from as_of) for a task that already lived to age a:
--            likely = smallest t-a with S(t) <= S(a)*0.5, late S(a)*0.2. A curve
--            that never reaches a level gives nil (no term). A held task has no
--            term. With dependencies the term is max(own, deps); a cycle does not
--            hang. One curve function serves forecast and forecast_backtest.
--   input:   rows/cards, now stamp string
--   output:  { by = { [id] = { likely=days|nil, late=days|nil, held=bool,
--            no_term=bool } }, summary = { projects, with_term, no_term, held } }
--   sideEffects: none
-- forecast:end
local FORECAST_WINDOW = 60
local FORECAST_LIMITS = { { key = "likely", q = 0.5 }, { key = "late", q = 0.8 } }

function stamp_days(stamp)
  if type(stamp) == "number" then
    local sec = stamp > 1e11 and stamp // 1000 or stamp
    return sec / 86400
  end
  local day = day_of(stamp)
  if not day then return nil end
  local h, m = tostring(stamp):match("^%d+%-%d+%-%d+[ T](%d%d):(%d%d)")
  return day + ((tonumber(h) or 0) * 60 + (tonumber(m) or 0)) / 1440
end

local function card_project(c)
  local p = c.project or c.room or c.proj
  if type(p) == "string" and p ~= "" then return p end
  return "_"
end

local function is_held(c)
  if c.held == true then return true end
  local extra = type(c.extra) == "table" and c.extra or nil
  if not extra then return false end
  if extra.held == true then return true end
  local h = extra.hold
  if h == nil or h == false then return false end
  if type(h) == "table" then return next(h) ~= nil end
  return true
end

local function is_closed_card(c)
  return c.closed == true
end

-- The days a row was created and closed, read from its stamps once: a view asks
-- for them many times over thousands of rows.
local row_days = setmetatable({}, { __mode = "k" })
local function days_of(c)
  local d = row_days[c]
  if not d then
    d = { created = stamp_days(c.created), done = c.closed == true and c.done and stamp_days(c.done) or nil }
    row_days[c] = d
  end
  return d
end

-- The rows of every project, sorted out once per list of rows.
local project_rows = setmetatable({}, { __mode = "k" })
local function rows_of(cards, project)
  local all = project_rows[cards]
  if not all then
    all = {}
    for _, c in ipairs(cards) do
      local p = card_project(c)
      all[p] = all[p] or {}
      table.insert(all[p], c)
    end
    project_rows[cards] = all
  end
  return all[project] or {}
end

-- One KM curve: list of {t, S} at event times, built from lives { {t, ev_bool_or_1_0} }.
function km_curve(lives)
  local s = {}
  for _, v in ipairs(lives) do
    local ev = 0
    if v[2] == 1 or v[2] == true then ev = 1 end
    s[#s + 1] = { t = v[1], ev = ev }
  end
  table.sort(s, function(a, b) return a.t < b.t end)
  local left = #s
  local surv = 1.0
  local out = {}
  local i = 1
  while i <= #s do
    local t = s[i].t
    local d, c = 0, 0
    while i <= #s and s[i].t == t do
      if s[i].ev == 1 then d = d + 1 end
      c = c + 1
      i = i + 1
    end
    if d > 0 and left > 0 then
      surv = surv * (1 - d / left)
      out[#out + 1] = { t = t, S = surv }
    end
    left = left - c
  end
  return out
end

function km_quant(curve, age, q)
  local sa = 1.0
  for _, pt in ipairs(curve) do
    if pt.t <= age then sa = pt.S else break end
  end
  if sa <= 0 then return nil end
  local target = sa * (1 - q)
  for _, pt in ipairs(curve) do
    if pt.t > age and pt.S <= target + 1e-12 then
      return pt.t - age
    end
  end
  return nil
end

function lives_of(cards, project, as_of)
  local lives = {}
  for _, c in ipairs(rows_of(cards or {}, project)) do
    local d = days_of(c)
    if d.created and d.created < as_of and d.created > as_of - FORECAST_WINDOW then
      local was = d.done and d.done <= as_of
      lives[#lives + 1] = { math.max(0, (was and d.done or as_of) - d.created), was and 1 or 0 }
    end
  end
  return lives
end

function curve_of(cards, project, as_of)
  return km_curve(lives_of(cards, project, as_of))
end

function forecast_at(cards, _, as_of)
  local by, own, open_rows, curves, summary = {}, {}, {}, {}, { projects = 0, with_term = 0, no_term = 0, held = 0 }
  local function of_project(project)
    local known = curves[project]
    if not known then
      local curve = curve_of(cards, project, as_of)
      known = { curve = curve, most = km_quant(curve, 0, 0.8) }
      curves[project] = known
      summary.projects = summary.projects + 1
    end
    return known
  end
  -- What was open on the day looked from; only that has a term and is waited for.
  for _, c in ipairs(cards or {}) do
    local id, d = tostring(c.id or ""), days_of(c)
    local row = { held = is_held(c), no_term = true }
    if id ~= "" then by[id] = row end
    if id ~= "" and d.created and d.created <= as_of and (d.done and d.done > as_of or not is_closed_card(c)) then
      open_rows[id] = c
      if not row.held then
        local life, age = of_project(card_project(c)), as_of - d.created
        row.old = life.most ~= nil and age > life.most
        own[id] = { likely = km_quant(life.curve, age, 0.5), late = km_quant(life.curve, age, 0.8) }
      end
    end
  end
  -- The latest term of the task and of all it waits for, near and far; one of
  -- them without a term leaves none. Those of a circle wait for the same ones.
  local function term(id, which)
    local seen, queue, latest = { [id] = true }, { id }, 0
    while #queue > 0 do
      local at = table.remove(queue)
      local mine = own[at] and own[at][which]
      if not mine then return nil end
      latest = math.max(latest, mine)
      for _, dep in ipairs(open_rows[at].depends_on or {}) do
        local d = tostring(dep)
        if open_rows[d] and not seen[d] then
          seen[d] = true
          queue[#queue + 1] = d
        end
      end
    end
    return latest
  end
  for id in pairs(open_rows) do
    local row = by[id]
    row.likely, row.late = term(id, "likely"), term(id, "late")
    row.no_term = row.likely == nil and row.late == nil
    local kind = row.held and "held" or row.no_term and "no_term" or "with_term"
    summary[kind] = summary[kind] + 1
  end
  return { by = by, summary = summary }
end

function forecast(cards, now)
  local now_d = stamp_days(now)
  if not now_d then return { by = {}, summary = { projects = 0, with_term = 0, no_term = 0, held = 0 } } end
  return forecast_at(cards, now, now_d)
end

-- forecast_backtest:start
--   purpose: The same estimate made 14 days ago, checked against what happened.
--            Counted are tasks whose term (from as_of) has already come due by now.
--            Hit when closed no later than as_of + term.
--   input:   cards, now
--   output:  { as_of_days_ago=14, likely_hit, likely_total, late_hit, late_total }
--   sideEffects: none
-- forecast_backtest:end
function forecast_backtest(cards, now)
  local now_d = stamp_days(now)
  local ago = 14
  local res = { as_of_days_ago = ago, likely_hit = 0, likely_total = 0, late_hit = 0, late_total = 0 }
  if not now_d then return res end
  local as_of = now_d - ago
  local fc = forecast_at(cards, now, as_of)
  for _, c in ipairs(cards or {}) do
    local id = tostring(c.id or "")
    local row = fc.by[id]
    if row and not row.held then
      local created = days_of(c).created
      local done = days_of(c).done
      local closed = is_closed_card(c)
      if created and created < as_of and not (closed and done and done <= as_of) then
        local actual = (closed and done) and (done - created) or nil
        local age_as_of = as_of - created
        for _, lim in ipairs(FORECAST_LIMITS) do
          local v = row[lim.key]
          if v ~= nil and (as_of + v) <= now_d then
            res[lim.key .. "_total"] = res[lim.key .. "_total"] + 1
            if actual ~= nil and actual <= age_as_of + v then
              res[lim.key .. "_hit"] = res[lim.key .. "_hit"] + 1
            end
          end
        end
      end
    end
  end
  return res
end

-- depth_data:start
--   purpose: Depth of each task in the dependency chain (0 = no deps). Cycle-safe.
--   input:   cards
--   output:  map id -> depth
--   sideEffects: none
-- depth_data:end
local function depth_data(cards)
  local by = {}
  for _, c in ipairs(cards or {}) do by[tostring(c.id)] = c end
  local memo, visiting = {}, {}
  local function depth(id)
    if memo[id] ~= nil then return memo[id] end
    if visiting[id] then return 0 end
    visiting[id] = true
    local c = by[id]
    local d = 0
    if c then
      for _, dep in ipairs(c.depends_on or {}) do
        local dep_id = tostring(dep)
        if by[dep_id] then
          local dd = depth(dep_id)
          if dd + 1 > d then d = dd + 1 end
        end
      end
    end
    visiting[id] = nil
    memo[id] = d
    return d
  end
  for id, _ in pairs(by) do depth(id) end
  return memo
end

-- How the task map looks. The application only draws points, lines, planes and words on a canvas:
-- the view of it and, in map_widget, what stands under it are laid out here, so a change shows as
-- soon as the plugin is loaded again, with no build of the application.
local MAP_CAMERA = { yaw = 0.6, pitch = 0.4, zoom = 1, turn = true }
-- The height of the canvas in points; nil leaves it to the application.
local MAP_HEIGHT = nil
-- What the color of a point says, in the order of the legend.
local MAP_LEGEND = {
    { color = "acc", text = words("longest chain", "\u{0441}\u{0430}\u{043C}\u{0430}\u{044F} \u{0434}\u{043B}\u{0438}\u{043D}\u{043D}\u{0430}\u{044F} \u{0446}\u{0435}\u{043F}\u{043E}\u{0447}\u{043A}\u{0430}") },
    { color = "blue", text = words("in work", "\u{0432} \u{0440}\u{0430}\u{0431}\u{043E}\u{0442}\u{0435}") },
    { color = "violet", text = words("being checked", "\u{043D}\u{0430} \u{043F}\u{0440}\u{043E}\u{0432}\u{0435}\u{0440}\u{043A}\u{0435}") },
    { color = "amber", text = words("waits for something", "\u{0436}\u{0434}\u{0451}\u{0442}") },
    { color = "red", text = words("older than most get", "\u{0436}\u{0438}\u{0432}\u{0451}\u{0442} \u{0434}\u{043E}\u{043B}\u{044C}\u{0448}\u{0435} \u{0434}\u{0440}\u{0443}\u{0433}\u{0438}\u{0445}") },
    { color = "ink2", text = words("closed this week", "\u{0437}\u{0430}\u{043A}\u{0440}\u{044B}\u{0442}\u{0430} \u{0437}\u{0430} \u{043D}\u{0435}\u{0434}\u{0435}\u{043B}\u{044E}") },
    { color = "ink3", text = words("open or on hold", "\u{043E}\u{0442}\u{043A}\u{0440}\u{044B}\u{0442}\u{0430} \u{0438}\u{043B}\u{0438} \u{043D}\u{0430} \u{043F}\u{0430}\u{0443}\u{0437}\u{0435}") },
}

-- map_scene:start
--   purpose: 3D task map (Scene contract): points per task, dependency lines,
--            "today" plane, critical chain in acc, lane and date words, summary.
--            Uses hub_task_rows-shaped rows. No hub_task_rows -> no map (handled by caller).
--   input:   rows, now, opts { project? = room project slug or nil for whole-hub }
--   output:  Scene widget data table
--   sideEffects: may call hub_task_card for titles of shown points only
-- map_scene:end
local MAP_MAX_POINTS = 300
-- A text no longer than so many bytes, cut between letters.
local function cut(text, bytes)
  if #text <= bytes + 3 then return text end
  local last = bytes
  while last > 0 and (text:byte(last + 1) & 0xC0) == 0x80 do last = last - 1 end
  return text:sub(1, last) .. "\u{2026}"
end
local MAP_CLOSED_DAYS = 7
-- Days for a reader: whole ones, and "less than one" as such.
local function in_days(d) return d < 1 and "<1" or tostring(math.floor(d + 0.5)) end
local function share(part, all) return all > 0 and string.format("%d%%", math.floor(100 * part / all + 0.5)) or "\u{2014}" end

-- The first day of the month three months back: the forecast reads the tasks of
-- 60 days, and its check does so from a day two weeks ago.
local function rows_since(now)
  local y, m = tostring(now):match("^(%d+)%-(%d+)")
  if not y then return "1970-01-01 00:00" end
  local months = tonumber(y) * 12 + tonumber(m) - 4
  return string.format("%04d-%02d-01 00:00", months // 12, months % 12 + 1)
end

function map_scene(rows, now, opts)
  opts = opts or {}
  local now_d = stamp_days(now) or 0
  local fc = forecast(rows, now)
  local bt = forecast_backtest(rows, now)
  local closed_count = 0
  local open_count = 0
  for _, c in ipairs(rows or {}) do if is_closed_card(c) then closed_count = closed_count + 1 else open_count = open_count + 1 end end
  local by_id = {}
  local open_ids = {}
  for _, c in ipairs(rows or {}) do
    local id = tostring(c.id or "")
    if id ~= "" then by_id[id] = c; if not is_closed_card(c) then open_ids[id] = true end end
  end
  local rdep = {}
  for _, c in ipairs(rows or {}) do
    local id = tostring(c.id or "")
    for _, dep in ipairs(c.depends_on or {}) do
      local d = tostring(dep)
      rdep[d] = rdep[d] or {}
      rdep[d][#rdep[d] + 1] = id
    end
  end

  local selected = {}
  local selected_set = {}
  local function add(c)
    local id = tostring(c.id)
    if id == "" or selected_set[id] then return end
    selected_set[id] = true
    selected[#selected + 1] = c
  end
  for _, c in ipairs(rows or {}) do
    local id = tostring(c.id or "")
    if id ~= "" then
      local closed = is_closed_card(c)
      local has_dep = type(c.depends_on) == "table" and #c.depends_on > 0
      local depended = rdep[id] and #rdep[id] > 0
      local in_progress = (c.status == "in_progress") or (c.status == "work")
      local high = c.priority == "high" or c.importance == "high"
      local include = false
      if not closed then
        if has_dep or depended or in_progress or high then include = true end
      else
        local done = days_of(c).done
        local recent = done and (now_d - done) <= MAP_CLOSED_DAYS and (now_d - done) >= 0
        local linked_to_open = false
        if recent then
          for _, dep in ipairs(c.depends_on or {}) do if open_ids[tostring(dep)] then linked_to_open = true break end end
          if not linked_to_open then
            for _, rid in ipairs(rdep[id] or {}) do if open_ids[rid] then linked_to_open = true break end end
          end
        end
        if recent and linked_to_open then include = true end
      end
      if include then add(c) end
    end
  end

  local total_selected = #selected
  local overflow = 0
  if #selected > MAP_MAX_POINTS then
    table.sort(selected, function(a, b)
      local ao = is_closed_card(a) and 1 or 0
      local bo = is_closed_card(b) and 1 or 0
      if ao ~= bo then return ao < bo end
      local ah = (a.priority == "high" or a.importance == "high") and 1 or 0
      local bh = (b.priority == "high" or b.importance == "high") and 1 or 0
      if ah ~= bh then return ah > bh end
      return tostring(a.id) < tostring(b.id)
    end)
    overflow = #selected - MAP_MAX_POINTS
    local trimmed = {}
    for i = 1, MAP_MAX_POINTS do trimmed[i] = selected[i] end
    selected = trimmed
    selected_set = {}
    for _, c in ipairs(selected) do selected_set[tostring(c.id)] = true end
  end

  local depths = depth_data(selected)
  -- lane key: whole hub => project, single project => assignee
  local single_project = opts.project and opts.project ~= "" and opts.project ~= "!hubd-hub:hubd"
  local lane_key = function(c)
    if single_project then
      local a = c.assignee
      if type(a) == "string" and a ~= "" then return a end
      return words("unassigned", "\u{0431}\u{0435}\u{0437} \u{0438}\u{0441}\u{043F}\u{043E}\u{043B}\u{043D}\u{0438}\u{0442}\u{0435}\u{043B}\u{044F}")
    end
    return card_project(c)
  end
  local proj_lane = {}
  local lane_names = {}
  local lane_n = 0
  for _, c in ipairs(selected) do
    local p = lane_key(c)
    local k = type(p) == "table" and (p.en or "") or tostring(p)
    if proj_lane[k] == nil then
      lane_n = lane_n + 1
      proj_lane[k] = lane_n
      lane_names[lane_n] = p
    end
  end

  local crit = graph_data(selected)
  local crit_set = {}
  for _, id in ipairs(crit.critical or {}) do crit_set[tostring(id)] = true end

  local points, lines, texts = {}, {}, {}
  local no_term_count = 0
  local max_term = 0
  for _, c in ipairs(selected) do
    local id = tostring(c.id)
    local f = fc.by[id] or {}
    if not is_held(c) and not is_closed_card(c) then
      local m = f.late or f.likely
      if m and m > max_term then max_term = m end
    end
  end
  local no_term_x = max_term + 2

  local function lane_z(c)
    local p = lane_key(c)
    local k = type(p) == "table" and (p.en or "") or tostring(p)
    return ((proj_lane[k] or 1) - 1) * 2
  end

  for _, c in ipairs(selected) do
    local id = tostring(c.id)
    local f = fc.by[id] or {}
    local held = f.held or is_held(c)
    local closed = is_closed_card(c)
    local z = lane_z(c)
    local y = (depths[id] or 0) * 1.5
    local x
    local no_term = false
    if held then
      x = no_term_x
      no_term = true
    elseif closed then
      local done = days_of(c).done
      x = done and (done - now_d) or 0
    elseif f.likely ~= nil then
      x = f.likely
    elseif f.late ~= nil then
      x = f.late
    else
      x = no_term_x
      no_term = true
    end
    if no_term then no_term_count = no_term_count + 1 end

    local color = "ink3"
    if crit_set[id] then color = "acc"
    elseif held then color = "ink3"
    elseif closed then color = "ink2"
    elseif c.status == "blocked" then color = "amber"
    elseif c.status == "in_progress" or c.status == "work" then color = "blue"
    else
      local extra = type(c.extra) == "table" and c.extra or {}
      local stage = type(extra.stage) == "table" and extra.stage or nil
      local waits = type(extra.waits) == "table" and extra.waits or nil
      if waits and type(waits.what) == "string" then color = "amber"
      elseif stage and (stage.at == "review" or stage.at == "ci" or stage.at == "merged") then color = "violet"
      elseif stage and stage.state == "red" then color = "red"
      else color = "ink3" end
    end
    if color ~= "acc" and not closed and not held and f.old then color = "red" end

    local shape = "ball"
    if held then shape = "box"
    elseif closed then shape = "ring" end

    local title = c.title or c.text
    if (type(title) ~= "string" or title == "") and type(hub_task_card) == "function" then
      local card = hub_task_card(id)
      if type(card) == "table" then title = card.title or card.text end
    end
    if type(title) ~= "string" or title == "" then title = id end
    local label = cut(title, 57)

    local note_parts = {}
    if held then note_parts[1] = words("on hold", "\u{043D}\u{0430} \u{043F}\u{0430}\u{0443}\u{0437}\u{0435}") end
    if f.likely ~= nil then
      local d = in_days(f.likely)
      note_parts[#note_parts+1] = words("likely in " .. d .. " d", "\u{0441}\u{043A}\u{043E}\u{0440}\u{0435}\u{0435} \u{0432}\u{0441}\u{0435}\u{0433}\u{043E} \u{0447}\u{0435}\u{0440}\u{0435}\u{0437} " .. d .. " \u{0434}\u{043D}.")
    end
    if f.late ~= nil then
      local d = in_days(f.late)
      note_parts[#note_parts+1] = words("no later than " .. d .. " d", "\u{043D}\u{0435} \u{043F}\u{043E}\u{0437}\u{0436}\u{0435} " .. d .. " \u{0434}\u{043D}.")
    end
    if no_term and not held then note_parts[1] = words("no term", "\u{0441}\u{0440}\u{043E}\u{043A}\u{0430} \u{043D}\u{0435}\u{0442}") end
    local note = nil
    if #note_parts == 1 then note = note_parts[1]
    elseif #note_parts > 1 then
      local en, ru = {}, {}
      for _, p in ipairs(note_parts) do en[#en+1] = p.en; ru[#ru+1] = p.ru end
      note = { en = table.concat(en, ", "), ru = table.concat(ru, ", ") }
    end

    -- a point of an open or held task gives way to a colored one for the room of its words
    local rank = color ~= "ink3" and 1 or 0
    points[#points + 1] = { id = id, at = { x, y, z }, size = 1, shape = shape, color = color, rank = rank, label = label, note = note }

    if not held and not closed and f.likely ~= nil and f.late ~= nil and f.late > f.likely then
      lines[#lines + 1] = { from = id, to = { f.late, y, z }, color = color, width = 1, dash = true }
    end
    for _, dep in ipairs(c.depends_on or {}) do
      local ds = tostring(dep)
      if selected_set[ds] then
        lines[#lines + 1] = { from = ds, to = id, color = "ink3", width = 1, dash = false, arrow = true }
      end
    end
  end

  local max_y, min_x, max_x = 1, 0, no_term_x
  for _, p in ipairs(points) do
    if p.at[2] > max_y then max_y = p.at[2] end
    if p.at[1] < min_x then min_x = p.at[1] end
    if p.at[1] > max_x then max_x = p.at[1] end
  end
  local max_z = math.max(2, (math.max(1, lane_n) - 1) * 2)
  local planes = { { corners = { {0, -0.5, -1}, {0, max_y + 1.5, -1}, {0, max_y + 1.5, max_z + 1}, {0, -0.5, max_z + 1} }, color = "acc", fade = 0.08, label = words("today", "\u{0441}\u{0435}\u{0433}\u{043E}\u{0434}\u{043D}\u{044F}") } }

  -- lane labels
  for i = 1, lane_n do
    local name = lane_names[i]
    local label = name
    if type(name) ~= "table" then label = tostring(name) end
    texts[#texts + 1] = { at = { min_x, -0.8, (i - 1) * 2 }, text = label, color = "ink2", size = 1 }
  end
  -- x axis labels
  local x_marks = { { x = 0, en = "today", ru = "\u{0441}\u{0435}\u{0433}\u{043E}\u{0434}\u{043D}\u{044F}" } }
  local step = 7
  for w = 1, 8 do
    local xv = w * step
    if xv < max_x - 1 then x_marks[#x_marks + 1] = { x = xv, en = "+" .. xv .. " d", ru = "+" .. xv .. " \u{0434}\u{043D}." } end
  end
  for w = 1, 4 do
    local xv = -w * step
    if xv > min_x + 1 then x_marks[#x_marks + 1] = { x = xv, en = xv .. " d", ru = xv .. " \u{0434}\u{043D}." } end
  end
  if no_term_count > 0 then
    x_marks[#x_marks + 1] = { x = no_term_x, en = "no term", ru = "\u{0441}\u{0440}\u{043E}\u{043A}\u{0430} \u{043D}\u{0435}\u{0442}" }
  end
  for _, m in ipairs(x_marks) do
    texts[#texts + 1] = { at = { m.x, max_y + 1.2, -0.5 }, text = { en = m.en, ru = m.ru }, color = "ink3", size = 1 }
  end

  local likely, late = share(bt.likely_hit, bt.likely_total), share(bt.late_hit, bt.late_total)
  local summary = {
    en = string.format("%d tasks, %d on the map, %d of them without a term. The forecast of two weeks ago came true: \"likely\" for %s, \"no later than\" for %s.",
      open_count, #points, no_term_count, likely, late),
    ru = string.format("\u{041E}\u{0442}\u{043A}\u{0440}\u{044B}\u{0442}\u{044B}\u{0445} \u{0437}\u{0430}\u{0434}\u{0430}\u{0447} %d, \u{043D}\u{0430} \u{043A}\u{0430}\u{0440}\u{0442}\u{0435} %d, \u{0438}\u{0437} \u{043D}\u{0438}\u{0445} \u{0431}\u{0435}\u{0437} \u{0441}\u{0440}\u{043E}\u{043A}\u{0430} %d. \u{041F}\u{0440}\u{043E}\u{0433}\u{043D}\u{043E}\u{0437} \u{0434}\u{0432}\u{0443}\u{0445}\u{043D}\u{0435}\u{0434}\u{0435}\u{043B}\u{044C}\u{043D}\u{043E}\u{0439} \u{0434}\u{0430}\u{0432}\u{043D}\u{043E}\u{0441}\u{0442}\u{0438} \u{0441}\u{0431}\u{044B}\u{043B}\u{0441}\u{044F}: \u{00AB}\u{0441}\u{043A}\u{043E}\u{0440}\u{0435}\u{0435} \u{0432}\u{0441}\u{0435}\u{0433}\u{043E}\u{00BB} \u{2014} %s, \u{00AB}\u{043D}\u{0435} \u{043F}\u{043E}\u{0437}\u{0436}\u{0435}\u{00BB} \u{2014} %s.",
      open_count, #points, no_term_count, likely, late),
  }
  if overflow > 0 then
    summary.en = summary.en .. string.format(" %d more did not fit.", overflow)
    summary.ru = summary.ru .. string.format(" \u{0415}\u{0449}\u{0451} %d \u{043D}\u{0435} \u{043F}\u{043E}\u{043C}\u{0435}\u{0441}\u{0442}\u{0438}\u{043B}\u{0438}\u{0441}\u{044C}.", overflow)
  end

  -- the application puts its camera back only for another key: an edited MAP_CAMERA is one
  local camera = { key = string.format("%g %g %g", MAP_CAMERA.yaw, MAP_CAMERA.pitch, MAP_CAMERA.zoom) }
  for k, v in pairs(MAP_CAMERA) do camera[k] = v end

  return { points = points, lines = lines, planes = planes, texts = texts, camera = camera, height = MAP_HEIGHT, summary = summary }
end

-- Flat or in volume, as this device chose last.
local MAP_VIEW_KEY = "map-view"
local function keeps_map_view()
  return hub_local_get and hub_local_set and true or false
end

-- map_widget:start
--   purpose: The map tab: the canvas and, under it, what the application does not draw itself:
--            the choice of flat or volume (when the host keeps it), the legend of the colors and
--            the list of the points.
--   input:   scene from map_scene
--   output:  a view entry, a Column with role "scene" in the tab "map"
--   sideEffects: none
-- map_widget:end
local function map_widget(scene)
  local children = { { type = "Scene", data = scene, on = OPENS_CARD } }
  if keeps_map_view() then
    local kept = hub_local_get(MAP_VIEW_KEY)
    -- nothing chosen: the application follows the system's setting of motion
    if kept == "flat" then scene.camera.flat = true
    elseif kept == "volume" then scene.camera.flat = false end
    -- one button, named after the other way of drawing
    local flat = scene.camera.flat == true
    children[#children + 1] = { type = "Row", data = { gap = 12, children = {
      { type = "Button", data = { text = flat and words("Volume", "\u{041E}\u{0431}\u{044A}\u{0451}\u{043C}")
          or words("Flat", "\u{041F}\u{043B}\u{043E}\u{0441}\u{043A}\u{043E}") },
        on = { onTap = { action = "map_view", args = { flat = not flat } } } },
    } } }
  end
  local dots = {}
  for i, item in ipairs(MAP_LEGEND) do
    dots[i] = { type = "Dot", data = { color = item.color, text = item.text } }
  end
  local rows = {}
  for i, p in ipairs(scene.points) do
    rows[i] = { type = "ListRow", data = { title = p.label, note = p.note },
                on = { onTap = { action = "task_get", args = { id = p.id } } } }
  end
  -- no empty lists: a host may pass one on as an object, and that is no list of widgets
  if #dots > 0 then children[#children + 1] = { type = "Row", data = { gap = 10, children = dots } } end
  if #rows > 0 then children[#children + 1] = { type = "Column", data = { gap = 0, children = rows } } end
  return { type = "Column", role = "scene", tab = "map", data = { gap = 6, children = children } }
end


-- journal_rows:start
--   purpose: Journal lines as the client's JournalRow reads them: kind, text and
--            either time (a ready string) or ts (unix seconds; hub numeric
--            stamps are milliseconds).
--   input:   journal tail from hub_journal_tail(room_id)
--   output:  array of rows
--   sideEffects: none
-- journal_rows:end
local function journal_rows(tail)
    local rows = {}
    for _, line in ipairs(tail) do
        local row = { kind = line.kind or "note", text = line.text or "", agent = line.agent }
        row.kindWord = KIND_WORDS[row.kind]
        if type(line.ts) == "string" then
            row.time = line.ts
        elseif type(line.ts) == "number" then
            row.ts = line.ts > 1e11 and math.floor(line.ts / 1000) or line.ts
        end
        rows[#rows + 1] = row
    end
    return rows
end

-- journal_data:start
--   purpose: Journal part of the view: the rows of the tail, with their number.
--   input:   journal tail from hub_journal_tail(room_id)
--   output:  table { lines: number, entries: {row...} }
--   sideEffects: none
-- journal_data:end
local function journal_data(tail)
    local rows = journal_rows(tail)
    return { lines = #rows, entries = rows }
end

-- people_data:start
--   purpose: Presence part of the view as the client reads it.
--   input:   hub_presence() rows
--   output:  array of { name, note?, state? }
--   sideEffects: none
-- people_data:end
local function people_data(rows)
    local people = {}
    for _, p in ipairs(rows) do
        people[#people + 1] = { name = p.agent or p.name, note = p.status or p.note, state = p.state }
    end
    return people
end

-- digest_data:start
--   purpose: Morning/whatsnew part of the view: journal rows from the read
--            tail plus a per-kind count sparkline, so both digest roles can
--            render through the vocabulary's row and metric widgets. Shapes
--            read data only — no hub logic lives in the widgets.
--   input:   journal tail from hub_journal_tail(room_id)
--   output:  table { rows = {line...}, metrics = {{label, values}...} }
--   sideEffects: none (reads the tail value only; writes nothing)
-- digest_data:end
local function digest_data(tail)
    local counts, order = {}, {}
    for _, line in ipairs(tail) do
        local kind = (type(line) == "table" and line.kind) or "note"
        if counts[kind] == nil then
            order[#order + 1] = kind
        end
        counts[kind] = (counts[kind] or 0) + 1
    end
    local metrics = {}
    for _, kind in ipairs(order) do
        metrics[#metrics + 1] = { label = kind, values = { counts[kind] } }
    end
    return { rows = journal_rows(tail), metrics = metrics }
end

-- attempts_data:start
--   purpose: Attempts part of the view: task events and journal lines that
--            carry an attempt (kind/ev "attempt"), in read order.
--   input:   task events, journal tail
--   output:  table { n: number, attempts: {entry...} }
--   sideEffects: none
-- attempts_data:end
local function attempts_data(events, tail)
    local out = {}
    for _, ev in ipairs(events) do
        if ev.kind == "attempt" or ev.ev == "attempt" then
            out[#out + 1] = ev
        end
    end
    for _, line in ipairs(tail) do
        if line.kind == "attempt" then
            out[#out + 1] = line
        end
    end
    return { n = #out, attempts = out }
end

-- sender_signature:start
--   purpose: Normalise the agent signature of one hub event. The writer stamps
--            the sender as agent (older/other lines use by or sender); the card
--            shows that signature on the root and on every answer. Returns a
--            shallow copy of the event with a uniform `sender` field; the input
--            table is not mutated and no hub data is written.
--   input:   one event table from hub_tasks / hub_room_events
--   output:  event copy carrying sender = agent or by or sender or user_id
--            (nil when the line has no sender field)
--   sideEffects: none (in-memory copy only; reads no files, writes no hub data)
-- sender_signature:end
local function sender_signature(ev)
    local row = {}
    for k, v in pairs(ev) do
        row[k] = v
    end
    row.sender = ev.agent or ev.by or ev.sender or ev.user_id
    return row
end

-- card_data:start
--   purpose: Card (task thread) part of the view: one card per task root in the
--            task event stream. Events are grouped by task id (an answer line
--            may reference the root through `task`); the first add/create/open
--            event — or the first seen event when the stream starts mid-task —
--            is the root, and every later event on that task is an answer.
--            Root and answers keep their fields and carry the sender signature.
--            Read-only aggregation of the hub_tasks / hub_room_events surface.
--   input:   task events from hub_tasks(room_id) (array of event tables)
--   output:  table { n = <cards>, cards = { { id, root, answers, n_answers } } };
--            root and answers are signed event copies; an empty stream gives
--            n = 0 and cards = {}.
--   sideEffects: none (reads hub files through the hub_* natives only)
-- card_data:end
local function card_data(events)
    local order, cards = {}, {}
    for _, ev in ipairs(events) do
        if type(ev) == "table" then
            local key = ev.id or ev.task
            if type(key) == "string" and key ~= "" then
                local card = cards[key]
                if card == nil then
                    card = { id = key, root = nil, answers = {}, n_answers = 0, count = 0 }
                    cards[key] = card
                    order[#order + 1] = key
                end
                card.count = card.count + 1
                local is_add = ev.ev == "add" or ev.ev == "create"
                    or ev.ev == "open" or ev.ev == "reopen"
                if card.root == nil and (is_add or card.count == 1) then
                    card.root = sender_signature(ev)
                else
                    card.answers[#card.answers + 1] = sender_signature(ev)
                    card.n_answers = card.n_answers + 1
                end
            end
        end
    end
    local list = {}
    for _, key in ipairs(order) do
        local c = cards[key]
        list[#list + 1] = {
            id = c.id,
            root = c.root,
            answers = c.answers,
            n_answers = c.n_answers,
        }
    end
    return { n = #list, cards = list }
end

-- filled:start
--   purpose: A part is in the view only when it has something to show; the
--            client would otherwise draw a dash or a bare heading.
--   input:   the list the part is made of, the part
--   output:  the part, or nil for an empty list
--   sideEffects: none
-- filled:end
local function filled(list, part)
    if #list == 0 then
        return nil
    end
    return part
end

-- The graph is in the view only when some task waits for another.
local function graph_part(cards)
    local graph = graph_data(cards)
    return filled(graph.edges, graph)
end

-- chat: the queue named after a project, shown as a conversation. Every project
-- has one when the host lets the plugin reach the files. A queue that
-- subscriber-roles.json lists is read by every reader of it; any other queue
-- gives a message to one reader.
local CHAT_MESSAGES = 200
local CHAT_TAIL_BYTES = 64 * 1024
local CHAT_TEXT_CHARS = 4000
local CHAT_TEXT_BYTES = 16384 -- the hub's own limit for one message
local DOT = " \u{B7} "
local BLOCK_START = "^## %d%d%d%d%-%d%d%-%d%d %d%d:%d%d \u{B7} from "

local function chat_host()
    return hub_files and hub_file_tail and hub_file_append and hub_local_get and hub_local_set and true or false
end

-- name_list:start
--   purpose: A list of names the hub keeps as a JSON array of strings.
--   input:   path inside the hub
--   output:  array of names, empty without the file
--   sideEffects: none
-- name_list:end
local function name_list(path)
    local got = hub_file_tail(path, CHAT_TAIL_BYTES)
    local list = {}
    if got and got.text:match("^%s*%[") then
        for name in got.text:gmatch('"([^"\\\n]+)"') do
            list[#list + 1] = name
        end
    end
    return list
end

local function chat_project(project)
    return chat_host() and project and project:match("^%w[%w_-]*$") and true or false
end

-- The name this device writes under.
local function chat_name()
    return name_list("owner-roles.json")[1] or hub_node()
end

-- block_header:start
--   purpose: A line as the header of a queue block, the way hubd reads one:
--            "## <ts> · from <who>[ · id <id>][ · task #<ids>]", matched whole.
--   input:   one line
--   output:  { ts, from, id?, task? } or nil
--   sideEffects: none
-- block_header:end
local function block_header(line)
    local ts, rest = line:match("^## (%d%d%d%d%-%d%d%-%d%d %d%d:%d%d) \u{B7} from (.+)$")
    if not ts then
        return nil
    end
    local at = rest:find(DOT, 1, true)
    local head = { ts = ts, from = at and rest:sub(1, at - 1) or rest }
    if head.from:find("\u{B7}", 1, true) then
        return nil
    end
    if at then
        rest = rest:sub(at + #DOT)
        local id, after = rest:match("^id ([%l%d_-]+)(.*)$")
        if id and (id:match("^%d+$") or id:match("^[%l%d_-]+%-%d+$")) then
            head.id, rest = id, after
            if rest ~= "" then
                if rest:sub(1, #DOT) ~= DOT then
                    return nil
                end
                rest = rest:sub(#DOT + 1)
            end
        end
        if rest ~= "" then
            head.task = rest:match("^task #(.+)$")
            if not head.task then
                return nil
            end
        end
    end
    return head
end

-- queue_blocks:start
--   purpose: The blocks of the tail of one queue file. Text before the first
--            header (a block the tail cut) is left out.
--   input:   file name, hub_file_tail() result
--   output:  array of { ts, from, id, task?, text, at, pos } in file order. A
--            bare number is an id of its own file only, and a block without an
--            id is named by its place in the file.
--   sideEffects: none
-- queue_blocks:end
local function queue_blocks(file, got)
    local text, blocks, open = got.text, {}, nil
    local epoch = minute_of("1970-01-01")
    local function close(upto)
        if open then
            open.text = text:sub(open.body, upto):gsub("\r", ""):gsub("^\n+", ""):gsub("%s+$", "")
            blocks[#blocks + 1], open = open, nil
        end
    end
    local pos = 1
    while pos <= #text do
        local stop = text:find("\n", pos, true) or #text + 1
        local head = block_header((text:sub(pos, stop - 1):gsub("\r$", "")))
        if head then
            close(pos - 1)
            head.pos = (got.from or 0) + pos - 1
            head.body = stop + 1
            head.at = (minute_of(head.ts) - epoch) * 60
            if not head.id then
                head.id = file .. "@" .. head.pos
            elseif head.id:match("^%d+$") then
                head.id = file .. ":" .. head.id
            end
            open = head
        end
        pos = stop + 1
    end
    close(#text)
    return blocks
end

local function sorted_keys(map)
    local keys = {}
    for key in pairs(map) do
        keys[#keys + 1] = key
    end
    table.sort(keys)
    return keys
end

-- archived_segments:start
--   purpose: A queue file that was read through and grew past its size moves to
--            queues/archive/ under the same name, later ones with a number. The
--            newest such segment of each of the project's queue files.
--   input:   project slug
--   output:  array of { name, key } in key order: the file in the archive and
--            the queue file it was
--   sideEffects: none
-- archived_segments:end
local function archived_segments(project)
    local newest = {}
    for _, f in ipairs(hub_files("queues/archive")) do
        local stem = f.name:match("^(.+)%.queue%.md$")
        if stem then
            local base, n = stem:match("^(.-)%.(%d+)$")
            if not base then
                base, n = stem, "1"
            end
            if base == project or base:match("^([^.]+)%.[^.]+$") == project then
                local key = base .. ".queue.md"
                if not newest[key] or tonumber(n) > newest[key].n then
                    newest[key] = { name = f.name, key = key, n = tonumber(n) }
                end
            end
        end
    end
    local out = {}
    for _, key in ipairs(sorted_keys(newest)) do
        out[#out + 1] = newest[key]
    end
    return out
end

-- chat_read:start
--   purpose: The conversation of a project: the tails of its queue files and of
--            their newest archived segments, one per writing machine, merged by time (file order within a minute),
--            a block id once, the last CHAT_MESSAGES.
--   input:   project slug
--   output:  messages; map file -> its blocks; set of role names seen (queue
--            file names and authors)
--   sideEffects: none
-- chat_read:end
local function chat_read(project)
    local all, files, roles = {}, {}, {}
    local names = {}
    for _, f in ipairs(hub_files("queues")) do
        local role = f.name:match("^([^.]+)%.queue%.md$") or f.name:match("^([^.]+)%.[^.]+%.queue%.md$")
        if role then
            roles[role] = true
            if role == project then
                names[#names + 1] = f.name
            end
        end
    end
    table.sort(names)
    local order = 0
    -- "key" is the queue file a segment was written as: the read mark is per
    -- queue file, and a rotation must not turn read messages unread
    local function take(path, key)
        local got = hub_file_tail("queues/" .. path, CHAT_TAIL_BYTES)
        if not got then
            return
        end
        order = order + 1
        files[key] = files[key] or {}
        for _, b in ipairs(queue_blocks(path, got)) do
            b.order, b.file = order, key
            files[key][#files[key] + 1] = b
            all[#all + 1] = b
            roles[b.from] = true
        end
    end
    for _, seg in ipairs(archived_segments(project)) do
        take("archive/" .. seg.name, seg.key)
    end
    for _, name in ipairs(names) do
        take(name, name)
    end
    table.sort(all, function(a, b)
        if a.at ~= b.at then
            return a.at < b.at
        end
        if a.order ~= b.order then
            return a.order < b.order
        end
        return a.pos < b.pos
    end)
    local once, seen = {}, {}
    for _, b in ipairs(all) do
        if not seen[b.id] then
            seen[b.id] = true
            once[#once + 1] = b
        end
    end
    local last = {}
    for i = math.max(1, #once - CHAT_MESSAGES + 1), #once do
        last[#last + 1] = once[i]
    end
    return last, files, roles
end

-- The read mark: the time of the first showing and, per queue file, the newest
-- minute read with the ids of that minute. Per file, because a machine's file
-- can arrive late with messages older than what another machine already showed.
-- As text: "<since>;<file>=<at>:<id>,<id>;..."
local function mark_read(text)
    if type(text) ~= "string" then
        return nil
    end
    local mark = { since = tonumber(text:match("^%d+")), files = {} }
    if not mark.since then
        return nil
    end
    for file, at, ids in text:gmatch(";([^;=]+)=(%d+):([^;]*)") do
        local set = {}
        for id in ids:gmatch("[^,]+") do
            set[id] = true
        end
        mark.files[file] = { at = tonumber(at), ids = set }
    end
    return mark
end

local function mark_text(mark)
    local out = { tostring(mark.since) }
    for _, file in ipairs(sorted_keys(mark.files)) do
        local of = mark.files[file]
        out[#out + 1] = file .. "=" .. of.at .. ":" .. table.concat(sorted_keys(of.ids), ",")
    end
    return table.concat(out, ";")
end

-- Takes one file's read position into the mark; the mark never goes back.
local function mark_take(mark, file, at, ids)
    local of = mark.files[file]
    if not of or at > of.at then
        of = { at = at, ids = {} }
        mark.files[file] = of
    end
    if at == of.at then
        for id in pairs(ids) do
            of.ids[id] = true
        end
    end
end

-- The mark after everything in these files is read.
local function mark_of(files, since)
    local mark = { since = since, files = {} }
    for file, blocks in pairs(files) do
        for _, b in ipairs(blocks) do
            mark_take(mark, file, b.at, { [b.id] = true })
        end
    end
    return mark
end

local function now_stamp()
    local day, clock = tostring(hub_now()):match("^(%d%d%d%d%-%d%d%-%d%d)[ T](%d%d:%d%d)")
    if not day then
        error("unreadable hub time", 0)
    end
    return day .. " " .. clock
end

local function chat_key(project)
    return "chat:" .. project
end

-- What a message of the device's own says about itself.
local RECEIPT_WORDS = {
    sent = words("sent", "\u{043E}\u{0442}\u{043F}\u{0440}\u{0430}\u{0432}\u{043B}\u{0435}\u{043D}\u{043E}"),
    delivered = words("delivered", "\u{0434}\u{043E}\u{0441}\u{0442}\u{0430}\u{0432}\u{043B}\u{0435}\u{043D}\u{043E}"),
    read = words("read", "\u{043F}\u{0440}\u{043E}\u{0447}\u{0438}\u{0442}\u{0430}\u{043D}\u{043E}"),
}

-- receipts:start
--   purpose: What the hub recorded about the delivery of a conversation: the ids
--            a reader was handed or saw spelled out on an answer, the ids it
--            confirmed (the .acks log beside each queue file), and how far the
--            readers of each machine got (queues/read/<project>.<node>.json).
--   input:   project slug, map file -> its blocks in file order
--   output:  set of delivered ids, set of confirmed ids (lower case)
--   sideEffects: none
-- receipts:end
local function receipts(project, files)
    local delivered, confirmed = {}, {}
    local function full(file, id)
        return id:match("^%d+$") and file .. ":" .. id or id:lower()
    end
    for _, file in ipairs(sorted_keys(files)) do
        local got = hub_file_tail("queues/" .. file:gsub("%.queue%.md$", ".acks"), CHAT_TAIL_BYTES)
        for line in (got and got.text or ""):gmatch("[^\n]+") do
            local id = line:match('"id"%s*:%s*"?([%w_-]+)')
            local status = line:match('"status"%s*:%s*"(%a+)"')
            local seen = line:match('"seen"%s*:%s*"?([%w_-]+)')
            if seen then
                delivered[full(file, seen)] = true
            elseif id and status == "delivered" then
                delivered[full(file, id)] = true
            elseif id and status == "acked" then
                confirmed[full(file, id)] = true
            end
        end
    end
    -- a reader's mark names the last block it was handed: that one and all before
    for _, f in ipairs(hub_files("queues/read")) do
        if f.name:match("^([^.]+)%.[^.]+%.json$") == project then
            local got = hub_file_tail("queues/read/" .. f.name, CHAT_TAIL_BYTES)
            local text = got and got.text or ""
            for file, mark in text:gmatch('"([^"\n]+%.queue%.md)"%s*:%s*{%s*"mark"%s*:%s*"(##[^"\n]*)"') do
                local id = mark:match("\u{B7} id ([%w_-]+)")
                local blocks = id and files[file] or {}
                local upto = 0
                for i, b in ipairs(blocks) do
                    if b.id:lower() == full(file, id) then
                        upto = i
                    end
                end
                for i = 1, upto do
                    delivered[blocks[i].id:lower()] = true
                end
            end
        end
    end
    return delivered, confirmed
end

-- chat_view:start
--   purpose: The "Chat" tab of a project: the feed, the field to answer in and
--            the number of others' messages past the read mark (none before the
--            tab was first shown on this device).
--   input:   project slug
--   output:  { badge?, widgets = {Feed, Composer}, shown }: shown carries the
--            mark of exactly what this view holds, for chat_seen to keep
--   sideEffects: none
-- chat_view:end
local function chat_view(project)
    local messages, files, roles = chat_read(project)
    local mine = chat_name()
    for _, name in ipairs(name_list("owner-roles.json")) do
        roles[name] = true
    end
    local read = mark_read(hub_local_get(chat_key(project)))
    local items, unread = {}, 0
    for _, b in ipairs(messages) do
        local own = b.from == mine
        -- "name: ..." to a role is its addressee: told beside the message, so
        -- not twice in its text. The queue file keeps the text as written.
        local text = b.text
        local to, after = text:match("^([%w_-]+)[:,]()")
        if not (to and roles[to] and text:sub(after, after):match("^%s?$")) then
            to = nil
        else
            local rest = text:sub(after):match("^%s*(.-)$")
            text = rest ~= "" and rest or text
        end
        local note
        if b.task then
            local tasks = {}
            for id in b.task:gmatch("[^%s,#]+") do
                tasks[#tasks + 1] = "#" .. id
            end
            note = table.concat(tasks, ", ")
        end
        items[#items + 1] = { id = b.id, author = b.from, text = text, at = b.at, own = own, to = to, note = note }
        if read and not own then
            local of = read.files[b.file]
            if not of then
                unread = unread + (b.at >= read.since and 1 or 0)
            elseif b.at > of.at or (b.at == of.at and not of.ids[b.id]) then
                unread = unread + 1
            end
        end
    end
    -- under an own message: sent, delivered or read. An answer to the owner
    -- says more than the marks: everything written before it was read.
    local delivered, confirmed = receipts(project, files)
    local answered = false
    for i = #items, 1, -1 do
        local item = items[i]
        if not item.own then
            answered = answered or item.to == mine
        else
            local id = item.id:lower()
            local state = (answered or confirmed[id]) and "read" or delivered[id] and "delivered" or "sent"
            -- the tasks before it are numbers: the same in every language
            local word = RECEIPT_WORDS[state]
            item.note = item.note and words(item.note .. DOT .. word.en, item.note .. DOT .. word.ru) or word
        end
    end
    local epoch = minute_of("1970-01-01")
    local since = read and read.since or (minute_of(now_stamp()) - epoch) * 60
    local feed = { empty = words("No messages yet", "\u{041F}\u{043E}\u{043A}\u{0430} \u{043D}\u{0435}\u{0442} \u{0441}\u{043E}\u{043E}\u{0431}\u{0449}\u{0435}\u{043D}\u{0438}\u{0439}") }
    -- an empty table has no kind of its own, so none is sent
    if items[1] then
        feed.items = items
    end
    return {
        badge = unread > 0 and unread or nil,
        widgets = {
            { type = "Feed", role = "chat", tab = "chat", data = feed },
            {
                type = "Composer",
                role = "chat_input",
                tab = "chat",
                data = {
                    field = "text",
                    hint = words("Write a message", "\u{041D}\u{0430}\u{043F}\u{0438}\u{0448}\u{0438}\u{0442}\u{0435} \u{0441}\u{043E}\u{043E}\u{0431}\u{0449}\u{0435}\u{043D}\u{0438}\u{0435}"),
                    max = CHAT_TEXT_CHARS,
                },
                on = { onSend = { action = "chat_say", args = { project = project } } },
            },
        },
        shown = { action = "chat_seen", args = { project = project, mark = mark_text(mark_of(files, since)) } },
    }
end

-- offered:start
--   purpose: The actions of the view. "on" says where the client draws one
--            ("task": in a card's dialog, it adds id; "project": a button, it
--            adds project); one without "on" is not drawn. Only an action with
--            writes = true may write.
--   input:   none
--   output:  array of { id, on?, label?, fields?, writes }
--   sideEffects: none
-- offered:end
local TEMPO_DAYS, TEMPO_WEEK, DAY = 14, 7, 1440
local DONE = { done = true, closed = true }

-- tempo_data:start
--   purpose: How fast the project closes tasks. The host hands over only the
--            newest events, so the days counted are the full days those events
--            reach back, up to 14; the rate is over up to 7 of them and says
--            how many. Under a full day there is no tempo. Closed of all comes
--            from the card counts alone.
--   input:   hub_task_cards() result, task events, hub_now() stamp
--   output:  { closed, total, per_day = "3.2", span = days of the rate,
--            days = {n...} oldest first, today, blocked } or nil
--   sideEffects: none
-- tempo_data:end
local function tempo_data(cards, events, now)
    local done, oldest = {}, nil
    for _, ev in ipairs(events) do
        local at = minute_of(ev.ts)
        oldest = at and math.min(at, oldest or at) or oldest
        local of = type(ev.patch) == "table" and ev.patch or type(ev.t) == "table" and ev.t or ev
        if ev.id and of.status ~= nil then
            done[ev.id] = DONE[of.status] and ev.ts or nil
        end
    end
    local moment = minute_of(now)
    local covered = moment and oldest and math.min(TEMPO_DAYS, (moment - oldest) // DAY) or 0
    if covered < 1 then
        return nil
    end
    local span, days, week, today = math.min(TEMPO_WEEK, covered), {}, 0, 0
    for i = 1, covered do
        days[i] = 0
    end
    for _, stamp in pairs(done) do
        local at = minute_of(stamp)
        local ago = at and math.max(0, moment - at) // DAY
        if ago and ago < covered then
            days[covered - ago] = days[covered - ago] + 1
            week = week + (ago < span and 1 or 0)
        end
        today = today + (day_of(stamp) == day_of(now) and 1 or 0)
    end
    local blocked = 0
    for _, c in ipairs(cards.items) do
        if not c.closed and c.status == "blocked" then
            blocked = blocked + 1
        end
    end
    return {
        closed = cards.total - cards.open,
        total = cards.total,
        per_day = string.format("%.1f", week / span),
        span = span,
        days = days,
        today = today,
        blocked = blocked,
    }
end

-- machines_data:start
--   purpose: How many machines write this hub now: the distinct nodes with a
--            task event or a journal line in the last 7 days.
--   input:   task events, journal tail, hub_now() stamp
--   output:  { n } or nil when none
--   sideEffects: none
-- machines_data:end
local function machines_data(events, tail, now)
    local seen, n, moment = {}, 0, minute_of(now)
    for _, list in ipairs({ events, tail }) do
        for _, line in ipairs(list) do
            local at = minute_of(line.ts)
            if type(line.node) == "string" and not seen[line.node] and at and moment
                and moment - at <= TEMPO_WEEK * DAY then
                seen[line.node] = true
                n = n + 1
            end
        end
    end
    return n > 0 and { n = n } or nil
end

-- news:start
--   purpose: The journal lines the feeds show. A line of kind "records" stands in
--            the morning report as the record of the day and is not news again.
--   input:   journal tail
--   output:  the lines of every other kind
--   sideEffects: none
-- news:end
local function news(tail)
    local out = {}
    for _, line in ipairs(tail) do
        if line.kind ~= "records" then
            out[#out + 1] = line
        end
    end
    return out
end

-- Where `hub records --publish` writes, and how far back the report looks for it.
local RECORDS_ROOM, RECORDS_TAIL = "!hub-general:hubd", 200

-- The measures a records line may name, as the report says them in Russian
-- (their titles in hub/lib/records.mjs); the English sentence is the line's own.
local RECORD_RU = {
    agents = "\u{0430}\u{0433}\u{0435}\u{043D}\u{0442}\u{043E}\u{0432} \u{043F}\u{0438}\u{0441}\u{0430}\u{043B}\u{043E}",
    agents_hour = "\u{0430}\u{0433}\u{0435}\u{043D}\u{0442}\u{043E}\u{0432} \u{0437}\u{0430} \u{0447}\u{0430}\u{0441}",
    closed = "\u{0437}\u{0430}\u{0434}\u{0430}\u{0447} \u{0437}\u{0430}\u{043A}\u{0440}\u{044B}\u{0442}\u{043E}",
    accepted = "\u{0440}\u{0430}\u{0431}\u{043E}\u{0442} \u{043F}\u{0440}\u{0438}\u{043D}\u{044F}\u{0442}\u{043E}",
    decisions = "\u{0440}\u{0435}\u{0448}\u{0435}\u{043D}\u{0438}\u{0439}",
    closed_streak = "\u{0434}\u{043D}\u{0435}\u{0439} \u{043F}\u{043E}\u{0434}\u{0440}\u{044F}\u{0434} \u{0441} \u{0437}\u{0430}\u{043A}\u{0440}\u{044B}\u{0442}\u{044B}\u{043C}\u{0438} \u{0437}\u{0430}\u{0434}\u{0430}\u{0447}\u{0430}\u{043C}\u{0438}",
    no_blocked_streak = "\u{0434}\u{043D}\u{0435}\u{0439} \u{043F}\u{043E}\u{0434}\u{0440}\u{044F}\u{0434} \u{0431}\u{0435}\u{0437} \u{0431}\u{043B}\u{043E}\u{043A}\u{0438}\u{0440}\u{043E}\u{0432}\u{043E}\u{043A}",
}

-- record_sentence:start
--   purpose: A records line said in Russian from its `records`.
--   input:   journal line of kind "records"
--   output:  the sentence, or nil when the line names a measure this plugin has
--            no word for, or lacks a figure; the line then reads as written
--   sideEffects: none
-- record_sentence:end
local function record_sentence(line)
    local said = {}
    for _, m in ipairs(type(line.records) == "table" and line.records or {}) do
        local name = type(m) == "table" and RECORD_RU[m.id]
        if not (name and type(m.value) == "number" and type(m.previous) == "number") then
            return nil
        end
        said[#said + 1] = string.format("%s %.0f (\u{0431}\u{044B}\u{043B}\u{043E}: %.0f, %s)", name, m.value, m.previous, tostring(m.previousDay))
    end
    if #said == 0 then
        return nil
    end
    local head = #said > 1 and "\u{0420}\u{0435}\u{043A}\u{043E}\u{0440}\u{0434}\u{044B}" or "\u{0420}\u{0435}\u{043A}\u{043E}\u{0440}\u{0434}"
    return head .. " \u{0437}\u{0430} " .. tostring(line.day) .. ": " .. table.concat(said, "; ")
end

-- record_rows:start
--   purpose: The record of the day as rows of the morning report: the lines of
--            kind "records" written within the last day that tell of the newest
--            day any of them tells of.
--   input:   journal tail of the records' room, hub_now() stamp
--   output:  array of rows, oldest first; empty when nothing was beaten. A row
--            with `textWord` says `text` in the app's language
--   sideEffects: none
-- record_rows:end
local function record_rows(tail, now)
    local moment, rows, day = minute_of(now), {}, nil
    for i = #tail, 1, -1 do
        local line = tail[i]
        local at = line.kind == "records" and minute_of(line.ts)
        if at and moment - at < DAY then
            day = day or line.day
            if line.day == day then
                local text, ru = line.text or "", record_sentence(line)
                table.insert(rows, 1, {
                    kind = "records",
                    kindWord = KIND_WORDS.records,
                    text = text,
                    textWord = ru and words(text, ru),
                })
            end
        end
    end
    return rows
end

-- resources_graph:start
--   purpose: A part of the resource cards of the whole hub: a page of them, or
--            one card with what is linked to it. A host that knows the
--            options answers with `kinds` and does the work itself; an older
--            one ignores them and hands over its first cards, and the page or
--            the neighbourhood is then taken out of those.
--   input:   { query?, type?, offset?, limit?, around?, depth? }; around "" is
--            the card with the most neighbours
--   output:  { all, total, held, partial, center?, items = {{slug, type,
--            degree}}, edges = {{from, rel, to}}, kinds = {{type, count}} }
--            or nil without the host call. `all` counts every card of the hub,
--            `total` those that matched; partial: matched only among `held`.
--            Names, kinds and links, nothing else of a card.
--   sideEffects: none
-- resources_graph:end
local RESOURCE_OPTS = { "query", "type", "offset", "limit", "around", "depth" }
local PAGE = 100

local function neighbours(edges)
    local near = {}
    for _, e in ipairs(edges) do
        if e.from ~= e.to then
            near[e.from] = near[e.from] or {}
            near[e.to] = near[e.to] or {}
            near[e.from][e.to], near[e.to][e.from] = true, true
        end
    end
    return near
end

local function count_of(set)
    local n = 0
    for _ in pairs(set or {}) do n = n + 1 end
    return n
end

local function between(edges, listed)
    local out = {}
    for _, e in ipairs(edges) do
        if listed[e.from] and listed[e.to] then out[#out + 1] = e end
    end
    return out
end

local function resources_graph(opts)
    if not hub_resources then
        return nil
    end
    local passed = {}
    for _, key in ipairs(RESOURCE_OPTS) do passed[key] = opts[key] end
    local raw = hub_resources("", passed)
    if raw.kinds then
        local all = 0
        for _, k in ipairs(raw.kinds) do all = all + k.count end
        return { all = all, total = raw.total, held = #raw.items, partial = false,
            center = raw.center, items = raw.items, edges = raw.edges, kinds = raw.kinds }
    end

    local near = neighbours(raw.edges)
    local by_slug, per_kind, held = {}, {}, {}
    for _, item in ipairs(raw.items) do
        local card = { slug = item.slug, type = item.type, degree = count_of(near[item.slug]) }
        held[#held + 1] = card
        by_slug[card.slug] = card
        per_kind[card.type] = (per_kind[card.type] or 0) + 1
    end
    local kinds = {}
    for kind, n in pairs(per_kind) do kinds[#kinds + 1] = { type = kind, count = n } end
    table.sort(kinds, function(a, b) return a.type < b.type end)
    local function more_linked(a, b)
        if a.degree ~= b.degree then return a.degree > b.degree end
        return a.slug < b.slug
    end

    local items, total, center = {}, 0, nil
    local limit = math.max(1, math.min(tonumber(opts.limit) or PAGE, PAGE))
    if opts.around then
        local first = by_slug[opts.around]
        if opts.around == "" then
            for _, card in ipairs(held) do
                if not first or more_linked(card, first) then first = card end
            end
        end
        if first then
            center = first.slug
            local seen, ring = { [center] = true }, { first }
            items[1] = first
            for _ = 1, math.min(tonumber(opts.depth) or 1, 2) do
                local next_ring = {}
                for _, card in ipairs(ring) do
                    for slug in pairs(near[card.slug] or {}) do
                        if by_slug[slug] and not seen[slug] then
                            seen[slug] = true
                            next_ring[#next_ring + 1] = by_slug[slug]
                        end
                    end
                end
                table.sort(next_ring, more_linked)
                for _, card in ipairs(next_ring) do items[#items + 1] = card end
                ring = next_ring
            end
        end
        total = #items
        while #items > limit do table.remove(items) end
    else
        local query = string.lower(opts.query or "")
        local offset = math.max(0, tonumber(opts.offset) or 0)
        for _, card in ipairs(held) do
            local named = query == "" or string.find(string.lower(card.slug), query, 1, true)
                or string.find(string.lower(card.type), query, 1, true)
            if named and (not opts.type or card.type == opts.type) then
                total = total + 1
                if total > offset and #items < limit then items[#items + 1] = card end
            end
        end
    end
    local listed = {}
    for _, card in ipairs(items) do listed[card.slug] = true end
    return { all = raw.total, total = total, held = #held, partial = raw.total > #held,
        center = center, items = items, edges = between(raw.edges, listed), kinds = kinds }
end

local function choice(value, en, ru)
    return { value = value, label = words(en, ru) }
end

local function offered()
    local actions = {
        {
            id = "task_add",
            on = "project",
            label = words("New task", "\u{041D}\u{043E}\u{0432}\u{0430}\u{044F} \u{0437}\u{0430}\u{0434}\u{0430}\u{0447}\u{0430}"),
            fields = {
                { name = "title", label = words("Title", "\u{041D}\u{0430}\u{0437}\u{0432}\u{0430}\u{043D}\u{0438}\u{0435}"), kind = "text", required = true },
                {
                    name = "priority",
                    label = words("Priority", "\u{0412}\u{0430}\u{0436}\u{043D}\u{043E}\u{0441}\u{0442}\u{044C}"),
                    kind = "choice",
                    options = { choice("normal", "Normal", "\u{041E}\u{0431}\u{044B}\u{0447}\u{043D}\u{0430}\u{044F}"), choice("high", "High", "\u{0412}\u{044B}\u{0441}\u{043E}\u{043A}\u{0430}\u{044F}") },
                },
            },
            writes = true,
        },
        {
            id = "task_set",
            on = "task",
            label = words("Status", "\u{0421}\u{0442}\u{0430}\u{0442}\u{0443}\u{0441}"),
            fields = {
                {
                    name = "status",
                    label = words("Status", "\u{0421}\u{0442}\u{0430}\u{0442}\u{0443}\u{0441}"),
                    kind = "choice",
                    required = true,
                    options = {
                        choice("open", "Open", "\u{041E}\u{0442}\u{043A}\u{0440}\u{044B}\u{0442}\u{0430}"),
                        choice("in_progress", "In progress", "\u{0412} \u{0440}\u{0430}\u{0431}\u{043E}\u{0442}\u{0435}"),
                        choice("blocked", "Blocked", "\u{0416}\u{0434}\u{0451}\u{0442}"),
                        choice("done", "Done", "\u{0421}\u{0434}\u{0435}\u{043B}\u{0430}\u{043D}\u{0430}"),
                        choice("closed", "Closed", "\u{0417}\u{0430}\u{043A}\u{0440}\u{044B}\u{0442}\u{0430}"),
                    },
                },
            },
            writes = true,
        },
        { id = "report", writes = true },
        { id = "presence", writes = true },
        -- not drawn (no "on"): a card opens it, see OPENS_CARD
        { id = "task_get", writes = false },
    }
    if chat_host() then
        actions[#actions + 1] = { id = "chat_say", writes = true }
        actions[#actions + 1] = { id = "chat_seen", writes = false, keeps = true }
    end
    -- not drawn either: the buttons of map_widget call it
    if keeps_map_view() then
        actions[#actions + 1] = { id = "map_view", writes = false, keeps = true }
    end
    return actions
end

-- hub_widget_view:start
--   purpose: The "HubWhole" rfw description of one project room: each part of
--            VIEW_PARTS carries the widget name its vocabulary role assigns
--            plus the hub data this read surface can give it; a role without
--            content is left out, a role with content but no vocabulary name is
--            served as HubFallback. No vocabulary at all (env unset / file unreadable)
--            degrades the whole view to one HubFallback widget.
--   input:   room_id (string) — project room "!hub-<slug>:hubd", or the plugin
--            room "!hubd-hub:hubd" for the whole hub.
--   output:  table { data = { view: "HubWhole", by_role: { role = type } },
--            widgets: {{type, role, data?, composition}, ...} }, where
--            composition lists every vocabulary name of that role.
--   sideEffects: none (reads hub files through the hub_* natives only).
-- hub_widget_view:end
function hub_widget_view(room_id)
    local vocab = hub_widgets_vocab()
    if not vocab or not vocab.names or #vocab.names == 0 then
        return {
            data = {
                view = "HubWhole",
                by_role = { whole = FALLBACK_WIDGET },
            },
            widgets = { { type = FALLBACK_WIDGET, role = "whole" } },
            actions = offered(),
        }
    end
    local room = room_id or ""
    local events = hub_room_events(room)
    local tail = news(hub_journal_tail(room))
    local present = hub_presence(PRESENT_WITHIN_SECS)
    local people = people_data(present)
    local laws = hub_laws(room)
    local cards = hub_task_cards(room, CARD_FIELDS)
    local attempts = attempts_data(events, tail)
    local thread = card_data(hub_tasks(room))
    local all_events = hub_tasks(room)
    local kanban = kanban_data(cards, present, reviews(all_events), hub_now())
    local tempo = tempo_data(cards, all_events, hub_now())
    local morning = filled(tail, digest_data(tail))
    if morning then
        -- the records are of the whole hub, so every room's report opens with them
        for i, row in ipairs(record_rows(hub_journal_tail(RECORDS_ROOM, RECORDS_TAIL), hub_now())) do
            table.insert(morning.rows, i, row)
        end
    end
    if morning and tempo then
        morning.closed_today, morning.blocked = tempo.today, tempo.blocked
        morning.critical_path = graph_data(cards.items).critical_path
    end
    local data = {
        open = kanban_column(kanban, "open"),
        closed = kanban_column(kanban, "closed"),
        graph = graph_part(cards.items),
        presence = filled(people, { people = people }),
        laws = filled(laws, { laws = laws }),
        journal = filled(tail, journal_data(tail)),
        attempts = filled(attempts.attempts, attempts),
        morning = morning,
        tempo = tempo,
        machines = machines_data(all_events, tail, hub_now()),
        resources = resources_graph({ around = "", depth = 1 }),
        whatsnew = filled(tail, digest_data(tail)),
        -- thread_card:start
        --   purpose: Card (task root plus its answers, each with the agent
        --            signature) for the thread role; the widget name comes
        --            only from the vocabulary, else the loop serves fallback.
        --   input:   hub_tasks(room) task events for the project room.
        --   output:  data.thread card part, absent without task events.
        --            Read-only; no plugin storage, no writes.
        -- thread_card:end
        thread = filled(thread.cards, thread),
    }
    local widgets, by_role = {}, {}
    for _, key in ipairs(VIEW_PARTS) do
        local part, role = data[key], ROLE_OF[key] or key
        if part ~= nil then
            local name = first_widget(vocab, role)
            for _, known in ipairs(OWN_WIDGET[role] and vocab.names or {}) do
                name = known == OWN_WIDGET[role] and known or name
            end
            local w = { role = role, composition = {} }
            for _, n in ipairs(vocab.by_role[role] or {}) do
                w.composition[#w.composition + 1] = n
            end
            if name ~= nil then
                w.type = name
                w.data = part
                if role == "kanban" then
                    w.on = OPENS_CARD
                end
            else
                w.type = FALLBACK_WIDGET
            end
            widgets[#widgets + 1] = w
            by_role[role] = w.type
        end
    end
    local view = {
        data = { view = "HubWhole", by_role = next(by_role) and by_role or nil },
        widgets = widgets,
        actions = offered(),
    }
    local project = room:match("^!hub%-(.-):hubd$")
    local tabs = nil
    if chat_project(project) then
        local chat = chat_view(project)
        tabs = {
            { id = "tasks", label = words("Tasks", "\u{0417}\u{0430}\u{0434}\u{0430}\u{0447}\u{0438}") },
            { id = "chat", label = words("Chat", "\u{0427}\u{0430}\u{0442}"), badge = chat.badge, shown = chat.shown },
        }
        for _, w in ipairs(chat.widgets) do
            widgets[#widgets + 1] = w
        end
    end
    local has_scene = false
    for _, n in ipairs(vocab.names or {}) do
        if n == "Scene" then has_scene = true break end
    end
    if has_scene and type(hub_task_rows) == "function" then
        local now = hub_now()
        local rows = hub_task_rows(room, rows_since(now), { "hold", "stage", "waits" })
        local items = (type(rows) == "table" and rows.items) or {}
        if #items > 0 then
            tabs = tabs or {
                { id = "tasks", label = words("Tasks", "\u{0417}\u{0430}\u{0434}\u{0430}\u{0447}\u{0438}") },
            }
            widgets[#widgets + 1] = map_widget(map_scene(items, now, { project = project or "" }))
            tabs[#tabs + 1] = { id = "map", label = words("Map", "\u{041A}\u{0430}\u{0440}\u{0442}\u{0430}"), experimental = true }
        end
    end
    if tabs then
        view.tabs = tabs
    end
    return view
end

-- named_project:start
--   purpose: The project an action names, as a slug: a room id or a slug.
--   input:   args table
--   output:  slug or nil
--   sideEffects: none
-- named_project:end
local function named_project(args)
    local p = args.project
    if type(p) ~= "string" or p == "" then
        return nil
    end
    return p:match("^!hub%-(.-):hubd$") or p
end

-- write_project:start
--   purpose: The project a new record goes to: the named one (created when
--            new), else the hub's first project.
--   input:   args table
--   output:  slug
--   sideEffects: may create the project card
-- write_project:end
local function write_project(args)
    local name = named_project(args)
    if not name then
        local first = hub_rooms()[1]
        name = first and first.id:match("^!hub%-(.-):hubd$") or "home"
    end
    return hub_ensure_project(name)
end

local TASK_STATUS = {
    open = true, todo = true, in_progress = true, blocked = true, done = true, closed = true,
}

local function required(args, key)
    local v = args[key]
    if type(v) ~= "string" or v == "" then
        error("missing " .. key, 0)
    end
    return v
end

local ACTIONS = {}

function ACTIONS.task_add(args)
    local title = required(args, args.title and "title" or "text")
    local id, project = hub_new_id(), write_project(args)
    hub_write_task({
        ev = "add",
        id = id,
        t = {
            id = id,
            text = title,
            project = project,
            importance = args.priority or args.importance or "normal",
            assignee = args.assignee,
            depends_on = args.depends_on,
            status = "open",
            created = hub_now(),
        },
    })
    return { id = id, project = project }
end

function ACTIONS.task_set(args)
    local id = required(args, "id")
    if not hub_task_card(id) then
        error("unknown task " .. id, 0)
    end
    if args.status ~= nil and not TASK_STATUS[args.status] then
        error("unknown status " .. tostring(args.status), 0)
    end
    local patch = {
        status = args.status,
        text = args.title or args.text,
        importance = args.priority or args.importance,
        assignee = args.assignee,
        depends_on = args.depends_on,
    }
    if next(patch) == nil then
        error("nothing to change", 0)
    end
    if args.status == "done" then
        patch.done = hub_now()
    end
    hub_write_task({ ev = "set", id = id, patch = patch })
    return { id = id }
end

-- Without a project the list spans the whole hub; status is "open" or "closed".
function ACTIONS.task_list(args)
    local cards = hub_task_cards(named_project(args) or "!hubd-hub:hubd")
    local items = {}
    for _, c in ipairs(cards.items) do
        if args.status == nil or (args.status == "closed") == c.closed then
            items[#items + 1] = c
        end
    end
    return { total = cards.total, open = cards.open, items = items }
end

-- task_get:start
--   purpose: One task in full: the card cuts a title and keeps one line of it.
--            Folds the raw events of hub_tasks (the newest ones of the scope,
--            oldest first), so what they say is the current text. A task none
--            of them gives a text for answers with its card's title and
--            complete = false when that title is at the card's limit. A text the
--            host cut (cut = true on its event; an older host marks nothing and
--            cuts at 400 characters) is not complete either.
--   input:   id, project (optional slug or room id; narrows the events read)
--   output:  { id, title?, text?, status?, assignee?, complete, history? }:
--            history is what happened to it among those events, oldest first,
--            {ts, ev, status?, by?, label?} each
--   sideEffects: none (reads only)
-- task_get:end
local CARD_TITLE_CHARS = 160
local OLD_HOST_CUT_CHARS = 400
local TASK_FIELDS = { "title", "text" }
local NOT_FIELDS = { attempt = true, review = true, retro = true, del = true }
local STEP_STATES = {
    queued = words("queued", "\u{0432} \u{043E}\u{0447}\u{0435}\u{0440}\u{0435}\u{0434}\u{0438}"),
    running = words("running", "\u{0438}\u{0434}\u{0451}\u{0442}"),
    red = words("build red", "\u{0441}\u{0431}\u{043E}\u{0440}\u{043A}\u{0430} \u{043A}\u{0440}\u{0430}\u{0441}\u{043D}\u{0430}\u{044F}"),
    returned = words("returned", "\u{0432}\u{043E}\u{0437}\u{0432}\u{0440}\u{0430}\u{0449}\u{0435}\u{043D}\u{0430}"),
}

local function chars(s)
    local _, n = s:gsub("[^\128-\191]", "")
    return n
end

local function step_label(stage)
    local state = stage.state and STEP_STATES[stage.state]
    for _, column in ipairs(BOARD) do
        if column.id == STAGE_COLUMN[stage.at] then
            return words(column.title.en .. (state and ": " .. state.en or ""),
                column.title.ru .. (state and ": " .. state.ru or ""))
        end
    end
end

function ACTIONS.task_get(args)
    local id = required(args, "id")
    local card = hub_task_card(id)
    if not card then
        error("unknown task " .. id, 0)
    end
    local out, cut, history = { id = id }, {}, {}
    for _, ev in ipairs(hub_tasks(named_project(args) or "!hubd-hub:hubd")) do
        if (ev.id or ev.task) == id and ev.ev then
            local patch = type(ev.patch) == "table" and ev.patch or {}
            local stage = type(patch.stage) == "table" and patch.stage or nil
            history[#history + 1] = { ts = ev.ts, ev = ev.ev, status = patch.status, by = ev.by,
                label = stage and step_label(stage) or nil }
        end
        if (ev.id or ev.task) == id and not NOT_FIELDS[ev.ev] then
            local of = type(ev.t) == "table" and ev.t
                or type(ev.patch) == "table" and ev.patch
                or ev
            for _, key in ipairs(TASK_FIELDS) do
                if type(of[key]) == "string" and of[key] ~= "" then
                    out[key] = of[key]
                    cut[key] = ev.cut == true or (ev.cut == nil and chars(of[key]) == OLD_HOST_CUT_CHARS)
                end
            end
        end
    end
    out.complete = not (cut.title or cut.text)
    if not (out.title or out.text) then
        out.title = card.title
        out.complete = chars(card.title) < CARD_TITLE_CHARS
    end
    out.status = card.status
    out.assignee = card.assignee
    -- an empty table has no kind of its own, so none is sent
    if history[1] then
        out.history = history
    end
    return out
end

function ACTIONS.report(args)
    local project = write_project(args)
    hub_write_journal({
        agent = args.agent or hub_node(),
        project = project,
        kind = args.kind or "fact",
        text = required(args, "text"),
        task = args.task,
    })
    return { project = project }
end

-- The resource screen's one call: see resources_graph.
function ACTIONS.resources(args)
    return resources_graph(args) or error("this host hands over no resources", 0)
end

function ACTIONS.whatsnew(args)
    local project = named_project(args)
    local room = project and ("!hub-" .. project .. ":hubd") or "!hubd-hub:hubd"
    return {
        journal = journal_rows(news(hub_journal_tail(room, args.limit and math.floor(args.limit)))),
        tasks = hub_task_cards(room).items,
    }
end

-- With a status or state the caller's row is written first; answers who is here.
function ACTIONS.presence(args)
    if args.status or args.state then
        hub_write_presence({
            agent = args.agent or hub_node(),
            status = args.status,
            state = args.state,
        })
    end
    return { people = people_data(hub_presence()) }
end

local function chat_of(args)
    local project = named_project(args)
    if not chat_project(project) then
        error("no chat for this project", 0)
    end
    return project
end

-- chat_say:start
--   purpose: One message into the project's queue, as a block hubd reads, in
--            this device's own queue file. A line of the text that would read
--            as a block header is set off by one space. The block id is
--            <node>-chat-<N>: hubd numbers its own <node>-<N> from a counter the
--            plugin cannot reach, so the plugin keeps a series apart.
--   input:   project, text
--   output:  { id, project }
--   sideEffects: appends to queues/<project>.<node>.queue.md; keeps the counter
-- chat_say:end
function ACTIONS.chat_say(args)
    local project = chat_of(args)
    local text = required(args, "text"):gsub("\r\n", "\n"):gsub("\r", "\n"):gsub("\u{2028}", "\n"):gsub("\u{2029}", "\n")
    text = text:match("^%s*(.-)%s*$")
    if text == "" then
        error("missing text", 0)
    end
    if #text > CHAT_TEXT_BYTES then
        error("the message is too long", 0)
    end
    text = ("\n" .. text):gsub("\n[^\n]*", function(line)
        return line:sub(2):match(BLOCK_START) and "\n " .. line:sub(2) or line
    end):sub(2)

    local node = hub_node()
    local series = node:lower():gsub("[^%l%d_-]+", "-") .. "-chat-"
    local file = project .. "." .. node .. ".queue.md"
    -- a second spelling of a file that is there would be one file on some disks
    for _, f in ipairs(hub_files("queues")) do
        if f.name ~= file and f.name:lower() == file:lower() then
            file = f.name
            break
        end
    end
    local path = "queues/" .. file
    local n = tonumber(hub_local_get("chat-n")) or 0
    local got = hub_file_tail(path, CHAT_TAIL_BYTES)
    for _, b in ipairs(got and queue_blocks(file, got) or {}) do
        if b.id:sub(1, #series) == series then
            n = math.max(n, tonumber(b.id:sub(#series + 1)) or 0)
        end
    end
    local id = series .. (n + 1)
    local from = chat_name()
    hub_file_append(path, "\n## " .. now_stamp() .. DOT .. "from " .. from .. DOT .. "id " .. id .. "\n" .. text .. "\n")
    hub_local_set("chat-n", tostring(n + 1))
    return { id = id, project = project }
end

-- chat_seen:start
--   purpose: Keep how far this device has read a project's chat. "mark" is the
--            one the view handed out with what it showed; without it, all that
--            is there now. A kept mark never goes back.
--   input:   project, mark?
--   output:  { project }
--   sideEffects: this device's own state only
-- chat_seen:end
function ACTIONS.chat_seen(args)
    local project = chat_of(args)
    local seen = mark_read(args.mark)
    if not seen then
        local _, files = chat_read(project)
        seen = mark_of(files, (minute_of(now_stamp()) - minute_of("1970-01-01")) * 60)
    end
    local kept = mark_read(hub_local_get(chat_key(project)))
    if kept then
        for file, of in pairs(seen.files) do
            mark_take(kept, file, of.at, of.ids)
        end
        seen = kept
    end
    hub_local_set(chat_key(project), mark_text(seen))
    return { project = project }
end

-- map_view:start
--   purpose: Keep whether this device shows the task map flat or in volume.
--   input:   flat (boolean)
--   output:  { flat }
--   sideEffects: this device's own state only
-- map_view:end
function ACTIONS.map_view(args)
    if type(args.flat) ~= "boolean" then
        error("missing flat", 0)
    end
    hub_local_set(MAP_VIEW_KEY, args.flat and "flat" or "volume")
    return { flat = args.flat }
end

-- hub_call:start
--   purpose: One hub action by name, for a host that lets the plugin write
--            (it provides the hub_write_* primitives).
--   input:   tool name, args table
--   output:  result table; error text on a bad call
--   sideEffects: what the action writes into the hub files
-- hub_call:end
function hub_call(tool, args)
    local action = ACTIONS[tool]
    if not action then
        error("unknown tool " .. tostring(tool), 0)
    end
    return action(args)
end

-- hub_plugin_answer:start
--   purpose: Turn one role-chat answer into a typed host outbox write:
--            hub_send(room_id, {kind="answer", card=<card id>, value=yes|no}).
--            The hub state stays read-only here; only the outbox is touched.
--   input:   room_id (string), card (string, non-empty), value yes|no or ✅/❌.
--   output:  true when the write was queued, false on a bad argument.
--   sideEffects: appends one typed write to the host outbox via hub_send.
-- hub_plugin_answer:end
function hub_plugin_answer(room_id, card, value)
    if type(room_id) ~= "string" or type(card) ~= "string" or card == "" then
        return false
    end
    if value == "✅" then
        value = "yes"
    elseif value == "❌" then
        value = "no"
    end
    if value ~= "yes" and value ~= "no" then
        return false
    end
    hub_send(room_id, { kind = "answer", card = card, value = value })
    return true
end

-- hub_plugin_reaction:start
--   purpose: Turn one ✅/❌ reaction on a card into a typed host outbox write:
--            hub_send(room_id, {kind="reaction", card=<card id>, value=yes|no}).
--            Any other emoji is ignored; the hub state stays read-only.
--   input:   room_id (string), card (string, non-empty), key reaction emoji.
--   output:  true when the write was queued, false on a bad/unknown input.
--   sideEffects: appends one typed write to the host outbox via hub_send.
-- hub_plugin_reaction:end
function hub_plugin_reaction(room_id, card, key)
    if type(room_id) ~= "string" or type(card) ~= "string" or card == "" then
        return false
    end
    local value
    if key == "✅" then
        value = "yes"
    elseif key == "❌" then
        value = "no"
    else
        return false
    end
    hub_send(room_id, { kind = "reaction", card = card, value = value })
    return true
end

-- on_message:start
--   purpose: Chat hook for a role answer in a project room. Recognised body:
--            `answer <card> yes|no|✅|❌` (the verb is case-insensitive).
--            Other chat bodies are left to the rest of the host (false).
--   input:   user id, room id, message body.
--   output:  true when an answer write was queued, false otherwise.
--   sideEffects: queues one typed answer write via hub_plugin_answer/hub_send.
-- on_message:end
function on_message(user_id, room_id, body)
    if type(body) ~= "string" then
        return false
    end
    local verb, card, value = body:match("^%s*(%a+)%s+(%S+)%s+(%S+)%s*$")
    if verb == nil or string.lower(verb) ~= "answer" then
        return false
    end
    return hub_plugin_answer(room_id, card, value)
end

-- on_reaction:start
--   purpose: Reaction hook for a role's ✅/❌ on a card/task id: maps the
--            emoji to yes/no and queues a typed reaction write. Other emoji
--            are ignored (false).
--   input:   user id, room id, card/task id, reaction key emoji.
--   output:  true when a reaction write was queued, false otherwise.
--   sideEffects: queues one typed reaction write via hub_plugin_reaction/hub_send.
-- on_reaction:end
function on_reaction(user_id, room_id, card, key)
    return hub_plugin_reaction(room_id, card, key)
end
