import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { systemAddressLookupForUrl, type AddressLookup } from '@freecrawl/core';
import { AuditService, realCrawlFactory, type AuditListener, type CrawlFactory } from './audits.js';
import { LIMIT_DEFAULTS, type AuditLimits } from './crawl-config.js';
import { internalError, invalidRequest, notFound, unauthorized, type ProblemBody } from './problems.js';
import { isUuid } from './store.js';

const BODY_LIMIT = 65_536;
const AUDIT_PATH =
  /^\/internal\/audits\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(events|issues|urls|stop))?$/;

const CREATE_FIELDS = [
  'job_id',
  'organization_id',
  'start_url',
  'max_depth',
  'max_urls',
  'max_concurrency',
  'max_rps',
] as const;

export interface AppOptions {
  token: string;
  dataDir: string;
  crawlFactory?: CrawlFactory;
  lookup?: AddressLookup;
}

export interface RunningApp {
  server: Server;
  audits: AuditService;
}

export function createApp(options: AppOptions): RunningApp {
  const audits = new AuditService(
    options.dataDir,
    options.crawlFactory ?? realCrawlFactory,
    options.lookup ?? systemAddressLookupForUrl,
  );
  const server = createServer((req, res) => {
    void handle(req, res, options.token, audits).catch(() => {
      if (!res.headersSent) sendProblem(res, internalError());
    });
  });
  // Node's default 300s request timeout would cut a long audit stream.
  server.requestTimeout = 0;
  return { server, audits };
}

export function startServer(options: {
  token: string;
  dataDir: string;
  host?: string;
  port?: number;
}): Server {
  if (typeof options.token !== 'string' || options.token.trim() === '') {
    throw new Error('SEO_SIDECAR_TOKEN is required');
  }
  const { server } = createApp({ token: options.token, dataDir: options.dataDir });
  server.listen(options.port ?? 8080, options.host ?? '0.0.0.0');
  return server;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  audits: AuditService,
): Promise<void> {
  if (!authorized(req.headers.authorization, token)) {
    sendProblem(res, unauthorized());
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';
  if (url.pathname === '/health') {
    if (method !== 'GET' || url.search) {
      sendProblem(res, notFound());
      return;
    }
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (url.pathname === '/internal/audits') {
    if (method !== 'POST' || url.search) {
      sendProblem(res, notFound());
      return;
    }
    await createAudit(req, res, audits);
    return;
  }
  const match = AUDIT_PATH.exec(url.pathname);
  if (!match) {
    sendProblem(res, notFound());
    return;
  }
  const jobId = match[1];
  const action = match[2] ?? '';
  if (!jobId) {
    sendProblem(res, notFound());
    return;
  }
  const org = organization(req);
  if (typeof org !== 'string') {
    sendProblem(res, org);
    return;
  }
  if (action === '' && method === 'GET') {
    if (url.search) {
      sendProblem(res, notFound());
      return;
    }
    reply(res, audits.get(org, jobId));
    return;
  }
  if (action === 'events' && method === 'GET') {
    if (url.search) {
      sendProblem(res, notFound());
      return;
    }
    openEvents(req, res, audits, org, jobId);
    return;
  }
  if (action === 'issues' && method === 'GET') {
    if (url.search) {
      sendProblem(res, notFound());
      return;
    }
    reply(res, audits.issues(org, jobId));
    return;
  }
  if (action === 'urls' && method === 'GET') {
    const page = pageQuery(url);
    if ('type' in page) {
      sendProblem(res, page);
      return;
    }
    reply(res, audits.urls(org, jobId, page.limit, page.offset));
    return;
  }
  if (action === 'stop' && method === 'POST') {
    if (url.search) {
      sendProblem(res, notFound());
      return;
    }
    await drain(req);
    reply(res, await audits.stop(org, jobId));
    return;
  }
  sendProblem(res, notFound());
}

async function createAudit(req: IncomingMessage, res: ServerResponse, audits: AuditService): Promise<void> {
  const org = organization(req);
  if (typeof org !== 'string') {
    sendProblem(res, org);
    return;
  }
  if (!isJson(req.headers['content-type'])) {
    sendProblem(res, invalidRequest('Invalid fields: body'));
    return;
  }
  const raw = await readBody(req);
  if (!raw.ok) {
    sendProblem(res, invalidRequest('Invalid fields: body'));
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text) as unknown;
  } catch {
    sendProblem(res, invalidRequest('Invalid fields: body'));
    return;
  }
  const input = parseCreate(parsed, org);
  if ('type' in input) {
    sendProblem(res, input);
    return;
  }
  reply(res, await audits.create(input));
}

function parseCreate(
  value: unknown,
  organizationId: string,
): ProblemBody | { organizationId: string; jobId: string; startUrl: string; limits: AuditLimits } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return invalidRequest('Invalid fields: body');
  }
  const body = value as Record<string, unknown>;
  const allowed = new Set<string>(CREATE_FIELDS);
  const unknown = Object.keys(body)
    .filter((key) => !allowed.has(key))
    .sort();
  if (unknown.length > 0) return invalidRequest(`Invalid fields: ${unknown.join(', ')}`);
  const bad: string[] = [];
  const jobId = body.job_id;
  const bodyOrg = body.organization_id;
  const startUrl = body.start_url;
  if (typeof jobId !== 'string' || !isUuid(jobId)) bad.push('job_id');
  if (typeof bodyOrg !== 'string' || bodyOrg !== organizationId) bad.push('organization_id');
  if (typeof startUrl !== 'string' || startUrl.length === 0) bad.push('start_url');
  const limits = { ...LIMIT_DEFAULTS };
  const ranges = {
    max_depth: [1, 3],
    max_urls: [1, 500],
    max_concurrency: [1, 8],
    max_rps: [1, 4],
  } as const;
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    if (!(key in body)) continue;
    const [min, max] = ranges[key];
    const number = body[key];
    if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
      bad.push(key);
      continue;
    }
    limits[key] = number;
  }
  if (bad.length > 0) return invalidRequest(`Invalid fields: ${bad.join(', ')}`);
  if (typeof jobId !== 'string' || typeof startUrl !== 'string') return invalidRequest('Invalid fields: body');
  return { organizationId, jobId, startUrl, limits };
}

function organization(req: IncomingMessage): string | ProblemBody {
  const raw = req.headers['x-organization-id'];
  if (typeof raw !== 'string' || !isUuid(raw.trim())) {
    return invalidRequest('Invalid fields: X-Organization-Id');
  }
  return raw.trim();
}

function pageQuery(url: URL): { limit: number; offset: number } | ProblemBody {
  const names = [...url.searchParams.keys()];
  const unknown = [...new Set(names.filter((name) => name !== 'limit' && name !== 'offset'))].sort();
  if (unknown.length > 0) return invalidRequest(`Invalid fields: ${unknown.join(', ')}`);
  if (url.searchParams.getAll('limit').length > 1) return invalidRequest('Invalid fields: limit');
  if (url.searchParams.getAll('offset').length > 1) return invalidRequest('Invalid fields: offset');
  const limit = readCount(url.searchParams.get('limit') ?? undefined, 'limit', 100);
  if (typeof limit !== 'number') return limit;
  const offset = readCount(url.searchParams.get('offset') ?? undefined, 'offset', 0);
  if (typeof offset !== 'number') return offset;
  return { limit, offset };
}

function readCount(raw: string | undefined, name: 'limit' | 'offset', fallback: number): number | ProblemBody {
  if (raw === undefined) return fallback;
  if (!/^\d{1,9}$/.test(raw)) return invalidRequest(`Invalid fields: ${name}`);
  const value = Number(raw);
  if (!Number.isInteger(value)) return invalidRequest(`Invalid fields: ${name}`);
  if (name === 'limit' && (value < 1 || value > 100)) return invalidRequest('Invalid fields: limit');
  if (name === 'offset' && value < 0) return invalidRequest('Invalid fields: offset');
  return value;
}

function openEvents(
  _req: IncomingMessage,
  res: ServerResponse,
  audits: AuditService,
  organizationId: string,
  jobId: string,
): void {
  let closed = false;
  let unsubscribe = (): void => undefined;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (!res.writableEnded) res.end();
  };
  const listener: AuditListener = {
    onProgress: (progress) => writeEvent(res, 'progress', progress),
    onTerminal: (event) => {
      writeEvent(res, event.event, event.data);
      finish();
    },
  };
  const opened = audits.events(organizationId, jobId, listener);
  if (!opened.ok) {
    sendProblem(res, opened.problem);
    return;
  }
  unsubscribe = opened.body.unsubscribe;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.socket?.setNoDelay(true);
  // Headers stay buffered until the first body write. Flush them so a client
  // can observe the stream before the crawl emits progress.
  res.flushHeaders();
  if (opened.body.progress) writeEvent(res, 'progress', opened.body.progress);
  if (opened.body.terminal) {
    writeEvent(res, opened.body.terminal.event, opened.body.terminal.data);
    finish();
    return;
  }
  // A GET is complete as soon as its headers arrive, so IncomingMessage
  // 'close' is not the client leaving. The response closes when the client
  // drops the socket or when we end the stream ourselves.
  res.on('close', () => {
    if (closed) return;
    closed = true;
    unsubscribe();
  });
  res.on('error', finish);
}

function writeEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* the client can leave without stopping the crawl */
  }
}

function reply(res: ServerResponse, result: { ok: true; status: number; body: unknown } | { ok: false; problem: ProblemBody }): void {
  if (!result.ok) {
    sendProblem(res, result.problem);
    return;
  }
  sendJson(res, result.status, result.body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendProblem(res: ServerResponse, body: ProblemBody): void {
  const payload = JSON.stringify(body);
  res.writeHead(body.status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function authorized(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const presented = /^Bearer (\S+)$/.exec(header)?.[1];
  if (!presented) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(token);
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
}

function isJson(header: string | undefined): boolean {
  if (!header) return false;
  return header.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

async function readBody(req: IncomingMessage): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && Number(declared) > BODY_LIMIT) return { ok: false };
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > BODY_LIMIT) {
        req.destroy();
        return { ok: false };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

async function drain(req: IncomingMessage): Promise<void> {
  await readBody(req);
}
