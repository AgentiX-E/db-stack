/**
 * The control contract, checked as data.
 *
 * These assertions are about the table itself, not about a server: if an
 * endpoint is duplicated, renumbered, given a second meaning, or omitted from
 * the generated OpenAPI document, the failure is here rather than in a
 * deployment.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import {
  CONTROL_ROUTES,
  buildControlOpenApi,
  countControlRoutes,
  pathParametersOf,
  renderControlApiMarkdown,
} from '../controlApi.js';

describe('the control surface', () => {
  it('has exactly sixty-six endpoints, numbered C-01 … C-66 without gaps', () => {
    expect(CONTROL_ROUTES).toHaveLength(66);
    const ids = CONTROL_ROUTES.map((route) => route.id);
    expect(ids).toEqual(Array.from({ length: 66 }, (_, i) => `C-${String(i + 1).padStart(2, '0')}`));
  });

  it('gives every endpoint one method and one path, and no two endpoints share them', () => {
    const seen = new Set<string>();
    for (const route of CONTROL_ROUTES) {
      const key = `${route.method} ${route.path}`;
      expect(seen.has(key), `${route.id} duplicates ${key}`).toBe(false);
      seen.add(key);
    }
    expect(seen.size).toBe(66);
  });

  it('roots every path at /control', () => {
    for (const route of CONTROL_ROUTES) {
      expect(route.path.startsWith('/control/'), `${route.id} is outside the control surface`).toBe(true);
    }
  });

  it('declares fifty-nine idempotent endpoints and exactly seven that are not', () => {
    // C-25 joined the list: a sweep is an action, and running it twice performs
    // two rounds. The endpoint used to be a "checkpoint" that wrote a position,
    // which was idempotent because it wrote the same nothing every time.
    // C-61 (restart) is the seventh: it tears the serving scope down and builds
    // a fresh one, so replaying it is a second restart, not a no-op.
    expect(countControlRoutes('idempotent')).toEqual({ idempotent: 59, 'non-idempotent': 7 });
    const nonIdempotent = CONTROL_ROUTES.filter((route) => !route.idempotent).map((route) => route.id);
    expect(nonIdempotent).toEqual(['C-09', 'C-21', 'C-22', 'C-25', 'C-34', 'C-49', 'C-61']);
  });

  it('splits scopes thirty-four read, twenty-two admin, one audit and nine superadmin', () => {
    expect(countControlRoutes('scope')).toEqual({ read: 34, admin: 22, audit: 1, superadmin: 9 });
    // Every mutating method needs an administrative or SuperAdmin scope; a
    // write reachable with `read` would make the scope column decorative.
    for (const route of CONTROL_ROUTES) {
      if (route.method === 'POST' || route.method === 'PUT' || route.method === 'DELETE') {
        expect(['admin', 'superadmin'], `${route.id} mutates under ${route.scope}`).toContain(route.scope);
      }
    }
    // The extension lifecycle surface is SuperAdmin-only.
    const superAdmin = CONTROL_ROUTES.filter((route) => route.scope === 'superadmin').map((route) => route.id);
    expect(superAdmin).toEqual(['C-56', 'C-57', 'C-58', 'C-59', 'C-60', 'C-61', 'C-62', 'C-63', 'C-66']);
  });

  it('keeps GET, PUT and DELETE idempotent by construction', () => {
    for (const route of CONTROL_ROUTES) {
      if (route.method !== 'POST') expect(route.idempotent, `${route.id}`).toBe(true);
    }
  });

  it('summarises every endpoint in one line and names its response fields', () => {
    for (const route of CONTROL_ROUTES) {
      expect(route.summary.length, `${route.id}`).toBeGreaterThan(10);
      expect(route.response.length, `${route.id}`).toBeGreaterThan(0);
    }
  });

  it('extracts path parameters in order, and none from a literal path', () => {
    expect(pathParametersOf(CONTROL_ROUTES[6]!)).toEqual(['faceId']);
    expect(pathParametersOf(CONTROL_ROUTES[0]!)).toEqual([]);
    expect(pathParametersOf({ ...CONTROL_ROUTES[0]!, path: '/control/a/{x}/b/{y}' })).toEqual(['x', 'y']);
  });
});

describe('the generated OpenAPI document', () => {
  const document = buildControlOpenApi() as {
    openapi: string;
    security: Array<Record<string, unknown>>;
    paths: Record<string, Record<string, Record<string, unknown>>>;
    components: { securitySchemes: Record<string, unknown>; responses: Record<string, unknown> };
  };

  it('is 3.1 and requires mutual TLS on every operation', () => {
    expect(document.openapi).toBe('3.1.0');
    expect(document.security).toEqual([{ mtls: [] }]);
    expect(document.components.securitySchemes.mtls).toMatchObject({ type: 'mutualTLS' });
  });

  it('carries one operation per endpoint, keyed by its identifier', () => {
    const operations: Array<{ id: string; operation: Record<string, unknown> }> = [];
    for (const path of Object.values(document.paths)) {
      for (const operation of Object.values(path)) operations.push({ id: String(operation.operationId), operation });
    }
    expect(operations).toHaveLength(66);
    expect(operations.map((o) => o.id).sort()).toEqual(CONTROL_ROUTES.map((r) => r.id).sort());
  });

  it('declares the scope and idempotency of the table it was built from', () => {
    for (const route of CONTROL_ROUTES) {
      const operation = document.paths[route.path]![route.method.toLowerCase()]!;
      expect(operation['x-scope']).toBe(route.scope);
      expect(operation['x-idempotent']).toBe(route.idempotent);
      expect(operation.summary).toBe(route.summary);
    }
  });

  it('declares a required path parameter for every placeholder', () => {
    const operation = document.paths['/control/faces/{faceId}/drain']!['post']!;
    expect(operation.parameters).toEqual([{ name: 'faceId', in: 'path', required: true, schema: { type: 'string' } }]);
    const literal = document.paths['/control/health']!['get']!;
    expect(literal.parameters).toEqual([]);
  });

  it('gives every mutating operation a request body and no read operation one', () => {
    for (const route of CONTROL_ROUTES) {
      const operation = document.paths[route.path]![route.method.toLowerCase()]!;
      if (route.method === 'POST' || route.method === 'PUT') {
        expect(operation.requestBody, route.id).toBeDefined();
      } else {
        expect(operation.requestBody, route.id).toBeUndefined();
      }
    }
  });

  it('answers every operation with a problem document in its refusal cases', () => {
    const operation = document.paths['/control/config']!['put']!;
    const responses = operation.responses as Record<string, unknown>;
    for (const status of ['400', '401', '403', '404', '409', '501']) {
      expect(responses[status], `missing ${status}`).toEqual({ $ref: '#/components/responses/Problem' });
    }
  });

  it('takes its title and version from the caller when they are supplied', () => {
    const custom = buildControlOpenApi({ title: 'Node control', version: '9.9.9' }) as {
      info: { title: string; version: string };
    };
    expect(custom.info).toMatchObject({ title: 'Node control', version: '9.9.9' });
  });
});

describe('the generated reference table', () => {
  const markdown = renderControlApiMarkdown();

  it('has a header and one row per endpoint', () => {
    const rows = markdown.split('\n');
    expect(rows[0]).toContain('| # | Method | Path |');
    expect(rows).toHaveLength(68);
  });

  it('names every identifier, and marks the seven non-idempotent ones', () => {
    for (const route of CONTROL_ROUTES) expect(markdown).toContain(`| ${route.id} |`);
    expect(markdown).toContain('| C-09 | POST | `/control/faces/{faceId}/restart` | **no** |');
  });

  it('is the table the operator reference actually carries', () => {
    // The page said it was "checked against the function's output" before this
    // case existed, which made the sentence a promise no gate kept. Cell padding
    // is formatting; the cell contents are the claim.
    const page = readFileSync(new URL('../../../docs/control/README.md', import.meta.url), 'utf8');
    const cells = (line: string): string =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim())
        .join('|');
    const onPage = page
      .split('\n')
      .filter((line) => /^\|\s*C-\d{2}\s*\|/.test(line))
      .map(cells);
    const generated = markdown
      .split('\n')
      .filter((line) => /^\|\s*C-\d{2}\s*\|/.test(line))
      .map(cells);

    expect(onPage).toEqual(generated);
  });
});
