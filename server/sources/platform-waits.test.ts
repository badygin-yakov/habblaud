// Esperas da plataforma de IA lidas do transcript. As respostas seguem o formato real das ferramentas
// (process_next do camp, formato compacto com legenda `_fmt`), com ids e textos fictícios.
import { describe, expect, it } from 'vitest';
import { L } from '../test/fixtures';
import {
  createPlatformWaits,
  expandRows,
  mergePlatformPrefix,
  parseToolJson,
  platformWaitingFor,
  PLATFORM_WAIT_TTL_MS,
  processWaitsOf,
  riftPendingOf,
} from './platform-waits';
import { createTranscriptState, mergePrefix, parseLine, type TranscriptState } from './transcript';

const CAMP = 'mcp__plugin_teste_ai-platform-camp__';
const FMT = '{"_fmt":"{cols,rows} = array of objects; each row maps positionally onto cols"}';
const TASK = 'task-0001';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');

/** Resultado de ferramenta MCP: conteúdo em blocos de texto, como o Claude Code grava. */
function mcpResult(id: string, text: string, o: { at?: number; error?: boolean } = {}): string {
  const rec = JSON.parse(L.result(id, '', { at: o.at, error: o.error })) as { message: { content: Array<Record<string, unknown>> } };
  rec.message.content[0].content = [{ type: 'text', text }];
  return JSON.stringify(rec);
}

const waitsJson = (items: Array<{ node: string; title?: string; kind?: string }>) =>
  JSON.stringify({
    waiting_for_people: items.map((w) => ({ description: `Descrição de ${w.node}.`, kind: w.kind ?? 'human', node_id: w.node, ...(w.title ? { title: w.title } : {}) })),
  });

function feed(state: TranscriptState, lines: string[]): void {
  for (const line of lines) parseLine(state, line, { idPrefix: 'a', now: T0 });
}

function call(id: string, tool: string, input: Record<string, unknown>, at = T0): string {
  return L.assistant([L.tool(id, `${CAMP}${tool}`, input)], { at, stop: 'tool_use' });
}

describe('parse das respostas', () => {
  it('JSON simples e formato compacto com legenda e {cols, rows}', () => {
    expect(parseToolJson([{ type: 'text', text: waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }]) }])).toMatchObject({
      waiting_for_people: [{ node_id: 'approve_scheme' }],
    });
    const compact = `${FMT}\n{"waiting_for_people":{"cols":["kind","node_id","title"],"rows":[["human","approve_scheme","Проверить схему"],["part","deploy","Выкатить на dev"]]}}`;
    const payload = parseToolJson(compact)!;
    expect(processWaitsOf(payload)).toEqual([
      { nodeId: 'approve_scheme', kind: 'human', title: 'Проверить схему' },
      { nodeId: 'deploy', kind: 'part', title: 'Выкатить на dev' },
    ]);
    expect(expandRows({ cols: ['a', 'b'], rows: [[1, 2]] })).toEqual([{ a: 1, b: 2 }]);
    expect(parseToolJson('Error: failed to call camp')).toBeUndefined();
    expect(parseToolJson(FMT)).toBeUndefined();
  });

  it('sem título usa a descrição ou o nó; lista ausente = nada esperando', () => {
    expect(processWaitsOf({ waiting_for_people: [{ kind: 'tasks', node_id: 'children' }] })).toEqual([{ nodeId: 'children', kind: 'tasks', title: 'children' }]);
    expect(processWaitsOf({ steps: [{ node_id: 'describe' }] })).toEqual([]);
  });

  it('rift pendente: status pending com approval_id', () => {
    expect(riftPendingOf({ status: 'pending', approval_id: 'ap-1', url: 'x' })).toBe('ap-1');
    expect(riftPendingOf({ status: 'approved', approval_id: 'ap-1' })).toBeUndefined();
    expect(riftPendingOf({ status: 'pending' })).toBeUndefined();
  });
});

describe('esperas no transcript', () => {
  it('process_next com waiting_for_people levanta a mão; as esperas de várias tarefas se juntam', () => {
    const s = createTranscriptState();
    feed(s, [
      call('n1', 'process_next', { task_id: TASK, fields: 'steps,waiting_for_people' }),
      mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }])),
      call('n2', 'process_run_start', { task_id: 'task-0002', process_id: 'p' }),
      mcpResult('n2', `${FMT}\n{"waiting_for_people":{"cols":["kind","node_id","title"],"rows":[["part","deploy","Выкатить на dev"]]}}`),
    ]);
    expect(platformWaitingFor(s.platform, T0)).toBe('plataforma de IA: Проверить схему; Выкатить на dev');
  });

  it('resposta sem a espera (ou vazia) baixa a mão só daquela tarefa', () => {
    const s = createTranscriptState();
    feed(s, [
      call('n1', 'process_next', { task_id: TASK }),
      mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }])),
      call('n2', 'process_next', { task_id: 'task-0002' }),
      mcpResult('n2', waitsJson([{ node: 'approve_plan', title: 'Проверить план' }])),
      call('n3', 'process_next', { task_id: TASK }),
      mcpResult('n3', '{"steps":[{"kind":"agent","node_id":"dev_describe"}]}'),
    ]);
    expect(platformWaitingFor(s.platform, T0)).toBe('plataforma de IA: Проверить план');
    feed(s, [call('n4', 'process_proceed', { task_id: 'task-0002', node_id: 'x' }), mcpResult('n4', '{"accepted":true}')]);
    expect(platformWaitingFor(s.platform, T0)).toBeUndefined();
  });

  it('erro da ferramenta não mexe nas esperas', () => {
    const s = createTranscriptState();
    feed(s, [
      call('n1', 'process_next', { task_id: TASK }),
      mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }])),
      call('n2', 'process_next', { task_id: TASK }),
      mcpResult('n2', 'Error: camp responded 502', { error: true }),
    ]);
    expect(platformWaitingFor(s.platform, T0)).toBe('plataforma de IA: Проверить схему');
  });

  it('process_approve do nó baixa a mão', () => {
    const s = createTranscriptState();
    feed(s, [
      call('n1', 'process_next', { task_id: TASK }),
      mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }, { node: 'deploy', title: 'Выкатить', kind: 'part' }])),
      call('a1', 'process_approve', { task_id: TASK, node_id: 'approve_scheme', approved: true }),
    ]);
    expect(platformWaitingFor(s.platform, T0)).toBe('plataforma de IA: Выкатить');
  });

  it('prompt novo da pessoa baixa a mão; resultado de ferramenta e mensagens de sistema não', () => {
    const s = createTranscriptState();
    feed(s, [
      call('n1', 'process_next', { task_id: TASK }),
      mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }])),
      L.meta('<system-reminder>lembrete</system-reminder>'),
      L.prompt('<local-command-stdout>ok</local-command-stdout>'),
      L.result('outro', 'texto'),
    ]);
    expect(platformWaitingFor(s.platform, T0)).toBeDefined();
    feed(s, [L.prompt('Aprovei na página, segue')]);
    expect(platformWaitingFor(s.platform, T0)).toBeUndefined();
  });

  it('a espera vence em 24 h desde que apareceu', () => {
    const s = createTranscriptState();
    feed(s, [call('n1', 'process_next', { task_id: TASK }), mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }]), { at: T0 })]);
    expect(platformWaitingFor(s.platform, T0 + PLATFORM_WAIT_TTL_MS - 1)).toBeDefined();
    expect(platformWaitingFor(s.platform, T0 + PLATFORM_WAIT_TTL_MS)).toBeUndefined();
  });

  it('rift: chamada MCP pendente de aprovação até check_approval fora de pending', () => {
    const s = createTranscriptState();
    const pending = JSON.stringify({ status: 'pending', approval_id: 'ap-1', link: 'https://exemplo.invalid/approvals/ap-1' });
    feed(s, [L.assistant([L.tool('g1', 'mcp__plugin_teste_gitlab__project_variable_update', { key: 'X' })]), mcpResult('g1', pending)]);
    expect(platformWaitingFor(s.platform, T0)).toBe('plataforma de IA: aprovar project_variable_update');
    feed(s, [L.assistant([L.tool('c1', 'mcp__plugin_teste_rift__check_approval', { approval_id: 'ap-1' })]), mcpResult('c1', '{"status":"pending"}')]);
    expect(platformWaitingFor(s.platform, T0)).toBeDefined();
    feed(s, [L.assistant([L.tool('c2', 'mcp__plugin_teste_rift__check_approval', { approval_id: 'ap-1' })]), mcpResult('c2', '{"status":"approved","result":{}}')]);
    expect(platformWaitingFor(s.platform, T0)).toBeUndefined();
  });

  it('ferramenta que não é MCP com o mesmo JSON não levanta a mão', () => {
    const s = createTranscriptState();
    feed(s, [L.assistant([L.tool('b1', 'Bash', { command: 'cat x.json' })]), L.result('b1', '{"status":"pending","approval_id":"ap-9"}')]);
    expect(platformWaitingFor(s.platform, T0)).toBeUndefined();
  });

  it('começo do arquivo: vale só quando a janela final não disse nada sobre as esperas', () => {
    const prefix = createTranscriptState();
    feed(prefix, [call('n1', 'process_next', { task_id: TASK }), mcpResult('n1', waitsJson([{ node: 'approve_scheme', title: 'Проверить схему' }]))]);
    const quiet = createTranscriptState({ trackPrefix: true });
    feed(quiet, [L.assistant([L.text('Esperando a aprovação.')], { stop: 'end_turn' })]);
    mergePrefix(quiet, prefix);
    expect(platformWaitingFor(quiet.platform, T0)).toBe('plataforma de IA: Проверить схему');

    const answered = createTranscriptState({ trackPrefix: true });
    feed(answered, [L.prompt('Pronto, aprovei')]);
    mergePrefix(answered, prefix);
    expect(platformWaitingFor(answered.platform, T0)).toBeUndefined();

    const empty = createPlatformWaits();
    mergePlatformPrefix(empty, createPlatformWaits());
    expect(empty.seen).toBe(false);
  });
});
