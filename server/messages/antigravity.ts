// Mensagens pelo escritório para sessões do Google Antigravity: entrega via servidor compartilhado do `agy`
// (`agy --server --conversation=<id> --prompt-interactive=<texto>`). Só fica ativa quando `agy server status`
// confirma que o servidor compartilhado está rodando — assim o TUI aberto recebe o turno ao vivo sem dessincronizar.
//
// Mantém `stdin` aberto por uma janela curta (`DELIVERY_GRACE_MS`) para o cliente conectar ao servidor compartilhado e
// enviar o prompt; depois desconecta o cliente (`stdin.end()` + `SIGHUP`) sem deixar processos órfãos, enquanto o
// `agy server` executa o turno inteiro em segundo plano.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { tr } from '../../shared/i18n';
import { isConversationId } from '../sources/antigravity/accounts';
import { firstLine } from './codex';

/** Prazo da sondagem de `agy server status`. */
export const SERVER_PROBE_TIMEOUT_MS = 5_000;
/** Intervalo entre sondagens periódicas de `agy server status` no MessageRegistry. */
export const SERVER_PROBE_EVERY_MS = 15_000;
/** Janela curta para o cliente conectar ao `agy server` e submeter o prompt antes de desconectar. */
export const DELIVERY_GRACE_MS = 3_000;
const STDERR_CAP = 4_096;

export interface AntigravityMessageJob {
  /** Id da conversa (UUID = AgentInfo.sessionId). */
  conversationId: string;
  /** O texto como foi digitado. */
  text: string;
  /** Pasta do workspace da sessão (roomId), usada como cwd do comando se existir. */
  cwd?: string;
}

export type AntigravityMessageResult = { ok: true } | { ok: false; error: string };
export type AntigravityMessageRunner = (job: AntigravityMessageJob) => Promise<AntigravityMessageResult>;

/** Interpreta a saída de `agy server status`: ativo somente quando indica running/active/online (nunca inactive). */
export function parseAgyServerStatus(stdout: string): boolean {
  if (!stdout || /\bstatus:\s*(?:inactive|stopped|offline|down)\b/i.test(stdout)) return false;
  return /\bstatus:\s*(?:active|running|online)\b/i.test(stdout);
}

/** Verifica de forma assíncrona se o servidor compartilhado (`agy server`) está rodando. Nunca lança. */
export function probeAgyServer(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = SERVER_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(bin, ['server', 'status'], { env, timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err || !stdout) return resolve(false);
      resolve(parseAgyServerStatus(stdout));
    });
  });
}

/** Argumentos de `agy --server --conversation=<id> --prompt-interactive=<texto>` (com "=": texto começando por "-" nunca vira opção). */
export function antigravityMessageArgs(conversationId: string, text: string): string[] {
  return ['--server', `--conversation=${conversationId}`, `--prompt-interactive=${text}`];
}

/**
 * Envia uma mensagem para uma conversa do Antigravity conectando ao servidor compartilhado (`agy --server`).
 * Nunca rejeita: falhas viram `{ok: false, error}`.
 */
export function createAntigravityMessageRunner(
  bin: string,
  opts: { env?: NodeJS.ProcessEnv; graceMs?: number } = {},
): AntigravityMessageRunner {
  const graceMs = opts.graceMs ?? DELIVERY_GRACE_MS;
  return (job) =>
    new Promise<AntigravityMessageResult>((done) => {
      if (!isConversationId(job.conversationId)) {
        return done({ ok: false, error: tr('id de conversa do Antigravity inválido') });
      }
      if (job.text.includes('\u0000')) {
        return done({ ok: false, error: tr('a mensagem tem caracteres que não dá para mandar ao Antigravity') });
      }
      const cwd = job.cwd && isAbsolute(job.cwd) && existsSync(job.cwd) ? job.cwd : undefined;
      let child;
      try {
        child = spawn(bin, antigravityMessageArgs(job.conversationId, job.text), {
          cwd,
          env: opts.env ?? process.env,
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch {
        return done({ ok: false, error: tr('não consegui rodar o Antigravity ({0})', [bin]) });
      }

      let settled = false;
      let stderr = '';
      const detach = () => {
        try {
          child.stdin?.end();
        } catch {
          // ignorar
        }
        try {
          child.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGHUP');
        } catch {
          // já saiu
        }
        setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          } catch {
            // já saiu
          }
        }, 500).unref?.();
      };
      const finish = (res: AntigravityMessageResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done(res);
      };

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < STDERR_CAP) stderr += chunk.slice(0, STDERR_CAP - stderr.length);
        if (/warning:.*not found/i.test(stderr)) {
          detach();
          finish({ ok: false, error: firstLine(stderr) ?? tr('o agy falhou ao entregar a mensagem (código {0})', ['1']) });
        }
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'EACCES') {
          finish({ ok: false, error: tr('não consegui rodar o Antigravity ({0})', [bin]) });
        } else {
          finish({ ok: false, error: firstLine(err.message) ?? tr('falha ao iniciar o Antigravity') });
        }
      });

      child.on('close', (code) => {
        if (/warning:.*not found/i.test(stderr)) {
          finish({ ok: false, error: firstLine(stderr) ?? tr('o agy falhou ao entregar a mensagem (código {0})', ['1']) });
          return;
        }
        if (code === 0) finish({ ok: true });
        else {
          finish({
            ok: false,
            error: firstLine(stderr) ?? tr('o agy falhou ao entregar a mensagem (código {0})', [String(code ?? '?')]),
          });
        }
      });

      const timer = setTimeout(() => {
        // Cliente conectou e submeteu o prompt ao servidor compartilhado: desconecta o cliente temporário.
        detach();
        finish({ ok: true });
      }, graceMs);
      timer.unref?.();
    });
}
