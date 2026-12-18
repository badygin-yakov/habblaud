import { describe, expect, it } from 'vitest';
import { createAntigravityTerminalParser } from './terminal';
import { describeAntigravityTool, extractUserRequest, mapAntigravityTool, parseAntigravitySteps, parseToolArgs, unwrapArgValue } from './tools';
import { createAntigravityState, parseAntigravityLine, parseSubagentCreation, uriToPath } from './transcript';

describe('antigravity tools', () => {
  it('desembrulha argumentos serializados em JSON (transcript) e valores planos (hooks)', () => {
    expect(unwrapArgValue('"/Users/dev/app.ts"')).toBe('/Users/dev/app.ts');
    expect(unwrapArgValue('42')).toBe(42);
    expect(unwrapArgValue('true')).toBe(true);
    expect(unwrapArgValue('plain text')).toBe('plain text');
    expect(parseToolArgs({ Path: '"/repo/a.ts"', StartLine: '10', Raw: 'ok' })).toEqual({
      Path: '/repo/a.ts',
      StartLine: 10,
      Raw: 'ok',
    });
  });

  it('extrai texto de <USER_REQUEST> e remove metadados anexados', () => {
    expect(
      extractUserRequest('<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>'),
    ).toBe('Fix the login bug');
    expect(extractUserRequest('Plain prompt<ADDITIONAL_METADATA>extra</ADDITIONAL_METADATA>')).toBe('Plain prompt');
  });

  it('converte update_steps para TaskItem[] com mascaramento de segredos', () => {
    const steps = parseAntigravitySteps(
      JSON.stringify([
        { title: 'Inspect repo', status: 'done' },
        { title: 'Run tests with token ghp_123456789012345678901234567890123456', status: 'in_progress' },
        { title: 'Deploy', status: 'pending' },
      ]),
    );
    expect(steps).toHaveLength(3);
    expect(steps?.[0]).toEqual({ id: 's1', title: 'Inspect repo', status: 'completed' });
    expect(steps?.[1].status).toBe('in_progress');
    expect(steps?.[1].title).not.toContain('ghp_123456789012345678901234567890123456');
    expect(steps?.[2]).toEqual({ id: 's3', title: 'Deploy', status: 'pending' });
  });

  it('mapeia ferramentas do Antigravity para equivalentes do Habblaud', () => {
    expect(mapAntigravityTool('read_file', { Path: '"/app/src/index.ts"' })).toEqual({
      tool: 'Read',
      input: { file_path: '/app/src/index.ts' },
    });
    expect(mapAntigravityTool('run_command', { CommandLine: '"npm test"', toolSummary: '"Run tests"' })).toEqual({
      tool: 'Bash',
      input: { command: 'npm test', description: 'Run tests' },
    });
    expect(mapAntigravityTool('call_mcp_tool', { ServerName: '"jira"', ToolName: '"get_issue"', Arguments: '{"key":"WMSA-1"}' })).toEqual({
      tool: 'mcp__jira__get_issue',
      input: { key: 'WMSA-1' },
    });
    const d = describeAntigravityTool('edit_file', { Path: '"/repo/a.ts"', Target: '"a"', Replacement: '"b"' });
    expect(d.tool).toBe('Edit');
    expect(d.desc.kind).toBe('edit');
  });
});

describe('antigravity transcript parser', () => {
  const childId = '11111111-2222-3333-4444-555555555555';

  it('extrai conversationId, logAbsoluteUri e workspaceUris de Created the following subagent', () => {
    const content = `Created the following subagent:\n${JSON.stringify(
      {
        conversationId: childId,
        logAbsoluteUri: `file:///Users/dev/.gemini/antigravity-cli/brain/${childId}/.system_generated/logs/transcript.jsonl`,
        workspaceUris: ['file:///Users/dev/project'],
      },
      null,
      2,
    )}`;
    expect(parseSubagentCreation(content)).toEqual({
      childId,
      transcriptPath: `/Users/dev/.gemini/antigravity-cli/brain/${childId}/.system_generated/logs/transcript.jsonl`,
      cwd: '/Users/dev/project',
    });
    expect(uriToPath('file:///Users/dev/project')).toBe('/Users/dev/project');
    expect(uriToPath('/Users/dev/project')).toBe('/Users/dev/project');
    expect(uriToPath('relative/path')).toBeUndefined();
  });

  it('rastreia tokens, modelo, tarefas, ask_question, subagentes e fim de turno', () => {
    const state = createAntigravityState();
    const ctx = { idPrefix: 'ag:main', now: 1_700_000_000_000 };

    const r1 = parseAntigravityLine(
      state,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-18T10:00:00Z',
        content: '<USER_REQUEST>\nAdd Antigravity support\n</USER_REQUEST>',
      }),
      ctx,
    );
    expect(state.title).toBe('Add Antigravity support');
    expect(state.turnOpen).toBe(true);
    expect(state.looksSubagent).toBe(false);
    expect(r1.signals).toEqual([{ type: 'turnStart' }]);
    expect(r1.activities[0].activity.kind).toBe('prompt');

    const r2 = parseAntigravityLine(
      state,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T10:00:02Z',
        model: 'gemini-3-pro',
        input_tokens: 1_000,
        cache_read_tokens: 500,
        output_tokens: 200,
        tool_calls: [
          { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Step 1', status: 'in_progress' }]) } },
          { name: 'ask_question', args: { questions: JSON.stringify([{ question: 'Proceed?', options: ['Yes', 'No'] }]) } },
          { name: 'invoke_subagent', args: { Role: '"Codebase Researcher"', TypeName: '"research"', Prompt: '"Check files"' } },
        ],
      }),
      ctx,
    );
    expect(state.model).toBe('gemini-3-pro');
    expect(state.stats).toEqual({ toolCalls: 3, tokensIn: 1_500, tokensOut: 200, subagents: 1 });
    expect(state.tasks).toEqual([{ id: 's1', title: 'Step 1', status: 'in_progress' }]);
    expect(state.asking).toBe(true);
    expect(r2.signals).toContainEqual({ type: 'asking' });

    const r3 = parseAntigravityLine(
      state,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-18T10:00:05Z',
        content: `Created the following subagent:\n{"conversationId":"${childId}","logAbsoluteUri":"file:///agy/brain/${childId}/.system_generated/logs/transcript.jsonl","workspaceUris":["file:///work/proj"]}`,
      }),
      ctx,
    );
    expect(state.asking).toBe(false);
    expect(state.inferredCwd).toBe('/work/proj');
    expect(r3.signals).toContainEqual({ type: 'answered' });
    expect(r3.signals).toContainEqual({ type: 'cwd', cwd: '/work/proj' });
    expect(r3.signals).toContainEqual({
      type: 'spawn',
      spawn: {
        childId,
        role: 'Codebase Researcher',
        title: 'Check files',
        transcriptPath: `/agy/brain/${childId}/.system_generated/logs/transcript.jsonl`,
        cwd: '/work/proj',
      },
    });

    const r4 = parseAntigravityLine(
      state,
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T10:00:10Z',
        output_tokens: 50,
        content: 'All done!',
      }),
      ctx,
    );
    expect(state.turnOpen).toBe(false);
    expect(state.stats.tokensOut).toBe(250);
    expect(r4.signals).toEqual([{ type: 'turnEnd' }]);
  });

  it('detecta subagente quando começa por SYSTEM_MESSAGE e trata CANCELED como interrupção', () => {
    const state = createAntigravityState();
    const ctx = { idPrefix: 'ag:sub', now: 1_700_000_000_000 };
    parseAntigravityLine(
      state,
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-18T10:00:00Z' }),
      ctx,
    );
    expect(state.looksSubagent).toBe(true);

    const r = parseAntigravityLine(
      state,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: '2026-12-18T10:00:03Z' }),
      ctx,
    );
    expect(state.turnOpen).toBe(false);
    expect(r.signals).toEqual([{ type: 'turnEnd', interrupted: true }]);
    expect(r.activities[0].activity).toMatchObject({ kind: 'wait', icon: '✋' });
  });
});

describe('antigravity terminal parser', () => {
  it('gera entradas user, thinking, tool, result, assistant e system (CANCELED) sem duplicar', () => {
    const parser = createAntigravityTerminalParser({ cwd: '/work/proj' });
    const u = parser.push(
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-18T10:00:00Z',
        content: '<USER_REQUEST>Run tests</USER_REQUEST>',
      }),
    );
    expect(u).toMatchObject([{ kind: 'user', id: 's0:u', text: 'Run tests' }]);
    // Mesma linha repetida: deduplicada.
    expect(
      parser.push(
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-18T10:00:00Z',
          content: '<USER_REQUEST>Run tests</USER_REQUEST>',
        }),
      ),
    ).toEqual([]);

    const p = parser.push(
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T10:00:01Z',
        thinking: 'Checking tests first',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Unit tests"' } }],
        content: 'Running the suite now.',
      }),
    );
    expect(p.map((e) => e.kind)).toEqual(['thinking', 'tool', 'assistant']);
    expect(p[1]).toMatchObject({ kind: 'tool', id: 's1:t0', tool: 'Bash' });

    const r = parser.push(
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        exit_code: 1,
        created_at: '2026-12-18T10:00:03Z',
        content: 'Created At: 2026-12-18\nCompleted At: 2026-12-18\nFAIL src/a.test.ts',
      }),
    );
    expect(r).toMatchObject([{ kind: 'result', toolUseId: 's1:t0', error: true, text: 'FAIL src/a.test.ts' }]);

    const canceled = parser.push(
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: '2026-12-18T10:00:04Z',
      }),
    );
    expect(canceled).toMatchObject([{ kind: 'system', level: 'warn' }]);
  });
});
