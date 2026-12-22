import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { localTestUrl } from '../tools/production-pace.mjs';

describe('where the usage request may go', () => {
  it('refuses any address that is not this machine, so the sign-in token cannot be sent elsewhere', () => {
    for (const bad of ['https://example.com/usage', 'http://127.0.0.1.example.com/', 'http://localhost@example.com/',
      'https://127.0.0.1/', 'file:///etc/passwd', '', undefined]) assert.equal(localTestUrl(bad), undefined, String(bad));
  });
  it('allows a test server on this machine', () => {
    assert.equal(localTestUrl('http://127.0.0.1:4000/usage'), 'http://127.0.0.1:4000/usage');
  });
});
