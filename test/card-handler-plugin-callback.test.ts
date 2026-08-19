/**
 * Plugin card callbacks in handleCardAction: canTalk only, loopback /v1/commands,
 * never registerAsk / close / restart.
 *
 * Run: pnpm vitest run test/card-handler-plugin-callback.test.ts
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

const getMessageChatIdMock = vi.fn(async () => 'oc_p2p');
const getCachedChatModeMock = vi.fn(() => 'p2p');
const getChatModeMock = vi.fn(async () => 'p2p');
vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    getMessageChatId: (...a: any[]) => getMessageChatIdMock(...a),
    getCachedChatMode: (...a: any[]) => getCachedChatModeMock(...a),
    getChatMode: (...a: any[]) => getChatModeMock(...a),
  };
});

let configPath: string;

beforeEach(() => {
  getMessageChatIdMock.mockClear();
  getCachedChatModeMock.mockClear();
  getChatModeMock.mockClear();
  const dir = mkdtempSync(join(tmpdir(), 'botmux-plugin-cb-'));
  configPath = join(dir, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'cli_bot',
    larkAppSecret: 's',
    cliId: 'claude-code',
    p2pOpen: true,
    allowedUsers: ['ou_owner'],
  }], null, 2));
  process.env.BOTS_CONFIG = configPath;
});
afterEach(() => { delete process.env.BOTS_CONFIG; vi.restoreAllMocks(); });

async function fresh() {
  vi.resetModules();
  const registry = await import('../src/bot-registry.js');
  const handler = await import('../src/im/lark/card-handler.js');
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  return { handler };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    session: { sessionId: 'sess-p2p', chatId: 'oc_p2p', rootMessageId: 'om_root' },
    chatId: 'oc_p2p',
    chatType: 'p2p',
    larkAppId: 'cli_bot',
    lastMessageAt: 1,
    worker: null,
    workerPort: null,
    workerToken: null,
    spawnedAt: 1,
    scope: 'chat',
    ...overrides,
  };
}

describe('handleCardAction plugin callbacks', () => {
  it('forwards {plugin,cmd} to loopback with canTalk, not canOperate', async () => {
    const { handler } = await fresh();
    const fetcher = vi.fn(async () => new Response(
      JSON.stringify({ ok: true, routed: 'command', command: 'analyze', status: 'submitted' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const ds = session();
    const activeSessions = new Map([[`${ds.chatId}::${ds.larkAppId}`, ds]]);
    const res = await handler.handleCardAction({
      operator: { open_id: 'ou_talker' },
      action: { value: { plugin: 'multica-bridge', cmd: 'analyze' } },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_p2p' },
    }, {
      activeSessions,
      sessionReply: vi.fn(async () => 'mid'),
      lastRepoScan: new Map(),
      pluginCardCallback: { isInstalled: () => true, servicePort: () => 9460, fetcher },
    } as any, 'cli_bot');

    expect(res?.toast?.type).toBe('success');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0][0])).toBe('http://127.0.0.1:9460/v1/commands');
    const body = JSON.parse(String((fetcher.mock.calls[0][1] as RequestInit).body));
    expect(body).toEqual({
      sessionId: 'sess-p2p',
      chatId: 'oc_p2p',
      messageId: 'om_card',
      content: '/analyze',
      resourceCount: 0,
    });
  });

  it('does not enter host close/restart handlers for a plugin value', async () => {
    const { handler } = await fresh();
    const fetcher = vi.fn(async () => new Response(
      JSON.stringify({ ok: true, routed: 'command', command: 'analyze' }),
      { status: 200 },
    ));
    const ds = session();
    const res = await handler.handleCardAction({
      operator: { open_id: 'ou_talker' },
      action: { value: { plugin: 'multica-bridge', cmd: 'analyze' } },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_p2p' },
    }, {
      activeSessions: new Map([[`${ds.chatId}::${ds.larkAppId}`, ds]]),
      sessionReply: vi.fn(async () => 'mid'),
      lastRepoScan: new Map(),
      pluginCardCallback: { isInstalled: () => true, servicePort: () => 9460, fetcher },
    } as any, 'cli_bot');
    expect(res?.toast?.content).toBe('已提交');
    expect(res?.card).toBeUndefined();
  });

  it('rejects a talk-closed operator without calling loopback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-plugin-cb-closed-'));
    const closedConfig = join(dir, 'bots.json');
    writeFileSync(closedConfig, JSON.stringify([{
      larkAppId: 'cli_bot',
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
    }], null, 2));
    process.env.BOTS_CONFIG = closedConfig;
    const { handler } = await fresh();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const ds = session();
    const res = await handler.handleCardAction({
      operator: { open_id: 'ou_stranger' },
      action: { value: { plugin: 'multica-bridge', cmd: 'analyze' } },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_p2p' },
    }, {
      activeSessions: new Map([[`${ds.chatId}::${ds.larkAppId}`, ds]]),
      sessionReply: vi.fn(async () => 'mid'),
      lastRepoScan: new Map(),
      pluginCardCallback: { isInstalled: () => true, servicePort: () => 9460, fetcher },
    } as any, 'cli_bot');
    expect(res?.toast?.type).toBe('warning');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
