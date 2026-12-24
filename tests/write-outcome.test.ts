import { writeOutcome } from '../src/utils/write-outcome.js';

const reply = (value: unknown, isError = false) => ({
  isError,
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
});

describe('writeOutcome', () => {
  test('is done for the note tool\'s own reply', () => {
    expect(writeOutcome(reply({ message: 'Created ticket note 7 on ticket ID 5', data: 7 }))).toBe('done');
    expect(writeOutcome({ content: [] })).toBe('done');
  });

  test('is pending when the change waits for an administrator', () => {
    const message = 'NOT EXECUTED. Ask a human administrator to review this exact request.';
    expect(writeOutcome(reply({ request_id: 'abc', status: 'pending', message }))).toBe('pending');
    expect(writeOutcome(reply({ request_id: 'abc', status: 'pending', executed: false, message }))).toBe('pending');
  });

  test('needs confirmation when the gateway answers with a preview', () => {
    const preview = { status: 'confirmation_required', executed: false, message: 'NOT EXECUTED.' };
    expect(writeOutcome(reply(preview))).toBe('needs_confirmation');
  });

  test.each(['declined', 'not_confirmed'])('is not done for %s', (status) => {
    expect(writeOutcome(reply({ status, executed: false, message: 'NOT EXECUTED.' }))).toBe('not_done');
  });

  test('is not done when the gateway refused the change before sending it', () => {
    expect(writeOutcome(reply({ status: 'refused', executed: false, message: 'NOT PROPOSED.' }, true))).toBe('not_done');
  });

  test('is unknown for a tool error or no result', () => {
    expect(writeOutcome(reply('Error: Autotask returned HTTP 500', true))).toBe('unknown');
    expect(writeOutcome(undefined)).toBe('unknown');
  });
});
