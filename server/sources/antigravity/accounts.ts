// Contas do Google Antigravity: uma pasta de dados por instalação/perfil
// (~/.gemini/antigravity-cli, ~/.gemini/antigravity, ~/.gemini/antigravity-ide ou ANTIGRAVITY_HOME).
//
// Descoberta: HABBLAUD_ANTIGRAVITY_DIRS (lista separada por vírgula) substitui tudo; senão ANTIGRAVITY_HOME e as
// pastas `~/.gemini/antigravity*` que tenham cara de Antigravity (isAntigravityHome: `brain/` ou `presence/`).
// Letra: livre a partir de 'A'. Cor: da paleta, sem repetir. Nome: "Antigravity" (ou "Antigravity CLI" / "Antigravity IDE"
// quando houver mais de uma pasta).
//
// Privacidade: NUNCA abre `antigravity-oauth-token`, `settings.json`, bancos SQLite nem arquivos de auth (só confere a
// existência de `brain/` ou `presence/` em isAntigravityHome).
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  ACCOUNT_COLORS,
  accountIds,
  expandHome,
  parseAccountOverrides,
  type AccountOverride,
  type DetectedAccount,
} from '../../accounts/detect';

/** Subpastas padrão dentro de `~/.gemini/` usadas pela CLI, Antigravity 2.0 e IDE. */
export const DEFAULT_GEMINI_SUBDIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;

/** Id de conversa do Antigravity (UUID, também nome da pasta em `brain/` e do lock em `presence/`). */
export const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isConversationId(v: unknown): v is string {
  return typeof v === 'string' && CONVERSATION_ID_RE.test(v);
}

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** A pasta é de dados do Antigravity? Confere só pela existência de `brain/` ou `presence/` (nada é aberto). */
export function isAntigravityHome(p: string): boolean {
  return isDir(join(p, 'brain')) || isDir(join(p, 'presence'));
}

/**
 * Pastas observadas. HABBLAUD_ANTIGRAVITY_DIRS substitui a detecção e vale como veio (só precisa existir).
 * Senão: ANTIGRAVITY_HOME e `~/.gemini/antigravity*` que passem em isAntigravityHome. CLI primeiro, depois alfabética.
 */
export function discoverAntigravityDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string[] {
  const override = splitList(env.HABBLAUD_ANTIGRAVITY_DIRS);
  if (override.length) return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  const found: string[] = [];
  const fromEnv = env.ANTIGRAVITY_HOME?.trim();
  const primary = fromEnv ? expandHome(fromEnv, home) : join(home, '.gemini', 'antigravity-cli');
  if (isAntigravityHome(primary)) found.push(primary);
  const gemini = join(home, '.gemini');
  for (const sub of DEFAULT_GEMINI_SUBDIRS) {
    const p = join(gemini, sub);
    if (isAntigravityHome(p)) found.push(p);
  }
  try {
    for (const ent of readdirSync(gemini, { withFileTypes: true })) {
      if (!ent.name.startsWith('antigravity')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const p = join(gemini, ent.name);
      if (isAntigravityHome(p)) found.push(p);
    }
  } catch {
    // ~/.gemini inexistente ou ilegível
  }
  const dirs = [...new Set(found.map((p) => expandHome(p, home)))];
  dirs.sort((a, b) => (a === primary ? 0 : 1) - (b === primary ? 0 : 1) || a.localeCompare(b));
  return dirs;
}

/** Pasta de dados do Antigravity deduzida do `transcriptPath` (`<dir>/brain/<id>/.system_generated/logs/transcript.jsonl`). */
export function antigravityDirFromTranscript(transcriptPath: string | undefined): string | undefined {
  if (!transcriptPath) return undefined;
  const m = /^(.+)[\\/]brain[\\/][^\\/]+[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/i.exec(transcriptPath.trim());
  return m?.[1];
}

function antigravityOverrides(raw: string | undefined): AccountOverride[] {
  return parseAccountOverrides(raw).filter((o) => o.provider === 'antigravity');
}

function matchOverride(overrides: AccountOverride[], id: string, dir: string, home: string): AccountOverride | undefined {
  const norm = (p: unknown) => (typeof p === 'string' && p.trim() ? expandHome(p, home) : undefined);
  return overrides.find((o) => norm(o.mountDir) === dir) ?? overrides.find((o) => norm(o.configDir) === dir) ?? overrides.find((o) => o.id === id);
}

function letterCandidates(dir: string): string[] {
  const base = basename(dir).toLowerCase();
  const out: string[] = [];
  if (base === 'antigravity-ide') out.push('I');
  out.push('A', 'G', 'V', 'Y');
  for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

function defaultAccountName(dir: string, total: number, short: string): string {
  if (total <= 1) return 'Antigravity';
  const base = basename(dir).toLowerCase();
  if (base === 'antigravity-cli') return 'Antigravity CLI';
  if (base === 'antigravity-ide') return 'Antigravity IDE';
  if (base === 'antigravity') return 'Antigravity';
  return `Antigravity ${short}`;
}

export interface AntigravityDetectOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Letras e cores já usadas por outras contas. */
  taken?: { shorts?: Iterable<string>; colors?: Iterable<string> };
}

/** Uma conta por pasta, na mesma ordem de `dirs`. Sem e-mail (não lê credencial) e sem plano. */
export function detectAntigravityAccounts(dirs: string[], opts: AntigravityDetectOptions = {}): DetectedAccount[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? (env.HOME || homedir());
  const overrides = antigravityOverrides(env.HABBLAUD_ACCOUNTS);
  const ids = accountIds(dirs);
  const usedShorts = new Set([...(opts.taken?.shorts ?? [])].map((s) => s.toUpperCase()));
  const usedColors = new Set(opts.taken?.colors ?? []);

  const partial = dirs.map((dir, i) => {
    const ov = matchOverride(overrides, ids[i], resolve(dir), home);
    const short = str(ov?.short)?.slice(0, 3);
    return { dir, id: str(ov?.id) ?? ids[i], ov, short: short && !usedShorts.has(short.toUpperCase()) ? short : undefined };
  });
  for (const p of partial) if (p.short) usedShorts.add(p.short.toUpperCase());

  return partial.map((p) => {
    const short = p.short ?? letterCandidates(p.dir).find((l) => !usedShorts.has(l)) ?? '?';
    usedShorts.add(short.toUpperCase());
    let color = str(p.ov?.color);
    if (!color) {
      color = ACCOUNT_COLORS.find((c) => !usedColors.has(c)) ?? ACCOUNT_COLORS[usedColors.size % ACCOUNT_COLORS.length];
      usedColors.add(color);
    }
    return {
      id: p.id,
      provider: 'antigravity' as const,
      configDir: str(p.ov?.configDir) ?? p.dir,
      short,
      name: str(p.ov?.name) ?? defaultAccountName(p.dir, dirs.length, short),
      color,
    };
  });
}
