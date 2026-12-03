/**
 * Portable mapping from an API tool call to the upstream HTTP request, plus
 * the guards that keep a caller's token on the manifest's API host.
 *
 * Pure code with no `URL`, `URLSearchParams`, `Headers`, `Request`, DNS or
 * Node imports, so it runs the same in raidr_api, a browser and React Native
 * (whose built-in `URL` is incomplete). It mirrors raidr_api's
 * `src/mcp/upstream.ts` (`buildUpstreamRequest` / `applyAuth`) and the
 * literal-address checks of `src/mcp/guard.ts`. There is no DNS lookup here:
 * a device cannot resolve names before `fetch` does, so only literal IPs and
 * internal names are refused.
 */
import type {
  HttpMethod,
  ApiManifestAuth,
  ApiManifest,
  ApiManifestTool,
} from './apiManifest.js';
import type { UtcpAuth, UtcpHttpCallTemplate, UtcpTool } from './utcp.js';
import { extractPathParams, fillPathTemplate } from './paths.js';

/** Most bytes of an upstream response body a caller should keep (1 MB, raidr_api's default). */
export const MAX_UPSTREAM_BYTES = 1_000_000;

/**
 * The tool arguments cannot form a valid request (missing path param, path
 * off the API host). Its message is safe to show to the model.
 */
export class ApiManifestToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiManifestToolInputError';
  }
}

/** Thrown by {@link assertSafeUpstream} when a request must not be sent. */
export class UpstreamBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamBlockedError';
  }
}

/** A plain description of one upstream request; hand it to any `fetch`. */
export interface UpstreamRequest {
  url: string;
  method: HttpMethod;
  /** Header names as given; at most one entry per name, compared case-insensitively. */
  headers: Record<string, string>;
  /** Present only when the request carries a body. */
  body?: string;
}

/** The parts of an absolute http(s) URL this module needs. */
export interface ParsedHttpUrl {
  protocol: 'http' | 'https';
  /** Lowercase hostname plus `:port` when the port is not the default. */
  host: string;
  /** Lowercase hostname; IPv6 keeps its brackets (`[::1]`). */
  hostname: string;
  port: string;
  /** Path without query or hash; `/` when empty. */
  path: string;
  /** Without the leading `?`; empty when there is none. */
  query: string;
  hash: string;
  hasCredentials: boolean;
}

const URL_RE = /^(https?):\/\/([^/?#\\]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i;

/**
 * Split an absolute http(s) URL without the `URL` class. Returns null for
 * anything else (other schemes, relative URLs, backslashes in the authority).
 */
export function parseHttpUrl(url: string): ParsedHttpUrl | null {
  const match = URL_RE.exec(url.trim());
  if (!match) return null;
  const protocol = match[1]!.toLowerCase() as 'http' | 'https';
  let authority = match[2]!;
  const hasCredentials = authority.includes('@');
  if (hasCredentials)
    authority = authority.slice(authority.lastIndexOf('@') + 1);
  authority = authority.toLowerCase();
  let hostname: string;
  let port = '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) return null;
    hostname = authority.slice(0, end + 1);
    const rest = authority.slice(end + 1);
    if (rest) {
      if (!/^:\d*$/.test(rest)) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
      port = authority.slice(colon + 1);
      if (!/^\d*$/.test(port)) return null;
      hostname = authority.slice(0, colon);
    } else {
      hostname = authority;
    }
  }
  hostname = hostname.replace(/\.$/, '');
  if (!hostname) return null;
  if (
    (protocol === 'https' && port === '443') ||
    (protocol === 'http' && port === '80')
  )
    port = '';
  return {
    protocol,
    host: port ? `${hostname}:${port}` : hostname,
    hostname,
    port,
    path: match[3] || '/',
    query: match[4] ?? '',
    hash: match[5] ?? '',
    hasCredentials,
  };
}

/** Set a header, replacing any entry whose name differs only in case. */
function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
  headers[name] = value;
}

/**
 * Place the caller's token per the manifest auth style, in place. No token,
 * or style `none`, sets nothing. Replaces any same-named header added
 * earlier; the fallbacks for a missing headerName/cookieName only matter for
 * manifests that skipped schema validation.
 */
export function applyAuth(
  headers: Record<string, string>,
  auth: ApiManifestAuth,
  token: string | undefined
): void {
  if (!token || auth.style === 'none') return;
  if (auth.style === 'bearer') {
    setHeader(
      headers,
      'Authorization',
      `${auth.tokenPrefix ?? 'Bearer '}${token}`
    );
  } else if (auth.style === 'header') {
    setHeader(
      headers,
      auth.headerName ?? 'Authorization',
      `${auth.tokenPrefix ?? ''}${token}`
    );
  } else if (auth.style === 'cookie') {
    setHeader(headers, 'Cookie', `${auth.cookieName ?? 'session'}=${token}`);
  }
}

/** Strings pass through; everything else is JSON-encoded (numbers, booleans, objects). */
function valueToString(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** `application/x-www-form-urlencoded` encoding, byte-for-byte what `URLSearchParams` produces. */
function formEncode(text: string): string {
  return encodeURIComponent(text)
    .replace(
      /[!'()~]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    )
    .replace(/%20/g, '+');
}

function encodePairs(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${formEncode(k)}=${formEncode(v)}`).join('&');
}

/**
 * The User-Agent every API tool call sends: desktop Chrome on macOS. Sites
 * answer the API calls their own web pages make, and some refuse anything
 * that does not look like a browser (Vivid Seats returns 404 without it).
 */
export const CHROME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

/**
 * Map one tool call onto a plain request description, with no I/O.
 *
 * Same order and rules as raidr_api: path (placeholders filled with
 * `encodeURIComponent`) → URL on `baseUrl` (refused unless it stays on
 * `apiHost`) → query → static headers (manifest, then tool) → mapped headers
 * → body → auth last. A body is sent for non-GET methods when `request.body`
 * is set, or when `bodyFields` is non-empty (then as JSON unless `body` is
 * `form`). Default body fields are all arguments not consumed by path, query
 * or headers. With `bodyArg`, that one argument is the whole body.
 *
 * @throws ApiManifestToolInputError when a path param is missing or the URL leaves `apiHost`.
 */
export function buildUpstreamRequest(
  manifest: ApiManifest,
  tool: ApiManifestTool,
  args: Record<string, unknown>,
  token: string | undefined
): UpstreamRequest {
  const { request } = tool;
  const pathParams = extractPathParams(request.pathTemplate);
  let path: string;
  try {
    path = fillPathTemplate(request.pathTemplate, args);
  } catch (error) {
    throw new ApiManifestToolInputError(
      error instanceof Error ? error.message : String(error)
    );
  }
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('://') ||
    path.includes('\\')
  ) {
    throw new ApiManifestToolInputError(
      `Path "${path}" is not a path on ${manifest.apiHost}`
    );
  }
  const base = parseHttpUrl(manifest.baseUrl);
  if (!base || base.hasCredentials || base.query || base.hash) {
    throw new ApiManifestToolInputError(
      `Manifest baseUrl ${manifest.baseUrl} is not a plain http(s) URL`
    );
  }
  if (base.host !== manifest.apiHost.toLowerCase()) {
    throw new ApiManifestToolInputError(
      `Resolved URL ${base.protocol}://${base.host} is not on ${manifest.apiHost}`
    );
  }
  const hashAt = path.indexOf('#');
  if (hashAt >= 0) path = path.slice(0, hashAt);
  const queryAt = path.indexOf('?');
  const templateQuery = queryAt >= 0 ? path.slice(queryAt + 1) : '';
  if (queryAt >= 0) path = path.slice(0, queryAt);
  const basePath = base.path.replace(/\/+$/, '');
  const used = new Set<string>(pathParams);

  const pairs: Array<[string, string]> = [];
  for (const [field, param] of Object.entries(request.query ?? {})) {
    used.add(field);
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) pairs.push([param, valueToString(item)]);
    } else {
      for (let i = pairs.length - 1; i >= 0; i--)
        if (pairs[i]![0] === param) pairs.splice(i, 1);
      pairs.push([param, valueToString(value)]);
    }
  }
  // The credential is supplied separately from tool arguments. Remove any
  // caller-controlled value for the reserved query name before inserting it.
  if (manifest.auth.style === 'query' && manifest.auth.queryName) {
    const name = manifest.auth.queryName;
    for (let i = pairs.length - 1; i >= 0; i--)
      if (pairs[i]![0] === name) pairs.splice(i, 1);
    if (token) pairs.push([name, token]);
  }
  const safeTemplateQuery =
    manifest.auth.style === 'query' && manifest.auth.queryName
      ? templateQuery
          .split('&')
          .filter((part) => {
            try {
              return (
                decodeURIComponent(part.split('=')[0]!.replace(/\+/g, ' ')) !==
                manifest.auth.queryName
              );
            } catch {
              return true;
            }
          })
          .join('&')
      : templateQuery;
  const query = [safeTemplateQuery, encodePairs(pairs)]
    .filter(Boolean)
    .join('&');
  const url = `${base.protocol}://${base.host}${basePath}${path}${query ? `?${query}` : ''}`;

  const headers: Record<string, string> = {
    // Some sites (Vivid Seats behind Akamai) refuse a request without a
    // browser's User-Agent; a manifest or tool header still overrides it.
    'User-Agent': CHROME_USER_AGENT,
    Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
    // The site's own page, as its frontend sends: keys borrowed from a site
    // (a Google Maps key on meetup.com) only answer requests from it.
    ...(manifest.siteOrigins?.[0]
      ? { Referer: `${manifest.siteOrigins[0].replace(/\/+$/, '')}/` }
      : {}),
  };
  for (const [name, value] of Object.entries({
    ...manifest.staticHeaders,
    ...request.staticHeaders,
  })) {
    setHeader(headers, name, value);
  }
  for (const [field, headerName] of Object.entries(request.headers ?? {})) {
    used.add(field);
    const value = args[field];
    if (value !== undefined && value !== null)
      setHeader(headers, headerName, valueToString(value));
  }

  let body: string | undefined;
  const encode = (payload: unknown, asForm: boolean) => {
    if (asForm) {
      body = encodePairs(
        Object.entries(payload as Record<string, unknown>).map(([k, v]) => [
          k,
          valueToString(v),
        ])
      );
      setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    } else {
      body = JSON.stringify(payload);
      setHeader(headers, 'Content-Type', 'application/json');
    }
  };
  const wantsBody =
    request.method !== 'GET' &&
    request.body !== null &&
    request.body !== undefined;
  if (request.method !== 'GET' && request.bodyArg) {
    const value = args[request.bodyArg];
    if (value !== undefined) {
      encode(
        value,
        request.body === 'form' && !!value && typeof value === 'object'
      );
    }
  } else if (
    wantsBody ||
    (request.method !== 'GET' &&
      request.bodyFields &&
      request.bodyFields.length > 0)
  ) {
    const bodyFields =
      request.bodyFields ?? Object.keys(args).filter((k) => !used.has(k));
    const payload: Record<string, unknown> = {};
    for (const field of bodyFields) {
      if (args[field] !== undefined) payload[field] = args[field];
    }
    encode(payload, request.body === 'form');
  }

  applyAuth(headers, manifest.auth, token);

  return {
    url,
    method: request.method,
    headers,
    ...(body !== undefined ? { body } : {}),
  };
}

/**
 * Place a UTCP api_key credential into a request being built. `${VAR}`
 * placeholders in the api_key value are replaced with `secret` (the caller's
 * own credential); as with {@link applyAuth}, an api_key with no secret sets
 * nothing. Mutates `headers`/`query` in place.
 *
 * Only `api_key` is handled — the only auth raidr projects into a manual.
 * `basic`/`oauth2` throw (a UTCP client, not this pure mapper, would handle
 * those: basic needs base64 and oauth2 needs a token exchange).
 */
function applyUtcpAuth(
  headers: Record<string, string>,
  query: Array<[string, string]>,
  auth: UtcpAuth | null | undefined,
  secret: string | undefined
): void {
  if (!auth) return;
  if (auth.auth_type === 'api_key') {
    if (!secret) return;
    const value = auth.api_key.replace(/\$\{[^}]*\}/g, secret);
    if (auth.location === 'header') setHeader(headers, auth.var_name, value);
    else if (auth.location === 'query') query.push([auth.var_name, value]);
    else if (auth.location === 'cookie')
      setHeader(headers, 'Cookie', `${auth.var_name}=${value}`);
    return;
  }
  throw new ApiManifestToolInputError(
    `UTCP auth_type "${(auth as { auth_type: string }).auth_type}" is not supported by buildUtcpRequest`
  );
}

/**
 * Execute a UTCP HTTP call template into the same {@link UpstreamRequest} shape
 * as {@link buildUpstreamRequest}, so a caller can run a raidr-projected manual
 * and reproduce the request the hosted API manifest would have made.
 *
 * UTCP's HTTP argument routing: `{param}` in the URL ← an input of that name
 * (URL-encoded); the input named by `body_field` is the whole body, or each
 * input in `body_fields` is one top-level property of the body; inputs in
 * `header_fields` are headers (header name == input name); every other input is
 * a query parameter (arrays repeat). `${VAR}` in the auth value is replaced with
 * `options.secret` (the caller's own credential).
 *
 * Only the HTTP transport and api_key/basic auth are handled (what raidr emits).
 * @throws ApiManifestToolInputError for a non-HTTP template, a missing path parameter,
 *   or an unsupported auth type (e.g. oauth2, which needs a token exchange).
 */
export function buildUtcpRequest(
  tool: UtcpTool,
  args: Record<string, unknown>,
  options: { secret?: string } = {}
): UpstreamRequest {
  if (tool.tool_call_template.call_template_type !== 'http') {
    throw new ApiManifestToolInputError(
      `tool "${tool.name}" is not an HTTP call template`
    );
  }
  const http = tool.tool_call_template as UtcpHttpCallTemplate;
  const headerFields = new Set(http.header_fields ?? []);
  const bodyField = http.body_field ?? undefined;
  const bodyFields = new Set(http.body_fields ?? []);
  const pathParams = new Set(extractPathParams(http.url));

  let url: string;
  try {
    url = fillPathTemplate(http.url, args);
  } catch (error) {
    throw new ApiManifestToolInputError(
      error instanceof Error ? error.message : String(error)
    );
  }

  // Static headers, then dynamic header_fields (case-insensitive set).
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(http.headers ?? {})) {
    setHeader(headers, name, value);
  }
  for (const name of headerFields) {
    const value = args[name];
    if (value !== undefined && value !== null)
      setHeader(headers, name, valueToString(value));
  }

  // Preserve any static query already on the URL; split hash/query off.
  const hashAt = url.indexOf('#');
  if (hashAt >= 0) url = url.slice(0, hashAt);
  const queryAt = url.indexOf('?');
  const staticQuery = queryAt >= 0 ? url.slice(queryAt + 1) : '';
  if (queryAt >= 0) url = url.slice(0, queryAt);

  // Every remaining input becomes a query parameter; arrays repeat.
  const pairs: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(args)) {
    if (
      pathParams.has(name) ||
      headerFields.has(name) ||
      bodyFields.has(name) ||
      name === bodyField
    )
      continue;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) pairs.push([name, valueToString(item)]);
    } else {
      pairs.push([name, valueToString(value)]);
    }
  }

  const asForm = (http.content_type ?? '').includes('x-www-form-urlencoded');

  // Body. Either one whole-body input (`body_field`), or several named inputs
  // (`body_fields`) each a top-level property; JSON or form per content_type.
  let body: string | undefined;
  if (bodyField !== undefined) {
    const value = args[bodyField];
    if (value !== undefined && value !== null) {
      if (asForm && typeof value === 'object') {
        body = encodePairs(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            k,
            valueToString(v),
          ])
        );
        setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
      } else {
        body = JSON.stringify(value);
        setHeader(
          headers,
          'Content-Type',
          http.content_type ?? 'application/json'
        );
      }
    }
  } else if (bodyFields.size > 0) {
    const payload: Record<string, unknown> = {};
    for (const name of bodyFields) {
      const value = args[name];
      if (value !== undefined && value !== null) payload[name] = value;
    }
    if (asForm) {
      body = encodePairs(
        Object.entries(payload).map(([k, v]) => [k, valueToString(v)])
      );
      setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    } else {
      body = JSON.stringify(payload);
      setHeader(
        headers,
        'Content-Type',
        http.content_type ?? 'application/json'
      );
    }
  }

  applyUtcpAuth(headers, pairs, http.auth, options.secret);

  const query = [staticQuery, encodePairs(pairs)].filter(Boolean).join('&');
  return {
    url: `${url}${query ? `?${query}` : ''}`,
    method: http.http_method,
    headers,
    ...(body !== undefined ? { body } : {}),
  };
}

const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** IPv4 CIDRs refused: `[network, prefix length]` (same list as raidr_api's guard). */
const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function ipv4ToInt(ip: string): number {
  return (
    ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0
  );
}

/**
 * Loopback, private, link-local, CGNAT, multicast and reserved addresses.
 * Accepts a bare address or a bracketed IPv6 one; a hostname returns false.
 */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').toLowerCase();
  if (IPV4_RE.test(bare)) {
    const value = ipv4ToInt(bare);
    return PRIVATE_V4.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (value & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (bare.includes(':') && /^[0-9a-f:.]+$/.test(bare)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return (
      bare === '::' ||
      bare === '::1' ||
      /^0*:0*:0*:0*:0*:0*:0*:0*1?$/.test(bare) ||
      bare.startsWith('::ffff:') ||
      bare.startsWith('fc') ||
      bare.startsWith('fd') ||
      bare.startsWith('fe8') ||
      bare.startsWith('fe9') ||
      bare.startsWith('fea') ||
      bare.startsWith('feb') ||
      bare.startsWith('ff')
    );
  }
  return false;
}

/** Names that only resolve inside a private network. */
const INTERNAL_NAME_RE =
  /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa)$/i;

/**
 * A numeric host that is not a dotted quad (`2130706433`, `0x7f.1`, `127.1`):
 * WHATWG URL parsers turn these into IPv4 addresses, so they are refused.
 */
const NUMERIC_HOST_RE = /^(0x[0-9a-f]*|\d+)(\.(0x[0-9a-f]*|\d+)){0,3}\.?$/i;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface SafeUpstreamOptions {
  /**
   * Development only: allow `http://` and loopback for `localhost`,
   * `127.0.0.1` and `[::1]`. Never set in a release build.
   */
  allowLocalhost?: boolean;
}

/**
 * Refuse a request URL before any token is sent with it. It must be
 * `https://` (plain http only for loopback with `allowLocalhost`), carry no
 * credentials, and its host must equal the host of the manifest `baseUrl`
 * (and `apiHost`). Literal private, loopback and link-local addresses,
 * ambiguous numeric hosts and internal names are refused. No DNS is done.
 *
 * @throws UpstreamBlockedError
 */
export function assertSafeUpstream(
  url: string,
  manifest: Pick<ApiManifest, 'apiHost' | 'baseUrl'>,
  options: SafeUpstreamOptions = {}
): void {
  const target = parseHttpUrl(url);
  if (!target) throw new UpstreamBlockedError(`${url} is not an http(s) URL`);
  if (target.hasCredentials)
    throw new UpstreamBlockedError('URLs with credentials are refused');
  const base = parseHttpUrl(manifest.baseUrl);
  if (!base || target.host !== base.host || target.protocol !== base.protocol)
    throw new UpstreamBlockedError(
      `${target.host} is not the manifest's host (${base?.host ?? manifest.baseUrl})`
    );
  if (target.host !== manifest.apiHost.toLowerCase())
    throw new UpstreamBlockedError(`${target.host} is not ${manifest.apiHost}`);
  const devLoopback =
    options.allowLocalhost === true && LOOPBACK_HOSTS.has(target.hostname);
  if (devLoopback) return;
  if (target.protocol !== 'https')
    throw new UpstreamBlockedError(`${target.host} must use https`);
  const bare = target.hostname.replace(/^\[|\]$/g, '');
  if (INTERNAL_NAME_RE.test(bare))
    throw new UpstreamBlockedError(`${target.hostname} is an internal name`);
  if (isPrivateAddress(bare))
    throw new UpstreamBlockedError(`${target.hostname} is a private address`);
  if (!IPV4_RE.test(bare) && NUMERIC_HOST_RE.test(bare))
    throw new UpstreamBlockedError(
      `${target.hostname} is an ambiguous numeric host`
    );
}
