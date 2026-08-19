/**
 * Plugin-namespaced card callbacks for `botmux send --card-file`.
 *
 * Host card actions (`action` / `key` / `root_id`) stay reserved. A custom
 * card may only round-trip a callback whose value is exactly
 * `{ plugin, cmd }` — for example `{ plugin: 'multica-bridge', cmd: 'analyze' }`.
 * Clicking that button POSTs `/${cmd}` to the plugin's loopback `/v1/commands`
 * (the same seam as typing `/analyze`). It must not `registerAsk` or enter
 * close / restart / dashboard handlers.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isValidPluginId } from './plugins/ids.js';
import { pluginServiceStatePath } from './plugins/paths.js';
import { getInstalledPlugin } from '../services/plugin-registry-store.js';

const PLUGIN_CMD_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const HOST_RESERVED_VALUE_KEYS = ['action', 'key', 'root_id', 'session_id'] as const;
const LOOPBACK_TIMEOUT_MS = 8_000;
const LOOPBACK_MAX_BODY_BYTES = 64 * 1024;

export type PluginCardCallbackValue = {
  plugin: string;
  cmd: string;
};

export type PluginCardCallbackDispatchInput = PluginCardCallbackValue & {
  sessionId: string;
  chatId: string;
  messageId: string;
};

export type PluginCardCallbackDispatchResult =
  | { ok: true; status: number; routed?: string; command?: string }
  | { ok: false; error: string };

export type PluginCardCallbackDispatchDeps = {
  isInstalled?: (pluginId: string) => boolean;
  servicePort?: (pluginId: string) => number | undefined;
  fetcher?: typeof fetch;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasHostReservedKey(value: Record<string, unknown>): boolean {
  return HOST_RESERVED_VALUE_KEYS.some(key => typeof value[key] === 'string' && value[key].trim() !== '');
}

/** True when `value` is a plugin-namespaced callback payload and nothing else. */
export function parsePluginCardCallbackValue(value: unknown): PluginCardCallbackValue | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('plugin') || !keys.includes('cmd')) return undefined;
  if (hasHostReservedKey(value)) return undefined;
  const plugin = typeof value.plugin === 'string' ? value.plugin.trim() : '';
  const cmd = typeof value.cmd === 'string' ? value.cmd.trim().toLowerCase() : '';
  if (!isValidPluginId(plugin)) return undefined;
  if (!PLUGIN_CMD_RE.test(cmd)) return undefined;
  return { plugin, cmd };
}

export function isPluginCardCallbackValue(value: unknown): value is PluginCardCallbackValue {
  return parsePluginCardCallbackValue(value) !== undefined;
}

export function pluginCardCallbackCommandText(cmd: string): string {
  return `/${cmd.trim().toLowerCase()}`;
}

export function hasPluginCardCallbackBehavior(el: Record<string, unknown>): boolean {
  if (isPluginCardCallbackValue(el.value)) return true;
  if (!Array.isArray(el.behaviors)) return false;
  return el.behaviors.some(behavior => (
    isRecord(behavior)
    && behavior.type === 'callback'
    && isPluginCardCallbackValue(behavior.value)
  ));
}

export function readPluginLoopbackServicePort(pluginId: string): number | undefined {
  if (!isValidPluginId(pluginId)) return undefined;
  const path = pluginServiceStatePath(pluginId);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!isRecord(parsed)) return undefined;
    if (parsed.status !== 'online') return undefined;
    const port = parsed.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
      return undefined;
    }
    return port;
  } catch {
    return undefined;
  }
}

function defaultIsInstalled(pluginId: string): boolean {
  if (!isValidPluginId(pluginId)) return false;
  try {
    return getInstalledPlugin(pluginId) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Forward a plugin card click to the plugin service loopback command entry.
 * Always talks to 127.0.0.1 — never the rewritten LAN `openUrl`.
 */
export async function dispatchPluginCardCallback(
  input: PluginCardCallbackDispatchInput,
  deps: PluginCardCallbackDispatchDeps = {},
): Promise<PluginCardCallbackDispatchResult> {
  const parsed = parsePluginCardCallbackValue({ plugin: input.plugin, cmd: input.cmd });
  if (!parsed) return { ok: false, error: 'invalid_plugin_callback' };
  const isInstalled = deps.isInstalled ?? defaultIsInstalled;
  if (!isInstalled(parsed.plugin)) return { ok: false, error: 'plugin_not_installed' };
  const port = (deps.servicePort ?? readPluginLoopbackServicePort)(parsed.plugin);
  if (!port) return { ok: false, error: 'plugin_service_unavailable' };

  const sessionId = input.sessionId.trim();
  const chatId = input.chatId.trim();
  const messageId = input.messageId.trim();
  if (!sessionId || sessionId.length > 512) return { ok: false, error: 'invalid_session_id' };
  if (!chatId || chatId.length > 512) return { ok: false, error: 'invalid_chat_id' };
  if (!messageId || messageId.length > 512) return { ok: false, error: 'invalid_message_id' };

  const fetcher = deps.fetcher ?? fetch;
  try {
    const response = await fetcher(`http://127.0.0.1:${port}/v1/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        chatId,
        messageId,
        content: pluginCardCallbackCommandText(parsed.cmd),
        resourceCount: 0,
      }),
      signal: AbortSignal.timeout(LOOPBACK_TIMEOUT_MS),
    });
    const text = await response.text();
    if (text.length > LOOPBACK_MAX_BODY_BYTES) return { ok: false, error: 'plugin_response_too_large' };
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, error: 'plugin_response_invalid' };
    }
    if (!isRecord(body) || body.ok !== true) {
      return { ok: false, error: 'plugin_rejected' };
    }
    const routed = typeof body.routed === 'string' ? body.routed : undefined;
    const command = typeof body.command === 'string' ? body.command : undefined;
    if (routed === 'unhandled') return { ok: false, error: 'plugin_command_unhandled' };
    return { ok: true, status: response.status, ...(routed ? { routed } : {}), ...(command ? { command } : {}) };
  } catch {
    return { ok: false, error: 'plugin_unreachable' };
  }
}
