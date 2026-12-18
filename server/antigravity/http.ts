// Rota dos eventos de hooks do Google Antigravity (`POST /api/antigravity/events`): valida o payload enviado por
// `mod/habblaud-antigravity/hook.mjs` e repassa para `AntigravitySource` (AntigravityLive).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { tr } from '../../shared/i18n';
import { HttpError, readJson, sendJson } from '../http/app';
import { errMsg, log } from '../log';
import { isConversationId } from '../sources/antigravity/accounts';
import {
  ANTIGRAVITY_HOOK_EVENTS,
  type AntigravityHookEvent,
  type AntigravityHookEventName,
  type AntigravityLive,
} from '../sources/antigravity/live';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function optStr(r: Rec, key: string, max: number): string | undefined {
  const v = r[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, tr('{0} precisa ser texto', [key]));
  const s = v.trim();
  if (s.length > max) throw new HttpError(400, tr('{0} passa de {1} caracteres', [key, max]));
  return s || undefined;
}

function isAbsPath(p: string): boolean {
  return isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
}

/** Valida o corpo de POST /api/antigravity/events. */
export function parseAntigravityEvent(raw: unknown): AntigravityHookEvent {
  const r = rec(raw);
  if (!r) throw new HttpError(400, tr('esperado um objeto JSON com conversationId e hookEventName'));
  const conversationId = optStr(r, 'conversationId', 120)?.toLowerCase();
  if (!conversationId || !isConversationId(conversationId)) {
    throw new HttpError(400, tr('conversationId precisa ser um UUID válido'));
  }
  const hookEventName = optStr(r, 'hookEventName', 40) as AntigravityHookEventName | undefined;
  if (!hookEventName || !(ANTIGRAVITY_HOOK_EVENTS as readonly string[]).includes(hookEventName)) {
    throw new HttpError(400, tr('hookEventName precisa ser um destes: {0}', [ANTIGRAVITY_HOOK_EVENTS.join(', ')]));
  }
  const out: AntigravityHookEvent = { conversationId, hookEventName };

  const cwd = optStr(r, 'cwd', 4_096);
  if (cwd && isAbsPath(cwd)) out.cwd = cwd;

  if (Array.isArray(r.workspacePaths)) {
    const paths = r.workspacePaths
      .filter((p): p is string => typeof p === 'string' && !!p.trim() && p.length <= 4_096 && isAbsPath(p.trim()))
      .map((p) => p.trim())
      .slice(0, 16);
    if (paths.length) out.workspacePaths = paths;
  }

  const transcriptPath = optStr(r, 'transcriptPath', 4_096);
  if (transcriptPath && isAbsPath(transcriptPath)) out.transcriptPath = transcriptPath;

  const modelName = optStr(r, 'modelName', 120);
  if (modelName) out.modelName = modelName;

  const lastUserInput = optStr(r, 'lastUserInput', 8_000);
  if (lastUserInput) out.lastUserInput = lastUserInput;

  const tc = rec(r.toolCall);
  if (tc) {
    const name = optStr(tc, 'name', 120);
    if (name) {
      const id = optStr(tc, 'id', 200);
      const args = rec(tc.args);
      out.toolCall = { name, ...(id ? { id } : {}), ...(args ? { args } : {}) };
    }
  }

  if (typeof r.stepIdx === 'number' && Number.isInteger(r.stepIdx) && r.stepIdx >= 0) out.stepIdx = r.stepIdx;
  if (typeof r.invocationNum === 'number' && Number.isInteger(r.invocationNum) && r.invocationNum >= 0) out.invocationNum = r.invocationNum;

  const terminationReason = optStr(r, 'terminationReason', 80);
  if (terminationReason) out.terminationReason = terminationReason;

  if (typeof r.fullyIdle === 'boolean') out.fullyIdle = r.fullyIdle;

  const error = optStr(r, 'error', 2_000);
  if (error) out.error = error;

  return out;
}

/** Trata POST /api/antigravity/events (método e trava de acesso local já conferidos em http/app.ts). */
export async function handleAntigravityEvent(req: IncomingMessage, res: ServerResponse, live: AntigravityLive | undefined): Promise<void> {
  const ev = parseAntigravityEvent(await readJson(req));
  if (!live) {
    sendJson(res, 404, { error: tr('Antigravity desligado (HABBLAUD_ANTIGRAVITY=0)') });
    return;
  }
  let ok: boolean;
  try {
    ok = live.applyHookEvent(ev);
  } catch (err) {
    log.warnOnce(`antigravity-event:${errMsg(err)}`, tr('Antigravity: falha ao aplicar evento ({0}).', [errMsg(err)]));
    throw err;
  }
  sendJson(res, 200, { ok });
}
