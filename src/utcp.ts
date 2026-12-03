/**
 * UTCP ("Universal Tool Calling Protocol") manual types.
 *
 * raidr serves one manual per API host, projected from the stored
 * {@link ApiManifest} (see raidr_api `src/utcp/project.ts`). A manual describes
 * how to call the upstream API directly; the caller — not raidr — makes the
 * request, so the credential never transits raidr.
 *
 * Pinned against UTCP v1.x (all wire names snake_case):
 * https://github.com/universal-tool-calling-protocol/utcp-specification
 * The tool's call template is `tool_call_template`; its transport discriminator
 * is `call_template_type`; auth's discriminator is `auth_type`. A core manual is
 * exactly `{ utcp_version, manual_version, tools }` — it has no name/description
 * field, so provider identity lives in the catalog (summaries), not here.
 *
 * raidr only ever EMITS manuals and only the HTTP transport with
 * api_key/basic/oauth2 auth. The other transports in the spec are represented
 * by the permissive {@link UtcpCallTemplateBase} so a reader is not misled into
 * thinking raidr produces them.
 */
import type { JsonSchema } from './apiManifest.js';

/**
 * The UTCP library/spec semver this projection targets. Free-form per the spec
 * (it is the implementation version, not literally "1.1"); do not hard-validate.
 */
export const UTCP_VERSION = '1.0.1';

/** Where an api_key credential is placed in the request. */
export type UtcpAuthLocation = 'header' | 'query' | 'cookie';

/**
 * `api_key` auth: one value carried in a header, query parameter or cookie.
 * `api_key` is the value to send and may use `${VAR}` injection for the
 * caller's own secret, e.g. `Bearer ${API_KEY}`.
 */
export interface UtcpApiKeyAuth {
  auth_type: 'api_key';
  api_key: string;
  /** Name of the header, query parameter or cookie that carries the value. */
  var_name: string;
  location: UtcpAuthLocation;
}

/** HTTP Basic auth. */
export interface UtcpBasicAuth {
  auth_type: 'basic';
  username: string;
  password: string;
}

/** OAuth2 client-credentials auth. */
export interface UtcpOAuth2Auth {
  auth_type: 'oauth2';
  token_url: string;
  client_id: string;
  client_secret: string;
  scope?: string | null;
}

export type UtcpAuth = UtcpApiKeyAuth | UtcpBasicAuth | UtcpOAuth2Auth;

/** Methods a projected HTTP tool can use. */
export type UtcpHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Fields shared by every call template. */
export interface UtcpCallTemplateBase {
  /** A human name for the template; raidr sets the API tool name. */
  name?: string;
  /** Transport discriminator, e.g. `http`, `sse`, `cli`, `websocket`, `mcp`. */
  call_template_type: string;
  auth?: UtcpAuth | null;
  /**
   * v1.1: communication protocols a client may use for this template. Unset or
   * empty means "only this template's own type"; absence is valid on v1.0.
   */
  allowed_communication_protocols?: string[] | null;
}

/**
 * HTTP call template. UTCP's own argument routing — which this projection
 * targets exactly:
 * - `{param}` in `url` is filled from a tool input of that name (URL-encoded);
 * - the input named by `body_field` becomes the whole request body;
 * - inputs listed in `body_fields` each become one top-level property of the
 *   request body (so a multi-field JSON body is filled from top-level inputs,
 *   not one wrapper object — easier for a model to populate correctly);
 * - inputs listed in `header_fields` are sent as headers (header name == input name);
 * - every other input becomes a query parameter (query name == input name).
 *
 * `body_field` (one whole-body input) and `body_fields` (named body properties)
 * are mutually exclusive; a template uses at most one.
 */
export interface UtcpHttpCallTemplate extends UtcpCallTemplateBase {
  call_template_type: 'http';
  http_method: UtcpHttpMethod;
  /** Absolute upstream URL; `{param}` path placeholders match tool inputs. */
  url: string;
  content_type?: string;
  /** Static headers sent on every call (fixed values, not caller input). */
  headers?: Record<string, string> | null;
  /** Tool input whose value is sent as the whole request body. */
  body_field?: string | null;
  /** Tool inputs that each become one top-level property of the request body. */
  body_fields?: string[] | null;
  /** Tool inputs sent as request headers; the header name equals the input name. */
  header_fields?: string[] | null;
}

/** Any call template raidr may carry; HTTP is the only one it projects. */
export type UtcpCallTemplate = UtcpHttpCallTemplate | UtcpCallTemplateBase;

/** One UTCP tool: a JSON-Schema input/output pair plus how to call it. */
export interface UtcpTool {
  /** Convention `provider.tool_name`; raidr uses `<apiHostSlug>.<apiManifestToolName>`. */
  name: string;
  description: string;
  /** Raw JSON Schema of the inputs (an object schema). */
  inputs: JsonSchema;
  /** Raw JSON Schema of the output; `{}` (any) when unknown. */
  outputs: JsonSchema;
  tags: string[];
  average_response_size?: number | null;
  tool_call_template: UtcpCallTemplate;
}

/** A UTCP manual: the full call surface of one provider (one API host). */
export interface UtcpManual {
  /** UTCP library/spec semver, e.g. {@link UTCP_VERSION}. */
  utcp_version: string;
  /** Provider-chosen manual version; raidr uses the manifest `version`. */
  manual_version: string;
  tools: UtcpTool[];
}

/**
 * One entry in raidr's UTCP discovery catalog: a public summary of a provider
 * plus the URL of its (gated) full manual. The catalog is a raidr convenience
 * for finding manuals; the call surface stays behind `manual_url`.
 */
export interface UtcpManualRef {
  apiHost: string;
  title: string;
  description: string;
  /** Number of tools the manual exposes. */
  tool_count: number;
  /** Path to the full manual: `GET /api/v1/apis/:apiHost/utcp`. */
  manual_url: string;
}
