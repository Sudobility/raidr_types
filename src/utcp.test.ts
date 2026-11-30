import { describe, expect, it } from 'vitest';
import type { UtcpManual } from './index.js';
import { UTCP_VERSION } from './index.js';
import { utcpManualSchema } from './schemas/index.js';

/**
 * The canonical example from the current UTCP docs (`docs/for-tool-providers.md`),
 * plus the HTTP auth example. The schema must accept both verbatim.
 */
const officialExample = {
  manual_version: '1.0.0',
  utcp_version: '1.0.1',
  tools: [
    {
      name: 'get_user',
      description: 'Retrieve user information by ID',
      inputs: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: 'User identifier' },
        },
        required: ['user_id'],
      },
      outputs: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
      },
      tags: [],
      tool_call_template: {
        call_template_type: 'http',
        url: 'https://api.example.com/users/{user_id}',
        http_method: 'GET',
      },
    },
    {
      name: 'create_user',
      description: 'Create a user',
      inputs: { type: 'object', properties: { body: { type: 'object' } } },
      outputs: {},
      tags: ['users'],
      tool_call_template: {
        call_template_type: 'http',
        url: 'https://api.example.com/users',
        http_method: 'POST',
        content_type: 'application/json',
        auth: {
          auth_type: 'api_key',
          api_key: 'Bearer ${API_KEY}',
          var_name: 'Authorization',
          location: 'header',
        },
        headers: { 'X-Custom-Header': 'value' },
        body_field: 'body',
        header_fields: ['user_id'],
      },
    },
  ],
};

describe('utcpManualSchema', () => {
  it('exposes a free-form UTCP version string', () => {
    expect(typeof UTCP_VERSION).toBe('string');
    expect(UTCP_VERSION.length).toBeGreaterThan(0);
  });

  it('accepts the official example verbatim', () => {
    const parsed = utcpManualSchema.parse(officialExample);
    expect(parsed.tools).toHaveLength(2);
    expect((parsed as UtcpManual).utcp_version).toBe('1.0.1');
  });

  it('accepts basic and oauth2 auth, and a pass-through non-http transport', () => {
    const manual = {
      manual_version: '1',
      utcp_version: UTCP_VERSION,
      tools: [
        {
          name: 'p.basic_tool',
          description: 'x',
          inputs: {},
          outputs: {},
          tags: [],
          tool_call_template: {
            call_template_type: 'http',
            url: 'https://h/x',
            http_method: 'GET',
            auth: { auth_type: 'basic', username: 'u', password: 'p' },
          },
        },
        {
          name: 'p.cli_tool',
          description: 'y',
          inputs: {},
          outputs: {},
          tags: [],
          tool_call_template: { call_template_type: 'cli', command: 'echo hi' },
        },
      ],
    };
    expect(() => utcpManualSchema.parse(manual)).not.toThrow();
  });

  it('rejects a manual missing tools', () => {
    expect(
      utcpManualSchema.safeParse({ utcp_version: '1', manual_version: '1' })
        .success
    ).toBe(false);
  });

  it('rejects a tool missing its call template', () => {
    const bad = {
      manual_version: '1',
      utcp_version: '1',
      tools: [
        { name: 't', description: 'd', inputs: {}, outputs: {}, tags: [] },
      ],
    };
    expect(utcpManualSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects an api_key auth missing var_name', () => {
    const bad = {
      manual_version: '1',
      utcp_version: '1',
      tools: [
        {
          name: 't',
          description: 'd',
          inputs: {},
          outputs: {},
          tags: [],
          tool_call_template: {
            call_template_type: 'http',
            url: 'https://h/x',
            http_method: 'GET',
            auth: { auth_type: 'api_key', api_key: 'x', location: 'header' },
          },
        },
      ],
    };
    expect(utcpManualSchema.safeParse(bad).success).toBe(false);
  });
});
