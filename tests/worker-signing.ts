import { createHmac } from 'node:crypto';

export const secret = 'worker-test-signing-key-for-local-tests';
export const configured = { CONDUIT_S2S_SECRET: secret };
export function sign(key = secret, seconds = Math.floor(Date.now() / 1000)) {
  const timestamp = `t=${seconds}`;
  const signature = createHmac('sha256', key).update(timestamp).digest('hex');
  return `${timestamp},v1=${signature}`;
}
