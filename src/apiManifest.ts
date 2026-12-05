/**
 * API manifest: the declarative description of one API host that the hosted
 * raidr API manifest turns into tools. One manifest per API host.
 */
import type { Usefulness } from './usefulness.js';

/** A loose JSON Schema (draft 7 or 2020-12) value. */
export type JsonSchema = Record<string, unknown>;

/** A JSON Schema whose root is an object; API tool inputs must be this shape. */
export interface JsonSchemaObject {
  type: 'object';
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  description?: string;
  [key: string]: unknown;
}

/**
 * How the caller's upstream credential reaches the API.
 * - `bearer`: `Authorization: <tokenPrefix><token>` (prefix defaults to `Bearer `)
 * - `header`: `<headerName>: <tokenPrefix><token>`
 * - `cookie`: `Cookie: <cookieName>=<token>`
 * - `query`: `?<queryName>=<token>` (for provider API keys)
 * - `none`: the API needs no credential
 */
export type ApiManifestAuthStyle =
  'bearer' | 'header' | 'cookie' | 'query' | 'none';

/**
 * Credential placement for one API host. raidr stores no credentials: the
 * caller supplies one per UTCP connection. The zod schema requires the
 * placement name for header, cookie and query styles.
 */
export interface ApiManifestAuth {
  style: ApiManifestAuthStyle;
  /** An API key is supplied by the user, rather than captured by signing in. */
  credentialType?: 'api_key';
  /** Required when style is `header`. */
  headerName?: string;
  /** Required when style is `cookie`. */
  cookieName?: string;
  /** Required when style is `query`. */
  queryName?: string;
  /**
   * Text placed before the token; defaults to `Bearer ` for bearer and empty
   * for header. Ignored for cookie.
   */
  tokenPrefix?: string;
  /**
   * Where the user obtains the credential — the provider's key/signup page or
   * API documentation. Set by the indexer from the source it parsed, so an app
   * can link the user straight to it. Only meaningful with `credentialType`.
   * An http(s) URL with no credentials, query or hash.
   */
  keyUrl?: string;
}

/** Methods a tool may use upstream. GET never carries a body. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Maps a tool's input fields onto one HTTP request. Every field named here
 * (path placeholder, query key, header key, body field) must exist in the
 * tool's `inputSchema.properties`; `apiManifestToolSchema` enforces that.
 */
export interface ApiManifestToolRequest {
  method: HttpMethod;
  /**
   * Path relative to the manifest `baseUrl`, with `{param}` placeholders.
   * Must start with `/` and must not start with `//`, contain `://` or contain
   * a backslash: any of those could move the request, and the caller's token,
   * off `apiHost`.
   */
  pathTemplate: string;
  /**
   * Input field name → query parameter name. raidr_api appends one parameter
   * per element for array values and skips undefined or null values.
   */
  query?: Record<string, string>;
  /**
   * Body encoding for non-GET requests; null or absent means no body.
   * Exception: raidr_api still sends a JSON body when this is absent but
   * `bodyFields` is non-empty.
   */
  body?: 'json' | 'form' | null;
  /** Input fields sent in the body. Defaults to every field not used by the path, query or headers. */
  bodyFields?: string[];
  /** Input field name → request header name. */
  headers?: Record<string, string>;
  /**
   * Input field whose value is sent as the whole body, whatever its JSON
   * shape (an array, a string). Replaces `bodyFields` when set.
   */
  bodyArg?: string;
  /** Headers with fixed values sent on every call of this tool (after the manifest's). */
  staticHeaders?: Record<string, string>;
}

/** Optional description of what the upstream returns; informational only. */
export interface ApiManifestToolResponseHints {
  contentType?: string;
  description?: string;
  example?: unknown;
}

/** Where the tool came from in the capture, so a reviewer can check it. */
export interface ApiManifestToolEvidence {
  /** `METHOD /path/{template}` as produced by raidr_processor's endpointKey. */
  endpointKey: string;
  calls: number;
  /** Prettified chunk file that contains the call site, when one was found. */
  chunk?: string;
}

/** One API tool: a JSON Schema input plus the HTTP request it maps onto. */
export interface ApiManifestTool {
  /** Unique within the manifest; `^[a-z][a-z0-9_]{1,63}$`. */
  name: string;
  description: string;
  /** Served to UTCP clients as-is; raidr_api does not convert it to zod. */
  inputSchema: JsonSchemaObject;
  request: ApiManifestToolRequest;
  responseHints?: ApiManifestToolResponseHints;
  evidence?: ApiManifestToolEvidence;
  /** Coarse heuristic signal of likely end-user usefulness; see {@link Usefulness}. */
  usefulness?: Usefulness;
}

/** Provenance of a manifest: which capture bundle and crawler produced it. */
export interface ApiManifestSource {
  bundleName: string;
  crawlerVersion: string;
  /** Who or what turned the analysis into this manifest. */
  analyzedBy?: string;
  capturedAt?: string;
}

/**
 * The full description of one API host. Fields are camelCase because this is
 * a document stored whole in a JSONB column, not a database row.
 */
/** A site's detected locale: content language(s) and served region(s). */
export interface SiteLocale {
  /** Content languages, best effort (BCP-47 primary subtags, e.g. `es`, `en`). */
  languages: string[];
  /** ISO-3166 alpha-2 regions the site serves; empty means global/unknown. */
  regions: string[];
  /**
   * True when language must not gate relevance: the site advertises several
   * languages, or its API takes a language parameter, so it serves whatever
   * language is asked and only its region matters.
   */
  languageFlexible: boolean;
}

export interface ApiManifest {
  /** Always `API_MANIFEST_SCHEMA_VERSION`; the schema rejects anything else. */
  schemaVersion: 1;
  /**
   * Primary key, e.g. `api.example.com` (a port is allowed). The schema
   * requires it to equal the host of `baseUrl`.
   */
  apiHost: string;
  /**
   * Origin every `pathTemplate` is relative to, e.g. `https://api.example.com`.
   * May include a base path (`https://h/v1`); must be http(s) with no
   * credentials, query or hash.
   */
  baseUrl: string;
  /** Sites observed calling this API. */
  siteOrigins: string[];
  title: string;
  description: string;
  auth: ApiManifestAuth;
  /**
   * Non-secret headers every upstream call needs, e.g. a client version.
   * Anyone can read a manifest, so never put a credential here.
   */
  staticHeaders?: Record<string, string>;
  tools: ApiManifestTool[];
  /**
   * What the site behind this API is about, as lowercase slugs
   * (`recipes`, `cooking`, `banking`). Lets apps pick servers by intent.
   */
  labels?: string[];
  /**
   * The site's locale, detected from its home page and host URL. Language and
   * region can disagree (a Spanish-language site serving only the US). For
   * routing, region is the primary signal; language is used only when the site
   * is not `languageFlexible`.
   */
  locale?: SiteLocale;
  /** Crawler-assigned; bumps when the content changes. */
  version: string;
  /** ISO 8601 timestamp. */
  generatedAt: string;
  source: ApiManifestSource;
}
