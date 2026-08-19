/**
 * Plugin-namespaced card callbacks: parse the `{ plugin, cmd }` envelope and
 * POST `/${cmd}` to the plugin loopback `/v1/commands` seam.
 *
 * Run: pnpm vitest run test/plugin-card-callback.test.ts
 */
import { createServer, type AddressInfo } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  dispatchPluginCardCallback,
  isPluginCardCallbackValue,
  parsePluginCardCallbackValue,
  pluginCardCallbackCommandText,
} from '../src/core/plugin-card-callback.js';

describe('parsePluginCardCallbackValue', () => {
  it('accepts the exact plugin+cmd envelope', () => {
    expect(parsePluginCardCallbackValue({ plugin: 'multica-bridge', cmd: 'analyze' })).toEqual({
      plugin: 'multica-bridge',
      cmd: 'analyze',
    });
    expect(isPluginCardCallbackValue({ plugin: 'multica-bridge', cmd: 'Analyze' })).toBe(true);
  });

  it('rejects host action/key/root_id discriminators even if plugin fields are present', () => {
    expect(parsePluginCardCallbackValue({
      plugin: 'multica-bridge',
      cmd: 'analyze',
      action: 'close',
    })).toBeUndefined();
    expect(parsePluginCardCallbackValue({ action: 'close', root_id: 'om_root' })).toBeUndefined();
    expect(parsePluginCardCallbackValue({ key: 'adopt_select' })).toBeUndefined();
  });

  it('rejects extra keys, missing fields, and malformed ids', () => {
    expect(parsePluginCardCallbackValue({ plugin: 'multica-bridge' })).toBeUndefined();
    expect(parsePluginCardCallbackValue({ plugin: 'multica-bridge', cmd: 'analyze', foo: 'bar' })).toBeUndefined();
    expect(parsePluginCardCallbackValue({ plugin: '../evil', cmd: 'analyze' })).toBeUndefined();
    expect(parsePluginCardCallbackValue({ plugin: 'multica-bridge', cmd: 'analyze;rm' })).toBeUndefined();
    expect(parsePluginCardCallbackValue('opaque-callback')).toBeUndefined();
    expect(parsePluginCardCallbackValue(undefined)).toBeUndefined();
  });
});

describe('dispatchPluginCardCallback', () => {
  it('POSTs /analyze to loopback /v1/commands and does not registerAsk', async () => {
    const seen: Array<{ url: string; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on('end', () => {
        seen.push({
          url: `http://${req.headers.host}${req.url}`,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, routed: 'command', command: 'analyze', status: 'submitted' }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const result = await dispatchPluginCardCallback({
        plugin: 'multica-bridge',
        cmd: 'analyze',
        sessionId: 'sess-1',
        chatId: 'oc_chat',
        messageId: 'om_card',
      }, {
        isInstalled: id => id === 'multica-bridge',
        servicePort: () => port,
      });
      expect(result).toEqual({ ok: true, status: 200, routed: 'command', command: 'analyze' });
      expect(seen).toEqual([{
        url: `http://127.0.0.1:${port}/v1/commands`,
        body: {
          sessionId: 'sess-1',
          chatId: 'oc_chat',
          messageId: 'om_card',
          content: pluginCardCallbackCommandText('analyze'),
          resourceCount: 0,
        },
      }]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('fails closed when the plugin is missing or the service is down', async () => {
    expect(await dispatchPluginCardCallback({
      plugin: 'multica-bridge',
      cmd: 'analyze',
      sessionId: 'sess-1',
      chatId: 'oc_chat',
      messageId: 'om_card',
    }, { isInstalled: () => false, servicePort: () => 9460 })).toEqual({
      ok: false,
      error: 'plugin_not_installed',
    });
    expect(await dispatchPluginCardCallback({
      plugin: 'multica-bridge',
      cmd: 'analyze',
      sessionId: 'sess-1',
      chatId: 'oc_chat',
      messageId: 'om_card',
    }, { isInstalled: () => true, servicePort: () => undefined })).toEqual({
      ok: false,
      error: 'plugin_service_unavailable',
    });
  });

  it('does not treat an unhandled command as success', async () => {
    const result = await dispatchPluginCardCallback({
      plugin: 'multica-bridge',
      cmd: 'analyze',
      sessionId: 'sess-1',
      chatId: 'oc_chat',
      messageId: 'om_card',
    }, {
      isInstalled: () => true,
      servicePort: () => 9,
      fetcher: async () => new Response(JSON.stringify({ ok: true, routed: 'unhandled' }), { status: 200 }),
    });
    expect(result).toEqual({ ok: false, error: 'plugin_command_unhandled' });
  });
});
