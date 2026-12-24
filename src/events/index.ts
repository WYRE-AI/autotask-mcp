import type { Logger } from '../utils/logger.js';
import { createEventRegistry, createEventsHandler } from '../vendor/mcp-events-kit/index.js';
import { ticketCreated } from './ticket-created.js';

export const AUTOTASK_EVENT_DEFINITIONS = [ticketCreated] as const;
export const autotaskEventRegistry = createEventRegistry(AUTOTASK_EVENT_DEFINITIONS);

export function createAutotaskEventsHandler({ s2sSubkey, logger }: {
  s2sSubkey: string;
  logger: Logger;
}) {
  return createEventsHandler({
    registry: autotaskEventRegistry,
    s2sSubkey,
    nextPollMs: 30_000,
    logger: {
      info: message => logger.info(message),
      error: message => logger.error(message),
    },
  });
}
