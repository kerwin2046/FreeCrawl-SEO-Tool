import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CrawlSummary } from '@freecrawl/shared-types';
import type { AuditLimits } from './crawl-config.js';

/** Lowercase canonical UUID. Uppercase and URN forms are a different id. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type AuditState = 'running' | 'stopping' | 'finished' | 'stopped' | 'failed';

export interface StoredProgress {
  discovered: number;
  crawled: number;
  failed: number;
  pending: number;
  urls_per_second: number;
  elapsed_ms: number;
}

export interface StoredError {
  code: string;
  message: string;
}

/**
 * On-disk audit record. The data directory and the project path are derived
 * from the ids; they are not stored here.
 */
export interface StoredAudit {
  version: 1;
  job_id: string;
  organization_id: string;
  state: AuditState;
  start_url: string;
  limits: AuditLimits;
  config_hash: string;
  progress: StoredProgress | null;
  summary: CrawlSummary | null;
  error: StoredError | null;
  pages_written: number;
  started_at: string;
  finished_at: string | null;
  pid: number | null;
}

export class CorruptState extends Error {
  constructor() {
    super('corrupt state');
    this.name = 'CorruptState';
  }
}

export class PathRejected extends Error {
  constructor() {
    super('path rejected');
    this.name = 'PathRejected';
  }
}

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function fingerprint(startUrl: string, limits: AuditLimits): string {
  const payload = JSON.stringify({
    start_url: startUrl,
    max_depth: limits.max_depth,
    max_urls: limits.max_urls,
    max_concurrency: limits.max_concurrency,
    max_rps: limits.max_rps,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function auditPaths(
  dataDir: string,
  organizationId: string,
  jobId: string,
): { dir: string; projectPath: string; statePath: string } {
  if (!isUuid(organizationId) || !isUuid(jobId)) throw new PathRejected();
  const root = path.resolve(dataDir);
  const dir = path.resolve(root, organizationId);
  const projectPath = path.resolve(dir, `${jobId}.seoproject`);
  const statePath = path.resolve(dir, `${jobId}.state.json`);
  for (const target of [dir, projectPath, statePath]) {
    if (!inside(root, target)) throw new PathRejected();
  }
  return { dir, projectPath, statePath };
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLimits(value: unknown): value is AuditLimits {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.max_depth) &&
    Number.isInteger(value.max_urls) &&
    Number.isInteger(value.max_concurrency) &&
    Number.isInteger(value.max_rps)
  );
}

function isProgress(value: unknown): value is StoredProgress {
  if (!isRecord(value)) return false;
  return (
    typeof value.discovered === 'number' &&
    typeof value.crawled === 'number' &&
    typeof value.failed === 'number' &&
    typeof value.pending === 'number' &&
    typeof value.urls_per_second === 'number' &&
    typeof value.elapsed_ms === 'number'
  );
}

function isSummary(value: unknown): value is CrawlSummary {
  if (!isRecord(value)) return false;
  return typeof value.total === 'number' && isRecord(value.byStatus);
}

function isError(value: unknown): value is StoredError {
  if (!isRecord(value)) return false;
  return typeof value.code === 'string' && typeof value.message === 'string';
}

const STATES = new Set<AuditState>(['running', 'stopping', 'finished', 'stopped', 'failed']);

function parseStored(raw: unknown, organizationId: string, jobId: string): StoredAudit {
  if (!isRecord(raw)) throw new CorruptState();
  if (raw.version !== 1) throw new CorruptState();
  if (raw.job_id !== jobId || raw.organization_id !== organizationId) throw new CorruptState();
  if (typeof raw.state !== 'string' || !STATES.has(raw.state as AuditState)) throw new CorruptState();
  if (typeof raw.start_url !== 'string' || typeof raw.config_hash !== 'string') throw new CorruptState();
  if (!isLimits(raw.limits)) throw new CorruptState();
  if (raw.progress !== null && !isProgress(raw.progress)) throw new CorruptState();
  if (raw.summary !== null && !isSummary(raw.summary)) throw new CorruptState();
  if (raw.error !== null && !isError(raw.error)) throw new CorruptState();
  if (typeof raw.pages_written !== 'number' || typeof raw.started_at !== 'string') throw new CorruptState();
  if (raw.finished_at !== null && typeof raw.finished_at !== 'string') throw new CorruptState();
  if (raw.pid !== null && typeof raw.pid !== 'number') throw new CorruptState();
  return {
    version: 1,
    job_id: jobId,
    organization_id: organizationId,
    state: raw.state as AuditState,
    start_url: raw.start_url,
    limits: raw.limits,
    config_hash: raw.config_hash,
    progress: raw.progress,
    summary: raw.summary,
    error: raw.error,
    pages_written: raw.pages_written,
    started_at: raw.started_at,
    finished_at: raw.finished_at,
    pid: raw.pid,
  };
}

export function readState(dataDir: string, organizationId: string, jobId: string): StoredAudit | null {
  const { statePath } = auditPaths(dataDir, organizationId, jobId);
  if (!existsSync(statePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
  } catch {
    throw new CorruptState();
  }
  return parseStored(parsed, organizationId, jobId);
}

export function writeState(dataDir: string, record: StoredAudit): void {
  const { dir, statePath } = auditPaths(dataDir, record.organization_id, record.job_id);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${record.job_id}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  try {
    renameSync(tmp, statePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the rename error is the one to surface */
    }
    throw err;
  }
}

/**
 * A process restart does not own whatever crawl wrote `running` or
 * `stopping`. Mark those failed and leave them readable. Never start them
 * again. A live pid is not enough: this process did not launch that crawl.
 */
export function reconcileAbandoned(dataDir: string): void {
  const root = path.resolve(dataDir);
  mkdirSync(root, { recursive: true });
  let entries: { name: string; isDirectory(): boolean }[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isUuid(entry.name)) continue;
    const dir = path.resolve(root, entry.name);
    if (!inside(root, dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith('.state.json')) continue;
      const jobId = name.slice(0, -'.state.json'.length);
      if (!isUuid(jobId)) continue;
      let record: StoredAudit;
      try {
        const found = readState(root, entry.name, jobId);
        if (!found) continue;
        record = found;
      } catch {
        continue;
      }
      if (record.state !== 'running' && record.state !== 'stopping') continue;
      record.state = 'failed';
      record.error = { code: 'interrupted', message: 'interrupted' };
      record.finished_at = new Date().toISOString();
      record.pid = null;
      try {
        writeState(root, record);
      } catch {
        /* leave the previous file if the rewrite fails */
      }
    }
  }
}
