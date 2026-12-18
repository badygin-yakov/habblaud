// Esperas da plataforma de IA (MCP camp/rift) lidas do transcript do Claude Code.
// Quando o processo de uma tarefa espera uma pessoa, o agente encerra o turno e o Claude Code grava a sessão como
// ociosa: estas esperas fazem o personagem levantar a mão ('waiting') até a pessoa agir. Tudo vem do transcript:
// nada aqui chama a plataforma.
//
// Sinais:
// - resultado de `*process_next`/`*process_proceed`/`*process_run_start` com `waiting_for_people` (lista de
//   objetos ou, no formato compacto, `{cols, rows}`) = esperas da tarefa (`task_id` da chamada). Lista vazia ou
//   ausente limpa as esperas dessa tarefa;
// - `*process_approve` com `node_id` = a pessoa aprovou pelo agente: a espera daquele nó some;
// - resultado de qualquer `mcp__*` com `"status":"pending"` e `approval_id` = ação do gateway rift parada esperando
//   aprovação humana; some com um `*check_approval` desse id fora de "pending";
// - prompt novo da pessoa limpa tudo; cada espera vence em PLATFORM_WAIT_TTL_MS.
import { tr } from '../../shared/i18n';

/** Uma espera vale por até 24 h desde que apareceu no transcript. */
export const PLATFORM_WAIT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WAITS = 64;
const MAX_CALLS = 128;

export interface PlatformWait {
  /** 'human' | 'part' | 'tasks' (processo) ou 'approval' (rift). */
  kind: string;
  title: string;
  /** Epoch ms da linha em que a espera apareceu. */
  since: number;
}

/** Chamada esperando o resultado: tarefa do processo ou id da aprovação consultada. */
type PendingCall = { type: 'process'; task: string } | { type: 'check'; approvalId?: string };

export interface PlatformWaits {
  /** `process:<task>:<node>` ou `approval:<id>` -> espera. */
  waits: Map<string, PlatformWait>;
  calls: Map<string, PendingCall>;
  /** A janela lida já disse algo sobre as esperas: o começo do arquivo (mais antigo) não vale. */
  seen: boolean;
}

export function createPlatformWaits(): PlatformWaits {
  return { waits: new Map(), calls: new Map(), seen: false };
}

/** Nome curto da ferramenta MCP (`mcp__servidor__acao` -> `acao`). */
export function shortToolName(name: string): string {
  const i = name.lastIndexOf('__');
  return i >= 0 ? name.slice(i + 2) : name;
}

const PROCESS_WAIT_TOOLS = new Set(['process_next', 'process_proceed', 'process_run_start']);

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function remember<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as string);
}

/** Texto do conteúdo de um tool_result (string ou blocos de texto). */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const text = record(b)?.text;
      return typeof text === 'string' ? text : '';
    })
    .join('\n');
}

/**
 * Objeto JSON da resposta de uma ferramenta MCP. O formato compacto pode vir com uma linha de legenda
 * (`{"_fmt": ...}`) antes do JSON: a legenda é pulada. Texto que não é JSON = undefined.
 */
export function parseToolJson(content: unknown): Record<string, unknown> | undefined {
  const text = textOf(content).trim();
  if (!text.startsWith('{')) return undefined;
  const candidates = [text, ...text.split('\n')];
  for (const c of candidates) {
    const line = c.trim();
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown> | undefined;
    try {
      obj = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!obj) continue;
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === '_fmt') continue;
    return obj;
  }
  return undefined;
}

/** Lista de objetos normal ou no formato compacto `{cols: [...], rows: [[...]]}`. */
export function expandRows(v: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(v)) return v.map(record).filter((r): r is Record<string, unknown> => !!r);
  const o = record(v);
  if (!o || !Array.isArray(o.cols) || !Array.isArray(o.rows)) return [];
  const cols = o.cols.map((c) => (typeof c === 'string' ? c : ''));
  return o.rows
    .filter((r): r is unknown[] => Array.isArray(r))
    .map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]).filter(([c]) => c)));
}

export interface ProcessWaitItem {
  nodeId: string;
  kind: string;
  title: string;
}

/** Esperas de pessoas na resposta de um passo do processo (vazio = nada esperando). */
export function processWaitsOf(payload: Record<string, unknown>): ProcessWaitItem[] {
  return expandRows(payload.waiting_for_people).flatMap((w) => {
    const nodeId = str(w.node_id) ?? str(w.id);
    const title = str(w.title) ?? str(w.description) ?? nodeId;
    if (!nodeId || !title) return [];
    return [{ nodeId, kind: str(w.kind) ?? 'human', title }];
  });
}

/** Resposta do gateway rift com a chamada parada esperando aprovação humana. */
export function riftPendingOf(payload: Record<string, unknown>): string | undefined {
  const status = str(payload.status)?.toLowerCase();
  const id = str(payload.approval_id) ?? str(payload.approvalId);
  return status === 'pending' && id ? id : undefined;
}

function processKey(task: string, node: string): string {
  return `process:${task}:${node}`;
}

/** Ferramenta chamada (linha de assistant). */
export function platformToolUse(pw: PlatformWaits, name: string, id: string, input: Record<string, unknown>): void {
  const short = shortToolName(name);
  if (PROCESS_WAIT_TOOLS.has(short)) {
    remember(pw.calls, id, { type: 'process', task: str(input.task_id) ?? '' }, MAX_CALLS);
  } else if (short === 'process_approve') {
    const node = str(input.node_id);
    if (!node) return;
    pw.seen = true;
    const task = str(input.task_id);
    if (task) pw.waits.delete(processKey(task, node));
    else for (const key of [...pw.waits.keys()]) if (key.startsWith('process:') && key.endsWith(`:${node}`)) pw.waits.delete(key);
  } else if (short === 'check_approval') {
    remember(pw.calls, id, { type: 'check', approvalId: str(input.approval_id) }, MAX_CALLS);
  }
}

/** Resultado de uma ferramenta. `name` vem do tool_use (pode faltar se a chamada ficou fora da janela lida). */
export function platformToolResult(pw: PlatformWaits, id: string, name: string | undefined, content: unknown, isError: boolean, at: number): void {
  const call = pw.calls.get(id);
  pw.calls.delete(id);
  if (isError) return;
  if (!call && !name?.startsWith('mcp__')) return;
  const payload = parseToolJson(content);
  if (!payload) return;
  if (call?.type === 'process') {
    pw.seen = true;
    const prefix = `process:${call.task}:`;
    const items = processWaitsOf(payload);
    const keep = new Set(items.map((w) => processKey(call.task, w.nodeId)));
    for (const key of [...pw.waits.keys()]) if (key.startsWith(prefix) && !keep.has(key)) pw.waits.delete(key);
    for (const w of items) {
      const key = processKey(call.task, w.nodeId);
      const prev = pw.waits.get(key);
      remember(pw.waits, key, { kind: w.kind, title: w.title, since: prev?.since ?? at }, MAX_WAITS);
    }
    return;
  }
  if (call?.type === 'check') {
    const approvalId = str(payload.approval_id) ?? str(payload.approvalId) ?? call.approvalId;
    const status = str(payload.status)?.toLowerCase();
    if (approvalId && status && status !== 'pending') {
      pw.seen = true;
      pw.waits.delete(`approval:${approvalId}`);
    }
    return;
  }
  const approvalId = riftPendingOf(payload);
  if (approvalId && name) {
    pw.seen = true;
    const key = `approval:${approvalId}`;
    if (!pw.waits.has(key)) remember(pw.waits, key, { kind: 'approval', title: shortToolName(name), since: at }, MAX_WAITS);
  }
}

/** Prompt novo da pessoa: o que a plataforma esperava já foi visto (e respondido ou deixado de lado). */
export function platformPrompt(pw: PlatformWaits): void {
  pw.seen = true;
  pw.waits.clear();
  pw.calls.clear();
}

/** Mescla as esperas do começo do arquivo quando a janela final não disse nada sobre elas. */
export function mergePlatformPrefix(pw: PlatformWaits, prefix: PlatformWaits): void {
  if (pw.seen || !prefix.seen) return;
  pw.seen = true;
  for (const [key, w] of prefix.waits) if (!pw.waits.has(key)) pw.waits.set(key, w);
}

/** Motivo da espera exibido no escritório ou undefined se não há espera válida agora. */
export function platformWaitingFor(pw: PlatformWaits | undefined, now: number): string | undefined {
  if (!pw || pw.waits.size === 0) return undefined;
  const titles: string[] = [];
  for (const [key, w] of [...pw.waits]) {
    if (now - w.since >= PLATFORM_WAIT_TTL_MS) {
      pw.waits.delete(key);
      continue;
    }
    const title = w.kind === 'approval' ? tr('aprovar {0}', [w.title]) : w.title;
    if (!titles.includes(title)) titles.push(title);
  }
  return titles.length ? tr('plataforma de IA: {0}', [titles.join('; ')]) : undefined;
}
