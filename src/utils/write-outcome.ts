/**
 * What the result of a write means for the ticket card (ui/ticket-card.ts).
 *
 * A normal result is not proof that the write happened. A tool error comes back
 * with isError set, and a gateway that holds writes for approval answers with a
 * normal result such as {"status":"pending","message":"NOT EXECUTED. ..."}.
 */
export type WriteOutcome = 'done' | 'pending' | 'needs_confirmation' | 'not_done' | 'unknown';

interface ToolResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}

function jsonObject(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function writeOutcome(result: ToolResultLike | null | undefined): WriteOutcome {
  if (!result) return 'unknown';
  for (const block of result.content ?? []) {
    const reply = block.type === 'text' ? jsonObject(block.text) : null;
    if (!reply) continue;
    if (reply.status === 'pending' && typeof reply.request_id === 'string') return 'pending';
    if (reply.status === 'confirmation_required') return 'needs_confirmation';
    const message = typeof reply.message === 'string' ? reply.message : '';
    if (reply.executed === false || /^NOT (EXECUTED|PROPOSED)\b/.test(message)) return 'not_done';
  }
  // The write is sent once, so an error can also mean the reply was lost.
  return result.isError ? 'unknown' : 'done';
}
