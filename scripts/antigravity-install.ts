// Instala (ou remove) os hooks do Habblaud no Google Antigravity (`~/.gemini/config/hooks.json`). Roda no HOST com tsx:
//
//   npm run antigravity:install     # grava a entrada "habblaud" em ~/.gemini/config/hooks.json (backup antes)
//   npm run antigravity:uninstall   # remove só a entrada "habblaud" (outros hooks ficam intactos)
//   npm run antigravity:status      # confere se os hooks estão instalados e se o Habblaud está respondendo
//   (opções: --dry-run, --port <n>, --node <caminho>, --config <caminho>)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tr } from '../shared/i18n';
import { chooseNode, createNodeProbe, hookCommand, MIN_NODE_MAJOR, nodeMajor } from './codex-install';
import { readSettings, tildify, writeSettings, type Settings } from './statusline-install';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_SCRIPT = join(ROOT, 'mod', 'habblaud-antigravity', 'hook.mjs');
export const HOOK_KEY = 'habblaud';
export const DEFAULT_PORT = 4747;
export const CONFIG_NAME = 'antigravity-hook.json';
export const HOOK_TIMEOUT_S = 3;

const USAGE = tr(
  'Uso: npm run antigravity:<install|uninstall|status> [-- opções]\n\n  install     acrescenta a entrada "habblaud" em ~/.gemini/config/hooks.json (faz backup antes)\n  uninstall   remove só a entrada "habblaud" de ~/.gemini/config/hooks.json\n  status      mostra se os hooks estão lá e se o Habblaud está respondendo\n\nOpções:\n  --dry-run          mostra o que mudaria, sem gravar nada\n  --port <n>         porta do Habblaud (padrão: HABBLAUD_PORT ou {0})\n  --node <caminho>   o Node {1}+ que roda os hooks\n  --config <caminho> caminho alternativo para o hooks.json (padrão: ~/.gemini/config/hooks.json)\n  -h, --help         mostra esta ajuda',
  [DEFAULT_PORT, MIN_NODE_MAJOR],
);

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

export function defaultHooksPath(home: string): string {
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function configPath(home: string): string {
  return join(home, '.habblaud', CONFIG_NAME);
}

/** Entrada `"habblaud"` gravada em `~/.gemini/config/hooks.json` no formato oficial de hooks do Antigravity. */
export function buildHookSpec(command: string): Rec {
  const handler = { type: 'command', command, timeout: HOOK_TIMEOUT_S };
  return {
    SessionStart: [handler],
    PreInvocation: [handler],
    PreToolUse: [{ matcher: '*', hooks: [handler] }],
    PostToolUse: [{ matcher: '*', hooks: [handler] }],
    Stop: [handler],
  };
}

export type PlanAction =
  | { action: 'install'; file: Settings; message: string }
  | { action: 'uninstall'; file: Settings; message: string }
  | { action: 'none'; message: string };

export function planInstall(file: Settings, command: string): PlanAction {
  const spec = buildHookSpec(command);
  const existing = rec(file[HOOK_KEY]);
  if (existing && JSON.stringify(existing) === JSON.stringify(spec)) {
    return { action: 'none', message: tr('já instalado') };
  }
  const next: Settings = { ...file, [HOOK_KEY]: spec };
  return {
    action: 'install',
    file: next,
    message: existing ? tr('hooks do Antigravity atualizados') : tr('hooks do Antigravity instalados'),
  };
}

export function planUninstall(file: Settings): PlanAction {
  if (!(HOOK_KEY in file)) return { action: 'none', message: tr('não estava instalado') };
  const next: Settings = { ...file };
  delete next[HOOK_KEY];
  return { action: 'uninstall', file: next, message: tr('hooks do Antigravity removidos') };
}

export interface HookConfig {
  port: number;
}

export function readHookConfig(home: string): Partial<HookConfig> | undefined {
  try {
    const j = rec(JSON.parse(readFileSync(configPath(home), 'utf8')));
    if (!j) return undefined;
    return typeof j.port === 'number' ? { port: j.port } : {};
  } catch {
    return undefined;
  }
}

function writeHookConfig(home: string, cfg: HookConfig): boolean {
  const cur = readHookConfig(home);
  if (cur?.port === cfg.port) return false;
  mkdirSync(join(home, '.habblaud'), { recursive: true });
  writeFileSync(configPath(home), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o644 });
  return true;
}

export interface RunOptions {
  command: 'install' | 'uninstall' | 'status';
  dryRun: boolean;
  port: number;
  node?: string;
  config?: string;
}

export interface Health {
  antigravityEvents?: boolean;
}

export interface RunContext {
  env: NodeJS.ProcessEnv;
  home: string;
  now: Date;
  hookPath: string;
  out: (line: string) => void;
  health?: (port: number) => Promise<Health | undefined>;
  platform?: NodeJS.Platform;
  nodeProbe?: (bin: string | undefined) => string | undefined;
  nodeCandidates?: readonly string[];
}

class FatalError extends Error {}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): RunOptions | 'help' {
  let command: RunOptions['command'] | undefined;
  let dryRun = false;
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  let port = Number.isInteger(envPort) && envPort > 0 && envPort < 65_536 ? envPort : DEFAULT_PORT;
  let node: string | undefined;
  let config: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return 'help';
    if (a === '--dry-run') dryRun = true;
    else if (a === '--port') {
      port = Number(argv[++i]);
      if (!Number.isInteger(port) || port <= 0 || port >= 65_536) throw new FatalError(tr('--port precisa de um número entre 1 e 65535.'));
    } else if (a === '--node') {
      node = argv[++i];
      if (!node || !isAbsolute(node)) throw new FatalError(tr('--node precisa do caminho absoluto de um Node 22+ (ex.: /opt/homebrew/bin/node).'));
    } else if (a === '--config') {
      config = argv[++i];
      if (!config) throw new FatalError(tr('--config precisa do caminho do arquivo hooks.json.'));
    } else if ((a === 'install' || a === 'uninstall' || a === 'status') && !command) command = a;
    else throw new FatalError(tr('opção desconhecida: {0}\n\n{1}', [a, USAGE]));
  }
  if (!command) throw new FatalError(tr('diga o que fazer: install, uninstall ou status.\n\n{0}', [USAGE]));
  return { command, dryRun, port, ...(node ? { node } : {}), ...(config ? { config } : {}) };
}

async function fetchHealth(port: number): Promise<Health | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1_500) });
    if (!res.ok) return undefined;
    return (await res.json()) as Health;
  } catch {
    return undefined;
  }
}

export async function run(opts: RunOptions, ctx: RunContext): Promise<number> {
  const { home, out } = ctx;
  const file = opts.config ? resolve(opts.config) : defaultHooksPath(home);
  const label = tildify(file, home);
  const platform = ctx.platform ?? process.platform;

  let nodeBin = opts.node;
  if (!nodeBin && ctx.nodeProbe) {
    const pick = chooseNode(ctx.nodeProbe, ctx.nodeCandidates ?? []);
    nodeBin = pick.bin;
    if (pick.bin) out(tr('i Usando {0} ({1}) para rodar os hooks do Antigravity.', [tildify(pick.bin, home), pick.chosen]));
    else if ((nodeMajor(pick.login) ?? 0) < MIN_NODE_MAJOR) {
      out(tr('! O shell de login não tem Node {0}+: use --node <caminho de um Node {1}+>.', [MIN_NODE_MAJOR, MIN_NODE_MAJOR]));
    }
  }
  const command = hookCommand(ctx.hookPath, nodeBin, platform);

  const read = readSettings(file);
  if ('error' in read) {
    out(`✗ ${label}: ${read.error}`);
    return 1;
  }

  if (opts.command === 'status') {
    const existing = rec(read.settings[HOOK_KEY]);
    const expected = buildHookSpec(command);
    if (!existing) out(tr('• {0}: não instalado', [label]));
    else if (JSON.stringify(existing) === JSON.stringify(expected)) out(tr('• {0}: instalado', [label]));
    else out(tr('! {0}: diferente do esperado; rode npm run antigravity:install para atualizar', [label]));
    const cfg = readHookConfig(home);
    const port = cfg?.port ?? opts.port;
    const health = await (ctx.health ?? fetchHealth)(port);
    if (!health) out(tr('Habblaud em http://127.0.0.1:{0}: fora do ar (com ele parado, os hooks saem na hora e o Antigravity segue normal).', [port]));
    else {
      out(
        health.antigravityEvents
          ? tr('Habblaud em http://127.0.0.1:{0}: recebendo eventos do Antigravity.', [port])
          : tr('Habblaud em http://127.0.0.1:{0}: no ar, mas com a fonte do Antigravity desligada.', [port]),
      );
    }
    return 0;
  }

  const plan = opts.command === 'install' ? planInstall(read.settings, command) : planUninstall(read.settings);
  if (plan.action === 'none') {
    out(`= ${label}: ${plan.message}`);
  } else if (opts.dryRun) {
    out(tr('~ {0}: {1} (simulação: nada gravado)', [label, plan.message]));
    out(`    ${HOOK_KEY} → ${JSON.stringify(plan.file[HOOK_KEY] ?? null)}`);
  } else {
    try {
      mkdirSync(dirname(file), { recursive: true });
      const backup = writeSettings(file, plan.file, read.raw, ctx.now);
      out(`✓ ${label}: ${plan.message}${backup ? tr(' · backup em {0}', [tildify(backup, home)]) : ''}`);
    } catch (err) {
      out(tr('✗ {0}: não consegui gravar ({1})', [label, (err as Error).message]));
      return 1;
    }
  }

  if (opts.command === 'install') {
    const cfgFile = tildify(configPath(home), home);
    if (opts.dryRun) out(tr('~ configuração do hook ({0}): porta {1} (simulação: nada gravado)', [cfgFile, opts.port]));
    else {
      try {
        if (writeHookConfig(home, { port: opts.port })) out(tr('✓ configuração do hook gravada em {0} (porta {1})', [cfgFile, opts.port]));
        else out(tr('= configuração do hook ({0}): porta {1}', [cfgFile, opts.port]));
      } catch (err) {
        out(tr('✗ não consegui gravar {0} ({1})', [cfgFile, (err as Error).message]));
        return 1;
      }
    }
    if (!opts.dryRun) {
      out('');
      out(tr('Pronto. Novas sessões (ou o próximo turno) do Antigravity vão aparecer no escritório do Habblaud.'));
      out(tr('Para desfazer: npm run antigravity:uninstall'));
    }
  }
  return 0;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    console.log(USAGE);
    return;
  }
  const home = process.env.HOME || homedir();
  const platform = process.platform;
  if (!existsSync(HOOK_SCRIPT)) {
    console.error(tr('[antigravity] Erro: script do hook não encontrado em {0}.', [HOOK_SCRIPT]));
    process.exitCode = 1;
    return;
  }
  process.exitCode = await run(parsed, {
    env: process.env,
    home,
    now: new Date(),
    hookPath: HOOK_SCRIPT,
    out: (l) => console.log(l),
    platform,
    nodeProbe: createNodeProbe({ platform, env: process.env }),
    nodeCandidates: platform === 'win32' ? [process.execPath] : ['/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath],
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof FatalError ? tr('[antigravity] Erro: {0}', [err.message]) : tr('[antigravity] Erro inesperado: {0}', [String(err)]));
    process.exitCode = 1;
  });
}
