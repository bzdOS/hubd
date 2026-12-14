-- plugins/hub/hub.lua — read-only view over the node's hub state.
-- The host binds the hub_* natives to this node's hub directory at load time;
-- this module only aggregates them. No storage of its own, no writes.
-- Widget names come exclusively from the vocabulary served by
-- hub_widgets_vocab(): a part whose role the vocabulary lacks, or whose data
-- source this read surface does not have, is served as HubFallback instead.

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

-- view_roles:start
--   purpose: The parts of the "HubWhole" view in display order. A role is the
--            semantic group of a vocabulary line (kanban/graph/thread/...);
--            hub_widget_view maps each role to a widget name of the vocabulary
--            and to the data this read surface can supply.
--   input:   none
--   output:  array of role names
--   sideEffects: none
-- view_roles:end
local VIEW_ROLES = {
    "kanban", "graph", "presence", "laws", "journal",
    "attempts", "morning", "whatsnew", "agenda", "thread",
}

-- fallback_widget:start
--   purpose: The one widget served for a part that cannot be built: its role
--            has no widget name in the vocabulary, or the read surface has no
--            data for it. Agreed degradation path of the view.
--   input:   none
--   output:  widget name string
--   sideEffects: none
-- fallback_widget:end
local FALLBACK_WIDGET = "HubFallback"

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

-- kanban_data:start
--   purpose: Kanban columns of the room's task events: one card per task id
--            seen, in first-seen order, under "open" until a close/done event
--            moves it to "closed".
--   input:   task events from hub_room_events(room_id)
--   output:  table { tasks: number, columns: { open: {id...}, closed: {id...} } }
--   sideEffects: none
-- kanban_data:end
local function kanban_data(events)
    local order, state = {}, {}
    for _, ev in ipairs(events) do
        local id = ev.id
        if type(id) == "string" then
            if state[id] == nil then
                state[id] = "open"
                order[#order + 1] = id
            end
            if ev.ev == "close" or ev.ev == "done" or ev.status == "done" then
                state[id] = "closed"
            end
        end
    end
    local columns = { open = {}, closed = {} }
    for _, id in ipairs(order) do
        local col = columns[state[id]]
        col[#col + 1] = id
    end
    return { tasks = #order, columns = columns }
end

-- graph_data:start
--   purpose: Task graph of the room: a node per task id and an edge for every
--            dependency a task event declares (depends_on), plus the length of
--            the longest dependency chain (critical path; 0 without edges).
--            Cycles are cut by a visiting set.
--   input:   task events from hub_room_events(room_id)
--   output:  table { nodes: {id...}, edges: {{from, to}...}, critical_path: number }
--   sideEffects: none
-- graph_data:end
local function graph_data(events)
    local nodes, seen, edges = {}, {}, {}
    for _, ev in ipairs(events) do
        local id = ev.id
        if type(id) == "string" and not seen[id] then
            seen[id] = true
            nodes[#nodes + 1] = id
        end
        local deps = ev.depends_on
        if type(id) == "string" and type(deps) == "table" then
            for _, dep in ipairs(deps) do
                if type(dep) == "string" then
                    edges[#edges + 1] = { from = dep, to = id }
                end
            end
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
    if #edges == 0 then
        critical = 0
    end
    return { nodes = nodes, edges = edges, critical_path = critical }
end

-- journal_data:start
--   purpose: Journal part of the view: the room's journal tail as returned by
--            the read surface, with its length.
--   input:   journal tail from hub_journal_tail(room_id)
--   output:  table { lines: number, entries: {line...} }
--   sideEffects: none
-- journal_data:end
local function journal_data(tail)
    return { lines = #tail, entries = tail }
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

-- hub_widget_view:start
--   purpose: The "HubWhole" rfw description of one project room: each part of
--            VIEW_ROLES carries the widget name its vocabulary role assigns
--            plus the hub data this read surface can give it; a role missing
--            from the vocabulary or without a data source is served as
--            HubFallback. No vocabulary at all (env unset / file unreadable)
--            degrades the whole view to one HubFallback widget.
--   input:   room_id (string) — project room "!hub-<slug>:hubd".
--   output:  table { view: "HubWhole", widgets: {{type, role, data?}, ...},
--            by_role: { role = type } }.
--   sideEffects: none (reads hub files through the hub_* natives only).
-- hub_widget_view:end
function hub_widget_view(room_id)
    local vocab = hub_widgets_vocab()
    if not vocab or not vocab.names or #vocab.names == 0 then
        return {
            view = "HubWhole",
            widgets = { { type = FALLBACK_WIDGET, role = "whole" } },
            by_role = { whole = FALLBACK_WIDGET },
        }
    end
    local room = room_id or ""
    local events = hub_room_events(room)
    local tail = hub_journal_tail(room)
    local presence = hub_presence()
    local laws = hub_laws(room)
    local data = {
        kanban = kanban_data(events),
        graph = graph_data(events),
        presence = { people = presence },
        laws = { laws = laws },
        journal = journal_data(tail),
        attempts = attempts_data(events, tail),
    }
    local widgets, by_role = {}, {}
    for _, role in ipairs(VIEW_ROLES) do
        local name = first_widget(vocab, role)
        local part = data[role]
        local w = { role = role }
        if name ~= nil and part ~= nil then
            w.type = name
            w.data = part
        else
            w.type = FALLBACK_WIDGET
        end
        widgets[#widgets + 1] = w
        by_role[role] = w.type
    end
    return { view = "HubWhole", widgets = widgets, by_role = by_role }
end
