import { describe, expect, it } from 'vitest';
import { EXPORT_CONTENT_TYPES, exportContentType, isAllowedHost, isPairHost, isPairOrigin } from '../src/serve/server.js';
import { EXPORT_FORMAT_INFO } from '../src/core/index.js';
import type { ExportFormat } from '../src/core/index.js';

describe('isPairOrigin (the route that hands out the bearer token)', () => {
  const host = '127.0.0.1:41733';
  it('answers a top-level navigation (no Origin)', () => {
    expect(isPairOrigin(undefined, host)).toBe(true);
    expect(isPairOrigin(undefined, undefined)).toBe(true);
  });
  it('answers the server page itself, ignoring case and padding', () => {
    expect(isPairOrigin(`http://${host}`, host)).toBe(true);
    expect(isPairOrigin(` HTTP://127.0.0.1:41733 `, ` ${host} `)).toBe(true);
  });
  it('refuses another origin, an extension origin, "null" and a different port', () => {
    for (const o of ['https://evil.example', 'chrome-extension://abc', 'moz-extension://abc', 'null', 'http://127.0.0.1:1', 'https://127.0.0.1:41733', '']) {
      expect(isPairOrigin(o, host), o).toBe(false);
    }
  });
  it('refuses an Origin without a Host to compare to', () => {
    expect(isPairOrigin('http://127.0.0.1:41733', undefined)).toBe(false);
  });
});

describe('isPairHost / isAllowedHost', () => {
  it('pair accepts only the exact loopback names with the port', () => {
    expect(isPairHost('localhost:5', 5)).toBe(true);
    expect(isPairHost('LOCALHOST:5', 5)).toBe(true);
    expect(isPairHost('localhost:6', 5)).toBe(false);
    expect(isPairHost('evil.example:5', 5)).toBe(false);
    expect(isPairHost(undefined, 5)).toBe(false);
  });
  it('rejects a rebound DNS name but accepts loopback literals', () => {
    expect(isAllowedHost('rebind.example:5', 5)).toBe(false);
    expect(isAllowedHost('[::1]:5', 5)).toBe(true);
    expect(isAllowedHost('127.0.0.1', 5)).toBe(false);
    expect(isAllowedHost('10.0.0.2:5', 5)).toBe(false);
  });
  it('accepts the bound address of a non-loopback bind, any IP literal for a wildcard', () => {
    expect(isAllowedHost('10.0.0.2:5', 5, '10.0.0.2')).toBe(true);
    expect(isAllowedHost('10.0.0.3:5', 5, '10.0.0.2')).toBe(false);
    expect(isAllowedHost('192.168.1.9:5', 5, '0.0.0.0')).toBe(true);
    expect(isAllowedHost('[fe80::1]:5', 5, '::')).toBe(true);
    expect(isAllowedHost('rebind.example:5', 5, '0.0.0.0')).toBe(false);
  });
});

describe('exportContentType', () => {
  it('gives every export format a UTF-8 text-ish content type', () => {
    for (const format of Object.keys(EXPORT_FORMAT_INFO) as ExportFormat[]) {
      const type = exportContentType(format);
      expect(type, format).toMatch(/; charset=utf-8$/);
      expect(Object.values(EXPORT_CONTENT_TYPES)).toContain(type);
    }
  });
  it('maps JSON and CSV formats to their own types', () => {
    expect(exportContentType('json')).toBe('application/json; charset=utf-8');
    expect(exportContentType('csv')).toBe('text/csv; charset=utf-8');
  });
});
