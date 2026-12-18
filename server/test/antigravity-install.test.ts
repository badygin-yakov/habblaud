import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildHookSpec,
  configPath,
  defaultHooksPath,
  HOOK_KEY,
  HOOK_SCRIPT,
  parseArgs,
  planInstall,
  planUninstall,
  run,
  type RunContext,
} from '../../scripts/antigravity-install';
import { tempDir } from './fixtures';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function mkHome(): string {
  const t = tempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

describe('antigravity-install.ts', () => {
  it('planInstall e planUninstall preservam outras chaves em hooks.json e são idempotentes', () => {
    const cmd = 'node "/repo/mod/habblaud-antigravity/hook.mjs"';
    const existing = { 'other-plugin': { Stop: [{ type: 'command', command: 'echo ok' }] } };

    const p1 = planInstall(existing, cmd);
    expect(p1.action).toBe('install');
    if (p1.action !== 'install') return;
    expect(p1.file['other-plugin']).toEqual(existing['other-plugin']);
    expect(p1.file[HOOK_KEY]).toEqual(buildHookSpec(cmd));

    // Segunda vez: idempotente.
    expect(planInstall(p1.file, cmd)).toMatchObject({ action: 'none' });

    // Uninstall remove só a chave "habblaud".
    const u1 = planUninstall(p1.file);
    expect(u1.action).toBe('uninstall');
    if (u1.action !== 'uninstall') return;
    expect(u1.file).toEqual(existing);
    expect(planUninstall(u1.file)).toMatchObject({ action: 'none' });
  });

  it('parseArgs aceita --port, --dry-run, --config e -h', () => {
    expect(parseArgs(['--help'])).toBe('help');
    expect(parseArgs(['install', '--dry-run', '--port', '4848', '--config', '/tmp/hooks.json'])).toEqual({
      command: 'install',
      dryRun: true,
      port: 4848,
      config: '/tmp/hooks.json',
    });
    expect(() => parseArgs(['install', '--port', '0'])).toThrow();
    expect(() => parseArgs([])).toThrow();
  });

  it('install, status e uninstall gravam hooks.json + antigravity-hook.json e fazem backup', async () => {
    const home = mkHome();
    const hooksFile = defaultHooksPath(home);
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    writeFileSync(hooksFile, `${JSON.stringify({ custom: { Stop: [] } }, null, 2)}\n`);

    const lines: string[] = [];
    const ctx: RunContext = {
      env: { HOME: home },
      home,
      now: new Date('2026-12-18T12:00:00Z'),
      hookPath: HOOK_SCRIPT,
      out: (l) => lines.push(l),
      platform: 'darwin',
      health: async () => ({ antigravityEvents: true }),
    };

    // Dry-run não grava nada.
    expect(await run({ command: 'install', dryRun: true, port: 4747 }, ctx)).toBe(0);
    expect(JSON.parse(readFileSync(hooksFile, 'utf8'))).toEqual({ custom: { Stop: [] } });
    expect(existsSync(configPath(home))).toBe(false);

    // Install real.
    lines.length = 0;
    expect(await run({ command: 'install', dryRun: false, port: 4848 }, ctx)).toBe(0);
    const saved = JSON.parse(readFileSync(hooksFile, 'utf8')) as Record<string, unknown>;
    expect(saved.custom).toEqual({ Stop: [] });
    expect(saved[HOOK_KEY]).toBeDefined();
    expect(JSON.parse(readFileSync(configPath(home), 'utf8'))).toEqual({ port: 4848 });

    // Status confirma instalado e Habblaud respondendo.
    lines.length = 0;
    expect(await run({ command: 'status', dryRun: false, port: 4747 }, ctx)).toBe(0);
    expect(lines.some((l) => l.includes('hooks.json'))).toBe(true);
    expect(lines.some((l) => l.includes('4848'))).toBe(true);

    // Uninstall remove só a chave "habblaud".
    lines.length = 0;
    expect(await run({ command: 'uninstall', dryRun: false, port: 4747 }, ctx)).toBe(0);
    const after = JSON.parse(readFileSync(hooksFile, 'utf8')) as Record<string, unknown>;
    expect(after).toEqual({ custom: { Stop: [] } });
  });
});

describe('mod/habblaud-antigravity/hook.mjs', () => {
  const convId = 'acf69a00-1752-40fb-9a0a-50dfd1f05491';

  it('retorna {} em SessionStart, {"decision":"stop"} em Stop, grava antigravity-sessions/ e sai com 0 mesmo com Habblaud fora do ar', () => {
    const home = mkHome();
    const env = { ...process.env, HOME: home, HABBLAUD_DATA_DIR: join(home, '.habblaud'), HABBLAUD_PORT: '1' };

    const startRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
      env,
      input: JSON.stringify({
        conversationId: convId,
        hookEventName: 'SessionStart',
        cwd: '/work/proj',
        modelName: 'gemini-3-pro',
      }),
      encoding: 'utf8',
    });
    expect(startRes.status).toBe(0);
    expect(JSON.parse(startRes.stdout.trim())).toEqual({});

    const metaPath = join(home, '.habblaud', 'antigravity-sessions', `${convId}.json`);
    expect(existsSync(metaPath)).toBe(true);
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toMatchObject({
      conversationId: convId,
      cwd: '/work/proj',
      modelName: 'gemini-3-pro',
      hookEventName: 'SessionStart',
    });

    const stopRes = spawnSync(process.execPath, [HOOK_SCRIPT], {
      env,
      input: JSON.stringify({
        conversationId: convId,
        hookEventName: 'Stop',
        cwd: '/work/proj',
        fullyIdle: true,
      }),
      encoding: 'utf8',
    });
    expect(stopRes.status).toBe(0);
    expect(JSON.parse(stopRes.stdout.trim())).toEqual({ decision: 'stop' });
  });
});
