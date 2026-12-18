// Histórico do terminal do Google Antigravity (HistoryProvider 'antigravity', ver sources/source.ts):
// lista as conversas recentes de `<dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (abertas ou
// encerradas), filtrando subagentes, e resolve o caminho + parser do terminal para cada sessão.
import { realpathSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tr } from '../../../shared/i18n';
import type { RecentSession } from '../../../shared/types';
import { HISTORY_LIMIT, HISTORY_MAX_AGE_MS } from '../history';
import type { HistoryProvider, HistoryResolveResult } from '../source';
import { encodeCwd } from '../watcher';
import { isConversationId } from './accounts';
import { readStoredSession } from './sessions';
import { createAntigravityTerminalParser } from './terminal';
import { createAntigravityState, parseAntigravityLine } from './transcript';

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 32 * 1024;
const READ_CONCURRENCY = 8;

export interface AntigravityHistoryAccount {
  id: string;
  dir: string;
}

export interface AntigravityHistoryOptions {
  accounts: () => readonly AntigravityHistoryAccount[];
  openAgentOf: (account: string, sessionId: string) => string | undefined;
  dataDir?: string;
  now?: () => number;
  maxAgeMs?: number;
  limit?: number;
}

interface SummaryCache {
  mtimeMs: number;
  size: number;
  isSubagent: boolean;
  title?: string;
  project?: string;
  firstAt?: number;
  lastAt?: number;
}

interface Candidate {
  account: string;
  sessionId: string;
  path: string;
  mtimeMs: number;
  size: number;
  agentId?: string;
}

export class AntigravityHistory implements HistoryProvider {
  readonly provider = 'antigravity' as const;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly limit: number;
  private cache = new Map<string, SummaryCache>();

  constructor(private readonly opts: AntigravityHistoryOptions) {
    this.now = opts.now ?? Date.now;
    this.maxAgeMs = opts.maxAgeMs ?? HISTORY_MAX_AGE_MS;
    this.limit = opts.limit ?? HISTORY_LIMIT;
  }

  hasAccount(account: string): boolean {
    return this.opts.accounts().some((a) => a.id === account);
  }

  async list(): Promise<RecentSession[]> {
    const cutoff = this.now() - this.maxAgeMs;
    const seen = new Set<string>();
    const candidates: Candidate[] = [];
    for (const acc of this.opts.accounts()) {
      const brainDir = join(acc.dir, 'brain');
      let dirs: string[];
      try {
        dirs = await readdir(brainDir);
      } catch {
        continue;
      }
      for (const name of dirs) {
        if (!isConversationId(name)) continue;
        const path = join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl');
        let st;
        try {
          st = await stat(path);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        seen.add(path);
        const sessionId = name.toLowerCase();
        const agentId = this.opts.openAgentOf(acc.id, sessionId);
        if (!agentId && st.mtimeMs < cutoff) continue;
        candidates.push({ account: acc.id, sessionId, path, mtimeMs: st.mtimeMs, size: st.size, agentId });
      }
    }
    for (const p of this.cache.keys()) if (!seen.has(p)) this.cache.delete(p);

    const rows = await mapLimit(candidates, READ_CONCURRENCY, (c) => this.toRecent(c));
    return rows
      .filter((r): r is RecentSession => !!r)
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, this.limit);
  }

  resolve(account: string, sessionId: string): HistoryResolveResult {
    if (!isConversationId(sessionId)) return { status: 400, error: tr('id de sessão inválido') };
    const acc = this.opts.accounts().find((a) => a.id === account);
    if (!acc) return { status: 404, error: tr('conta desconhecida') };
    let root: string;
    try {
      root = realpathSync(acc.dir);
    } catch {
      return { status: 404, error: tr('sessão não encontrada') };
    }
    const candidate = join(acc.dir, 'brain', sessionId.toLowerCase(), '.system_generated', 'logs', 'transcript.jsonl');
    let real: string;
    try {
      real = realpathSync(candidate);
      if (!real.startsWith(root + sep)) return { status: 404, error: tr('sessão não encontrada') };
      if (!statSync(real).isFile()) return { status: 404, error: tr('sessão não encontrada') };
    } catch {
      return { status: 404, error: tr('sessão não encontrada') };
    }
    const stored = this.opts.dataDir ? readStoredSession(this.opts.dataDir, sessionId) : undefined;
    return { path: real, createParser: () => createAntigravityTerminalParser({ cwd: stored?.cwd }) };
  }

  private async toRecent(c: Candidate): Promise<RecentSession | undefined> {
    const meta = await this.readSummary(c);
    if (meta.isSubagent) return undefined;
    const stored = this.opts.dataDir ? readStoredSession(this.opts.dataDir, c.sessionId) : undefined;
    const cwd = stored?.cwd ?? meta.project;
    const out: RecentSession = {
      account: c.account,
      provider: 'antigravity',
      sessionId: c.sessionId,
      projectDir: cwd ? encodeCwd(cwd) : 'brain',
      lastAt: meta.lastAt ?? c.mtimeMs,
      size: c.size,
      open: !!c.agentId,
    };
    if (cwd) out.project = cwd;
    if (meta.title) out.title = meta.title;
    if (meta.firstAt !== undefined) out.firstAt = meta.firstAt;
    if (c.agentId) out.agentId = c.agentId;
    return out;
  }

  private async readSummary(c: Candidate): Promise<SummaryCache> {
    const hit = this.cache.get(c.path);
    if (hit && hit.mtimeMs === c.mtimeMs && hit.size === c.size) return hit;
    const state = createAntigravityState();
    let fh;
    try {
      fh = await open(c.path, 'r');
      const headLen = Math.min(c.size, HEAD_BYTES);
      if (headLen > 0) {
        const buf = Buffer.alloc(headLen);
        const { bytesRead } = await fh.read(buf, 0, headLen, 0);
        const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
        if (bytesRead < c.size) lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          parseAntigravityLine(state, line, { idPrefix: '', now: c.mtimeMs, activities: false });
        }
      }
      if (c.size > HEAD_BYTES) {
        const start = Math.max(0, c.size - TAIL_BYTES);
        const buf = Buffer.alloc(c.size - start);
        const { bytesRead } = await fh.read(buf, 0, buf.length, start);
        const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
        if (start > 0) lines.shift();
        for (const line of lines) {
          const m = /"created_at"\s*:\s*"([^"]+)"/.exec(line.slice(0, 300));
          const ms = m ? Date.parse(m[1]) : NaN;
          if (!Number.isNaN(ms) && (state.lastAt === undefined || ms > state.lastAt)) state.lastAt = ms;
        }
      }
    } catch {
      return { mtimeMs: c.mtimeMs, size: c.size, isSubagent: false, lastAt: c.mtimeMs };
    } finally {
      await fh?.close();
    }
    const entry: SummaryCache = {
      mtimeMs: c.mtimeMs,
      size: c.size,
      isSubagent: state.looksSubagent === true && !state.title,
      title: state.title,
      project: state.inferredCwd,
      firstAt: state.firstAt,
      lastAt: state.lastAt ?? c.mtimeMs,
    };
    this.cache.set(c.path, entry);
    return entry;
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
