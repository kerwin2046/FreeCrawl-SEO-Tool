import { BlockList, isIP } from 'node:net';

/**
 * Address policy for the AXON FreeCrawl service.
 *
 * Matches `address_blocked` in AXON `apps/api/app/scrape/fetch.py` on
 * Python 3.12: private, loopback, link-local, unspecified, and multicast
 * are refused; an IPv4-mapped IPv6 address is judged as its IPv4 address;
 * `198.18.0.0/15` stays reachable because this host's resolver places
 * public names there.
 *
 * `100.64.0.0/10` (RFC 6598 shared space) is also refused. Python 3.12
 * `is_private` does not include it, and FreeCrawl's `isPrivateHost` does
 * not either. The service must not treat that gap as permission to connect.
 */

const V4_EXCEPTIONS = new Set(['192.0.0.9', '192.0.0.10']);

const benchmark = new BlockList();
benchmark.addSubnet('198.18.0.0', 15, 'ipv4');

const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.0.170', 31],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(address, prefix, 'ipv4');
}
blockedV4.addAddress('255.255.255.255', 'ipv4');

const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ['::1', 128],
  ['::', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedV6.addSubnet(address, prefix, 'ipv6');
}

const allowedV6 = new BlockList();
for (const [address, prefix] of [
  ['2001:1::1', 128],
  ['2001:1::2', 128],
  ['2001:3::', 32],
  ['2001:4:112::', 48],
  ['2001:20::', 28],
  ['2001:30::', 28],
] as const) {
  allowedV6.addSubnet(address, prefix, 'ipv6');
}

export class AddressRejected extends Error {
  readonly code = 'EADDRBLOCKED';
  constructor() {
    super('outbound address is not allowed');
    this.name = 'AddressRejected';
  }
}

export class StartUrlRejected extends Error {
  readonly code = 'invalid_request';
  constructor() {
    super('Invalid fields: start_url');
    this.name = 'StartUrlRejected';
  }
}

export class NameLookupFailed extends Error {
  readonly code = 'upstream_unavailable';
  constructor() {
    super('fetch');
    this.name = 'NameLookupFailed';
  }
}

function parseIPv4(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function formatIPv4(value: number): string {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join('.');
}

/** Eight hextets, or null when `address` is not an IPv6 literal. */
function expandIPv6(address: string): number[] | null {
  let text = address.trim().toLowerCase();
  if (text.includes('%') || text.includes(':::')) return null;
  const dotted = text.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted?.[1] && dotted[2]) {
    const v4 = parseIPv4(dotted[2]);
    if (v4 == null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    text = `${dotted[1]}${high}:${low}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const groups = side.split(':');
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** IPv4 embedded in `::ffff:0:0/96`, including the dotted form. */
export function ipv4Mapped(address: string): string | null {
  if (isIP(address) === 4) return null;
  const groups = expandIPv6(address);
  if (!groups || groups.length !== 8) return null;
  for (let i = 0; i < 5; i += 1) {
    if (groups[i] !== 0) return null;
  }
  if (groups[5] !== 0xffff) return null;
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return formatIPv4(((high << 16) | low) >>> 0);
}

export function addressBlocked(address: string): boolean {
  if (typeof address !== 'string') return true;
  const trimmed = address.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.includes('%')) return true;
  const mapped = ipv4Mapped(trimmed);
  if (mapped) return addressBlocked(mapped);
  if (isIP(trimmed) === 4) {
    if (V4_EXCEPTIONS.has(trimmed)) return false;
    if (benchmark.check(trimmed, 'ipv4')) return false;
    return blockedV4.check(trimmed, 'ipv4');
  }
  if (isIP(trimmed) === 6) {
    const folded = trimmed.toLowerCase();
    if (allowedV6.check(folded, 'ipv6')) return false;
    return blockedV6.check(folded, 'ipv6');
  }
  return true;
}

/**
 * Pick the address that will actually be connected.
 * Every answer must be allowed. A mixed public/private result is refused,
 * so a later answer cannot be used after the check.
 */
export function choosePinnedAddress(addresses: readonly string[]): string {
  if (addresses.length === 0 || addresses.some((item) => addressBlocked(item))) {
    throw new AddressRejected();
  }
  const pinned = addresses.map((item) => ipv4Mapped(item) ?? item);
  const v4 = pinned.find((item) => isIP(item) === 4);
  const chosen = v4 ?? pinned[0];
  if (!chosen || isIP(chosen) === 0) throw new AddressRejected();
  return chosen;
}

export interface InspectedStartUrl {
  url: string;
  hostname: string;
  port: number;
  literalAddress: boolean;
}

/** Syntax half of the start-URL guard. Does not resolve a name. */
export function inspectStartUrl(raw: string): InspectedStartUrl {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    throw new StartUrlRejected();
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new StartUrlRejected();
  }
  if (parsed.username || parsed.password) throw new StartUrlRejected();
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new StartUrlRejected();
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname || /^\d+$/.test(hostname)) throw new StartUrlRejected();
  const literalAddress = isIP(hostname) !== 0;
  if (literalAddress && addressBlocked(hostname)) throw new StartUrlRejected();
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  return { url: parsed.href, hostname, port, literalAddress };
}

export type AddressLookup = (hostname: string, port: number) => Promise<string[]>;

/**
 * Resolve once, then refuse when any returned address is blocked.
 * The caller connects to `choosePinnedAddress` of this same list and
 * must not resolve the name again.
 */
export async function guardStartUrl(raw: string, lookup: AddressLookup): Promise<string> {
  const inspected = inspectStartUrl(raw);
  if (inspected.literalAddress) return inspected.url;
  let addresses: string[];
  try {
    addresses = await lookup(inspected.hostname, inspected.port);
  } catch {
    throw new NameLookupFailed();
  }
  try {
    choosePinnedAddress(addresses);
  } catch (err) {
    if (err instanceof AddressRejected) throw new StartUrlRejected();
    throw new NameLookupFailed();
  }
  return inspected.url;
}
