-- plugins/hub/hub.lua — read-only view over the node's hub state (data slice).
-- The host binds the hub_* natives to this node's hub directory at load time;
-- this module only aggregates them. No storage of its own, no writes.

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
