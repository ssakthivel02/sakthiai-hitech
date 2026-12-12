import { describe, expect, it } from 'vitest';
import { qualificationModelBase } from './modelEndpoint';

describe('qualification model base URL preflight', () => {
  it('preserves supported loopback base URLs, including proxy prefixes', () => {
    for (const raw of ['http://127.0.0.1:8897', 'http://127.0.0.1:8897/v1', 'http://localhost:8897/v1/', 'http://[::1]:8897/proxy/v1']) expect(qualificationModelBase(raw).toString()).toBe(new URL(raw).toString());
  });
  it('rejects an already complete route rather than allowing a second route to be appended', () => {
    for (const raw of ['http://127.0.0.1:8897/v1/chat/completions', 'http://localhost:8897/chat/completions/', 'http://[::1]:8897/proxy/v1/chat/completions///']) expect(() => qualificationModelBase(raw)).toThrow('QUALIFICATION_REQUIRES_MODEL_BASE_URL');
  });
  it('retains loopback-only HTTP and refuses credentials, queries and fragments without echoing them', () => {
    for (const raw of ['', 'not-a-url', 'https://127.0.0.1:8897/v1', 'http://169.254.169.254/v1', 'http://10.0.0.1/v1', 'http://localhost.evil.invalid/v1', 'http://127.0.0.2/v1', 'http://[::ffff:127.0.0.1]/v1', 'http://operator:FAKE_TEST_PASSWORD@127.0.0.1/v1', 'http://127.0.0.1/v1?token=FAKE_TEST_TOKEN', 'http://127.0.0.1/v1#FAKE_TEST_FRAGMENT']) expect(() => qualificationModelBase(raw)).toThrow(/^QUALIFICATION_REQUIRES_LOOPBACK_MODEL$/);
  });
});
