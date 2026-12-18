// Interface dos eventos de hooks do Google Antigravity (`POST /api/antigravity/events`), implementada por
// `AntigravitySource` (server/sources/antigravity/source.ts).

export const ANTIGRAVITY_HOOK_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const;

export type AntigravityHookEventName = (typeof ANTIGRAVITY_HOOK_EVENTS)[number];

export interface AntigravityToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface AntigravityHookEvent {
  conversationId: string;
  hookEventName: AntigravityHookEventName;
  cwd?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  modelName?: string;
  lastUserInput?: string;
  toolCall?: AntigravityToolCall;
  stepIdx?: number;
  invocationNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  error?: string;
}

export interface AntigravityLive {
  /** Aplica um evento de hook do Antigravity ao escritório. Devolve true se aceito. */
  applyHookEvent(event: AntigravityHookEvent): boolean;
}
