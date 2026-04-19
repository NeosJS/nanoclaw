import fs from 'fs';
import http from 'http';
import path from 'path';

import { GROUPS_DIR } from '../config.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import type { ChannelAdapter, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';

const PLATFORM_ID = 'emacs:default';

interface BufferedMessage {
  text: string;
  timestamp: number;
}

export class EmacsBridgeChannel implements ChannelAdapter {
  readonly name = 'emacs';
  readonly channelType = 'emacs';
  readonly supportsThreads = false;

  private server: http.Server | null = null;
  private port: number;
  private authToken: string | null;
  private buffer: BufferedMessage[] = [];

  constructor(port: number, authToken: string | null) {
    this.port = port;
    this.authToken = authToken;
  }

  async setup(config: ChannelSetup): Promise<void> {
    this.ensureSymlink();
    this.ensureClaudeMd();

    this.server = http.createServer((req, res) => {
      if (!this.checkAuth(req, res)) return;

      const url = new URL(req.url ?? '/', `http://localhost:${this.port}`);

      if (req.method === 'POST' && url.pathname === '/api/message') {
        this.handlePost(req, res, config);
      } else if (req.method === 'GET' && url.pathname === '/api/messages') {
        this.handlePoll(url, res);
      } else {
        res.writeHead(404).end(JSON.stringify({ error: 'Not found' }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.listen(this.port, '127.0.0.1', () => {
        log.info('Emacs channel listening — load emacs/nanoclaw.el to connect', { port: this.port });
        resolve();
      });
      this.server!.once('error', reject);
    });
  }

  async teardown(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
      log.info('Emacs channel stopped');
    }
  }

  async deliver(_platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
    const text = extractText(message);
    if (text === null) return undefined;
    this.buffer.push({ text, timestamp: Date.now() });
    // Keep buffer bounded — 200 messages max
    if (this.buffer.length > 200) this.buffer.shift();
    return undefined;
  }

  isConnected(): boolean {
    return this.server?.listening ?? false;
  }

  // --- Private helpers ---

  private checkAuth(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): boolean {
    if (!this.authToken) return true;
    const header = req.headers['authorization'] ?? '';
    if (header === `Bearer ${this.authToken}`) return true;
    res.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' }));
    return false;
  }

  private handlePost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    config: ChannelSetup,
  ): void {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const { text } = JSON.parse(body) as { text?: string };
        if (!text?.trim()) {
          res.writeHead(400).end(JSON.stringify({ error: 'text required' }));
          return;
        }

        const timestamp = new Date().toISOString();
        const msgId = `emacs-${Date.now()}`;

        const inbound: InboundMessage = {
          id: msgId,
          kind: 'chat',
          timestamp,
          content: {
            text,
            sender: 'emacs',
            senderId: `emacs:user`,
          },
        };

        void config.onInbound(PLATFORM_ID, null, inbound);

        res
          .writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ messageId: msgId, timestamp: Date.now() }));

        log.info('Emacs message received', { length: text.length });
      } catch (err) {
        log.error('Emacs channel: failed to parse POST body', { err });
        res.writeHead(400).end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
  }

  private handlePoll(url: URL, res: http.ServerResponse): void {
    const since = parseInt(url.searchParams.get('since') ?? '0', 10);
    const messages = this.buffer.filter((m) => m.timestamp > since);
    res
      .writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ messages }));
  }

  private ensureClaudeMd(): void {
    const claudeMd = path.join(GROUPS_DIR, 'emacs', 'CLAUDE.md');
    if (fs.existsSync(claudeMd)) return;
    const content = [
      '## Message Formatting',
      '',
      'This is an Emacs channel. Responses are automatically converted from markdown',
      'to org-mode by the bridge before display.',
      '',
      '**Always format responses in standard markdown:**',
      '- `**bold**` not `*bold*`',
      '- `*italic*` not `/italic/`',
      '- `~~strikethrough~~` not `+strikethrough+`',
      '- `` `code` `` not `~code~`',
      '- ` ```lang ` fenced code blocks',
      '- `- ` for bullet points',
      '',
      'Do NOT output org-mode syntax directly. The bridge handles conversion.',
      '',
    ].join('\n');
    try {
      fs.writeFileSync(claudeMd, content, 'utf8');
      log.info('Emacs channel: wrote CLAUDE.md');
    } catch (err) {
      log.warn('Emacs channel: could not write CLAUDE.md', { err });
    }
  }

  private ensureSymlink(): void {
    const emacsDir = path.join(GROUPS_DIR, 'emacs');

    try {
      const stat = fs.lstatSync(emacsDir);
      if (stat.isSymbolicLink()) return; // already set up
      log.debug('Emacs groups dir already exists as a directory', { emacsDir });
      return;
    } catch {
      // Does not exist — create it
    }

    // Default: symlink to 'main' group folder
    const targetDir = path.join(GROUPS_DIR, 'main');

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    try {
      fs.symlinkSync(targetDir, emacsDir);
      log.info('Created groups/emacs symlink', { target: targetDir });
    } catch (err) {
      log.error('Emacs channel: failed to create groups/emacs symlink', { err });
    }
  }
}

function extractText(message: OutboundMessage): string | null {
  const content = message.content as Record<string, unknown> | string | undefined;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return null;
}

registerChannelAdapter('emacs', {
  factory: () => {
    const envVars = readEnvFile(['EMACS_CHANNEL_PORT', 'EMACS_AUTH_TOKEN']);
    const portStr =
      process.env.EMACS_CHANNEL_PORT || envVars.EMACS_CHANNEL_PORT || '8766';
    const port = parseInt(portStr, 10);
    const authToken =
      process.env.EMACS_AUTH_TOKEN || envVars.EMACS_AUTH_TOKEN || null;

    return new EmacsBridgeChannel(port, authToken);
  },
});
