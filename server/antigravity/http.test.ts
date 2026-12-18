import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../accounts/service';
import { createApiHandler } from '../http/app';
import { createRequestGuard } from '../http/guard';
import { Hub } from '../http/sse';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import type { AntigravityHookEvent, AntigravityLive } from '../sources/antigravity/live';
import { tempDir } from '../test/fixtures';
import { request } from '../test/permission-server';
import { parseAntigravityEvent } from './http';

setQuiet(true);

const CONV_ID = 'acf69a00-1752-40fb-9a0a-50dfd1f05491';
const REMOTE = 'x-test-remote';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(live?: AntigravityLive): Promise<{ base: string }> {
  const tmp = tempDir();
  const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
  const hub = new Hub(office, { throttleMs: 10 });
  const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => {} });
  const api = createApiHandler({
    office,
    hub,
    accounts,
    sources: () => [],
    version: 't',
    inDocker: false,
    antigravityLive: live,
  });
  const guard = createRequestGuard({ allowedHosts: new Set(['habblaud.lan']) });
  const server = http.createServer((req, res) => {
    const remote = req.headers[REMOTE];
    Object.defineProperty(req.socket, 'remoteAddress', { value: typeof remote === 'string' ? remote : '127.0.0.1', configurable: true });
    if (guard(req, res)) return;
    if (!api(req, res, new URL(req.url ?? '/', 'http://x'))) res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  close = () =>
    new Promise((ok) => {
      hub.stop();
      server.closeAllConnections();
      server.close(() => {
        tmp.cleanup();
        ok();
      });
    });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('parseAntigravityEvent', () => {
  it('valida campos obrigatórios e normaliza payload completo', () => {
    const ev = parseAntigravityEvent({
      conversationId: CONV_ID.toUpperCase(),
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      workspacePaths: ['/work/proj', 'relative-ignored'],
      transcriptPath: '/Users/dev/.gemini/antigravity-cli/brain/x/transcript.jsonl',
      modelName: 'gemini-3-pro',
      toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: 'npm test' } },
      stepIdx: 4,
      invocationNum: 1,
    });
    expect(ev).toEqual({
      conversationId: CONV_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      workspacePaths: ['/work/proj'],
      transcriptPath: '/Users/dev/.gemini/antigravity-cli/brain/x/transcript.jsonl',
      modelName: 'gemini-3-pro',
      toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: 'npm test' } },
      stepIdx: 4,
      invocationNum: 1,
    });
  });

  it('recusa UUID inválido ou hookEventName desconhecido', () => {
    expect(() => parseAntigravityEvent(null)).toThrow();
    expect(() => parseAntigravityEvent({ conversationId: 'bad', hookEventName: 'SessionStart' })).toThrow();
    expect(() => parseAntigravityEvent({ conversationId: CONV_ID, hookEventName: 'UnknownEvent' })).toThrow();
  });
});

describe('POST /api/antigravity/events', () => {
  it('entrega eventos válidos ao AntigravityLive e expõe antigravityEvents no /api/health', async () => {
    const received: AntigravityHookEvent[] = [];
    const { base } = await serve({ applyHookEvent: (e) => (received.push(e), true) });

    const health = await request(base, '/api/health');
    expect(health).toMatchObject({ status: 200, json: { antigravityEvents: true } });

    const ok = await request(base, '/api/antigravity/events', {
      method: 'POST',
      body: { conversationId: CONV_ID, hookEventName: 'SessionStart', cwd: '/work/proj' },
    });
    expect(ok).toMatchObject({ status: 200, json: { ok: true } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ conversationId: CONV_ID, hookEventName: 'SessionStart', cwd: '/work/proj' });

    const bad = await request(base, '/api/antigravity/events', {
      method: 'POST',
      body: { conversationId: 'invalid', hookEventName: 'SessionStart' },
    });
    expect(bad.status).toBe(400);
  });

  it('devolve 404 quando a fonte do Antigravity está desligada e 403 fora de localhost', async () => {
    const { base } = await serve(undefined);
    const health = await request(base, '/api/health');
    expect(health).toMatchObject({ status: 200, json: { antigravityEvents: false } });

    const off = await request(base, '/api/antigravity/events', {
      method: 'POST',
      body: { conversationId: CONV_ID, hookEventName: 'Stop' },
    });
    expect(off.status).toBe(404);

    const remoteHost = await request(base, '/api/antigravity/events', {
      method: 'POST',
      headers: { Host: 'habblaud.lan' },
      body: { conversationId: CONV_ID, hookEventName: 'Stop' },
    });
    expect(remoteHost.status).toBe(403);

    const remoteIp = await request(base, '/api/antigravity/events', {
      method: 'POST',
      headers: { [REMOTE]: '10.0.0.5' },
      body: { conversationId: CONV_ID, hookEventName: 'Stop' },
    });
    expect(remoteIp.status).toBe(403);
  });
});
