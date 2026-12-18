import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { setQuiet } from '../../log';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { tempDir } from '../../test/fixtures';
import { AntigravityHistory } from './history';
import { AntigravitySource, APPROVAL_DELAY_MS, approvalReasonForTool } from './source';

setQuiet(true);

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const MAIN_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const SUB_ID = 'bbbbbbbb-1111-4222-8333-444444444444';

function setupEnv() {
  const tmp = tempDir();
  cleanups.push(tmp.cleanup);
  const home = join(tmp.dir, 'home');
  const agyDir = join(home, '.gemini', 'antigravity-cli');
  const dataDir = join(home, '.habblaud');
  mkdirSync(join(agyDir, 'brain'), { recursive: true });
  mkdirSync(join(agyDir, 'presence'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const accounts = new AccountsService({ dirs: [], home, env: { HOME: home }, onChange: () => {} });
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: 0,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
  });
  return { tmp: tmp.dir, home, agyDir, dataDir, accounts, office };
}

function writeTranscript(agyDir: string, id: string, lines: unknown[]): string {
  const dir = join(agyDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'transcript.jsonl');
  writeFileSync(p, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return p;
}

describe('AntigravitySource', () => {
  it('acompanha o ciclo de vida via hooks (SessionStart → PreInvocation → PreToolUse/ask_question → PostToolUse → Stop) e tailing de transcript', () => {
    const { home, agyDir, dataDir, accounts, office } = setupEnv();
    let now = Date.parse('2026-12-18T10:00:00Z');
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      dataDir,
      home,
      env: { HOME: home },
      now: () => now,
      lockProber: { mode: 'exists', probe: () => 'unknown' },
      usageFetcher: null,
    });

    const tp = join(agyDir, 'brain', MAIN_ID, '.system_generated', 'logs', 'transcript.jsonl');
    expect(
      source.applyHookEvent({
        conversationId: MAIN_ID,
        hookEventName: 'SessionStart',
        cwd: '/work/proj',
        transcriptPath: tp,
        modelName: 'gemini-3-pro',
      }),
    ).toBe(true);

    const key = `antigravity-cli:${MAIN_ID}`;
    expect(office.has(key)).toBe(true);
    expect(office.get(key)).toMatchObject({
      provider: 'antigravity',
      status: 'idle',
      model: 'gemini-3-pro',
    });

    now += 1_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreInvocation',
      cwd: '/work/proj',
      invocationNum: 0,
      lastUserInput: 'Fix the failing test',
    });
    expect(office.get(key)).toMatchObject({
      status: 'working',
      title: 'Fix the failing test',
    });

    now += 1_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      toolCall: {
        id: 'tc-1',
        name: 'update_steps',
        args: { steps: [{ title: 'Investigate', status: 'in_progress' }] },
      },
    });
    expect(office.get(key)?.tasks).toEqual([
      { id: 's1', title: 'Investigate', status: 'in_progress' },
    ]);

    now += 1_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      toolCall: {
        id: 'tc-2',
        name: 'ask_question',
        args: { questions: [{ question: 'Which option?', options: ['A', 'B'] }] },
      },
    });
    expect(office.get(key)?.status).toBe('waiting');

    now += 1_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PostToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'tc-2', name: 'ask_question' },
    });
    expect(office.get(key)?.status).toBe('working');

    // Agora o transcript é criado no disco: poll deve ler tokens sem perder o título nem duplicar o prompt.
    writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now - 3_000).toISOString(),
        content: '<USER_REQUEST>Fix the failing test</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        model: 'gemini-3-pro',
        input_tokens: 2_000,
        cache_read_tokens: 500,
        output_tokens: 300,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
      },
    ]);

    now += 1_000;
    source.poll(false);
    expect(source.transcriptPathOf(key)).toBe(tp);
    expect(source.terminalParser(key)).toBeDefined();
    expect(office.get(key)?.stats).toMatchObject({
      tokensIn: 2_500,
      tokensOut: 300,
      toolCalls: 1,
    });

    now += 1_000;
    source.applyHookEvent({ conversationId: MAIN_ID, hookEventName: 'Stop', cwd: '/work/proj', fullyIdle: true });
    expect(office.get(key)?.status).toBe('idle');
  });

  it('vincula subagente criado por invoke_subagent e marca conclusão ao terminar', () => {
    const { home, agyDir, dataDir, accounts, office } = setupEnv();
    let now = Date.parse('2026-12-18T11:00:00Z');
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      dataDir,
      home,
      env: { HOME: home },
      now: () => now,
      lockProber: { mode: 'exists', probe: () => 'unknown' },
      usageFetcher: null,
    });

    const subTp = writeTranscript(agyDir, SUB_ID, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(now).toISOString() },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now + 100).toISOString(),
        tool_calls: [{ name: 'read_file', args: { Path: '"/work/proj/a.ts"' } }],
      },
    ]);

    const mainTp = writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: '<USER_REQUEST>Research code</USER_REQUEST>',
      },
    ]);

    source.applyHookEvent({ conversationId: MAIN_ID, hookEventName: 'SessionStart', cwd: '/work/proj', transcriptPath: mainTp });
    now += 500;
    writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now - 500).toISOString(),
        content: '<USER_REQUEST>Research code</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now - 200).toISOString(),
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Code Scout"', TypeName: '"research"', Prompt: '"Scan repo"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: `Created the following subagent:\n{"conversationId":"${SUB_ID}","logAbsoluteUri":"file://${subTp}","workspaceUris":["file:///work/proj"]}`,
      },
    ]);

    source.applyHookEvent({ conversationId: MAIN_ID, hookEventName: 'PostToolUse', cwd: '/work/proj', toolCall: { name: 'invoke_subagent' } });
    const subKey = `antigravity-cli:${SUB_ID}`;
    const mainKey = `antigravity-cli:${MAIN_ID}`;
    const subAgent = office.get(subKey);
    expect(subAgent).toMatchObject({ kind: 'sub', parentId: mainKey, provider: 'antigravity', role: 'Code Scout', title: 'Scan repo' });

    // Subagente termina o turno sem tool_calls → completeSub (status 'done').
    now += 2_000;
    appendFileSync(
      subTp,
      `${JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: 'Found 3 files.',
      })}\n`,
    );
    source.poll(false);
    expect(office.isSubDone(subKey)).toBe(true);
  });

  it('restaura sessão gravada em antigravity-sessions/ no boot e respeita TTL / lockProber', () => {
    const { home, agyDir, dataDir, accounts, office } = setupEnv();
    let now = Date.parse('2026-12-18T12:00:00Z');
    const sessDir = join(dataDir, 'antigravity-sessions');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, `${MAIN_ID}.json`),
      JSON.stringify({
        conversationId: MAIN_ID,
        cwd: '/work/restored',
        modelName: 'gemini-3-flash',
        hookEventName: 'Stop',
        updatedAt: now - 5_000,
      }),
    );

    let lockState: 'held' | 'free' | 'unknown' = 'unknown';
    writeFileSync(join(agyDir, 'presence', `${MAIN_ID}.lock`), '');

    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      dataDir,
      home,
      env: { HOME: home },
      now: () => now,
      ttlMin: 10,
      lockProber: { mode: 'proc', probe: () => lockState },
      usageFetcher: null,
    });

    source.poll(true);
    const key = `antigravity-cli:${MAIN_ID}`;
    expect(office.has(key)).toBe(true);

    // Com trava 'held', mantém vivo mesmo depois do TTL (10 min).
    lockState = 'held';
    now += 20 * 60_000;
    source.poll(false);
    expect(office.has(key)).toBe(true);

    // Sem trava segura ('unknown') e passado o TTL, sai do escritório (entra em 'offline').
    lockState = 'unknown';
    source.poll(false);
    expect(office.get(key)?.status).toBe('offline');
  });

  it('atualiza cotas via refreshUsage e deduplica tool quando o transcript chega antes do hook PreToolUse', async () => {
    const { home, agyDir, dataDir, accounts, office } = setupEnv();
    let now = Date.parse('2026-12-18T13:00:00Z');
    let fetches = 0;
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      dataDir,
      home,
      env: { HOME: home },
      now: () => now,
      lockProber: { mode: 'exists', probe: () => 'unknown' },
      usageFetcher: async () => {
        fetches++;
        return {
          source: 'antigravity',
          fetchedAt: now,
          fiveHour: { utilization: 15, resetsAt: now + 3 * 3_600_000 },
          sevenDay: { utilization: 50, resetsAt: now + 3 * 86_400_000 },
          windows: [
            { windowMinutes: 300, usedPercent: 15, resetsAt: now + 3 * 3_600_000 },
            { windowMinutes: 10_080, usedPercent: 50, resetsAt: now + 3 * 86_400_000 },
          ],
        };
      },
    });

    expect(await source.refreshUsage(true)).toBe(true);
    expect(fetches).toBe(1);
    const acc = accounts.list(new Map()).find((a) => a.id === 'antigravity-cli');
    expect(acc).toMatchObject({ usageStatus: 'ok', usage: { source: 'antigravity', fiveHour: { utilization: 15 }, sevenDay: { utilization: 50 } } });

    // Transcript recebe run_command ANTES de o hook PreToolUse chegar (aprovação manual no terminal): não pode duplicar.
    const tp = writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: '<USER_REQUEST>Run tests</USER_REQUEST>',
      },
    ]);
    source.applyHookEvent({ conversationId: MAIN_ID, hookEventName: 'SessionStart', cwd: '/work/proj', transcriptPath: tp });
    now += 2_000;
    appendFileSync(
      tp,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
      })}\n`,
    );
    source.poll(false);
    now += 10_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'call_dup', name: 'run_command', args: { CommandLine: 'npm test' } },
    });
    const hist = office.detail(`antigravity-cli:${MAIN_ID}`)?.history ?? [];
    expect(hist.filter((a) => a.tool === 'Bash')).toHaveLength(1);
  });

  it('entra em waiting após APPROVAL_DELAY_MS quando PLANNER_RESPONSE tem chamadas sem PreToolUse (aprovação no terminal) e volta a working no PreToolUse', () => {
    const { home, agyDir, dataDir, accounts, office } = setupEnv();
    let now = Date.parse('2026-12-18T14:00:00Z');
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      dataDir,
      home,
      env: { HOME: home },
      now: () => now,
      approvalDelayMs: APPROVAL_DELAY_MS,
      lockProber: { mode: 'exists', probe: () => 'unknown' },
      usageFetcher: null,
    });

    const key = `antigravity-cli:${MAIN_ID}`;
    const tp = writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: '<USER_REQUEST>Push and inspect</USER_REQUEST>',
      },
    ]);
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'SessionStart',
      cwd: '/work/proj',
      workspacePaths: ['/work/proj'],
      transcriptPath: tp,
    });

    // 1. Chamada única bloqueada aguardando aprovação (`git push`): PLANNER_RESPONSE sai no transcript antes do PreToolUse.
    now += 1_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreInvocation',
      cwd: '/work/proj',
      invocationNum: 0,
      lastUserInput: 'Push and inspect',
    });
    appendFileSync(
      tp,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"git push origin main"', BypassSandbox: 'true' } }],
      })}\n`,
    );
    now += 1_000;
    source.poll(false);
    expect(office.get(key)?.status).toBe('working');

    now += APPROVAL_DELAY_MS - 500;
    source.poll(false);
    expect(office.get(key)?.status).toBe('working');

    now += 500;
    source.poll(false);
    expect(office.get(key)).toMatchObject({ status: 'waiting', waitingFor: 'aprovar um comando' });

    // Usuário aprova -> PreToolUse dispara imediatamente e volta para 'working', mesmo se o comando levar 20 s.
    now += 5_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'push-1', name: 'run_command', args: { CommandLine: 'git push origin main', BypassSandbox: true } },
    });
    expect(office.get(key)?.status).toBe('working');
    expect(office.get(key)?.waitingFor).toBeUndefined();

    now += 20_000;
    source.poll(false);
    expect(office.get(key)?.status).toBe('working');

    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PostToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'push-1', name: 'run_command' },
    });
    now += APPROVAL_DELAY_MS + 1_000;
    source.poll(false);
    expect(office.get(key)?.status).toBe('working');

    // 2. Lote com 3 chamadas: a 1ª roda automático, a 2ª (MCP) pede permissão, e depois a 3ª (edit_file) pede edição.
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreInvocation',
      cwd: '/work/proj',
      invocationNum: 1,
    });
    now += 500;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'r-1', name: 'read_file', args: { Path: '/work/proj/a.ts' } },
    });
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PostToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'r-1', name: 'read_file' },
    });
    appendFileSync(
      tp,
      `${JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        tool_calls: [
          { name: 'read_file', args: { Path: '"/work/proj/a.ts"' } },
          { name: 'call_mcp_tool', args: { ServerName: '"uzum-ai_data-catalog"', ToolName: '"search_metadata"' } },
          { name: 'edit_file', args: { Path: '"/other/file.ts"' } },
        ],
      })}\n${JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: new Date(now).toISOString(),
        content: 'ok',
      })}\n`,
    );
    now += 500;
    source.poll(false);
    expect(office.get(key)?.status).toBe('working');

    now += APPROVAL_DELAY_MS;
    source.poll(false);
    expect(office.get(key)).toMatchObject({ status: 'waiting', waitingFor: 'aprovar uma permissão' });

    // Aprova o MCP e ele demora 15 s (em voo = não volta a waiting).
    now += 2_000;
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PreToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'mcp-2', name: 'call_mcp_tool', args: { ServerName: 'uzum-ai_data-catalog', ToolName: 'search_metadata' } },
    });
    expect(office.get(key)?.status).toBe('working');
    now += 15_000;
    source.poll(false);
    expect(office.get(key)?.status).toBe('working');

    // MCP termina -> 3ª chamada (edit_file) ainda sem PreToolUse -> após 3 s vira 'aprovar uma edição'.
    source.applyHookEvent({
      conversationId: MAIN_ID,
      hookEventName: 'PostToolUse',
      cwd: '/work/proj',
      toolCall: { id: 'mcp-2', name: 'call_mcp_tool' },
    });
    now += APPROVAL_DELAY_MS;
    source.poll(false);
    expect(office.get(key)).toMatchObject({ status: 'waiting', waitingFor: 'aprovar uma edição' });

    // Stop (ou recusa/cancelamento) limpa para 'idle'.
    now += 1_000;
    source.applyHookEvent({ conversationId: MAIN_ID, hookEventName: 'Stop', cwd: '/work/proj', fullyIdle: true });
    expect(office.get(key)?.status).toBe('idle');
    expect(office.get(key)?.waitingFor).toBeUndefined();
  });

  it('não dispara waiting falso ao restaurar no boot um transcript com PLANNER_RESPONSE antigo', () => {
    const { home, agyDir, dataDir, accounts, office } = setupEnv();
    let now = Date.parse('2026-12-18T14:30:00Z');
    const tp = writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now - 60_000).toISOString(),
        content: '<USER_REQUEST>Old turn</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now - 50_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
      },
    ]);
    const sessDir = join(dataDir, 'antigravity-sessions');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, `${MAIN_ID}.json`),
      JSON.stringify({ conversationId: MAIN_ID, cwd: '/work/proj', transcriptPath: tp, hookEventName: 'PreInvocation', updatedAt: now - 50_000 }),
    );
    const source = new AntigravitySource({
      accounts,
      office,
      dirs: [agyDir],
      dataDir,
      home,
      env: { HOME: home },
      now: () => now,
      approvalDelayMs: APPROVAL_DELAY_MS,
      lockProber: { mode: 'exists', probe: () => 'unknown' },
      usageFetcher: null,
    });

    source.poll(true);
    now += APPROVAL_DELAY_MS + 2_000;
    source.poll(false);
    expect(office.get(`antigravity-cli:${MAIN_ID}`)?.status).toBe('working');
  });
});

describe('approvalReasonForTool', () => {
  it('escolhe o motivo certo para comando, edição e demais permissões', () => {
    expect(approvalReasonForTool('run_command')).toBe('aprovar um comando');
    expect(approvalReasonForTool('edit_file')).toBe('aprovar uma edição');
    expect(approvalReasonForTool('write_file')).toBe('aprovar uma edição');
    expect(approvalReasonForTool('replace_file_content')).toBe('aprovar uma edição');
    expect(approvalReasonForTool('read_file')).toBe('aprovar uma permissão');
    expect(approvalReasonForTool('call_mcp_tool')).toBe('aprovar uma permissão');
  });
});

describe('AntigravityHistory', () => {
  it('lista conversas principais recentes, filtra subagentes e valida resolve()', async () => {
    const { agyDir, dataDir, tmp } = setupEnv();
    const now = Date.parse('2026-12-18T14:00:00Z');

    writeTranscript(agyDir, MAIN_ID, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now - 60_000).toISOString(),
        content: '<USER_REQUEST>Build integration</USER_REQUEST>',
      },
    ]);
    writeTranscript(agyDir, SUB_ID, [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(now - 30_000).toISOString() },
    ]);
    mkdirSync(join(dataDir, 'antigravity-sessions'), { recursive: true });
    writeFileSync(
      join(dataDir, 'antigravity-sessions', `${MAIN_ID}.json`),
      JSON.stringify({ conversationId: MAIN_ID, cwd: '/work/proj', updatedAt: now - 10_000 }),
    );

    const history = new AntigravityHistory({
      accounts: () => [{ id: 'antigravity-cli', dir: agyDir }],
      openAgentOf: (acc, id) => (acc === 'antigravity-cli' && id === MAIN_ID ? `${acc}:${id}` : undefined),
      dataDir,
      now: () => now,
    });

    expect(history.hasAccount('antigravity-cli')).toBe(true);
    expect(history.hasAccount('other')).toBe(false);

    const list = await history.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      account: 'antigravity-cli',
      provider: 'antigravity',
      sessionId: MAIN_ID,
      project: '/work/proj',
      title: 'Build integration',
      open: true,
      agentId: `antigravity-cli:${MAIN_ID}`,
    });

    const ok = history.resolve('antigravity-cli', MAIN_ID);
    expect('path' in ok).toBe(true);
    expect(history.resolve('antigravity-cli', 'not-a-uuid')).toMatchObject({ status: 400 });
    expect(history.resolve('unknown', MAIN_ID)).toMatchObject({ status: 404 });

    // Symlink escapando da raiz do Antigravity deve ser recusado (404).
    const outside = join(tmp, 'secret.jsonl');
    writeFileSync(outside, '{}\n');
    const escId = 'cccccccc-1111-4222-8333-444444444444';
    const escLogs = join(agyDir, 'brain', escId, '.system_generated', 'logs');
    mkdirSync(escLogs, { recursive: true });
    symlinkSync(outside, join(escLogs, 'transcript.jsonl'));
    expect(history.resolve('antigravity-cli', escId)).toMatchObject({ status: 404 });
  });
});
