// In-process loopback HTTP broker (127.0.0.1:0) isolating the Claude Agent SDK subprocess from OBO credentials.
//
// Security invariants:
// - Binds strictly to 127.0.0.1:0 (never 0.0.0.0).
// - Per-turn random 256-bit hex brokerKey mapped in memory to { oboToken, host, model, expiresAt }; wiped in finally.
// - Constant-time authentication using crypto.timingSafeEqual over Authorization: Bearer or x-api-key.
// - Accepts ONLY POST /ai-gateway/anthropic/v1/messages and POST /ai-gateway/anthropic/v1/messages/count_tokens (all else 404).
// - Pins the session model and enforces adaptive thinking, high effort and the server token cap on generation.
// - Attaches the real oboToken ONLY on the outbound HTTPS hop to Databricks Unity Gateway. Zero tokens ever logged.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { redactSecrets } from './hooks';

export const BROKER_MAX_TOKENS = 4096;
export const ASSISTANT_EFFORT = 'high';
// A full case includes starter files, two solutions, all tests and their metric mapping.
// Two calls keep the total output ceiling equal to a six-call chat turn.
export const BACKGROUND_TASK_LIMITS = { maxTokens: 12_288, maxTurns: 2, turnTimeoutMs: 480_000 } as const;
export const BROKER_MAX_BODY_BYTES = 10 * 1024 * 1024;
export const BROKER_DEFAULT_TTL_MS = 180_000;

export const BROKER_ALLOWED_PATHS = new Set([
  '/ai-gateway/anthropic/v1/messages',
  '/ai-gateway/anthropic/v1/messages/count_tokens',
]);

const MESSAGES_PATH = '/ai-gateway/anthropic/v1/messages';

export type BrokerFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface BrokerTurnConfig {
  oboToken: string;
  host: string;
  model: string;
  ttlMs?: number;
  signal?: AbortSignal;
}

export interface BrokerTurnHandle {
  brokerKey: string;
  baseUrl: string;
  revoke: () => void;
}

interface StoredBrokerSession {
  keyBuf: Buffer;
  keyHash: Buffer;
  oboToken: string;
  origin: string;
  model: string;
  expiresAt: number;
  signal?: AbortSignal;
}

export interface LoopbackBrokerOptions {
  upstreamFetch?: BrokerFetch;
  now?: () => number;
  maxTokens?: number;
  maxBodyBytes?: number;
}

function sha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}

export function normalizeGatewayOrigin(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Broker host must be non-empty');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Broker host must be a valid HTTPS URL or hostname');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Broker upstream host must use https:');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Broker upstream host must not include embedded credentials');
  }
  return parsed.origin;
}

function extractPresentedKey(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1];
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return apiKey.trim();
  }
  return null;
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE' });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const CAP_GATEWAY_SERVICE_RE = /^[^.\s/]+\.cap_gateway\.[^.\s/]+$/i;

function isCapGatewayServiceEcho(model: string): boolean {
  const trimmed = model.trim().replace(/^models\//i, '');
  return CAP_GATEWAY_SERVICE_RE.test(trimmed);
}

export class LoopbackBroker {
  private readonly sessions = new Map<string, StoredBrokerSession>();
  private readonly upstreamFetch: BrokerFetch;
  private readonly now: () => number;
  private readonly maxTokens: number;
  private readonly maxBodyBytes: number;
  private server: Server | null = null;
  private port: number | null = null;
  private boundAddress: string | null = null;
  private lastObservedModel: string | null = null;
  private lastPeakSseBufferBytes = 0;

  constructor(options: LoopbackBrokerOptions = {}) {
    this.upstreamFetch = options.upstreamFetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.maxTokens = options.maxTokens ?? BROKER_MAX_TOKENS;
    this.maxBodyBytes = options.maxBodyBytes ?? BROKER_MAX_BODY_BYTES;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', reject);
        resolve();
      });
    });
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind loopback broker to 127.0.0.1:0');
    }
    this.port = addr.port;
    this.boundAddress = addr.address;
    this.server = srv;
  }

  async stop(): Promise<void> {
    this.sessions.clear();
    this.lastObservedModel = null;
    this.lastPeakSseBufferBytes = 0;
    const srv = this.server;
    this.server = null;
    this.port = null;
    this.boundAddress = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  get baseUrl(): string {
    if (this.port === null) {
      throw new Error('Loopback broker is not started');
    }
    return `http://127.0.0.1:${this.port}/ai-gateway/anthropic`;
  }

  get listenPort(): number | null {
    return this.port;
  }

  get listenAddress(): string | null {
    return this.boundAddress;
  }

  getObservedModel(): string | null {
    return this.lastObservedModel;
  }

  getLastPeakSseBufferBytes(): number {
    return this.lastPeakSseBufferBytes;
  }

  private recordObservedModel(candidate: unknown): void {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (!trimmed || isCapGatewayServiceEcho(trimmed)) return;
    if (trimmed.length > 200) return;
    this.lastObservedModel = trimmed;
  }

  activeSessionCount(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  registerTurn(config: BrokerTurnConfig): BrokerTurnHandle {
    if (this.port === null) {
      throw new Error('Loopback broker must be started before registering a turn');
    }
    if (!config.oboToken.trim()) {
      throw new Error('OBO token is required for broker turn');
    }
    if (!config.model.trim()) {
      throw new Error('Model is required for broker turn');
    }
    this.lastObservedModel = null;
    const origin = normalizeGatewayOrigin(config.host);
    this.lastPeakSseBufferBytes = 0;
    const brokerKey = randomBytes(32).toString('hex');
    const keyBuf = Buffer.from(brokerKey, 'utf8');
    const ttlMs = config.ttlMs ?? BROKER_DEFAULT_TTL_MS;
    const session: StoredBrokerSession = {
      keyBuf,
      keyHash: sha256(keyBuf),
      oboToken: config.oboToken,
      origin,
      model: config.model.trim(),
      expiresAt: this.now() + ttlMs,
      signal: config.signal,
    };
    this.sessions.set(brokerKey, session);

    const revoke = () => {
      const existing = this.sessions.get(brokerKey);
      if (existing) {
        existing.keyBuf.fill(0);
        existing.keyHash.fill(0);
        this.sessions.delete(brokerKey);
      }
    };

    if (config.signal) {
      if (config.signal.aborted) {
        revoke();
      } else {
        config.signal.addEventListener('abort', revoke, { once: true });
      }
    }

    return {
      brokerKey,
      baseUrl: this.baseUrl,
      revoke,
    };
  }

  async withTurn<T>(config: BrokerTurnConfig, fn: (handle: BrokerTurnHandle) => Promise<T>): Promise<T> {
    const handle = this.registerTurn(config);
    try {
      return await fn(handle);
    } finally {
      handle.revoke();
    }
  }

  private pruneExpired(): void {
    const t = this.now();
    for (const [key, sess] of this.sessions.entries()) {
      if (t > sess.expiresAt) {
        sess.keyBuf.fill(0);
        sess.keyHash.fill(0);
        this.sessions.delete(key);
      }
    }
  }

  private authenticate(presentedKey: string | null): StoredBrokerSession | null {
    if (!presentedKey) return null;
    const presentedBuf = Buffer.from(presentedKey, 'utf8');
    const presentedHash = sha256(presentedBuf);
    const t = this.now();
    let matched: StoredBrokerSession | null = null;
    // Scan every active session without early exit to avoid timing side channels.
    for (const sess of this.sessions.values()) {
      const hashMatches = timingSafeEqual(presentedHash, sess.keyHash);
      const exactMatches =
        presentedBuf.byteLength === sess.keyBuf.byteLength && timingSafeEqual(presentedBuf, sess.keyBuf);
      if (hashMatches && exactMatches && t <= sess.expiresAt) {
        matched = sess;
      }
    }
    return matched;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    let pathname: string;
    try {
      pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
    } catch {
      sendJson(res, 404, { error: { type: 'not_found_error', message: 'Not found' } });
      return;
    }

    if (req.method !== 'POST' || !BROKER_ALLOWED_PATHS.has(pathname)) {
      sendJson(res, 404, { error: { type: 'not_found_error', message: 'Route not permitted by assistant broker' } });
      return;
    }

    const session = this.authenticate(extractPresentedKey(req));
    if (!session) {
      sendJson(res, 401, { error: { type: 'authentication_error', message: 'Unauthorized' } });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRequestBody(req, this.maxBodyBytes);
    } catch (e) {
      const code = typeof e === 'object' && e !== null && 'code' in e ? (e as { code?: unknown }).code : undefined;
      if (code === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: { type: 'invalid_request_error', message: 'Request body exceeds limit' } });
        return;
      }
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Failed to read request body' } });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Request body must be valid JSON' } });
      return;
    }
    if (!isPlainObject(parsed)) {
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Request body must be a JSON object' } });
      return;
    }

    // Force-overwrite model and cap max_tokens regardless of what the subprocess requested.
    const outboundBody: Record<string, unknown> = {
      ...parsed,
      model: session.model,
    };
    if (pathname === MESSAGES_PATH) {
      // Every generation (including streams, subagents and retries) passes here.
      // Keep adaptive-compatible settings, never a fixed thinking budget.
      const thinking = isPlainObject(parsed.thinking) ? parsed.thinking : {};
      outboundBody.thinking = {
        type: 'adaptive',
        display: thinking.display,
        block_binding: thinking.block_binding,
      };
      outboundBody.output_config = {
        ...(isPlainObject(parsed.output_config) ? parsed.output_config : {}),
        effort: ASSISTANT_EFFORT,
      };
      const requestedMax = parsed.max_tokens;
      if (typeof requestedMax === 'number' && Number.isFinite(requestedMax) && requestedMax > 0) {
        outboundBody.max_tokens = Math.min(Math.floor(requestedMax), this.maxTokens);
      } else {
        outboundBody.max_tokens = this.maxTokens;
      }
    } else if (parsed.max_tokens !== undefined) {
      const requestedMax = parsed.max_tokens;
      if (typeof requestedMax === 'number' && Number.isFinite(requestedMax) && requestedMax > 0) {
        outboundBody.max_tokens = Math.min(Math.floor(requestedMax), this.maxTokens);
      } else {
        outboundBody.max_tokens = this.maxTokens;
      }
    }

    const upstreamHeaders: Record<string, string> = {
      authorization: `Bearer ${session.oboToken}`,
      'content-type': 'application/json',
      accept: typeof req.headers.accept === 'string' ? req.headers.accept : 'application/json',
      'anthropic-version':
        typeof req.headers['anthropic-version'] === 'string' ? req.headers['anthropic-version'] : '2023-06-01',
    };
    if (typeof req.headers['anthropic-beta'] === 'string') {
      upstreamHeaders['anthropic-beta'] = req.headers['anthropic-beta'];
    }

    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    req.once('close', onAbort);
    session.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const upstreamUrl = `${session.origin}${pathname}`;
      const upstreamRes = await this.upstreamFetch(upstreamUrl, {
        method: 'POST',
        headers: upstreamHeaders,
        body: JSON.stringify(outboundBody),
        signal: abortController.signal,
      });

      const responseHeaders: Record<string, string> = {
        'cache-control': 'no-store',
      };
      const contentType = upstreamRes.headers.get('content-type');
      if (contentType) responseHeaders['content-type'] = contentType;
      const requestId = upstreamRes.headers.get('request-id');
      if (requestId) responseHeaders['request-id'] = requestId;

      const inspectModel = pathname === MESSAGES_PATH && upstreamRes.status >= 200 && upstreamRes.status < 300;
      if (inspectModel) {
        this.recordObservedModel(upstreamRes.headers.get('x-databricks-destination-model'));
      }
      const isSse = inspectModel && (contentType?.toLowerCase().includes('text/event-stream') ?? false);
      const isJson = inspectModel && !isSse && (!contentType || contentType.toLowerCase().includes('application/json'));

      const inspectSseLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') return;
        try {
          const obj: unknown = JSON.parse(data);
          if (!isPlainObject(obj)) return;
          if (obj.type === 'message_start' && isPlainObject(obj.message)) {
            this.recordObservedModel(obj.message.model);
          } else if (typeof obj.model === 'string') {
            this.recordObservedModel(obj.model);
          }
        } catch {
          // Ignore partial or non-JSON SSE data frames.
        }
      };

      const inspectJsonText = (text: string) => {
        try {
          const obj: unknown = JSON.parse(text);
          if (isPlainObject(obj)) {
            this.recordObservedModel(obj.model);
          }
        } catch {
          // Ignore non-JSON bodies.
        }
      };

      res.writeHead(upstreamRes.status, responseHeaders);

      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        const decoder = isSse ? new TextDecoder('utf-8') : null;
        let sseBuffer = '';
        let sseDiscardingOversizedLine = false;
        if (isSse) {
          this.lastPeakSseBufferBytes = 0;
        }
        const jsonChunks: Buffer[] = [];
        let jsonBytes = 0;
        const MAX_INSPECT_BYTES = 65_536;

        const feedSseText = (text: string) => {
          let rest = text;
          while (rest.length > 0) {
            if (sseDiscardingOversizedLine) {
              const nlIdx = rest.indexOf('\n');
              if (nlIdx === -1) {
                return;
              }
              sseDiscardingOversizedLine = false;
              rest = rest.slice(nlIdx + 1);
              continue;
            }
            const nlIdx = rest.indexOf('\n');
            if (nlIdx === -1) {
              if (sseBuffer.length + rest.length <= MAX_INSPECT_BYTES) {
                sseBuffer += rest;
                if (sseBuffer.length > this.lastPeakSseBufferBytes) {
                  this.lastPeakSseBufferBytes = sseBuffer.length;
                }
              } else {
                // Model capture is skipped for oversized (> 64 KB) SSE lines; never buffer unboundedly.
                sseBuffer = '';
                sseDiscardingOversizedLine = true;
              }
              return;
            }
            const segment = rest.slice(0, nlIdx);
            rest = rest.slice(nlIdx + 1);
            if (sseBuffer.length + segment.length <= MAX_INSPECT_BYTES) {
              inspectSseLine(sseBuffer + segment);
            }
            // Always reset sseBuffer at newline so subsequent lines are never corrupted.
            sseBuffer = '';
          }
        };

        try {
          for (;;) {
            const step = await reader.read();
            if (step.done) break;
            const value: unknown = step.value;
            if (value instanceof Uint8Array && value.byteLength > 0) {
              const buf = Buffer.from(value);
              if (!res.destroyed) {
                res.write(buf);
              }
              if (isSse && decoder) {
                feedSseText(decoder.decode(value, { stream: true }));
              } else if (isJson && jsonBytes + buf.byteLength <= MAX_INSPECT_BYTES) {
                jsonChunks.push(buf);
                jsonBytes += buf.byteLength;
              }
            }
          }
          if (isSse && decoder) {
            feedSseText(decoder.decode());
            if (!sseDiscardingOversizedLine && sseBuffer) {
              inspectSseLine(sseBuffer);
            }
          } else if (isJson && jsonBytes > 0) {
            inspectJsonText(Buffer.concat(jsonChunks).toString('utf8'));
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const text = await upstreamRes.text();
        if (isJson && text.length <= 65_536) {
          inspectJsonText(text);
        }
        if (text && !res.destroyed) {
          res.write(text);
        }
      }
      if (!res.destroyed) {
        res.end();
      }
    } catch (e) {
      if (abortController.signal.aborted) {
        if (!res.destroyed) res.end();
        return;
      }
      const safeMsg = redactSecrets(e instanceof Error ? e.message : 'Upstream gateway request failed').slice(0, 200);
      sendJson(res, 502, { error: { type: 'api_error', message: safeMsg } });
    } finally {
      req.off('close', onAbort);
      session.signal?.removeEventListener('abort', onAbort);
    }
  }
}
