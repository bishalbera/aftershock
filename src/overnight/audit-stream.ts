import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { Hold } from '../campaign/identity.ts';
import { storageCap } from './log.ts';

export function requireEvidence(value: unknown, category: string): asserts value {
  if (!value) throw new Hold(category);
}

// Match the writer's size limits and require the terminating newline. readline
// alone would accept a truncated tail and buffer an arbitrarily large line.
export async function* artifactLines(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    requireEvidence(initial.isFile() && initial.nlink === 1 && initial.uid === process.getuid!() &&
      (initial.mode & 0o077) === 0 && initial.size > 0 && initial.size <= storageCap, 'Unsafe or empty shift artifact');
    const cap = 512 * 1024;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let parts: Buffer[] = [], bytes = 0, read = 0;
    while (read < initial.size) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, initial.size - read));
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      read += bytesRead;
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        bytes += part.length;
        requireEvidence(bytes < cap, 'Oversized shift record');
        parts.push(part);
        if (end < 0) break;
        let record: unknown;
        try { record = JSON.parse(decoder.decode(Buffer.concat(parts, bytes))); }
        catch { throw new Hold('Invalid shift JSON record'); }
        requireEvidence(record && typeof record === 'object' && !Array.isArray(record), 'Invalid shift record shape');
        yield { record, bytes: bytes + 1 };
        parts = []; bytes = 0; start = end + 1;
      }
    }
    const final = await file.stat();
    requireEvidence(!bytes && read === initial.size && final.size === initial.size && final.mtimeMs === initial.mtimeMs &&
      final.ctimeMs === initial.ctimeMs, 'Truncated or changing shift artifact');
  } finally { await file.close(); }
}

export const sha = /^[a-f0-9]{40}$/;
export const digest = /^[a-f0-9]{64}$/;
export const whole = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export function timestamp(value: unknown) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  requireEvidence(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'Invalid recorded timestamp');
  return ms;
}
