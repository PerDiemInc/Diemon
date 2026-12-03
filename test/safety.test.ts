import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets, redact, redactDeep, registerSecret } from '../src/safety/redact.js';
import { RefLabels, matchesNeverPress, neverPressDenial, selectorValues } from '../src/safety/neverPress.js';
import { loadSecretFiles, parseDotenv } from '../src/safety/secrets.js';
import { tempDir } from './helpers.js';

afterEach(() => clearRegisteredSecrets());

describe('redact', () => {
  it('hides credentials by name and shape', () => {
    expect(redact('Authorization: Bearer abcdefghijklmnop')).toBe('Authorization: Bearer [redacted-token]');
    expect(redact('{"password": "hunter2!", "user": "x"}')).toBe('{"password": "[redacted-secret]", "user": "x"}');
    expect(redact('GET /x?api_key=abc123def&x=1')).toBe('GET /x?api_key=[redacted-secret]&x=1');
    expect(redact('token: abcdef123456')).toBe('token: [redacted-secret]');
    expect(redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefgh')).toBe('jwt [redacted-token]');
    expect(redact('key sk_live_abcdefghijkl1234')).toBe('key [redacted-secret]');
    expect(redact('https://user:pa55word@host.test/x')).toBe('https://user:[redacted-secret]@host.test/x');
    expect(redact('-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----')).toBe('[redacted-secret]');
  });

  it('hides emails and Luhn-valid card numbers but not ordinary numbers or file names', () => {
    expect(redact('mail jane.doe@example.com now')).toBe('mail [redacted-email] now');
    expect(redact('card 4242 4242 4242 4242 ok')).toBe('card [redacted-card] ok');
    expect(redact('order 1234567890123 total')).toBe('order 1234567890123 total');
    expect(redact('icon@2x.png')).toBe('icon@2x.png');
    expect(redact('password: required')).toBe('password: required');
  });

  it('hides registered values everywhere, including inside JSON values and keys', () => {
    registerSecret('s3cr3t-value-123');
    registerSecret('abc');
    expect(redact('x s3cr3t-value-123 y abc')).toBe('x [redacted-secret] y abc');
    expect(redactDeep({ a: ['s3cr3t-value-123'], 's3cr3t-value-123': 1 })).toEqual({ a: ['[redacted-secret]'], '[redacted-secret]': 1 });
  });

  it('registers the values of secrets files, never their names', () => {
    const dir = tempDir();
    writeFileSync(join(dir, '.env'), '# comment\nexport API_TOKEN="tok-123456789"\nPLAIN=value-abcdef # trailing\nSHORT=ab\n');
    expect(parseDotenv('A=1\nB="two words"\n')).toEqual({ A: '1', B: 'two words' });
    expect(loadSecretFiles(dir, ['.env', 'missing.env'])).toEqual({ registered: 3, missing: ['missing.env'] });
    expect(redact('API_TOKEN tok-123456789 value-abcdef ab')).toBe('API_TOKEN [redacted-secret] [redacted-secret] ab');
  });
});

describe('neverPress guard', () => {
  const list = ['Pay', 'Delete account', 'Buy'];

  it('matches case-insensitive label prefixes', () => {
    expect(matchesNeverPress('pay now', list)).toBe('Pay');
    expect(matchesNeverPress('  Delete Account forever', list)).toBe('Delete account');
    expect(matchesNeverPress('Apple Pay', list)).toBeUndefined();
    expect(matchesNeverPress('General', list)).toBeUndefined();
  });

  it('checks every value of a selector', () => {
    expect(selectorValues('label="Pay now" role=button')).toEqual(['Pay now', 'button']);
    expect(neverPressDenial('label="Pay now"', list, new RefLabels())).toMatch(/neverPress/);
    expect(neverPressDenial('id="buy-button"', list, new RefLabels())).toMatch(/"Buy"/);
    expect(neverPressDenial('label="General"', list, new RefLabels())).toBeUndefined();
  });

  it('resolves refs from the latest snapshot and settle diffs, refusing refs it never saw', () => {
    const refs = new RefLabels();
    refs.setSnapshot('App: x\nSnapshot (interactive): 2 nodes\n@e1 [button] "General" id=general\n@e2 [button] "Pay $5.00"');
    expect(neverPressDenial('@e1', list, refs)).toBeUndefined();
    expect(neverPressDenial('@e2', list, refs)).toMatch(/Pay \$5\.00/);
    expect(neverPressDenial('@e9', list, refs)).toMatch(/not in the latest snapshot/);
    refs.addLines(['+ @e9~s123 [button] "Buy it"']);
    expect(neverPressDenial('@e9~s123', list, refs)).toMatch(/"Buy"/);
    expect(neverPressDenial('@e1', [], refs)).toBeUndefined();
  });
});
