// Leitura de cotas (5 h e semanal) do Google Antigravity via comando oficial `agy usage --json`.
// Nunca lê arquivos de credenciais nem chama endpoints internos: delega 100% à CLI oficial `agy`, de forma
// assíncrona (sem travar o ciclo de polling) e opcional (`HABBLAUD_ANTIGRAVITY_USAGE=0` desliga).
import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import type { AccountUsage, UsageGroupInfo, UsageWindow, UsageWindowInfo } from '../../../shared/types';
import { toEpochMs } from '../../accounts/usage';

/** Intervalo padrão entre consultas de cota (5 min). */
export const USAGE_REFRESH_MS = 5 * 60_000;
/** Intervalo mínimo entre atualizações disparadas por fim de turno (`Stop`). */
export const USAGE_STOP_MIN_MS = 60_000;
/** Timeout da execução de `agy usage --json`. */
export const USAGE_TIMEOUT_MS = 10_000;

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Localiza o executável `agy`: HABBLAUD_ANTIGRAVITY_BIN, PATH ou locais padrão de instalação. */
export function findAgyBin(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string | undefined {
  const explicit = str(env.HABBLAUD_ANTIGRAVITY_BIN);
  if (explicit) return isAbsolute(explicit) && isExecutable(explicit) ? explicit : undefined;

  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  const fallbacks =
    process.platform === 'win32'
      ? [join(home, '.antigravity', 'bin', 'agy.exe')]
      : [join(home, '.antigravity', 'bin', 'agy'), join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  return fallbacks.find(isExecutable);
}

interface ParsedBucket {
  kind: '5h' | 'weekly';
  windowMinutes: number;
  window: UsageWindow;
}

function parseBucket(raw: unknown): ParsedBucket | undefined {
  const b = rec(raw);
  if (!b) return undefined;
  const rem = num(b.remaining_fraction);
  if (rem === undefined) return undefined;
  const winTag = (str(b.window) ?? '').toLowerCase();
  const id = (str(b.id) ?? '').toLowerCase();
  let kind: '5h' | 'weekly' | undefined;
  let windowMinutes: number | undefined;
  if (winTag === '5h' || id.endsWith('-5h')) {
    kind = '5h';
    windowMinutes = 300;
  } else if (winTag === 'weekly' || winTag === '7d' || id.endsWith('-weekly')) {
    kind = 'weekly';
    windowMinutes = 10_080;
  }
  if (!kind || !windowMinutes) return undefined;
  const used = Math.round(Math.min(100, Math.max(0, (1 - rem) * 100)) * 10) / 10;
  const resetsAt = toEpochMs(b.reset_time);
  const window: UsageWindow = { utilization: used, ...(resetsAt !== undefined ? { resetsAt } : {}) };
  return { kind, windowMinutes, window };
}

interface ParsedGroup {
  name: string;
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
}

function parseGroup(raw: unknown): ParsedGroup | undefined {
  const g = rec(raw);
  if (!g || !Array.isArray(g.buckets)) return undefined;
  let fiveHour: UsageWindow | undefined;
  let sevenDay: UsageWindow | undefined;
  for (const item of g.buckets) {
    const b = parseBucket(item);
    if (!b) continue;
    if (b.kind === '5h' && !fiveHour) fiveHour = b.window;
    else if (b.kind === 'weekly' && !sevenDay) sevenDay = b.window;
  }
  if (!fiveHour && !sevenDay) return undefined;
  return { name: str(g.name) ?? 'Antigravity', fiveHour, sevenDay };
}

/**
 * Converte a saída JSON de `agy usage --json` em `AccountUsage`.
 * O grupo principal ("Gemini Models", ou o primeiro grupo com cotas) alimenta os medidores 5h/semanal do cartão;
 * grupos adicionais (ex.: "Claude and GPT models") vão em `extraGroups` para aparecer na dica do cartão.
 */
export function parseAntigravityUsage(rawText: string, fetchedAt: number): AccountUsage | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = rec(parsed);
  if (!root) return undefined;
  if (str(root.status) && str(root.status) !== 'SUCCESS') return undefined;
  const data = rec(rec(root.command)?.data) ?? rec(root.data) ?? root;
  const rawGroups = Array.isArray(data.groups) ? data.groups : [];
  const groups = rawGroups.map(parseGroup).filter((g): g is ParsedGroup => !!g);
  if (!groups.length) return undefined;

  const primaryIdx = Math.max(
    0,
    groups.findIndex((g) => /gemini/i.test(g.name)),
  );
  const primary = groups[primaryIdx];
  const windows: UsageWindowInfo[] = [];
  if (primary.fiveHour) {
    windows.push({
      windowMinutes: 300,
      usedPercent: primary.fiveHour.utilization,
      ...(primary.fiveHour.resetsAt !== undefined ? { resetsAt: primary.fiveHour.resetsAt } : {}),
    });
  }
  if (primary.sevenDay) {
    windows.push({
      windowMinutes: 10_080,
      usedPercent: primary.sevenDay.utilization,
      ...(primary.sevenDay.resetsAt !== undefined ? { resetsAt: primary.sevenDay.resetsAt } : {}),
    });
  }
  if (!windows.length) return undefined;

  const extraGroups: UsageGroupInfo[] = groups
    .filter((_, i) => i !== primaryIdx)
    .map((g) => ({
      name: g.name,
      ...(g.fiveHour ? { fiveHour: g.fiveHour } : {}),
      ...(g.sevenDay ? { sevenDay: g.sevenDay } : {}),
    }));

  const usage: AccountUsage = {
    source: 'antigravity',
    fetchedAt,
    windows,
    ...(primary.fiveHour ? { fiveHour: primary.fiveHour } : {}),
    ...(primary.sevenDay ? { sevenDay: primary.sevenDay } : {}),
    ...(extraGroups.length ? { extraGroups } : {}),
  };
  return usage;
}

/** Executa `agy usage --json` de forma assíncrona (nunca lança). */
export function fetchAntigravityUsage(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
  timeoutMs = USAGE_TIMEOUT_MS,
): Promise<AccountUsage | undefined> {
  return new Promise((resolve) => {
    execFile(bin, ['usage', '--json'], { env, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) {
        resolve(undefined);
        return;
      }
      resolve(parseAntigravityUsage(stdout, now()));
    });
  });
}
