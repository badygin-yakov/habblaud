// Metadados leves de sessões do Antigravity gravados pelo hook em `<dataDir>/antigravity-sessions/<id>.json`.
//
// Por quê: o `transcript.jsonl` do Antigravity nem sempre grava o `cwd` da conversa, enquanto todo hook traz `cwd` e
// `transcriptPath`. Guardar só os metadados mínimos (sem prompts, sem argumentos de ferramenta e sem segredos) permite:
// - restaurar sessões abertas logo no boot se o Habblaud reiniciar;
// - mostrar o projeto correto no histórico de sessões (`AntigravityHistory`).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isConversationId } from './accounts';

export const SESSIONS_DIR = 'antigravity-sessions';
const MAX_JSON = 16 * 1024;

export interface StoredAntigravitySession {
  conversationId: string;
  cwd: string;
  transcriptPath?: string;
  modelName?: string;
  hookEventName?: string;
  updatedAt: number;
}

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() && !v.includes('\0') ? v.trim() : undefined;
}

function isAbsPath(p: string): boolean {
  return isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
}

/** Valida o JSON de um arquivo de sessão; undefined = corrompido ou incompleto. */
export function parseStoredSession(raw: unknown): StoredAntigravitySession | undefined {
  const o = rec(raw);
  if (!o) return undefined;
  const conversationId = str(o.conversationId)?.toLowerCase();
  const cwd = str(o.cwd);
  const updatedAt = typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : undefined;
  if (!conversationId || !isConversationId(conversationId) || !cwd || !isAbsPath(cwd) || updatedAt === undefined) return undefined;
  const out: StoredAntigravitySession = { conversationId, cwd, updatedAt };
  const transcriptPath = str(o.transcriptPath);
  if (transcriptPath && isAbsPath(transcriptPath)) out.transcriptPath = transcriptPath;
  const modelName = str(o.modelName);
  if (modelName) out.modelName = modelName.slice(0, 120);
  const hookEventName = str(o.hookEventName);
  if (hookEventName) out.hookEventName = hookEventName.slice(0, 40);
  return out;
}

/** Lê os metadados de uma sessão específica; undefined se não existe ou está ilegível. */
export function readStoredSession(dataDir: string, conversationId: string): StoredAntigravitySession | undefined {
  if (!isConversationId(conversationId)) return undefined;
  const file = join(dataDir, SESSIONS_DIR, `${conversationId.toLowerCase()}.json`);
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_JSON) return undefined;
    return parseStoredSession(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Lê todas as sessões guardadas em `<dataDir>/antigravity-sessions/`. Pasta inexistente = lista vazia. */
export function readAllStoredSessions(dataDir: string): StoredAntigravitySession[] {
  const dir = join(dataDir, SESSIONS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: StoredAntigravitySession[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!isConversationId(id)) continue;
    const s = readStoredSession(dataDir, id);
    if (s) out.push(s);
  }
  return out;
}
