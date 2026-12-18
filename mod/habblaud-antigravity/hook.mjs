#!/usr/bin/env node
// Hook do Habblaud para o Google Antigravity (`~/.gemini/config/hooks.json`, instalado via `npm run antigravity:install`):
// envia em tempo real os eventos de ciclo de vida do Antigravity (SessionStart, PreInvocation, PreToolUse, PostToolUse,
// Stop) para `POST http://127.0.0.1:<porta>/api/antigravity/events`.
//
// Também grava metadados mínimos da sessão (sem prompts, sem argumentos e sem segredos) em
// `~/.habblaud/antigravity-sessions/<conversationId>.json` para restaurar sessões abertas caso o Habblaud reinicie.
//
// Regras: Node puro (22+), sem dependências; timeout curto (400 ms) porque hooks do Antigravity rodam de forma síncrona;
// sempre devolve JSON válido no stdout (`{}` ou `{"decision":"stop"}` no Stop) e sai com código 0 mesmo com o Habblaud
// parado ou em caso de erro.
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 4747;
export const CONFIG_FILE = 'antigravity-hook.json';
export const SESSIONS_DIR = 'antigravity-sessions';
export const OBSERVED_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop']);

const EVENT_TIMEOUT_MS = 400;
const STDIN_TIMEOUT_MS = 2_000;
const MAX_STDIN = 4 * 1024 * 1024;
const MAX_STRING = 4_000;
const MAX_BODY = 160_000;
const SESSION_MAX_AGE_MS = 24 * 3600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const debug = process.env.HABBLAUD_HOOK_DEBUG === '1' ? (msg) => process.stderr.write(`[habblaud-antigravity] ${msg}\n`) : () => {};

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65_536;
const isAbsPath = (p) => typeof p === 'string' && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p));

/** Porta: ~/.habblaud/antigravity-hook.json ({port}); senão HABBLAUD_PORT; senão 4747. */
export function readConfig(env = process.env) {
  const home = env.HOME || homedir();
  let file;
  try {
    file = JSON.parse(readFileSync(join(home, '.habblaud', CONFIG_FILE), 'utf8'));
  } catch {
    file = undefined;
  }
  const f = isObject(file) ? file : {};
  const filePort = Number(f.port);
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  return {
    port: validPort(filePort) ? filePort : validPort(envPort) ? envPort : DEFAULT_PORT,
    dataDir: env.HABBLAUD_DATA_DIR?.trim() || join(home, '.habblaud'),
  };
}

/** Corta textos longos para caber no limite de corpo do servidor. */
export function trimValue(v, max = MAX_STRING, depth = 0) {
  if (typeof v === 'string') return v.length > max ? v.slice(0, max) : v;
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => trimValue(x, max, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = trimValue(x, max, depth + 1);
  return out;
}

/** Monta o payload de POST /api/antigravity/events com apenas os campos esperados pelo servidor. */
export function buildEventBody(input) {
  const body = {
    conversationId: String(input.conversationId).trim().toLowerCase(),
    hookEventName: String(input.hookEventName).trim(),
  };
  if (typeof input.cwd === 'string' && isAbsPath(input.cwd.trim())) body.cwd = input.cwd.trim();
  if (Array.isArray(input.workspacePaths)) {
    const paths = input.workspacePaths.filter((p) => typeof p === 'string' && isAbsPath(p.trim())).map((p) => p.trim()).slice(0, 16);
    if (paths.length) body.workspacePaths = paths;
  }
  if (typeof input.transcriptPath === 'string' && isAbsPath(input.transcriptPath.trim())) body.transcriptPath = input.transcriptPath.trim();
  if (typeof input.modelName === 'string' && input.modelName.trim()) body.modelName = input.modelName.trim().slice(0, 120);
  if (typeof input.lastUserInput === 'string' && input.lastUserInput.trim()) body.lastUserInput = input.lastUserInput.trim().slice(0, 8_000);
  if (isObject(input.toolCall) && typeof input.toolCall.name === 'string' && input.toolCall.name.trim()) {
    const tc = { name: input.toolCall.name.trim().slice(0, 120) };
    if (typeof input.toolCall.id === 'string' && input.toolCall.id.trim()) tc.id = input.toolCall.id.trim().slice(0, 200);
    if (isObject(input.toolCall.args)) tc.args = trimValue(input.toolCall.args);
    body.toolCall = tc;
  }
  if (typeof input.stepIdx === 'number' && Number.isInteger(input.stepIdx) && input.stepIdx >= 0) body.stepIdx = input.stepIdx;
  if (typeof input.invocationNum === 'number' && Number.isInteger(input.invocationNum) && input.invocationNum >= 0) body.invocationNum = input.invocationNum;
  if (typeof input.terminationReason === 'string' && input.terminationReason.trim()) body.terminationReason = input.terminationReason.trim().slice(0, 80);
  if (typeof input.fullyIdle === 'boolean') body.fullyIdle = input.fullyIdle;
  if (typeof input.error === 'string' && input.error.trim()) body.error = input.error.trim().slice(0, 2_000);

  for (const max of [1_000, 200]) {
    if (JSON.stringify(body).length <= MAX_BODY) break;
    if (body.toolCall?.args) body.toolCall.args = trimValue(body.toolCall.args, max);
    if (body.lastUserInput && body.lastUserInput.length > max) body.lastUserInput = body.lastUserInput.slice(0, max);
  }
  return body;
}

/** Grava metadados mínimos (sem prompts nem segredos) em `<dataDir>/antigravity-sessions/<id>.json`. */
export function recordSessionMeta(dataDir, body, now = Date.now()) {
  const cwd = body.cwd ?? body.workspacePaths?.[0];
  if (!cwd || !UUID_RE.test(body.conversationId)) return;
  try {
    const dir = join(dataDir, SESSIONS_DIR);
    mkdirSync(dir, { recursive: true });
    const meta = {
      conversationId: body.conversationId,
      cwd,
      ...(body.transcriptPath ? { transcriptPath: body.transcriptPath } : {}),
      ...(body.modelName ? { modelName: body.modelName } : {}),
      hookEventName: body.hookEventName,
      updatedAt: now,
    };
    writeFileSync(join(dir, `${body.conversationId}.json`), `${JSON.stringify(meta)}\n`, { mode: 0o600 });
    // Limpeza leve no SessionStart ou Stop para não acumular arquivos antigos.
    if (body.hookEventName === 'SessionStart' || body.hookEventName === 'Stop') {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        const p = join(dir, name);
        try {
          if (now - statSync(p).mtimeMs > SESSION_MAX_AGE_MS) unlinkSync(p);
        } catch {
          // ignorar
        }
      }
    }
  } catch (err) {
    debug(`meta: ${err?.message ?? err}`);
  }
}

/** Resposta protojson válida para cada evento de hook do Antigravity. */
export function hookOutput(hookEventName) {
  return hookEventName === 'Stop' ? { decision: 'stop' } : {};
}

function readStdin() {
  return new Promise((ok) => {
    const chunks = [];
    let size = 0;
    const finish = (text) => {
      clearTimeout(timer);
      ok(text);
    };
    const timer = setTimeout(() => finish(undefined), STDIN_TIMEOUT_MS);
    process.stdin.on('data', (c) => {
      size += c.length;
      if (size > MAX_STDIN) return finish(undefined);
      chunks.push(c);
    });
    process.stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => finish(undefined));
  });
}

export async function run(env = process.env, stdinText, fetchImpl = fetch) {
  let eventName;
  try {
    const raw = stdinText ?? (await readStdin());
    if (!raw) return {};
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!isObject(input) || typeof input.hookEventName !== 'string' || typeof input.conversationId !== 'string' || !UUID_RE.test(input.conversationId.trim())) {
      return {};
    }
    eventName = input.hookEventName.trim();
    if (!OBSERVED_EVENTS.has(eventName)) return hookOutput(eventName);

    const cfg = readConfig(env);
    const body = buildEventBody(input);
    recordSessionMeta(cfg.dataDir, body);

    try {
      const res = await fetchImpl(`http://127.0.0.1:${cfg.port}/api/antigravity/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(EVENT_TIMEOUT_MS),
      });
      debug(`${eventName}: HTTP ${res.status}`);
    } catch (err) {
      debug(`${eventName}: Habblaud fora do ar (${err?.cause?.code ?? err?.name ?? err})`);
    }
    return hookOutput(eventName);
  } catch (err) {
    debug(`erro: ${err?.message ?? err}`);
    return hookOutput(eventName);
  }
}

export async function main() {
  setTimeout(() => process.exit(0), STDIN_TIMEOUT_MS + EVENT_TIMEOUT_MS + 1_000).unref();
  const out = await run(process.env);
  const finish = () => setTimeout(() => process.exit(0), 200).unref();
  process.stdout.write(`${JSON.stringify(out)}\n`, finish);
}

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) main().catch(() => {
  try {
    process.stdout.write('{}\n');
  } catch {
    // ignore
  }
  process.exit(0);
});
