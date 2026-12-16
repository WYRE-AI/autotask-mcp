// #316: Autotask's REST API returns only the plain text of a Rich Text note,
// and images pasted into a note body get no attachment record. A note whose
// description comes back empty may still hold inline images, so
// autotask_search_ticket_notes flags it instead of presenting it as "no data".

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler, flagInlineOnlyNotes } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import { _resetZoneUrlCache } from '../src/utils/config';

const logger = new Logger('error');

const config: McpServerConfig = {
  name: 'test-server',
  version: '0.0.0',
  autotask: {
    username: 'user@example.com',
    secret: 'secret',
    integrationCode: 'integration-code',
    apiUrl: 'https://webservices2.autotask.net/ATServicesRest/',
  },
};

const NOTES = [
  { id: 1, ticketID: 100, title: 'Typed note', description: 'Rebooted the switch.' },
  { id: 2, ticketID: 100, title: 'Pasted chart only', description: '' },
  { id: 3, ticketID: 100, title: 'Whitespace only', description: ' \r\n\n ' },
  { id: 4, ticketID: 100, title: 'No description field' },
  { id: 5, ticketID: 100, title: 'Labels around images', description: 'Team 1:\n\n\nTeam 2:' },
];

beforeEach(() => {
  _resetZoneUrlCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('flagInlineOnlyNotes', () => {
  test('flags only notes with no text', () => {
    const flagged = flagInlineOnlyNotes(NOTES as any[]);
    expect(flagged.map(n => (n as any).contentMayBeInlineOnly === true)).toEqual([false, true, true, true, false]);
    expect(flagged[0]).not.toHaveProperty('contentMayBeInlineOnly');
    expect(flagged[0]).toBe(NOTES[0]);
  });

  test('does not mutate the input notes', () => {
    const input = [{ id: 9, description: '' }];
    flagInlineOnlyNotes(input);
    expect(input[0]).not.toHaveProperty('contentMayBeInlineOnly');
  });
});

describe('autotask_search_ticket_notes inline-only hint', () => {
  test('marks empty notes in the tool result without extra attachment calls', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ items: NOTES, pageDetails: { nextPageUrl: null } }),
    } as unknown as Response);
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);

    const result = await handler.callTool('autotask_search_ticket_notes', { ticketId: 100 });

    expect(result.isError).toBeFalsy();
    const urls = fetchMock.mock.calls.map(c => String(c[0]));
    // One notes query; the hint never triggers per-note attachment lookups.
    expect(urls.filter(u => /\/Notes/i.test(u))).toHaveLength(1);
    expect(urls.filter(u => /Attachment/i.test(u))).toEqual([]);
    const text = (result.content as any[]).map(c => c.text ?? '').join('\n');
    const byId = new Map<number, any>();
    const visit = (v: any): void => {
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === 'object') {
        if (typeof v.id === 'number' && 'ticketID' in v) byId.set(v.id, v);
        Object.values(v).forEach(visit);
      }
    };
    visit(JSON.parse(text));
    expect(byId.get(1)?.contentMayBeInlineOnly).toBeUndefined();
    expect(byId.get(2)?.contentMayBeInlineOnly).toBe(true);
    expect(byId.get(3)?.contentMayBeInlineOnly).toBe(true);
    expect(byId.get(4)?.contentMayBeInlineOnly).toBe(true);
    expect(byId.get(5)?.contentMayBeInlineOnly).toBeUndefined();
  });
});

describe('note tool descriptions (#316)', () => {
  const desc = (name: string) => TOOL_DEFINITIONS.find(t => t.name === name)!.description;

  test('note-attachment search no longer claims pasted images live there', () => {
    const d = desc('autotask_search_ticket_note_attachments');
    expect(d).not.toMatch(/often a pasted image/);
    expect(d).toMatch(/cannot be retrieved/);
    expect(d).toMatch(/contentMayBeInlineOnly/);
  });

  test('note search explains plain text and the hint flag', () => {
    const d = desc('autotask_search_ticket_notes');
    expect(d).toMatch(/plain-text/);
    expect(d).toMatch(/contentMayBeInlineOnly: true/);
  });
});
