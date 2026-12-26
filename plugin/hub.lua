-- plugins/hub/hub.lua — read-only view over the node's hub state.
-- The host binds the hub_* natives to this node's hub directory at load time;
-- this module only aggregates them. No storage of its own and no writes to the
-- hub: role answers and ✅/❌ reactions leave only through the host's hub_send
-- outbox as typed {kind, card, value} payloads, drained by the hub tick.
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
    if waits and waits.what then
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
    return {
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
    }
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
    local tail = hub_journal_tail(room)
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
            else
                w.type = FALLBACK_WIDGET
            end
            widgets[#widgets + 1] = w
            by_role[role] = w.type
        end
    end
    return {
        data = { view = "HubWhole", by_role = next(by_role) and by_role or nil },
        widgets = widgets,
        actions = offered(),
    }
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
        journal = journal_rows(hub_journal_tail(room, args.limit and math.floor(args.limit))),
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
