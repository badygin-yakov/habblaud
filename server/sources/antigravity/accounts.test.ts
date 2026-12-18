import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../test/fixtures';
import {
  antigravityDirFromTranscript,
  detectAntigravityAccounts,
  discoverAntigravityDirs,
  isAntigravityHome,
  isConversationId,
} from './accounts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function mkTmp(): string {
  const t = tempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

describe('antigravity accounts', () => {
  it('valida UUIDs de conversa e deduz pasta raiz a partir de transcriptPath', () => {
    expect(isConversationId('acf69a00-1752-40fb-9a0a-50dfd1f05491')).toBe(true);
    expect(isConversationId('ACF69A00-1752-40FB-9A0A-50DFD1F05491')).toBe(true);
    expect(isConversationId('not-a-uuid')).toBe(false);
    expect(isConversationId('../escape')).toBe(false);

    expect(
      antigravityDirFromTranscript(
        '/Users/dev/.gemini/antigravity-cli/brain/acf69a00-1752-40fb-9a0a-50dfd1f05491/.system_generated/logs/transcript.jsonl',
      ),
    ).toBe('/Users/dev/.gemini/antigravity-cli');
    expect(antigravityDirFromTranscript('/tmp/random/file.jsonl')).toBeUndefined();
  });

  it('descobre ~/.gemini/antigravity* com brain/ ou presence/ sem abrir arquivos de auth', () => {
    const home = mkTmp();
    const cli = join(home, '.gemini', 'antigravity-cli');
    const ide = join(home, '.gemini', 'antigravity-ide');
    const empty = join(home, '.gemini', 'antigravity-empty');
    mkdirSync(join(cli, 'brain'), { recursive: true });
    mkdirSync(join(ide, 'presence'), { recursive: true });
    mkdirSync(empty, { recursive: true });
    // Arquivo de auth sem permissão de leitura: a descoberta nunca deve abri-lo.
    const oauth = join(cli, 'antigravity-oauth-token');
    writeFileSync(oauth, 'secret-token');
    chmodSync(oauth, 0o000);
    cleanups.push(() => {
      try {
        chmodSync(oauth, 0o600);
      } catch {
        // ignore
      }
    });

    expect(isAntigravityHome(cli)).toBe(true);
    expect(isAntigravityHome(ide)).toBe(true);
    expect(isAntigravityHome(empty)).toBe(false);

    const found = discoverAntigravityDirs({ HOME: home }, home);
    expect(found).toEqual([cli, ide]);
  });

  it('respeita HABBLAUD_ANTIGRAVITY_DIRS e ANTIGRAVITY_HOME', () => {
    const home = mkTmp();
    const custom = join(home, 'custom-agy');
    const alt = join(home, 'alt-agy');
    mkdirSync(join(custom, 'brain'), { recursive: true });
    mkdirSync(alt, { recursive: true });

    expect(discoverAntigravityDirs({ HOME: home, ANTIGRAVITY_HOME: custom }, home)).toEqual([custom]);
    expect(discoverAntigravityDirs({ HOME: home, HABBLAUD_ANTIGRAVITY_DIRS: `${alt}, /inexistente/agy` }, home)).toEqual([alt]);
  });

  it('detecta contas com nomes, letras livres e overrides de HABBLAUD_ACCOUNTS', () => {
    const home = mkTmp();
    const cli = join(home, '.gemini', 'antigravity-cli');
    const ide = join(home, '.gemini', 'antigravity-ide');

    const single = detectAntigravityAccounts([cli], { home, env: {} });
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ provider: 'antigravity', name: 'Antigravity', short: 'A', configDir: cli });

    const multi = detectAntigravityAccounts([cli, ide], {
      home,
      env: {},
      taken: { shorts: ['A'], colors: [] },
    });
    expect(multi.map((a) => [a.name, a.short])).toEqual([
      ['Antigravity CLI', 'G'],
      ['Antigravity IDE', 'I'],
    ]);

    const overridden = detectAntigravityAccounts([cli], {
      home,
      env: {
        HABBLAUD_ACCOUNTS: JSON.stringify([{ provider: 'antigravity', configDir: cli, name: 'Work AGY', short: 'W', color: '#123456' }]),
      },
    });
    expect(overridden[0]).toMatchObject({ name: 'Work AGY', short: 'W', color: '#123456' });
  });
});
