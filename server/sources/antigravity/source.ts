// Fonte de agentes do Google Antigravity (AgentSource 'antigravity', ver sources/source.ts): CLI `agy`, Antigravity 2.0
// e Antigravity IDE.
//
// Combina duas fontes complementares (só leitura nas pastas do Antigravity; nada de credenciais):
// 1. Eventos dos hooks (`POST /api/antigravity/events`, mod/habblaud-antigravity/hook.mjs): estado em tempo real
//    (SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop), `cwd` exato, `modelName` e `transcriptPath`;
//    também salva metadados leves em `<dataDir>/antigravity-sessions/<id>.json` para restaurar sessões abertas no boot.
// 2. Leitura incremental de `brain/<id>/.system_generated/logs/transcript.jsonl` (FileTail): tokens (`input_tokens`,
//    `cache_read_tokens`, `output_tokens`), modelo, lista de tarefas (`update_steps`), subagentes (`invoke_subagent`),
//    título e visualização completa no terminal do Habblaud.
//
// Presença:
// - hooks recentes (últimos `ttlMin` minutos, padrão 30) ou escritas recentes no `transcript.jsonl`;
// - em Linux (/proc/locks) e Windows (EBUSY), a trava `presence/<id>.lock` é sondada (createLockProber, nunca adquirida):
//   'held' mantém a sessão aberta mesmo ociosa além do TTL; em macOS/Docker ('unknown'), vale o TTL.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describePrompt, maskSecrets, SPECIAL, truncate } from '../../../shared/activity';
import { tr } from '../../../shared/i18n';
import type { AccountUsage, AgentStatus, SourceInfo } from '../../../shared/types';
import type { DetectedAccount } from '../../accounts/detect';
import type { AccountEntry, AccountsService } from '../../accounts/service';
import { detectDocker } from '../../config';
import { errMsg, log } from '../../log';
import type { Office, TranscriptSummary } from '../../model/office';
import { createLockProber, type LockProber } from '../codex/locks';
import type { AgentSource } from '../source';
import { FileTail } from '../tail';
import type { TerminalParser } from '../terminal';
import {
  antigravityDirFromTranscript,
  detectAntigravityAccounts,
  discoverAntigravityDirs,
  isConversationId,
} from './accounts';
import type { AntigravityHookEvent, AntigravityLive } from './live';
import { readAllStoredSessions } from './sessions';
import { createAntigravityTerminalParser } from './terminal';
import { describeAntigravityTool, parseAntigravitySteps } from './tools';
import {
  createAntigravityState,
  parseAntigravityLine,
  type AntigravityLineResult,
  type AntigravityTranscriptState,
  type SubagentSpawnMeta,
} from './transcript';
import { fetchAntigravityUsage, findAgyBin, USAGE_REFRESH_MS, USAGE_STOP_MIN_MS } from './usage';

/** Intervalo padrão da varredura dos transcripts e presença. */
export const POLL_MS = 1_000;
/** Intervalo mínimo entre varreduras completas da pasta `brain/` (para descoberta sem hooks). */
export const SCAN_BRAIN_MS = 5_000;
/** Minutos sem atividade nem trava segura até a sessão sair do escritório. */
export const DEFAULT_TTL_MIN = 30;
/** Janela de deduplicação bidirecional entre evento do hook e a mesma chamada lida no transcript.jsonl. */
const DEDUP_MS = 30_000;
/** Espera sem `PreToolUse` em chamadas já emitidas no `PLANNER_RESPONSE` antes de marcar `waiting` (diálogo de aprovação no `agy`). */
export const APPROVAL_DELAY_MS = 3_000;
/** Janela inicial lida do fim de um transcript grande. */
const DEFAULT_TAIL_BYTES = 1024 * 1024;
const BACKLOG_MAX = 250;
const SPAWN_LINKS_MAX = 256;

const MAIN_ROLE = tr('Agente principal (Antigravity)');
const SUB_ROLE = tr('Subagente (Antigravity)');
const QUESTION_WAIT = tr('responder uma pergunta');
const COMMAND_WAIT = tr('aprovar um comando');
const EDIT_WAIT = tr('aprovar uma edição');
const PERMISSION_WAIT = tr('aprovar uma permissão');
const FILE_WRITE_TOOLS = new Set(['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content']);

/** Motivo de espera exibido no escritório quando uma ferramenta do `agy` aguarda aprovação no terminal. */
export function approvalReasonForTool(toolName: string): string {
  if (toolName === 'run_command') return COMMAND_WAIT;
  if (FILE_WRITE_TOOLS.has(toolName)) return EDIT_WAIT;
  return PERMISSION_WAIT;
}

export interface AntigravitySourceOptions {
  accounts: AccountsService;
  office: Office;
  dirs?: readonly string[];
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  pollMs?: number;
  ttlMin?: number;
  tailBytes?: number;
  lockProber?: LockProber;
  /** Sobrescreve a leitura de cotas (`agy usage --json`) para testes; `null` desliga. */
  usageFetcher?: (() => Promise<AccountUsage | undefined>) | null;
  usageRefreshMs?: number;
  /** Atraso antes de marcar `waiting` em chamadas sujeitas a aprovação (padrão APPROVAL_DELAY_MS). */
  approvalDelayMs?: number;
}

interface AccountState {
  id: string;
  dir: string;
  configDir: string;
}

interface SpawnLink {
  parentKey: string;
  role?: string;
  title?: string;
  transcriptPath?: string;
  cwd?: string;
}

interface SessionTracker {
  key: string;
  acc: AccountState;
  sessionId: string;
  kind: 'main' | 'sub';
  parentKey?: string;
  role?: string;
  spawnTitle?: string;
  cwd?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  tail?: FileTail;
  state: AntigravityTranscriptState;
  status: AgentStatus;
  waitingFor?: string;
  statusAt: number;
  startedAt: number;
  lastActivityAt: number;
  lastHookAt?: number;
  inOffice: boolean;
  subDone: boolean;
  backlog: AntigravityLineResult[];
  /** Deduplicação bidirecional de atividades entre hook e transcript.jsonl. */
  recentHookTools: Map<string, number>;
  recentHookPrompt?: { text: string; at: number };
  recentTranscriptTools: Map<string, number>;
  recentTranscriptPrompt?: { text: string; at: number };
  lastHookUserInput?: string;
  /** Rastreio por invocação: no `agy`, `PreToolUse` só dispara depois da aprovação do usuário, enquanto `PLANNER_RESPONSE` já aparece no transcript antes. */
  lastPreInvocationAt?: number;
  ignoredStepKey?: string;
  invocationStepKey?: string;
  invocationPlanned: string[];
  invocationPreCount: number;
  invocationInFlightIds: Set<string>;
  invocationAnonInFlight: number;
  invocationWaitSince?: number;
  approvalWaiting: boolean;
}

function transcriptFileOf(dir: string, sessionId: string): string {
  return join(dir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

function lockFileOf(dir: string, sessionId: string): string {
  return join(dir, 'presence', `${sessionId}.lock`);
}

function isExistingFile(p: string | undefined): p is string {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export class AntigravitySource implements AgentSource, AntigravityLive {
  readonly provider = 'antigravity' as const;
  private readonly now: () => number;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly dataDir?: string;
  private readonly pollMs: number;
  private readonly ttlMs: number;
  private readonly tailBytes: number;
  private readonly prober: LockProber;
  private readonly usageRefreshMs: number;
  private readonly approvalDelayMs: number;
  private readonly usageFetcher?: () => Promise<AccountUsage | undefined>;
  private dirs: string[] = [];
  private detected: DetectedAccount[] = [];
  private entries: readonly AccountEntry[] = [];
  private accs: AccountState[] = [];
  private sessions = new Map<string, SessionTracker>();
  private spawnLinks = new Map<string, SpawnLink>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastBrainScanAt = -Infinity;
  private lastUsageFetchAt = -Infinity;
  private usageInFlight = false;
  private lastUsage?: AccountUsage;
  private stopped = false;

  constructor(private readonly opts: AntigravitySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.env = opts.env ?? process.env;
    this.home = opts.home ?? (this.env.HOME || homedir());
    this.dataDir = opts.dataDir;
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.ttlMs = Math.max(1, opts.ttlMin ?? DEFAULT_TTL_MIN) * 60_000;
    this.tailBytes = opts.tailBytes ?? DEFAULT_TAIL_BYTES;
    this.usageRefreshMs = opts.usageRefreshMs ?? USAGE_REFRESH_MS;
    this.approvalDelayMs = Math.max(0, opts.approvalDelayMs ?? APPROVAL_DELAY_MS);
    const inDocker = detectDocker(this.env);
    this.prober = opts.lockProber ?? createLockProber({ platform: process.platform, inDocker });
    if (opts.usageFetcher !== undefined) {
      this.usageFetcher = opts.usageFetcher ?? undefined;
    } else if (!inDocker && !/^(0|false|off|no)$/i.test((this.env.HABBLAUD_ANTIGRAVITY_USAGE ?? '').trim())) {
      this.usageFetcher = () => {
        const bin = findAgyBin(this.env, this.home);
        return bin ? fetchAntigravityUsage(bin, this.env, this.now) : Promise.resolve(undefined);
      };
    }
    const initial = opts.dirs ? [...opts.dirs] : discoverAntigravityDirs(this.env, this.home);
    if (initial.length) this.setDirs(initial);
  }

  private setDirs(dirs: string[]): void {
    this.dirs = dirs;
    const taken = this.opts.accounts.allEntries().filter((e) => e.provider !== 'antigravity');
    this.detected = detectAntigravityAccounts([...dirs], {
      env: this.env,
      home: this.home,
      taken: { shorts: taken.map((e) => e.detected.short), colors: taken.map((e) => e.detected.color) },
    });
    const entries = this.opts.accounts.setProviderAccounts(
      'antigravity',
      dirs.map((dir, i) => ({ dir, detected: this.detected[i] })),
    );
    this.entries = entries;
    const prev = new Map(this.accs.map((a) => [a.dir, a]));
    this.accs = entries.map((e) => {
      const old = prev.get(e.dir);
      if (old) {
        old.id = e.id;
        old.configDir = e.detected.configDir;
        return old;
      }
      return { id: e.id, dir: e.dir, configDir: e.detected.configDir };
    });
    if (this.lastUsage) {
      for (const acc of this.accs) this.opts.accounts.setUsage(acc.id, this.lastUsage);
    }
  }

  accountEntries(): readonly AccountEntry[] {
    return this.entries;
  }

  start(): void {
    this.stopped = false;
    this.opts.office.beginBoot();
    try {
      this.poll(true);
    } finally {
      this.opts.office.endBoot();
    }
    void this.refreshUsage(true);
    this.timer = setInterval(() => this.safePoll(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  sources(): SourceInfo[] {
    return this.accs.map((acc) => {
      let sessions = 0;
      for (const t of this.sessions.values()) if (t.acc === acc && t.kind === 'main' && t.inOffice) sessions++;
      return { label: acc.id, provider: 'antigravity' as const, path: acc.configDir, sessions, ok: true };
    });
  }

  transcriptPathOf(agentId: string): string | undefined {
    const t = this.sessions.get(agentId);
    return t?.inOffice && isExistingFile(t.transcriptPath) ? t.transcriptPath : undefined;
  }

  terminalParser(agentId: string): TerminalParser | undefined {
    const t = this.sessions.get(agentId);
    return t ? createAntigravityTerminalParser({ cwd: t.cwd }) : undefined;
  }

  // ---------------------------------------------------------------- polling

  private safePoll(): void {
    if (this.stopped) return;
    try {
      this.poll(false);
    } catch (err) {
      log.warnOnce(`antigravity-poll:${errMsg(err)}`, tr('Antigravity: falha no ciclo de leitura ({0}).', [errMsg(err)]));
    }
  }

  /** Um ciclo: carrega sessões guardadas, lê transcripts novos, vincula subagentes e limpa expiradas. */
  poll(boot = false): void {
    const now = this.now();
    this.loadStoredSessions(now);
    if (boot || now - this.lastBrainScanAt >= SCAN_BRAIN_MS) {
      this.lastBrainScanAt = now;
      this.scanRecentTranscripts(now);
    }
    if (!boot) void this.refreshUsage(false);
    const probe = this.prober.snapshot?.() ?? ((p: string) => this.prober.probe(p));

    // Principais primeiro, depois subagentes (para o pai existir antes do filho).
    const all = [...this.sessions.values()].sort((a, b) => Number(a.kind === 'sub') - Number(b.kind === 'sub'));
    for (const t of all) {
      this.pumpTranscript(t, !boot);
      this.applySpawnLinkIfKnown(t);
      if (boot) t.ignoredStepKey = t.state.lastPlanned?.stepKey;
      else this.syncPlannedFromState(t, now);
    }

    // Reavalia subagentes criados durante o pump acima.
    const ordered = [...this.sessions.values()].sort((a, b) => Number(a.kind === 'sub') - Number(b.kind === 'sub'));
    for (const t of ordered) {
      if (t.inOffice && !this.opts.office.has(t.key)) t.inOffice = false;
      const alive = this.isSessionAlive(t, now, probe);
      if (!alive) {
        this.leave(t);
        this.sessions.delete(t.key);
        continue;
      }
      if (!t.inOffice) this.tryEnter(t, now);
      if (t.inOffice) {
        if (
          !boot &&
          t.lastHookAt !== undefined &&
          t.status === 'working' &&
          !t.approvalWaiting &&
          t.invocationPlanned.length > 0 &&
          t.invocationInFlightIds.size + t.invocationAnonInFlight === 0 &&
          t.invocationWaitSince !== undefined &&
          now - t.invocationWaitSince >= this.approvalDelayMs
        ) {
          const lp = t.state.lastPlanned;
          const startedOrDone = Math.max(t.invocationPreCount, lp && lp.stepKey === t.invocationStepKey ? lp.generics : 0);
          if (startedOrDone < t.invocationPlanned.length) {
            const nextTool = t.invocationPlanned[startedOrDone];
            t.approvalWaiting = true;
            this.decide(t, 'waiting', now, approvalReasonForTool(nextTool), true);
          }
        }
        this.applySummary(t);
      }
    }
  }

  /** Carrega sessões registradas pelo hook em `<dataDir>/antigravity-sessions/` (restauração após reinício). */
  private loadStoredSessions(now: number): void {
    if (!this.dataDir) return;
    for (const s of readAllStoredSessions(this.dataDir)) {
      if (now - s.updatedAt > this.ttlMs) continue;
      const acc = this.ensureAccount(s.transcriptPath);
      if (!acc) continue;
      const t = this.ensureTracker(acc, s.conversationId, now);
      if (!t.cwd) t.cwd = s.cwd;
      if (s.transcriptPath && !t.transcriptPath && isExistingFile(s.transcriptPath)) t.transcriptPath = s.transcriptPath;
      if (s.modelName && !t.state.model) t.state.model = s.modelName;
      if (s.updatedAt > t.lastActivityAt) t.lastActivityAt = s.updatedAt;
      if (t.lastHookAt === undefined || s.updatedAt > t.lastHookAt) t.lastHookAt = s.updatedAt;
    }
  }

  /** Descoberta por disco (funciona mesmo sem hooks): `brain/<uuid>/.system_generated/logs/transcript.jsonl` recente. */
  private scanRecentTranscripts(now: number): void {
    for (const acc of this.accs) {
      const brainDir = join(acc.dir, 'brain');
      let entries: string[];
      try {
        entries = readdirSync(brainDir);
      } catch {
        continue;
      }
      for (const id of entries) {
        if (!isConversationId(id)) continue;
        const lower = id.toLowerCase();
        const tp = transcriptFileOf(acc.dir, id);
        let st;
        try {
          st = statSync(tp);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const existing = this.sessions.get(`${acc.id}:${lower}`);
        const recent = now - st.mtimeMs <= this.ttlMs;
        if (!existing && !recent) continue;
        const t = existing ?? this.ensureTracker(acc, lower, st.mtimeMs);
        if (!t.transcriptPath) t.transcriptPath = tp;
        if (st.mtimeMs > t.lastActivityAt) t.lastActivityAt = st.mtimeMs;
      }
    }
  }

  private isSessionAlive(t: SessionTracker, now: number, probe: (p: string) => 'held' | 'free' | 'unknown'): boolean {
    if (t.kind === 'sub') {
      if (!t.parentKey || !this.opts.office.has(t.parentKey)) return false;
      if (t.subDone && now - t.lastActivityAt > 60_000) return false;
      return now - t.lastActivityAt <= this.ttlMs;
    }
    const lockPath = lockFileOf(t.acc.dir, t.sessionId);
    const lockState = existsSync(lockPath) ? probe(lockPath) : 'unknown';
    if (lockState === 'held') return true;
    if (lockState === 'free') return now - Math.max(t.lastHookAt ?? 0, t.lastActivityAt) <= 10_000;
    return now - t.lastActivityAt <= this.ttlMs;
  }

  // ---------------------------------------------------------------- hooks (AntigravityLive)

  applyHookEvent(ev: AntigravityHookEvent): boolean {
    try {
      return this.handleHookEvent(ev);
    } catch (err) {
      log.warnOnce(`antigravity-hook:${errMsg(err)}`, tr('Antigravity: evento de hook ignorado ({0}).', [errMsg(err)]));
      return false;
    }
  }

  private handleHookEvent(ev: AntigravityHookEvent): boolean {
    const id = ev.conversationId.toLowerCase();
    const acc = this.ensureAccount(ev.transcriptPath);
    if (!acc) return false;
    const now = this.now();
    const t = this.ensureTracker(acc, id, now);
    t.lastHookAt = now;
    t.lastActivityAt = now;

    if (ev.workspacePaths?.length) t.workspacePaths = [...ev.workspacePaths];
    const cwd = ev.cwd ?? ev.workspacePaths?.[0];
    if (cwd) {
      const prevCwd = t.cwd;
      t.cwd = cwd;
      if (t.inOffice && t.kind === 'main' && prevCwd && prevCwd !== cwd) this.opts.office.moveMain(t.key, cwd);
    }
    if (ev.transcriptPath && !t.transcriptPath && isExistingFile(ev.transcriptPath)) t.transcriptPath = ev.transcriptPath;
    if (ev.modelName) t.state.model = ev.modelName;

    this.applySpawnLinkIfKnown(t);
    // Lê o transcript antes/junto para apanhar spawns e tokens pendentes.
    this.pumpTranscript(t, true);
    if (!t.inOffice) this.tryEnter(t, now);

    const office = this.opts.office;
    switch (ev.hookEventName) {
      case 'SessionStart':
        if (t.statusAt === 0) this.decide(t, t.kind === 'sub' ? 'working' : 'idle', now, undefined, true);
        break;
      case 'PreInvocation': {
        t.lastPreInvocationAt = now;
        this.resetInvocation(t);
        this.decide(t, 'working', now, undefined, true);
        if (ev.lastUserInput?.trim()) {
          const text = ev.lastUserInput.trim();
          if (text !== t.lastHookUserInput) {
            t.lastHookUserInput = text;
            if (!t.state.title) t.state.title = truncate(maskSecrets(text), 120);
            const dupFromTranscript = t.recentTranscriptPrompt && now - t.recentTranscriptPrompt.at <= DEDUP_MS;
            if (dupFromTranscript) {
              t.recentTranscriptPrompt = undefined;
            } else {
              t.recentHookPrompt = { text, at: now };
              if (t.inOffice) {
                office.addActivity(t.key, { id: `${t.key}#hook:p:${now.toString(36)}`, at: now, ...describePrompt(text) }, true);
              }
            }
          }
        }
        break;
      }
      case 'PostInvocation':
        break;
      case 'PreToolUse': {
        const toolName = ev.toolCall?.name ?? 'tool';
        const toolArgs = ev.toolCall?.args ?? {};
        t.invocationPreCount++;
        if (ev.toolCall?.id) t.invocationInFlightIds.add(ev.toolCall.id);
        else t.invocationAnonInFlight++;
        t.invocationWaitSince = undefined;
        t.approvalWaiting = false;
        if (toolName === 'update_steps') {
          const steps = parseAntigravitySteps(toolArgs.steps);
          if (steps) t.state.tasks = steps;
        }
        if (toolName === 'ask_question') {
          this.decide(t, 'waiting', now, QUESTION_WAIT, true);
        } else {
          this.decide(t, 'working', now, undefined, true);
        }
        const { desc, tool } = describeAntigravityTool(toolName, toolArgs);
        const dedupKey = `${tool}:${desc.text}`;
        const prevTranscriptAt = t.recentTranscriptTools.get(dedupKey);
        if (prevTranscriptAt !== undefined && now - prevTranscriptAt <= DEDUP_MS) {
          t.recentTranscriptTools.delete(dedupKey);
        } else {
          this.rememberTool(t.recentHookTools, dedupKey, now);
          if (t.inOffice) {
            const callId = ev.toolCall?.id ?? `hook:${now.toString(36)}`;
            office.addActivity(t.key, { id: `${t.key}#${callId}`, at: now, ...desc, tool }, true);
          }
        }
        break;
      }
      case 'PostToolUse': {
        const toolName = ev.toolCall?.name;
        const callId = ev.toolCall?.id;
        if (callId && t.invocationInFlightIds.delete(callId)) {
          // matched
        } else if (t.invocationAnonInFlight > 0) {
          t.invocationAnonInFlight--;
        } else if (!callId && t.invocationInFlightIds.size > 0) {
          t.invocationInFlightIds.delete(t.invocationInFlightIds.values().next().value as string);
        }
        if (toolName === 'ask_question' && t.status === 'waiting') {
          this.decide(t, 'working', now, undefined, true);
        }
        if (ev.error && t.inOffice) {
          office.addActivity(
            t.key,
            { id: `${t.key}#hook:err:${now.toString(36)}`, at: now, ...SPECIAL.error(toolName, ev.error), error: true },
            false,
          );
        }
        // Após invoke_subagent terminar, o transcript já tem o conversationId do filho.
        if (toolName === 'invoke_subagent') this.pumpTranscript(t, true);
        this.syncPlannedFromState(t, now);
        break;
      }
      case 'Stop':
        this.resetInvocation(t);
        this.decide(t, 'idle', now, undefined, true);
        if (now - this.lastUsageFetchAt >= USAGE_STOP_MIN_MS) void this.refreshUsage(true);
        break;
    }

    if (t.inOffice) this.applySummary(t);
    return true;
  }

  /** Atualiza as cotas de uso (5 h e semanal) via `agy usage --json` em segundo plano. */
  async refreshUsage(force = false): Promise<boolean> {
    if (this.stopped || !this.usageFetcher || this.usageInFlight || !this.accs.length) return false;
    const now = this.now();
    if (!force && now - this.lastUsageFetchAt < this.usageRefreshMs) return false;
    this.usageInFlight = true;
    this.lastUsageFetchAt = now;
    try {
      const usage = await this.usageFetcher();
      if (this.stopped || !usage) return false;
      this.lastUsage = usage;
      let changed = false;
      for (const acc of this.accs) changed = this.opts.accounts.setUsage(acc.id, usage) || changed;
      return changed;
    } catch {
      return false;
    } finally {
      this.usageInFlight = false;
    }
  }

  private resetInvocation(t: SessionTracker): void {
    t.ignoredStepKey = t.state.lastPlanned?.stepKey;
    t.invocationStepKey = undefined;
    t.invocationPlanned = [];
    t.invocationPreCount = 0;
    t.invocationInFlightIds.clear();
    t.invocationAnonInFlight = 0;
    t.invocationWaitSince = undefined;
    t.approvalWaiting = false;
  }

  /** Sincroniza as chamadas emitidas no último `PLANNER_RESPONSE` com os hooks `PreToolUse`/`PostToolUse` já vistos nesta invocação. */
  private syncPlannedFromState(t: SessionTracker, now: number): void {
    if (t.lastHookAt === undefined) return;
    const lp = t.state.lastPlanned;
    if (!lp) {
      t.invocationStepKey = undefined;
      t.invocationPlanned = [];
      t.invocationWaitSince = undefined;
      if (t.approvalWaiting && t.status === 'waiting') {
        t.approvalWaiting = false;
        this.decide(t, 'working', now, undefined, true);
      }
      return;
    }
    if (lp.stepKey === t.ignoredStepKey) return;
    if (t.lastPreInvocationAt !== undefined && lp.at + 1_500 < t.lastPreInvocationAt) return;
    if (lp.stepKey !== t.invocationStepKey) {
      t.invocationStepKey = lp.stepKey;
      t.invocationPlanned = lp.tools;
      t.invocationWaitSince = undefined;
    }
    const startedOrDone = Math.max(t.invocationPreCount, lp.generics);
    const inFlight = t.invocationInFlightIds.size + t.invocationAnonInFlight;
    if (startedOrDone >= t.invocationPlanned.length) {
      t.invocationWaitSince = undefined;
      if (t.approvalWaiting && t.status === 'waiting') {
        t.approvalWaiting = false;
        this.decide(t, 'working', now, undefined, true);
      }
    } else if (inFlight === 0 && t.invocationWaitSince === undefined) {
      t.invocationWaitSince = now;
    }
  }

  private rememberTool(map: Map<string, number>, key: string, now: number): void {
    map.set(key, now);
    if (map.size > 32) {
      for (const [k, at] of map) if (now - at > DEDUP_MS) map.delete(k);
    }
  }

  // ---------------------------------------------------------------- accounts & trackers

  private ensureAccount(transcriptPath: string | undefined): AccountState | undefined {
    const inferredDir = antigravityDirFromTranscript(transcriptPath);
    if (inferredDir) {
      const norm = resolve(inferredDir);
      const hit = this.accs.find((a) => resolve(a.dir) === norm || resolve(a.configDir) === norm);
      if (hit) return hit;
      if (!this.dirs.some((d) => resolve(d) === norm)) {
        this.setDirs([...this.dirs, norm]);
        const added = this.accs.find((a) => resolve(a.dir) === norm);
        if (added) return added;
      }
    }
    if (this.accs.length > 0) return this.accs[0];
    const fallback = join(this.home, '.gemini', 'antigravity-cli');
    this.setDirs([fallback]);
    return this.accs[0];
  }

  private ensureTracker(acc: AccountState, sessionId: string, now: number): SessionTracker {
    const id = sessionId.toLowerCase();
    const key = `${acc.id}:${id}`;
    let t = this.sessions.get(key);
    if (t) return t;
    const link = this.spawnLinks.get(id);
    const defaultTp = transcriptFileOf(acc.dir, id);
    t = {
      key,
      acc,
      sessionId: id,
      kind: link ? 'sub' : 'main',
      parentKey: link?.parentKey,
      role: link?.role,
      spawnTitle: link?.title,
      cwd: link?.cwd,
      transcriptPath: link?.transcriptPath && isExistingFile(link.transcriptPath) ? link.transcriptPath : isExistingFile(defaultTp) ? defaultTp : undefined,
      state: createAntigravityState(),
      status: link ? 'working' : 'idle',
      statusAt: 0,
      startedAt: now,
      lastActivityAt: now,
      inOffice: false,
      subDone: false,
      backlog: [],
      recentHookTools: new Map(),
      recentTranscriptTools: new Map(),
      invocationPlanned: [],
      invocationPreCount: 0,
      invocationInFlightIds: new Set(),
      invocationAnonInFlight: 0,
      approvalWaiting: false,
    };
    this.sessions.set(key, t);
    return t;
  }

  private applySpawnLinkIfKnown(t: SessionTracker): void {
    const link = this.spawnLinks.get(t.sessionId);
    if (!link) return;
    if (link.role && !t.role) t.role = link.role;
    if (link.title && !t.spawnTitle) t.spawnTitle = link.title;
    if (link.cwd && !t.cwd) t.cwd = link.cwd;
    if (link.transcriptPath && !t.transcriptPath && isExistingFile(link.transcriptPath)) t.transcriptPath = link.transcriptPath;
    if (t.kind === 'main' && link.parentKey !== t.key) {
      if (t.inOffice) {
        this.opts.office.closeMain(t.key);
        t.inOffice = false;
      }
      t.kind = 'sub';
      t.parentKey = link.parentKey;
    }
  }

  // ---------------------------------------------------------------- transcript tailing

  private pumpTranscript(t: SessionTracker, live: boolean): void {
    if (!t.transcriptPath) {
      const candidate = transcriptFileOf(t.acc.dir, t.sessionId);
      if (isExistingFile(candidate)) t.transcriptPath = candidate;
    }
    if (!t.transcriptPath) return;

    if (!t.tail || t.tail.path !== t.transcriptPath) {
      const prevModel = t.state.model;
      const prevTitle = t.state.title;
      const tail = new FileTail(t.transcriptPath);
      tail.seekTail(this.tailBytes);
      t.tail = tail;
      t.state = createAntigravityState();
      t.backlog = [];
      this.drainTail(t, false);
      if (prevModel && !t.state.model) t.state.model = prevModel;
      if (prevTitle && !t.state.title) t.state.title = prevTitle;
      this.settleFromTranscript(t);
      if (t.inOffice && t.backlog.length) {
        const backlog = t.backlog;
        t.backlog = [];
        for (const r of backlog) this.emitActivities(t, r, false, live);
      }
      return;
    }
    this.drainTail(t, live);
  }

  private drainTail(t: SessionTracker, live: boolean): void {
    if (!t.tail) return;
    for (let i = 0; i < 4; i++) {
      let r;
      try {
        r = t.tail.read();
      } catch (err) {
        log.warnOnce(`antigravity-read:${t.key}`, tr('Antigravity: transcript de {0} ilegível ({1}).', [t.key, errMsg(err)]));
        return;
      }
      if (r.missing) return;
      if (r.reset) {
        t.state = createAntigravityState();
        t.backlog = [];
      }
      if (r.lines.length) {
        const now = this.now();
        if (live) t.lastActivityAt = now;
        for (const line of r.lines) {
          const parsed = parseAntigravityLine(t.state, line, { idPrefix: t.key, now });
          this.applyLineResult(t, parsed, live && !r.reset);
        }
        if (r.reset) this.settleFromTranscript(t);
        if (t.state.lastAt && t.state.lastAt > t.lastActivityAt) t.lastActivityAt = t.state.lastAt;
      }
      if (!r.more) break;
    }
  }

  private settleFromTranscript(t: SessionTracker): void {
    const s = t.state;
    const at = s.lastAt ?? 0;
    if (s.firstAt !== undefined && s.firstAt < t.startedAt) t.startedAt = s.firstAt;
    if (s.lastAt !== undefined && s.lastAt > t.lastActivityAt) t.lastActivityAt = s.lastAt;
    if (s.inferredCwd && !t.cwd) t.cwd = s.inferredCwd;
    if (at < t.statusAt) return;
    let status: AgentStatus = s.turnOpen ? 'working' : 'idle';
    if (status === 'working' && s.asking) {
      t.status = 'waiting';
      t.waitingFor = QUESTION_WAIT;
    } else {
      t.status = status;
      delete t.waitingFor;
    }
    t.statusAt = at;
    if (t.inOffice) this.statusToOffice(t);
  }

  private applyLineResult(t: SessionTracker, r: AntigravityLineResult, live: boolean): void {
    for (const sig of r.signals) {
      switch (sig.type) {
        case 'turnStart':
          this.decide(t, 'working', r.at, undefined, live);
          break;
        case 'turnEnd':
          this.resetInvocation(t);
          this.decide(t, 'idle', r.at, undefined, live);
          break;
        case 'asking':
          this.decide(t, 'waiting', r.at, QUESTION_WAIT, live);
          break;
        case 'answered':
          if (t.status === 'waiting') this.decide(t, 'working', r.at, undefined, live);
          break;
        case 'cwd':
          if (!t.cwd) t.cwd = sig.cwd;
          break;
        case 'spawn':
          this.registerSubagentSpawn(t, sig.spawn, live);
          break;
      }
    }

    if (!r.activities.length) return;
    if (!live || !t.inOffice) {
      t.backlog.push(r);
      if (t.backlog.length > BACKLOG_MAX) t.backlog.splice(0, t.backlog.length - BACKLOG_MAX);
      return;
    }
    this.emitActivities(t, r, true);
  }

  private registerSubagentSpawn(parent: SessionTracker, spawn: SubagentSpawnMeta, live: boolean): void {
    const childId = spawn.childId.toLowerCase();
    const link: SpawnLink = {
      parentKey: parent.key,
      role: spawn.role,
      title: spawn.title,
      transcriptPath: spawn.transcriptPath,
      cwd: spawn.cwd ?? parent.cwd,
    };
    this.spawnLinks.delete(childId);
    this.spawnLinks.set(childId, link);
    if (this.spawnLinks.size > SPAWN_LINKS_MAX) {
      this.spawnLinks.delete(this.spawnLinks.keys().next().value as string);
    }
    if (!live && !this.sessions.has(`${parent.acc.id}:${childId}`)) return;
    const child = this.ensureTracker(parent.acc, childId, this.now());
    this.applySpawnLinkIfKnown(child);
    this.pumpTranscript(child, live);
    if (live && parent.inOffice && !child.inOffice && child.status !== 'idle') {
      this.tryEnter(child, this.now());
    }
  }

  private emitActivities(t: SessionTracker, r: AntigravityLineResult, live: boolean, dedup = live): void {
    const now = this.now();
    for (const item of r.activities) {
      if (dedup) {
        if (item.activity.kind === 'prompt') {
          if (t.recentHookPrompt && now - t.recentHookPrompt.at <= DEDUP_MS) {
            t.recentHookPrompt = undefined;
            continue;
          }
          t.recentTranscriptPrompt = { text: item.activity.detail ?? item.activity.text, at: now };
        }
        if (item.activity.tool) {
          const dedupKey = `${item.activity.tool}:${item.activity.text}`;
          const prevAt = t.recentHookTools.get(dedupKey);
          if (prevAt !== undefined && now - prevAt <= DEDUP_MS) {
            t.recentHookTools.delete(dedupKey);
            continue;
          }
          this.rememberTool(t.recentTranscriptTools, dedupKey, now);
        }
      }
      this.opts.office.addActivity(t.key, item.activity, item.current, { feed: live });
    }
  }

  // ---------------------------------------------------------------- office sync

  private tryEnter(t: SessionTracker, now: number): void {
    const office = this.opts.office;
    if (t.kind === 'main') {
      // Conversa sem USER_INPUT que parece subagente órfão não vira principal sem cwd de hook.
      if (t.state.looksSubagent && !t.lastHookAt) return;
      if (!t.cwd) return;
      office.addMain({
        id: t.key,
        provider: 'antigravity',
        account: t.acc.id,
        sessionId: t.sessionId,
        cwd: t.cwd,
        role: MAIN_ROLE,
        startedAt: t.state.firstAt ?? t.startedAt ?? now,
        status: t.status,
        waitingFor: t.waitingFor,
      });
      t.inOffice = office.has(t.key);
      if (!t.inOffice) return;
    } else {
      if (!t.parentKey || !office.has(t.parentKey)) return;
      if (t.status === 'idle' && t.subDone) return;
      const added = office.addSub({
        id: t.key,
        parentId: t.parentKey,
        sessionId: t.sessionId,
        role: t.role || SUB_ROLE,
        subagentType: t.role,
        title: t.spawnTitle ?? t.state.title,
        background: false,
        startedAt: t.state.firstAt ?? t.startedAt ?? now,
        idle: t.status === 'idle',
        provider: 'antigravity',
        account: t.acc.id,
      });
      if (!added) return;
      t.inOffice = true;
      t.subDone = false;
      if (t.status === 'waiting') office.setStatus(t.key, 'waiting', t.waitingFor);
    }

    const backlog = t.backlog;
    t.backlog = [];
    for (const r of backlog) this.emitActivities(t, r, false);
    this.applySummary(t);
  }

  private leave(t: SessionTracker): void {
    if (!t.inOffice) return;
    if (t.kind === 'sub') {
      if (!t.subDone) this.opts.office.completeSub(t.key);
      t.subDone = true;
    } else {
      this.opts.office.closeMain(t.key);
    }
    t.inOffice = false;
  }

  private decide(t: SessionTracker, status: AgentStatus, at: number, waitingFor: string | undefined, live: boolean): void {
    if (at < t.statusAt) return;
    t.statusAt = at;
    t.status = status;
    if (waitingFor) t.waitingFor = waitingFor;
    else delete t.waitingFor;
    if (live) this.statusToOffice(t);
  }

  private statusToOffice(t: SessionTracker): void {
    if (!t.inOffice) return;
    const office = this.opts.office;
    if (t.kind === 'main') {
      office.setStatus(t.key, t.status, t.waitingFor);
      return;
    }
    if (t.status === 'idle') {
      if (!t.subDone) office.completeSub(t.key);
      t.subDone = true;
      return;
    }
    if (t.subDone) {
      office.reactivateSub(t.key);
      t.subDone = office.isSubDone(t.key);
    }
    if (!t.subDone) office.setStatus(t.key, t.status, t.waitingFor);
  }

  private applySummary(t: SessionTracker): void {
    if (!t.inOffice) return;
    const s = t.state;
    const summary: TranscriptSummary = {
      tasks: s.tasks,
      stats: { ...s.stats },
    };
    const title = t.kind === 'main' ? s.title : (t.spawnTitle ?? s.title);
    if (title) summary.title = title;
    if (s.model) summary.model = s.model;
    if (s.firstAt !== undefined) summary.firstAt = s.firstAt;
    if (s.lastAt !== undefined) summary.lastAt = s.lastAt;
    this.opts.office.applyTranscript(t.key, summary);
  }
}
