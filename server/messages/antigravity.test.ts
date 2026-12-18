import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Activity, AgentInfo } from '../../shared/types';
import { tempDir } from '../test/fixtures';
import { antigravityMessageArgs, createAntigravityMessageRunner, parseAgyServerStatus, probeAgyServer } from './antigravity';
import { ERR_ANTIGRAVITY_UNAVAILABLE, MessageRegistry, type OfficeLike } from './registry';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const CONV_ID = 'acf69a00-1752-40fb-9a0a-50dfd1f05491';

function fakeOffice(agents: AgentInfo[]): OfficeLike & { dirty: number; activities: Array<{ id: string; activity: Activity }> } {
  const map = new Map(agents.map((a) => [a.id, a]));
  const o = {
    dirty: 0,
    activities: [] as Array<{ id: string; activity: Activity }>,
    get: (id: string) => map.get(id),
    list: () => [...map.values()],
    markDirty: () => void o.dirty++,
    addActivity: (id: string, activity: Activity) => void o.activities.push({ id, activity }),
  };
  return o;
}

function agyAgent(over: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: `antigravity-cli:${CONV_ID}`,
    kind: 'main',
    provider: 'antigravity',
    roomId: '/work/proj',
    name: 'Giovana',
    look: 'f',
    role: 'Agente principal (Antigravity)',
    sessionId: CONV_ID,
    account: 'antigravity-cli',
    status: 'idle',
    recent: [],
    tasks: [],
    startedAt: 0,
    lastEventAt: 0,
    statusSince: 0,
    stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
    seed: 1,
    ...over,
  };
}

function writeFakeAgy(dir: string, logPath: string): string {
  const bin = join(dir, 'agy');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'server' && args[1] === 'status') {
  console.log(process.env.FAKE_AGY_STATUS || 'Status: inactive');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
if (process.env.FAKE_AGY_WARN) {
  console.error(process.env.FAKE_AGY_WARN);
  process.exit(0);
}
if (process.env.FAKE_AGY_FAIL) {
  console.error(process.env.FAKE_AGY_FAIL);
  process.exit(1);
}
if (process.env.FAKE_AGY_SLOW) {
  setTimeout(() => process.exit(0), Number(process.env.FAKE_AGY_SLOW));
} else {
  process.exit(0);
}
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe('antigravity message runner', () => {
  it('parseAgyServerStatus reconhece ativo vs inativo e antigravityMessageArgs usa "="', () => {
    expect(parseAgyServerStatus('Status: active\nPID: 123\n')).toBe(true);
    expect(parseAgyServerStatus('Status: running\n')).toBe(true);
    expect(parseAgyServerStatus('Status: inactive\n')).toBe(false);
    expect(parseAgyServerStatus('Status: stopped\n')).toBe(false);
    expect(parseAgyServerStatus('')).toBe(false);
    expect(antigravityMessageArgs(CONV_ID, '-flag text')).toEqual(['--server', `--conversation=${CONV_ID}`, '--prompt-interactive=-flag text']);
  });

  it.skipIf(process.platform === 'win32')('probeAgyServer e createAntigravityMessageRunner lidam com ok, turno longo, erro e validação', async () => {
    const t = tempDir();
    cleanups.push(t.cleanup);
    const logPath = join(t.dir, 'calls.jsonl');
    const workDir = join(t.dir, 'proj');
    mkdirSync(workDir, { recursive: true });
    const bin = writeFakeAgy(t.dir, logPath);

    expect(await probeAgyServer(bin, { ...process.env, FAKE_AGY_STATUS: 'Status: inactive' })).toBe(false);
    expect(await probeAgyServer(bin, { ...process.env, FAKE_AGY_STATUS: 'Status: active' })).toBe(true);

    // Entrega imediata com texto começando por "-".
    const okRun = createAntigravityMessageRunner(bin, { env: process.env, graceMs: 300 });
    expect(await okRun({ conversationId: CONV_ID, text: '-p oi', cwd: workDir })).toEqual({ ok: true });
    const calls = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { cwd: string; args: string[] });
    expect(calls[0].args).toEqual(['--server', `--conversation=${CONV_ID}`, '--prompt-interactive=-p oi']);
    expect(calls[0].cwd.endsWith('/proj')).toBe(true);

    // Turno longo (> graceMs): desconecta o cliente temporário após a janela e resolve {ok: true}.
    const slowRun = createAntigravityMessageRunner(bin, { env: { ...process.env, FAKE_AGY_SLOW: '5000' }, graceMs: 120 });
    const t0 = Date.now();
    expect(await slowRun({ conversationId: CONV_ID, text: 'long turn' })).toEqual({ ok: true });
    expect(Date.now() - t0).toBeLessThan(500);

    // Erro imediato no stderr (ex.: servidor caiu) ou aviso de conversa não encontrada.
    const failRun = createAntigravityMessageRunner(bin, { env: { ...process.env, FAKE_AGY_FAIL: 'Error: no shared server running\nmore' }, graceMs: 300 });
    expect(await failRun({ conversationId: CONV_ID, text: 'hi' })).toEqual({ ok: false, error: 'Error: no shared server running' });
    const warnRun = createAntigravityMessageRunner(bin, { env: { ...process.env, FAKE_AGY_WARN: `warning: conversation "${CONV_ID}" not found` }, graceMs: 300 });
    expect(await warnRun({ conversationId: CONV_ID, text: 'hi' })).toEqual({ ok: false, error: `warning: conversation "${CONV_ID}" not found` });

    // Validação local (não executa o binário).
    expect(await okRun({ conversationId: 'invalid-id', text: 'hi' })).toMatchObject({ ok: false });
    expect(await okRun({ conversationId: CONV_ID, text: 'bad\u0000char' })).toMatchObject({ ok: false });
    expect(await createAntigravityMessageRunner(join(t.dir, 'missing'))({ conversationId: CONV_ID, text: 'hi' })).toMatchObject({ ok: false });
  });
});

describe('MessageRegistry com Antigravity', () => {
  it('só libera canMessage quando agy server está ativo, entrega mensagens e atualiza se o servidor cair', async () => {
    const main = agyAgent();
    const sub = agyAgent({ id: 'antigravity-cli:sub', kind: 'sub', parentId: main.id });
    const office = fakeOffice([main, sub]);
    let serverUp = false;
    const sent: Array<{ conversationId: string; text: string; cwd?: string }> = [];
    let failNext: string | undefined;

    const reg = new MessageRegistry({
      office,
      antigravity: {
        probe: async () => serverUp,
        run: async (job) => {
          sent.push(job);
          if (failNext) return { ok: false, error: failNext };
          return { ok: true };
        },
      },
    });

    // Servidor compartilhado desligado: bloqueia envio com orientação clara.
    expect(await reg.refreshAntigravity(true)).toBe(false);
    expect(reg.canMessage(main.id)).toBe(false);
    expect(reg.reachable().has(main.id)).toBe(false);
    expect(reg.send({ agentId: main.id, text: 'hello' })).toEqual({ error: 'unavailable', reason: ERR_ANTIGRAVITY_UNAVAILABLE });

    // Servidor compartilhado sobe: libera canMessage e entrega.
    serverUp = true;
    const dirtyBefore = office.dirty;
    expect(await reg.refreshAntigravity(true)).toBe(true);
    expect(office.dirty).toBeGreaterThan(dirtyBefore);
    expect(reg.canMessage(main.id)).toBe(true);
    expect(reg.canMessage(sub.id)).toBe(false);
    expect(reg.reachable().has(main.id)).toBe(true);

    const r1 = reg.send({ agentId: main.id, text: 'Run checks' });
    expect('message' in r1).toBe(true);
    if (!('message' in r1)) return;
    await new Promise((ok) => setTimeout(ok, 10));
    expect(reg.get(r1.message.id)?.status).toBe('delivered');
    expect(sent).toEqual([{ conversationId: CONV_ID, text: 'Run checks', cwd: '/work/proj' }]);
    expect(office.activities).toHaveLength(1);

    // Falha na entrega marca failed e re-sonda o servidor (derruba canMessage se parou).
    serverUp = false;
    failNext = 'Error: server stopped';
    const r2 = reg.send({ agentId: main.id, text: 'Second msg' });
    expect('message' in r2).toBe(true);
    if (!('message' in r2)) return;
    await new Promise((ok) => setTimeout(ok, 10));
    expect(reg.get(r2.message.id)).toMatchObject({ status: 'failed', error: 'Error: server stopped' });
    expect(reg.canMessage(main.id)).toBe(false);
  });
});
