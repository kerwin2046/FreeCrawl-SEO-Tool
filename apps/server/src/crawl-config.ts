import { DEFAULT_CRAWL_CONFIG, type CrawlConfig } from '@freecrawl/shared-types';

export interface AuditLimits {
  max_depth: number;
  max_urls: number;
  max_concurrency: number;
  max_rps: number;
}

export const LIMIT_DEFAULTS: AuditLimits = {
  max_depth: 2,
  max_urls: 200,
  max_concurrency: 4,
  max_rps: 2,
};

/**
 * Copy the FreeCrawl defaults, then override only the locked first-version
 * table. Callers cannot change these values; out-of-range numbers are
 * rejected before this function runs and are not clamped.
 */
export function buildCrawlConfig(startUrl: string, limits: AuditLimits): CrawlConfig {
  return {
    ...DEFAULT_CRAWL_CONFIG,
    mode: 'spider',
    startUrl,
    scope: 'subdomain',
    crawlExternal: false,
    respectRobotsTxt: true,
    respectCrawlDelay: false,
    followRedirects: true,
    maxRedirects: 5,
    maxDepth: limits.max_depth,
    maxUrls: limits.max_urls,
    maxConcurrency: limits.max_concurrency,
    maxRps: limits.max_rps,
    crawlDelayMs: 200,
    renderingMode: 'text',
    userAgent: 'AXONSEO/0.1',
    acceptLanguage: 'en',
    checkImages: false,
    checkCss: false,
    checkJs: false,
    probeImageSizes: false,
    probeTlsCerts: false,
    probeManifestJson: false,
    probeSocialImages: false,
    probeMobileParity: false,
    probePdfMetadata: false,
    storeBodySnapshots: true,
    bodySnapshotMaxBytes: 1_048_576,
    webhookUrl: '',
    auth: { type: 'none' },
    formLogin: { enabled: false, steps: [] },
    proxyUrl: '',
    proxyProfiles: [],
    proxyProfileActive: '',
    customHeaders: {},
    pauseOnHostUnresponsive: false,
    deviceMode: 'desktop',
  };
}
