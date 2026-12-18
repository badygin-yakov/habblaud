// Parser incremental do `transcript.jsonl` do Google Antigravity
// (`~/.gemini/antigravity*/brain/<conversationId>/.system_generated/logs/transcript.jsonl`).
//
// Estrutura observada de cada linha JSONL:
// - `{step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status, created_at, content}`: pedido do usuário
//   (o texto vem em `<USER_REQUEST>...</USER_REQUEST>`, seguido por `<ADDITIONAL_METADATA>` etc.);
// - `{step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE"|"CANCELED", created_at, model,
//    input_tokens, cache_read_tokens, output_tokens, thinking?, content?, tool_calls?: [{name, args}]}`:
//   chamada de modelo — com `tool_calls`, o turno continua aberto; sem `tool_calls`, o turno terminou;
// - `{step_index, source: "MODEL", type: "GENERIC", status: "DONE"|"ERROR", exit_code?, created_at, content}`:
//   saída de ferramenta. O resultado de `invoke_subagent` traz o bloco `Created the following subagent: {conversationId,
//   logAbsoluteUri, workspaceUris}`;
// - `{step_index, source: "SYSTEM", type: "SYSTEM_MESSAGE", ...}`: mensagens de sistema (primeira linha de subagentes).
import { fileURLToPath } from 'node:url';
import { describePrompt, maskSecrets, SPECIAL, truncate } from '../../../shared/activity';
import type { Activity, AgentStats, TaskItem } from '../../../shared/types';
import { isConversationId } from './accounts';
import { describeAntigravityTool, extractUserRequest, parseAntigravitySteps, parseToolArgs } from './tools';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function int(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Converte `file:///...` em caminho local; se já for caminho absoluto, mantém. */
export function uriToPath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith('file://')) {
    try {
      return fileURLToPath(s);
    } catch {
      return undefined;
    }
  }
  return s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s) ? s : undefined;
}

export interface SubagentSpawnMeta {
  childId: string;
  role?: string;
  title?: string;
  transcriptPath?: string;
  cwd?: string;
}

export type AntigravitySignal =
  | { type: 'turnStart' }
  | { type: 'turnEnd'; interrupted?: boolean }
  | { type: 'asking' }
  | { type: 'answered' }
  | { type: 'spawn'; spawn: SubagentSpawnMeta }
  | { type: 'cwd'; cwd: string };

export interface AntigravityLineResult {
  at: number;
  activities: Array<{ activity: Activity; current: boolean }>;
  signals: AntigravitySignal[];
}

export interface AntigravityTranscriptState {
  title?: string;
  model?: string;
  firstAt?: number;
  lastAt?: number;
  /** true = turno aberto (prompt ou tool_calls pendentes); false = resposta final ou cancelada. */
  turnOpen?: boolean;
  /** true = ferramenta `ask_question` em aberto aguardando resposta do usuário. */
  asking: boolean;
  /** true = conversa parece ser subagente (começou com SYSTEM_MESSAGE sem USER_INPUT explícito). */
  looksSubagent?: boolean;
  sawFirstStep: boolean;
  /** Workspace inferido de `workspaceUris` no transcript (reserva quando não há hook). */
  inferredCwd?: string;
  tasks: TaskItem[];
  stats: AgentStats;
  /** Fila de chamadas `invoke_subagent` aguardando o passo GENERIC com o conversationId do filho. */
  pendingSpawns: Array<{ role?: string; title?: string }>;
  /** Próximo passo esperado de uma chamada `ask_question` (para limpar `asking` no resultado). */
  pendingAskResults: number;
  /** Último PLANNER_RESPONSE com tool_calls e quantos resultados GENERIC já chegaram depois dele. */
  lastPlanned?: { stepKey: string; at: number; tools: string[]; generics: number };
  seq: number;
}

export function createAntigravityState(): AntigravityTranscriptState {
  return {
    asking: false,
    sawFirstStep: false,
    tasks: [],
    stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
    pendingSpawns: [],
    pendingAskResults: 0,
    seq: 0,
  };
}

const SUBAGENT_MARKER = 'Created the following subagent:';

/** Extrai `{conversationId, logAbsoluteUri, workspaceUris}` da saída de `invoke_subagent`. */
export function parseSubagentCreation(content: string): { childId: string; transcriptPath?: string; cwd?: string } | undefined {
  const idx = content.indexOf(SUBAGENT_MARKER);
  if (idx < 0) return undefined;
  const start = content.indexOf('{', idx + SUBAGENT_MARKER.length);
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < content.length; i++) {
    const c = content[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return undefined;
  let obj: Rec | undefined;
  try {
    obj = rec(JSON.parse(content.slice(start, end)));
  } catch {
    return undefined;
  }
  const childId = str(obj?.conversationId)?.toLowerCase();
  if (!childId || !isConversationId(childId)) return undefined;
  const transcriptPath = uriToPath(str(obj?.logAbsoluteUri));
  const uris = Array.isArray(obj?.workspaceUris) ? obj.workspaceUris : [];
  const cwd = uris.map((u) => uriToPath(str(u))).find((p): p is string => !!p);
  return { childId, ...(transcriptPath ? { transcriptPath } : {}), ...(cwd ? { cwd } : {}) };
}

export interface ParseContext {
  idPrefix: string;
  now: number;
  /** false = só metadados/sinais (ex.: varredura de título no histórico). */
  activities?: boolean;
}

/** Interpreta uma linha do `transcript.jsonl`, atualizando `state`. */
export function parseAntigravityLine(state: AntigravityTranscriptState, rawLine: string, ctx: ParseContext): AntigravityLineResult {
  const empty: AntigravityLineResult = { at: ctx.now, activities: [], signals: [] };
  if (rawLine.length < 2) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return empty;
  }
  const j = rec(parsed);
  if (!j) return empty;

  const ts = toMs(j.created_at);
  const at = ts ?? state.lastAt ?? ctx.now;
  if (ts !== undefined) {
    if (state.firstAt === undefined || ts < state.firstAt) state.firstAt = ts;
    if (state.lastAt === undefined || ts > state.lastAt) state.lastAt = ts;
  }
  const emitAct = ctx.activities !== false;
  const stepIdx = int(j.step_index);
  const stepKey = stepIdx !== undefined ? `s${stepIdx}` : `l${++state.seq}`;
  const out: AntigravityLineResult = { at, activities: [], signals: [] };
  const type = str(j.type);
  const source = str(j.source);
  const status = str(j.status);

  if (!state.sawFirstStep) {
    state.sawFirstStep = true;
    if (type === 'SYSTEM_MESSAGE' && source === 'SYSTEM') state.looksSubagent = true;
  }

  if (type === 'USER_INPUT') {
    if (source === 'USER_EXPLICIT') state.looksSubagent = false;
    state.turnOpen = true;
    state.lastPlanned = undefined;
    if (state.asking) {
      state.asking = false;
      state.pendingAskResults = 0;
      out.signals.push({ type: 'answered' });
    }
    out.signals.push({ type: 'turnStart' });
    const text = extractUserRequest(typeof j.content === 'string' ? j.content : '');
    if (text) {
      if (!state.title) state.title = truncate(maskSecrets(text), 120);
      if (emitAct) out.activities.push({ activity: { id: `${ctx.idPrefix}#${stepKey}:u`, at, ...describePrompt(text) }, current: true });
    }
    return out;
  }

  if (type === 'PLANNER_RESPONSE') {
    const model = str(j.model);
    if (model) state.model = model.slice(0, 100);
    const tokensIn = (int(j.input_tokens) ?? 0) + (int(j.cache_read_tokens) ?? 0);
    const tokensOut = int(j.output_tokens) ?? 0;
    state.stats.tokensIn += tokensIn;
    state.stats.tokensOut += tokensOut;

    const calls = Array.isArray(j.tool_calls) ? j.tool_calls.map(rec).filter((c): c is Rec => !!c) : [];
    if (status === 'CANCELED') {
      state.turnOpen = false;
      state.asking = false;
      state.pendingAskResults = 0;
      state.lastPlanned = undefined;
      out.signals.push({ type: 'turnEnd', interrupted: true });
      if (emitAct) out.activities.push({ activity: { id: `${ctx.idPrefix}#${stepKey}:int`, at, ...SPECIAL.interrupted() }, current: true });
      return out;
    }

    if (calls.length > 0) {
      state.turnOpen = true;
      state.lastPlanned = { stepKey, at, tools: calls.map((c) => str(c.name) ?? 'tool'), generics: 0 };
      out.signals.push({ type: 'turnStart' });
      calls.forEach((call, i) => {
        const name = str(call.name) ?? 'tool';
        const args = parseToolArgs(call.args);
        state.stats.toolCalls++;
        if (name === 'update_steps') {
          const steps = parseAntigravitySteps(args.steps);
          if (steps) state.tasks = steps;
        }
        if (name === 'ask_question') {
          state.asking = true;
          state.pendingAskResults++;
          out.signals.push({ type: 'asking' });
        }
        if (name === 'invoke_subagent') {
          state.stats.subagents++;
          const role = str(args.Role) ?? str(args.TypeName);
          const prompt = str(args.Prompt);
          state.pendingSpawns.push({
            ...(role ? { role: role.slice(0, 60) } : {}),
            ...(prompt ? { title: truncate(maskSecrets(prompt), 120) } : {}),
          });
        }
        if (emitAct) {
          const { desc, tool } = describeAntigravityTool(name, args);
          out.activities.push({ activity: { id: `${ctx.idPrefix}#${stepKey}:t${i}`, at, ...desc, tool }, current: true });
        }
      });
      return out;
    }

    // Sem tool_calls e DONE: resposta final do turno.
    if (status === 'DONE') {
      state.turnOpen = false;
      state.lastPlanned = undefined;
      if (state.asking) {
        state.asking = false;
        state.pendingAskResults = 0;
        out.signals.push({ type: 'answered' });
      }
      out.signals.push({ type: 'turnEnd' });
      if (emitAct) out.activities.push({ activity: { id: `${ctx.idPrefix}#${stepKey}:done`, at, ...SPECIAL.turnDone() }, current: true });
    }
    return out;
  }

  if (type === 'GENERIC') {
    const content = typeof j.content === 'string' ? j.content : '';
    if (state.lastPlanned) state.lastPlanned.generics++;
    if (state.pendingAskResults > 0) {
      state.pendingAskResults--;
      if (state.pendingAskResults === 0 && state.asking) {
        state.asking = false;
        out.signals.push({ type: 'answered' });
      }
    }
    const created = content ? parseSubagentCreation(content) : undefined;
    if (created) {
      const queued = state.pendingSpawns.shift();
      if (created.cwd && !state.inferredCwd) {
        state.inferredCwd = created.cwd;
        out.signals.push({ type: 'cwd', cwd: created.cwd });
      }
      out.signals.push({
        type: 'spawn',
        spawn: {
          childId: created.childId,
          ...(queued?.role ? { role: queued.role } : {}),
          ...(queued?.title ? { title: queued.title } : {}),
          ...(created.transcriptPath ? { transcriptPath: created.transcriptPath } : {}),
          ...(created.cwd ? { cwd: created.cwd } : {}),
        },
      });
    }
    if (status === 'ERROR' && emitAct) {
      out.activities.push({ activity: { id: `${ctx.idPrefix}#${stepKey}:err`, at, ...SPECIAL.error(), error: true }, current: false });
    }
    return out;
  }

  return out;
}
