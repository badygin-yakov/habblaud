// Tradução das ferramentas do Antigravity para atividades do escritório (shared/activity.ts) e entradas do terminal
// (sources/terminal.ts).
//
// No transcript.jsonl do Antigravity, cada valor dentro de `tool_calls[].args` é uma string serializada em JSON
// (ex.: `{"Path": "\"/a/b.ts\"", "StartLine": "1"}`), enquanto nos hooks (`toolCall.args`) os valores já chegam
// desserializados. `parseToolArgs` aceita os dois formatos sem perder nada.
import type { ActivityDescription } from '../../../shared/activity';
import { describeTool, maskSecrets, truncate } from '../../../shared/activity';
import type { TaskItem, TaskStatus, TerminalInputKind } from '../../../shared/types';
import { toolView } from '../terminal';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * Desembrulha um valor de argumento que pode vir serializado em JSON (transcript.jsonl do Antigravity) ou já
 * desserializado (hook). Se o JSON for inválido, mantém a string original.
 */
export function unwrapArgValue(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t) return v;
  const first = t[0];
  if (first === '"' || first === '{' || first === '[' || t === 'true' || t === 'false' || t === 'null' || /^-?\d+(?:\.\d+)?$/.test(t)) {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      return v;
    }
  }
  return v;
}

/** Normaliza `args` de uma chamada de ferramenta (transcript.jsonl ou hook) num objeto plano. */
export function parseToolArgs(raw: unknown): Rec {
  const o = rec(raw);
  if (!o) return {};
  const out: Rec = {};
  for (const [k, v] of Object.entries(o)) out[k] = unwrapArgValue(v);
  return out;
}

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const STRIP_META_RE = /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?(?:<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>|$)/g;

/** Extrai o texto real do pedido do usuário (tira envelopes `<USER_REQUEST>`, `<ADDITIONAL_METADATA>` e `<USER_SETTINGS_CHANGE>`). */
export function extractUserRequest(raw: string): string {
  const match = USER_REQUEST_RE.exec(raw);
  if (match) return match[1].trim();
  return raw.replace(STRIP_META_RE, '').trim();
}

const STEP_STATUS: Readonly<Record<string, TaskStatus>> = {
  pending: 'pending',
  in_progress: 'in_progress',
  inprogress: 'in_progress',
  done: 'completed',
  completed: 'completed',
  skipped: 'completed',
  failed: 'pending',
};

/** Converte `update_steps({steps: [{status, title}]})` para a lista de tarefas do escritório. */
export function parseAntigravitySteps(rawSteps: unknown): TaskItem[] | undefined {
  const value = typeof rawSteps === 'string' ? unwrapArgValue(rawSteps) : rawSteps;
  if (!Array.isArray(value)) return undefined;
  const tasks: TaskItem[] = [];
  for (const item of value) {
    const o = rec(item);
    const title = str(o?.title) ?? str(o?.content);
    if (!title) continue;
    const status = STEP_STATUS[(str(o?.status) ?? 'pending').toLowerCase()] ?? 'pending';
    tasks.push({ id: `s${tasks.length + 1}`, title: truncate(maskSecrets(title), 160), status });
    if (tasks.length >= 40) break;
  }
  return tasks;
}

function normalizeQuestions(raw: unknown): Array<Record<string, unknown>> {
  const arr = typeof raw === 'string' ? unwrapArgValue(raw) : raw;
  if (!Array.isArray(arr)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of arr) {
    const q = rec(item);
    const question = str(q?.question);
    if (!q || !question) continue;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((o) => (typeof o === 'string' ? { label: o } : rec(o)))
      .filter((o): o is Rec => !!o && typeof o.label === 'string' && !!o.label.trim());
    out.push({ question, options, ...(q.is_multi_select === true ? { multiSelect: true } : {}) });
  }
  return out;
}

function mcpToolName(args: Rec): string {
  const server = str(args.ServerName) ?? 'mcp';
  const tool = str(args.ToolName) ?? 'call';
  return `mcp__${server}__${tool}`;
}

/**
 * Converte uma chamada de ferramenta do Antigravity no par `{tool, input}` equivalente do Claude Code,
 * reutilizando a descrição de atividades e o visualizador de terminal já existentes.
 */
export function mapAntigravityTool(name: string, rawArgs: unknown): { tool: string; input: Rec } {
  const args = parseToolArgs(rawArgs);
  const path = str(args.Path) ?? str(args.AbsolutePath) ?? str(args.TargetFile) ?? str(args.file_path) ?? str(args.path);
  switch (name) {
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
      return { tool: 'Read', input: { ...(path ? { file_path: path } : {}) } };
    case 'edit_file':
    case 'replace_file_content': {
      const edits = Array.isArray(args.Edits) ? args.Edits : undefined;
      if (edits?.length) {
        return {
          tool: 'MultiEdit',
          input: {
            ...(path ? { file_path: path } : {}),
            edits: edits.map((e) => {
              const r = rec(e) ?? {};
              return { old_string: str(r.Target) ?? str(r.TargetContent) ?? '', new_string: str(r.Replacement) ?? str(r.ReplacementContent) ?? '' };
            }),
          },
        };
      }
      return {
        tool: 'Edit',
        input: {
          ...(path ? { file_path: path } : {}),
          ...(typeof args.Target === 'string' ? { old_string: args.Target } : typeof args.TargetContent === 'string' ? { old_string: args.TargetContent } : {}),
          ...(typeof args.Replacement === 'string' ? { new_string: args.Replacement } : typeof args.ReplacementContent === 'string' ? { new_string: args.ReplacementContent } : {}),
        },
      };
    }
    case 'multi_replace_file_content': {
      const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
      return {
        tool: 'MultiEdit',
        input: {
          ...(path ? { file_path: path } : {}),
          edits: chunks.map((c) => {
            const r = rec(c) ?? {};
            return { old_string: str(r.TargetContent) ?? '', new_string: str(r.ReplacementContent) ?? '' };
          }),
        },
      };
    }
    case 'write_file':
    case 'write_to_file':
      return {
        tool: 'Write',
        input: {
          ...(path ? { file_path: path } : {}),
          ...(typeof args.Content === 'string' ? { content: args.Content } : typeof args.CodeContent === 'string' ? { content: args.CodeContent } : {}),
        },
      };
    case 'run_command':
      return {
        tool: 'Bash',
        input: {
          command: str(args.CommandLine) ?? str(args.command) ?? '',
          ...(str(args.toolSummary) ? { description: str(args.toolSummary) } : {}),
        },
      };
    case 'search_web':
      return { tool: 'WebSearch', input: { query: str(args.query) ?? str(args.Query) ?? '' } };
    case 'read_url_content':
    case 'fetch_url':
      return { tool: 'WebFetch', input: { url: str(args.Url) ?? str(args.url) ?? '' } };
    case 'find_by_name':
      return { tool: 'Glob', input: { pattern: str(args.Pattern) ?? str(args.SearchDirectory) ?? '' } };
    case 'grep_search':
      return { tool: 'Grep', input: { pattern: str(args.Query) ?? str(args.pattern) ?? '' } };
    case 'list_dir':
      return { tool: 'LS', input: { path: str(args.DirectoryPath) ?? path ?? '' } };
    case 'invoke_subagent':
      return {
        tool: 'Agent',
        input: {
          ...(str(args.TypeName) ? { subagent_type: str(args.TypeName) } : {}),
          ...(str(args.Role) ? { description: str(args.Role) } : {}),
          ...(str(args.Prompt) ? { prompt: str(args.Prompt) } : {}),
        },
      };
    case 'send_message':
      return {
        tool: 'SendMessage',
        input: {
          ...(str(args.Recipient) ? { to: str(args.Recipient) } : {}),
          ...(str(args.Message) ? { message: str(args.Message) } : {}),
        },
      };
    case 'ask_question':
      return { tool: 'AskUserQuestion', input: { questions: normalizeQuestions(args.questions) } };
    case 'update_steps': {
      const steps = parseAntigravitySteps(args.steps) ?? [];
      return {
        tool: 'TodoWrite',
        input: { todos: steps.map((s) => ({ content: s.title, status: s.status })) },
      };
    }
    case 'call_mcp_tool': {
      const mcp = mcpToolName(args);
      const mcpArgs = rec(args.Arguments) ?? {};
      return { tool: mcp, input: mcpArgs };
    }
    case 'list_resources':
    case 'read_resource':
      return { tool: 'ReadMcpResourceTool', input: args };
    case 'run_workflow':
      return { tool: 'Workflow', input: args };
    case 'manage_task':
      return { tool: str(args.Action) === 'kill' ? 'KillShell' : 'BashOutput', input: args };
    case 'schedule':
      return { tool: 'CronCreate', input: args };
    case 'swarm':
      return {
        tool: 'Agent',
        input: {
          description: str(args.name) ?? str(args.action) ?? 'swarm',
          ...(str(args.brief) ? { prompt: str(args.brief) } : {}),
        },
      };
    default:
      return { tool: name, input: args };
  }
}

/** Atividade legível para o escritório a partir de uma chamada de ferramenta do Antigravity. */
export function describeAntigravityTool(name: string, rawArgs: unknown): { desc: ActivityDescription; tool: string } {
  const mapped = mapAntigravityTool(name, rawArgs);
  return { desc: describeTool(mapped.tool, mapped.input), tool: mapped.tool };
}

/** Visualização da chamada de ferramenta para o terminal do Habblaud. */
export function antigravityToolView(name: string, rawArgs: unknown, cwd?: string): { tool: string; title: string; input?: string; inputKind?: TerminalInputKind } {
  const mapped = mapAntigravityTool(name, rawArgs);
  return { tool: mapped.tool, ...toolView(mapped.tool, mapped.input, cwd) };
}
