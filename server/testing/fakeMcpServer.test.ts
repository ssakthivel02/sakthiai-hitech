import { describe, expect, it } from 'vitest';
import { startFakeMcp } from './fakeMcpServer';

describe('synthetic MCP diagnostic server asynchronous handlers', () => {
  it('returns the resolved diagnostic value rather than serializing a Promise as empty data', async () => {
    const server = await startFakeMcp();
    try {
      server.handlers.async_probe = async () => { await Promise.resolve(); return { content: [{ type: 'text', text: 'Observed HTTP status 404' }] }; };
      const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'async_probe', arguments: {} } }) });
      expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'Observed HTTP status 404' }] } });
    } finally { await server.close(); }
  });
  it.each([false, true])('contains a failed diagnostic without disclosing its error (async=%s)', async asynchronous => {
    const server = await startFakeMcp();
    try {
      const fail = () => { throw new Error('MODEL_ONLY_MARKER'); };
      server.handlers.failed_probe = asynchronous ? async () => fail() : fail;
      const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'failed_probe', arguments: {} } }) });
      const body = await response.json(); expect(body).toMatchObject({ id: 8, error: { code: -32603, message: 'Synthetic diagnostic handler failed' } });
      expect(JSON.stringify(body)).not.toContain('MODEL_ONLY_MARKER');
    } finally { await server.close(); }
  });
});
