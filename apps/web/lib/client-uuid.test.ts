import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClientUuid } from './client-uuid';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createClientUuid', () => {
  it('delegates to globalThis.crypto.randomUUID when available', () => {
    const randomUUID = vi.fn(() => '11111111-2222-4333-8444-555555555555');
    vi.stubGlobal('crypto', { randomUUID });
    expect(createClientUuid()).toBe('11111111-2222-4333-8444-555555555555');
    expect(randomUUID).toHaveBeenCalledTimes(1);
  });

  it('generates unique RFC 4122 v4 UUIDs via getRandomValues in non-secure HTTP contexts', () => {
    let seed = 1;
    vi.stubGlobal('crypto', {
      getRandomValues(buffer: Uint8Array) {
        for (let i = 0; i < buffer.length; i += 1) {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          buffer[i] = (seed >>> 24) & 0xff;
        }
        return buffer;
      },
    });
    const ids = new Set(Array.from({ length: 20 }, () => createClientUuid()));
    expect(ids.size).toBe(20);
    for (const id of ids) {
      expect(id).toMatch(UUID_V4_RE);
    }
  });

  it('falls back safely to valid RFC 4122 v4 UUID when Web Crypto is absent', () => {
    vi.stubGlobal('crypto', undefined);
    const id = createClientUuid();
    expect(id).toMatch(UUID_V4_RE);
  });
});
