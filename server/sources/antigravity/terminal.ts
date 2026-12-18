// Parser do terminal para o Google Antigravity: converte as linhas de `transcript.jsonl` em `TerminalEntry`
// (prompts, respostas, raciocínio, chamadas de ferramentas e resultados), mascarando segredos e truncando textos
// com as mesmas regras do terminal do Claude Code (sources/terminal.ts).
import type { TerminalEntry } from '../../../shared/types';
import { maskSecrets } from '../../../shared/activity';
import { tr } from '../../../shared/i18n';
import { marked, prepare, RESULT_MAX, RESULT_MAX_LINES, TEXT_MAX, THINKING_MAX, type TerminalParser } from '../terminal';
import { antigravityToolView, extractUserRequest } from './tools';

type Rec = Record<string, unknown>;
type ToolEntry = Extract<TerminalEntry, { kind: 'tool' }>;
type ResultEntry = Extract<TerminalEntry, { kind: 'result' }>;

const SEEN_MAX = 20_000;
const TIMESTAMP_HEADER_RE = /^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : ms;
}

class AntigravityTerminalParser implements TerminalParser {
  private out: TerminalEntry[] = [];
  private readonly seen = new Set<string>();
  private readonly pendingToolIds: string[] = [];
  private lastAt?: number;
  private seq = 0;

  constructor(private readonly cwd?: string) {}

  push(line: string): TerminalEntry[] {
    this.out = [];
    try {
      this.parse(line);
    } catch {
      // Linha inválida: segue a leitura.
    }
    return this.out;
  }

  private emit(entry: TerminalEntry): void {
    if (this.seen.has(entry.id)) return;
    this.seen.add(entry.id);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as string);
    this.out.push(entry);
  }

  private parse(raw: string): void {
    if (raw.length < 2) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const j = rec(parsed);
    if (!j) return;
    const ts = toMs(j.created_at);
    if (ts !== undefined) this.lastAt = ts;
    const at = ts ?? this.lastAt ?? Date.now();
    const key = typeof j.step_index === 'number' ? `s${j.step_index}` : `l${++this.seq}`;
    const type = str(j.type);

    if (type === 'USER_INPUT') {
      const content = extractUserRequest(typeof j.content === 'string' ? j.content : '');
      const text = marked(prepare(content, TEXT_MAX));
      if (text) this.emit({ kind: 'user', id: `${key}:u`, at, text });
      return;
    }

    if (type === 'PLANNER_RESPONSE') {
      const thinking = str(j.thinking);
      if (thinking) {
        const text = marked(prepare(thinking, THINKING_MAX));
        this.emit(text ? { kind: 'thinking', id: `${key}:k`, at, text } : { kind: 'thinking', id: `${key}:k`, at });
      }
      const calls = Array.isArray(j.tool_calls) ? j.tool_calls.map(rec).filter((c): c is Rec => !!c) : [];
      calls.forEach((call, i) => {
        const name = str(call.name) ?? 'tool';
        const id = `${key}:t${i}`;
        const view = antigravityToolView(name, call.args, this.cwd);
        const e: ToolEntry = { kind: 'tool', id, at, tool: view.tool, title: maskSecrets(view.title) };
        if (view.input) {
          e.input = view.input;
          e.inputKind = view.inputKind;
        }
        this.pendingToolIds.push(id);
        if (this.pendingToolIds.length > 256) this.pendingToolIds.shift();
        this.emit(e);
      });
      const content = str(j.content);
      if (content) {
        const text = marked(prepare(content, TEXT_MAX));
        if (text) this.emit({ kind: 'assistant', id: `${key}:a`, at, text });
      }
      if (str(j.status) === 'CANCELED') {
        this.emit({ kind: 'system', id: `${key}:int`, at, text: tr('Interrompido pelo usuário'), level: 'warn' });
      }
      return;
    }

    if (type === 'GENERIC') {
      const rawContent = typeof j.content === 'string' ? j.content.replace(TIMESTAMP_HEADER_RE, '') : '';
      const toolUseId = this.pendingToolIds.shift() ?? `${key}:t`;
      const error = str(j.status) === 'ERROR' || (typeof j.exit_code === 'number' && j.exit_code !== 0);
      const p = prepare(rawContent, RESULT_MAX, RESULT_MAX_LINES);
      const e: ResultEntry = { kind: 'result', id: `${toolUseId}:r`, at, toolUseId, text: p.text || tr('(sem saída)') };
      if (error) e.error = true;
      if (p.truncated) e.truncated = true;
      this.emit(e);
    }
  }
}

export function createAntigravityTerminalParser(opts: { cwd?: string } = {}): TerminalParser {
  return new AntigravityTerminalParser(opts.cwd);
}
