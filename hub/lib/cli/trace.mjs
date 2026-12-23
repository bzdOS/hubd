// cli/trace.mjs — how a journal line names the card sections it went into.
import { cardTraceText } from '../core/journal-write.mjs';

// A card write's entry carries what it left the card at (cardTrace); a one-line render says it.
export function traced(e) { return e.card && Array.isArray(e.card.sections) ? ` [${cardTraceText(e.card)}]` : ''; }
