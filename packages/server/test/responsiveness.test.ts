import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ServerMessage } from '@eyrie/core';
import { GraphEngine } from '@eyrie/engine';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.js';

const { pauses } = vi.hoisted(() => ({ pauses: new Map<unknown, () => Promise<void>>() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      await pauses.get(args[0])?.();
      return fs.readdir(...args);
    },
    stat: async (...args: Parameters<typeof fs.stat>) => {
      await pauses.get(args[0])?.();
      return fs.stat(...args);
    },
  };
});

function pauseFilesystem(path: string) {
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  let waiting = false;
  pauses.set(path, () => {
    waiting = true;
    return paused;
  });
  return {
    entered: () => vi.waitFor(() => expect(waiting, `Waiting for filesystem access to ${basename(path)}`).toBe(true), { timeout: 5_000 }),
    release: () => {
      pauses.delete(path);
      release();
    },
  };
}

it('serves state and a WebSocket hello during slow Health and watcher I/O, then delivers the live edit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eyrie-slow-repo-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'eyrie-data-'));
  const engine = new GraphEngine({ root, dataDir, watch: true });
  const token = 'test-token';
  try {
    writeFileSync(join(root, 'initial.ts'), 'export const initial = 1;');
    writeFileSync(join(root, 'migration.sql'), 'select 1;');
    await engine.start();
    const server = await startServer({ engine, host: '127.0.0.1', port: 0, token });
    const addedFile = join(root, 'added.ts');
    const directoryRead = pauseFilesystem(root);
    const watcherStat = pauseFilesystem(addedFile);
    const get = (route: string, signal: AbortSignal) => fetch(`${server.url}${route}`, { headers: { 'x-eyrie-token': token }, signal });
    const abortHealth = new AbortController();
    const health = get('/api/check', abortHealth.signal);
    void health.catch(() => {}); // The other requests are asserted first.
    let ws: WebSocket | undefined;
    try {
      writeFileSync(addedFile, 'export const added = 2;');
      await Promise.all([directoryRead.entered(), watcherStat.entered()]);

      ws = new WebSocket(`${server.url.replace('http', 'ws')}/ws?token=${token}`, { handshakeTimeout: 4_000 });
      const [[hello], state] = await Promise.all([
        once(ws, 'message', { signal: AbortSignal.timeout(4_000) }),
        get('/api/state', AbortSignal.timeout(4_000)),
      ]);
      expect(state.status).toBe(200);
      const snapshot = await state.json() as Omit<Extract<ServerMessage, { type: 'hello' }>, 'type'>;
      expect(snapshot).toMatchObject({ seq: 0, stats: { files: 1 }, architecture: { nodes: expect.any(Array), edges: expect.any(Array) } });
      expect(JSON.parse(String(hello))).toMatchObject({ type: 'hello', ...snapshot });

      const nextBatch = once(ws, 'message', { signal: AbortSignal.timeout(4_000) });
      watcherStat.release();
      const [batch] = await nextBatch;
      expect(JSON.parse(String(batch))).toMatchObject({
        type: 'batch', seq: 1, files: [{ file: 'added.ts', change: 'add' }], stats: { files: 2 },
      });

      directoryRead.release();
      const checked = await health;
      expect(checked.status).toBe(200);
      expect(await checked.json()).toMatchObject({ filesChecked: 3 });
    } finally {
      directoryRead.release();
      watcherStat.release();
      abortHealth.abort();
      ws?.terminate();
      await server.close();
    }
  } finally {
    await engine.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
