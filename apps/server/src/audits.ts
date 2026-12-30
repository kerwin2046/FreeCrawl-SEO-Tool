import { existsSync } from 'node:fs';
import {
  Crawler,
  abortOutboundWaits,
  guardStartUrl,
  initHttpClient,
  inspectStartUrl,
  setOutboundPolicy,
  summarizeIssues,
  systemAddressLookupForUrl,
  NameLookupFailed,
  StartUrlRejected,
  type AddressLookup,
} from '@freecrawl/core';
import { ProjectDb } from '@freecrawl/db';
import type { CrawlConfig, CrawlProgress, CrawlSummary, CrawlUrlRow } from '@freecrawl/shared-types';
import { buildCrawlConfig, type AuditLimits } from './crawl-config.js';
import {
  busy,
  idempotencyConflict,
  internalError,
  invalidRequest,
  notFound,
  notReady,
  problem,
  upstreamUnavailable,
  type ProblemBody,
} from './problems.js';
import {
  auditPaths,
  fingerprint,
  isUuid,
  readState,
  reconcileAbandoned,
  writeState,
  CorruptState,
  type StoredAudit,
  type StoredError,
  type StoredProgress,
} from './store.js';

export interface PublicAudit {
  job_id: string;
  organization_id: string;
  state: StoredAudit['state'];
  start_url: string;
  limits: AuditLimits;
  progress: StoredProgress | null;
  summary: CrawlSummary | null;
  error: StoredError | null;
  pages_written: number;
  started_at: string;
  finished_at: string | null;
}

export interface PublicUrl {
  id: number;
  url: string;
  status_code: number | null;
  content_kind: string;
  indexability: string;
  indexability_reason: string | null;
  title: string | null;
  title_length: number | null;
  meta_description: string | null;
  meta_description_length: number | null;
  h1: string | null;
  h2_count: number;
  word_count: number | null;
  canonical: string | null;
  canonical_http: string | null;
  meta_robots: string | null;
  x_robots_tag: string | null;
  content_type: string | null;
  content_length: number | null;
  response_time_ms: number | null;
  depth: number;
  inlinks: number;
  outlinks: number;
  redirect_target: string | null;
  crawled_at: string;
  mark_color: string | null;
  note: string | null;
}

export interface IssueRow {
  severity: string;
  title: string;
  count: number;
  advice: string;
  category: string;
}

export type ServiceResult<T> = { ok: true; status: number; body: T } | { ok: false; problem: ProblemBody };

export interface CrawlHooks {
  onProgress: (progress: CrawlProgress) => void;
  onDone: (summary: CrawlSummary) => void;
  onStopped: () => void;
  onError: (message: string) => void;
}

export interface StartedCrawl {
  done: Promise<void>;
  stop: () => void;
}

export type CrawlFactory = (args: {
  projectPath: string;
  config: CrawlConfig;
  hooks: CrawlHooks;
}) => StartedCrawl;

export interface TerminalEvent {
  event: 'done' | 'stopped' | 'error';
  data: Record<string, unknown>;
}

export interface AuditListener {
  onProgress: (progress: StoredProgress) => void;
  onTerminal: (event: TerminalEvent) => void;
}

interface LiveAudit {
  record: StoredAudit;
  stop: () => void;
  listeners: Set<AuditListener>;
  timer: NodeJS.Timeout | null;
  settled: boolean;
}

const PERSIST_MS = 500;

export function armOutbound(maxRps: number): void {
  setOutboundPolicy({ guard: true, maxRps });
  initHttpClient();
}

/** Production crawl. Tests pass their own factory; this one is not selectable over HTTP. */
export function realCrawlFactory(args: {
  projectPath: string;
  config: CrawlConfig;
  hooks: CrawlHooks;
}): StartedCrawl {
  const db = new ProjectDb(args.projectPath);
  const crawler = new Crawler(args.config, db);
  crawler.on('progress', (progress: CrawlProgress) => {
    args.hooks.onProgress(progress);
  });
  crawler.on('done', (summary: CrawlSummary) => {
    args.hooks.onDone(summary);
  });
  crawler.on('stopped', () => {
    args.hooks.onStopped();
  });
  crawler.on('error', (message: string) => {
    args.hooks.onError(message);
  });
  const done = crawler.start().finally(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  return {
    done,
    stop: () => {
      abortOutboundWaits();
      crawler.stop();
    },
  };
}

function toPublic(record: StoredAudit): PublicAudit {
  return {
    job_id: record.job_id,
    organization_id: record.organization_id,
    state: record.state,
    start_url: record.start_url,
    limits: { ...record.limits },
    progress: record.progress ? { ...record.progress } : null,
    summary: record.summary,
    error: record.error ? { ...record.error } : null,
    pages_written: record.pages_written,
    started_at: record.started_at,
    finished_at: record.finished_at,
  };
}

function publicProgress(progress: CrawlProgress): StoredProgress {
  return {
    discovered: progress.discovered,
    crawled: progress.crawled,
    failed: progress.failed,
    pending: progress.pending,
    urls_per_second: progress.urlsPerSecond,
    elapsed_ms: progress.elapsedMs,
  };
}

export function sanitizeError(message: string): string {
  let text = message.replace(/\s+/g, ' ').trim();
  text = text.replace(/\/(?:home|tmp|var|Users|opt|srv)(?:\/[^\s'")\]]*)?/g, '[path]');
  text = text.replace(/\S+\.seoproject/g, '[project]');
  if (/bearer\s+\S+/i.test(text) || text.includes('wk_')) return 'interrupted';
  if (text.length > 240) text = text.slice(0, 240);
  return text || 'interrupted';
}

function terminalEvent(record: StoredAudit): TerminalEvent {
  if (record.state === 'finished') {
    return {
      event: 'done',
      data: {
        state: record.state,
        pages_written: record.pages_written,
        summary: record.summary,
        error: record.error,
      },
    };
  }
  if (record.state === 'stopped') {
    return {
      event: 'stopped',
      data: { state: record.state, pages_written: record.pages_written, error: record.error },
    };
  }
  return {
    event: 'error',
    data: { state: 'failed', error: record.error },
  };
}

function publicUrl(row: CrawlUrlRow): PublicUrl {
  return {
    id: row.id,
    url: row.url,
    status_code: row.statusCode,
    content_kind: row.contentKind,
    indexability: row.indexability,
    indexability_reason: row.indexabilityReason,
    title: row.title,
    title_length: row.titleLength,
    meta_description: row.metaDescription,
    meta_description_length: row.metaDescriptionLength,
    h1: row.h1,
    h2_count: row.h2Count,
    word_count: row.wordCount,
    canonical: row.canonical,
    canonical_http: row.canonicalHttp,
    meta_robots: row.metaRobots,
    x_robots_tag: row.xRobotsTag,
    content_type: row.contentType,
    content_length: row.contentLength,
    response_time_ms: row.responseTimeMs,
    depth: row.depth,
    inlinks: row.inlinks,
    outlinks: row.outlinks,
    redirect_target: row.redirectTarget,
    crawled_at: row.crawledAt,
    mark_color: row.markColor,
    note: row.note,
  };
}

export class AuditService {
  private gateTail: Promise<void> = Promise.resolve();
  private live: LiveAudit | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly factory: CrawlFactory,
    private readonly lookup: AddressLookup,
  ) {
    reconcileAbandoned(dataDir);
  }

  create(input: {
    organizationId: string;
    jobId: string;
    startUrl: string;
    limits: AuditLimits;
  }): Promise<ServiceResult<PublicAudit>> {
    return this.gate(async () => {
      let inspected: string;
      try {
        inspected = inspectStartUrl(input.startUrl).url;
      } catch (err) {
        if (err instanceof StartUrlRejected) return { ok: false, problem: invalidRequest('Invalid fields: start_url') };
        throw err;
      }
      const hash = fingerprint(inspected, input.limits);
      let existing: StoredAudit | null;
      try {
        existing = this.currentRecord(input.organizationId, input.jobId);
      } catch (err) {
        if (err instanceof CorruptState) return { ok: false, problem: internalError() };
        throw err;
      }
      if (existing) {
        if (existing.config_hash === hash) return { ok: true, status: 200, body: toPublic(existing) };
        return {
          ok: false,
          problem: idempotencyConflict('This job already exists with a different configuration'),
        };
      }

      let startUrl: string;
      try {
        startUrl = await guardStartUrl(input.startUrl, this.lookup);
      } catch (err) {
        if (err instanceof StartUrlRejected) return { ok: false, problem: invalidRequest('Invalid fields: start_url') };
        if (err instanceof NameLookupFailed) return { ok: false, problem: upstreamUnavailable() };
        throw err;
      }
      if (startUrl !== inspected) {
        return { ok: false, problem: invalidRequest('Invalid fields: start_url') };
      }

      if (this.live) return { ok: false, problem: busy() };

      const paths = auditPaths(this.dataDir, input.organizationId, input.jobId);
      if (existsSync(paths.projectPath)) {
        return {
          ok: false,
          problem: problem('conflict', 409, 'Conflict', 'A project file already exists for this job'),
        };
      }

      const record: StoredAudit = {
        version: 1,
        job_id: input.jobId,
        organization_id: input.organizationId,
        state: 'running',
        start_url: startUrl,
        limits: { ...input.limits },
        config_hash: hash,
        progress: null,
        summary: null,
        error: null,
        pages_written: 0,
        started_at: new Date().toISOString(),
        finished_at: null,
        pid: process.pid,
      };
      writeState(this.dataDir, record);
      const live = this.claim(record);
      try {
        armOutbound(input.limits.max_rps);
        const started = this.factory({
          projectPath: paths.projectPath,
          config: buildCrawlConfig(startUrl, input.limits),
          hooks: this.hooks(live),
        });
        live.stop = () => started.stop();
        void started.done.then(
          () => {
            if (!live.settled) this.fail(live, { code: 'interrupted', message: 'interrupted' });
          },
          (err: unknown) => {
            if (live.settled) return;
            const message = err instanceof Error ? err.message : 'interrupted';
            const sanitized = sanitizeError(message);
            this.fail(live, {
              code: sanitized === 'interrupted' ? 'interrupted' : 'crawl',
              message: sanitized,
            });
          },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : 'interrupted';
        const sanitized = sanitizeError(message);
        this.fail(live, {
          code: sanitized === 'interrupted' ? 'interrupted' : 'crawl',
          message: sanitized,
        });
      }
      return { ok: true, status: 202, body: toPublic(live.record) };
    });
  }

  get(organizationId: string, jobId: string): ServiceResult<PublicAudit> {
    if (!isUuid(organizationId) || !isUuid(jobId)) return { ok: false, problem: notFound() };
    try {
      const record = this.currentRecord(organizationId, jobId);
      if (!record) return { ok: false, problem: notFound() };
      return { ok: true, status: 200, body: toPublic(record) };
    } catch (err) {
      if (err instanceof CorruptState) return { ok: false, problem: internalError() };
      throw err;
    }
  }

  stop(organizationId: string, jobId: string): Promise<ServiceResult<PublicAudit>> {
    return this.gate(async () => {
      const current = this.get(organizationId, jobId);
      if (!current.ok) return current;
      const record = this.currentRecord(organizationId, jobId);
      if (!record) return { ok: false, problem: notFound() };
      if (record.state !== 'running' && record.state !== 'stopping') {
        return { ok: true, status: 200, body: toPublic(record) };
      }
      const owns = this.live?.record === record;
      if (!owns) {
        this.markInterrupted(record);
        return { ok: true, status: 200, body: toPublic(record) };
      }
      if (record.state === 'running') {
        record.state = 'stopping';
        writeState(this.dataDir, record);
        this.live?.stop();
      }
      const after = this.currentRecord(organizationId, jobId) ?? record;
      return { ok: true, status: 200, body: toPublic(after) };
    });
  }

  issues(organizationId: string, jobId: string): ServiceResult<{ issues: IssueRow[] }> {
    const ready = this.ready(organizationId, jobId);
    if (!ready.ok) return ready;
    const paths = auditPaths(this.dataDir, organizationId, jobId);
    if (!existsSync(paths.projectPath)) return { ok: true, status: 200, body: { issues: [] } };
    const db = new ProjectDb(paths.projectPath, { readOnly: true });
    try {
      // Overview counts are computed from URL columns. `urls_issues` stays
      // empty after a crawl, so it is not the source of this list.
      const issues = summarizeIssues(db.getOverviewCounts()).map((issue) => ({
        severity: issue.severity,
        title: issue.title,
        count: issue.count,
        advice: issue.advice,
        category: issue.category,
      }));
      return { ok: true, status: 200, body: { issues } };
    } finally {
      db.close();
    }
  }

  urls(
    organizationId: string,
    jobId: string,
    limit: number,
    offset: number,
  ): ServiceResult<{ urls: PublicUrl[]; total: number; limit: number; offset: number }> {
    const ready = this.ready(organizationId, jobId);
    if (!ready.ok) return ready;
    const paths = auditPaths(this.dataDir, organizationId, jobId);
    if (!existsSync(paths.projectPath)) {
      return { ok: true, status: 200, body: { urls: [], total: 0, limit, offset } };
    }
    const db = new ProjectDb(paths.projectPath, { readOnly: true });
    try {
      const page = db.queryUrls({ limit, offset, sortBy: 'id', sortDir: 'asc' });
      return {
        ok: true,
        status: 200,
        body: { urls: page.rows.map(publicUrl), total: page.total, limit, offset },
      };
    } finally {
      db.close();
    }
  }

  events(
    organizationId: string,
    jobId: string,
    listener: AuditListener,
  ): ServiceResult<{
    progress: StoredProgress | null;
    terminal: TerminalEvent | null;
    unsubscribe: () => void;
  }> {
    const current = this.get(organizationId, jobId);
    if (!current.ok) return current;
    const record = this.currentRecord(organizationId, jobId);
    if (!record) return { ok: false, problem: notFound() };
    const live = this.live?.record === record ? this.live : null;
    if (live && !live.settled) live.listeners.add(listener);
    const terminal = record.state === 'running' || record.state === 'stopping' ? null : terminalEvent(record);
    return {
      ok: true,
      status: 200,
      body: {
        progress: record.progress,
        terminal,
        unsubscribe: () => {
          live?.listeners.delete(listener);
        },
      },
    };
  }

  private ready(organizationId: string, jobId: string): ServiceResult<true> {
    const current = this.get(organizationId, jobId);
    if (!current.ok) return current;
    if (current.body.state === 'running' || current.body.state === 'stopping') {
      return { ok: false, problem: notReady() };
    }
    return { ok: true, status: 200, body: true };
  }

  private currentRecord(organizationId: string, jobId: string): StoredAudit | null {
    if (
      this.live &&
      this.live.record.organization_id === organizationId &&
      this.live.record.job_id === jobId
    ) {
      return this.live.record;
    }
    return readState(this.dataDir, organizationId, jobId);
  }

  private claim(record: StoredAudit): LiveAudit {
    const live: LiveAudit = {
      record,
      stop: () => undefined,
      listeners: new Set(),
      timer: null,
      settled: false,
    };
    this.live = live;
    return live;
  }

  private hooks(live: LiveAudit): CrawlHooks {
    return {
      onProgress: (progress) => {
        if (live.settled) return;
        live.record.progress = publicProgress(progress);
        live.record.pages_written = progress.crawled;
        this.armPersist(live);
        for (const listener of [...live.listeners]) listener.onProgress(live.record.progress);
      },
      onDone: (summary) => {
        live.record.summary = summary;
        live.record.pages_written = summary.total;
        this.settle(live, 'finished');
      },
      onStopped: () => {
        this.settle(live, 'stopped');
      },
      onError: (message) => {
        if (live.settled) return;
        const sanitized = sanitizeError(message);
        live.record.error = {
          code: sanitized === 'interrupted' ? 'interrupted' : 'crawl',
          message: sanitized,
        };
        this.armPersist(live);
      },
    };
  }

  private settle(live: LiveAudit, state: 'finished' | 'stopped' | 'failed'): void {
    if (live.settled) return;
    live.settled = true;
    live.record.state = state;
    live.record.finished_at = new Date().toISOString();
    live.record.pid = null;
    this.refreshPages(live.record);
    this.persistNow(live);
    const event = terminalEvent(live.record);
    for (const listener of [...live.listeners]) listener.onTerminal(event);
    live.listeners.clear();
    if (this.live === live) this.live = null;
  }

  private fail(live: LiveAudit, error: StoredError): void {
    live.record.error = error;
    this.settle(live, 'failed');
  }

  private markInterrupted(record: StoredAudit): void {
    record.state = 'failed';
    record.error = { code: 'interrupted', message: 'interrupted' };
    record.finished_at = new Date().toISOString();
    record.pid = null;
    writeState(this.dataDir, record);
  }

  private refreshPages(record: StoredAudit): void {
    const paths = auditPaths(this.dataDir, record.organization_id, record.job_id);
    if (!existsSync(paths.projectPath)) return;
    try {
      const db = new ProjectDb(paths.projectPath, { readOnly: true });
      try {
        record.pages_written = db.getSummary().total;
      } finally {
        db.close();
      }
    } catch {
      /* keep the in-memory progress count */
    }
  }

  private armPersist(live: LiveAudit): void {
    if (live.timer || live.settled) return;
    live.timer = setTimeout(() => {
      live.timer = null;
      if (live.settled) return;
      try {
        writeState(this.dataDir, live.record);
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : '';
        if (code !== 'ENOENT') throw err;
      }
    }, PERSIST_MS);
    live.timer.unref();
  }

  private persistNow(live: LiveAudit): void {
    if (live.timer) {
      clearTimeout(live.timer);
      live.timer = null;
    }
    writeState(this.dataDir, live.record);
  }

  private gate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gateTail.then(fn, fn);
    this.gateTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
