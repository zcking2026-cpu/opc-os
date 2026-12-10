import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import { CORE_COMMAND_NAMES } from '../../packages/domain/src/index.js';

const REPO_ROOT = resolve(process.cwd());
const SERVER_SRC_DIR = join(REPO_ROOT, 'apps/server/src');
const OPENAPI_PATH = join(REPO_ROOT, 'docs/api/OPENAPI.yaml');
const ADR0044_PATH = join(REPO_ROOT, 'docs/adr/ADR-0044-api-authorization-and-route-mapping.md');

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface ParsedLine {
  readonly lineNo: number;
  readonly indent: number;
  readonly content: string;
}

function parseYamlScalar(raw: string): YamlValue {
  const trimmed = raw.trim();
  if (trimmed === 'null' || trimmed === '~') {
    return null;
  }
  if (trimmed === 'true') {
    return true;
  }
  if (trimmed === 'false') {
    return false;
  }
  if (trimmed === '{}') {
    return {};
  }
  if (trimmed === '[]') {
    return [];
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) {
      return [];
    }
    const items: YamlValue[] = [];
    let current = '';
    let inQuote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (inQuote !== null) {
        current += ch;
        if (ch === inQuote && inner[i - 1] !== '\\') {
          inQuote = null;
        }
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
        current += ch;
      } else if (ch === ',') {
        items.push(parseYamlScalar(current));
        current = '';
      } else {
        current += ch;
      }
    }
    items.push(parseYamlScalar(current));
    return items;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

function splitYamlKeyValue(content: string, lineNo: number): { readonly key: string; readonly rest: string } | null {
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    if (inQuote !== null) {
      if (ch === inQuote && content[i - 1] !== '\\') {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === ':' && (i + 1 === content.length || content[i + 1] === ' ')) {
      const rawKey = content.slice(0, i).trim();
      const key = String(parseYamlScalar(rawKey));
      if (key.length === 0) {
        throw new Error(`Empty YAML key at line ${lineNo}`);
      }
      const rest = content.slice(i + 1).trim();
      return { key, rest };
    }
  }
  return null;
}

/**
 * Deterministic strict indentation-based YAML parser for OpenAPI 3.1.0 contract validation.
 * Rejects tabs, malformed blocks, and duplicate keys within the same mapping level.
 */
function parseStrictYaml(source: string): Record<string, YamlValue> {
  const rawLines = source.split(/\r?\n/);
  const lines: ParsedLine[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    if (raw.includes('\t')) {
      throw new Error(`Tab character forbidden in YAML at line ${i + 1}`);
    }
    const stripped = raw.trim();
    if (stripped.length === 0 || stripped.startsWith('#')) {
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    lines.push({ lineNo: i + 1, indent, content: stripped });
  }

  let cursor = 0;

  function parseFoldedScalar(parentIndent: number): string {
    const parts: string[] = [];
    while (cursor < lines.length && lines[cursor]!.indent > parentIndent) {
      parts.push(lines[cursor]!.content);
      cursor += 1;
    }
    return parts.join(' ');
  }

  function parseBlock(expectedIndent: number): YamlValue {
    if (cursor >= lines.length) {
      return {};
    }
    const first = lines[cursor]!;
    if (first.indent < expectedIndent) {
      return {};
    }
    if (first.content.startsWith('- ') || first.content === '-') {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent: number): YamlValue[] {
    const arr: YamlValue[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent < seqIndent) {
        break;
      }
      if (line.indent > seqIndent) {
        throw new Error(`Unexpected sequence indentation at line ${line.lineNo}`);
      }
      if (!(line.content.startsWith('- ') || line.content === '-')) {
        break;
      }
      const afterDash = line.content.slice(1).trim();
      cursor += 1;
      if (afterDash.length === 0) {
        if (cursor < lines.length && lines[cursor]!.indent > seqIndent) {
          arr.push(parseBlock(lines[cursor]!.indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const inlineKv = splitYamlKeyValue(afterDash, line.lineNo);
      if (inlineKv !== null) {
        const obj: Record<string, YamlValue> = {};
        const itemKeyIndent = seqIndent + 2;
        if (inlineKv.rest === '>-' || inlineKv.rest === '>') {
          obj[inlineKv.key] = parseFoldedScalar(itemKeyIndent);
        } else if (inlineKv.rest.length === 0) {
          if (cursor < lines.length && lines[cursor]!.indent > itemKeyIndent) {
            obj[inlineKv.key] = parseBlock(lines[cursor]!.indent);
          } else {
            obj[inlineKv.key] = null;
          }
        } else {
          obj[inlineKv.key] = parseYamlScalar(inlineKv.rest);
        }

        while (cursor < lines.length && lines[cursor]!.indent === itemKeyIndent) {
          const propLine = lines[cursor]!;
          const propKv = splitYamlKeyValue(propLine.content, propLine.lineNo);
          if (propKv === null) {
            throw new Error(`Expected mapping key in sequence item at line ${propLine.lineNo}`);
          }
          if (Object.hasOwn(obj, propKv.key)) {
            throw new Error(`Duplicate YAML key "${propKv.key}" at line ${propLine.lineNo}`);
          }
          cursor += 1;
          if (propKv.rest === '>-' || propKv.rest === '>') {
            obj[propKv.key] = parseFoldedScalar(itemKeyIndent);
          } else if (propKv.rest.length === 0) {
            if (cursor < lines.length && lines[cursor]!.indent > itemKeyIndent) {
              obj[propKv.key] = parseBlock(lines[cursor]!.indent);
            } else {
              obj[propKv.key] = null;
            }
          } else {
            obj[propKv.key] = parseYamlScalar(propKv.rest);
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(afterDash));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent: number): Record<string, YamlValue> {
    const obj: Record<string, YamlValue> = {};
    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent < mapIndent) {
        break;
      }
      if (line.indent > mapIndent) {
        throw new Error(`Unexpected mapping indentation at line ${line.lineNo}`);
      }
      if (line.content.startsWith('- ') || line.content === '-') {
        break;
      }
      const kv = splitYamlKeyValue(line.content, line.lineNo);
      if (kv === null) {
        throw new Error(`Invalid YAML mapping entry at line ${line.lineNo}: ${line.content}`);
      }
      if (Object.hasOwn(obj, kv.key)) {
        throw new Error(`Duplicate YAML key "${kv.key}" at line ${line.lineNo}`);
      }
      cursor += 1;
      if (kv.rest === '>-' || kv.rest === '>') {
        obj[kv.key] = parseFoldedScalar(mapIndent);
      } else if (kv.rest.length === 0) {
        if (cursor < lines.length && lines[cursor]!.indent > mapIndent) {
          obj[kv.key] = parseBlock(lines[cursor]!.indent);
        } else {
          obj[kv.key] = null;
        }
      } else {
        obj[kv.key] = parseYamlScalar(kv.rest);
      }
    }
    return obj;
  }

  const root = parseBlock(0);
  if (cursor !== lines.length) {
    throw new Error(`Unparsed trailing YAML at line ${lines[cursor]!.lineNo}`);
  }
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    throw new Error('OpenAPI YAML root must be a mapping');
  }
  return root;
}

function fastifyToOpenApiPath(fastifyPath: string): string {
  return fastifyPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

interface ExtractedRoute {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly fastifyPath: string;
  readonly openApiPath: string;
  readonly routeKey: string;
}

function extractStaticRoutesFromServerSource(): readonly ExtractedRoute[] {
  const routeFiles = readdirSync(SERVER_SRC_DIR)
    .filter((f) => f.includes('route') && f.endsWith('.ts'))
    .sort();
  expect(routeFiles).toHaveLength(10);

  const routes: ExtractedRoute[] = [];

  for (const file of routeFiles) {
    const src = readFileSync(join(SERVER_SRC_DIR, file), 'utf8');
    // Extract dynamic loop targets in org-routes.ts (`terminalManifestRoutes = [['deprecate', ...], ...]`)
    const terminalActions: string[] = [];
    const terminalBlock = src.match(/terminalManifestRoutes[\s\S]*?=\s*\[([\s\S]*?)\];/);
    if (terminalBlock !== null) {
      for (const actionMatch of terminalBlock[1]!.matchAll(/\[\s*'([a-z]+)'\s*,/g)) {
        terminalActions.push(actionMatch[1]!);
      }
    }

    const re = /\b(?:app|uploadScope)\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/g;
    for (const match of src.matchAll(re)) {
      const method = match[1]!.toUpperCase() as ExtractedRoute['method'];
      const rawPath = match[3]!;
      if (rawPath.includes('${actionPath}')) {
        expect(terminalActions.length).toBeGreaterThan(0);
        for (const action of terminalActions) {
          const fastifyPath = rawPath.replace('${actionPath}', action);
          const openApiPath = fastifyToOpenApiPath(fastifyPath);
          routes.push({
            method,
            fastifyPath,
            openApiPath,
            routeKey: `${method} ${openApiPath}`,
          });
        }
      } else {
        const openApiPath = fastifyToOpenApiPath(rawPath);
        routes.push({
          method,
          fastifyPath: rawPath,
          openApiPath,
          routeKey: `${method} ${openApiPath}`,
        });
      }
    }
  }

  return routes.sort((a, b) => (a.routeKey < b.routeKey ? -1 : a.routeKey > b.routeKey ? 1 : 0));
}

async function verifyLiveFastifyRoutes(expected: readonly ExtractedRoute[]): Promise<void> {
  const app = createOpcServer({ pool: {} as never });
  await app.ready();
  try {
    for (const route of expected) {
      expect(
        app.hasRoute({ method: route.method, url: route.fastifyPath }),
        `Live Fastify server missing route ${route.method} ${route.fastifyPath}`,
      ).toBe(true);
    }

    // Verify exact total runtime route count from Fastify's own route tree (excluding auto-generated HEAD routes)
    const tree = app.printRoutes({ commonPrefix: false });
    let liveMethodCount = 0;
    for (const line of tree.split(/\r?\n/)) {
      const m = line.match(/\(([A-Z,\s]+)\)\s*$/);
      if (m === null) {
        continue;
      }
      for (const method of m[1]!.split(',').map((s) => s.trim())) {
        if (method === 'GET' || method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
          liveMethodCount += 1;
        }
      }
    }
    expect(liveMethodCount).toBe(expected.length);
  } finally {
    await app.close();
  }
}

function isPlainObject(value: YamlValue | undefined): value is Record<string, YamlValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('BLK-E02 Contract Proof: OpenAPI 3.1.0 (228 Routes) & ADR-0044 Option A Verification', () => {
  it('1. Enforces exact 1:1 set equality between all 228 live Fastify routes (static & runtime) and docs/api/OPENAPI.yaml', async () => {
    expect(existsSync(OPENAPI_PATH)).toBe(true);
    const rawYaml = readFileSync(OPENAPI_PATH, 'utf8');
    const spec = parseStrictYaml(rawYaml);

    expect(spec['openapi']).toBe('3.1.0');
    expect(isPlainObject(spec['info'])).toBe(true);
    expect((spec['info'] as Record<string, YamlValue>)['x-opc-adr']).toBe('ADR-0044');
    expect((spec['info'] as Record<string, YamlValue>)['x-opc-route-count']).toBe(228);

    const extractedRoutes = extractStaticRoutesFromServerSource();
    const staticRouteKeys = extractedRoutes.map((r) => r.routeKey);

    expect(staticRouteKeys).toHaveLength(228);
    expect(new Set(staticRouteKeys).size).toBe(228);
    await verifyLiveFastifyRoutes(extractedRoutes);

    const pathsObj = spec['paths'];
    expect(isPlainObject(pathsObj)).toBe(true);
    const paths = pathsObj as Record<string, YamlValue>;

    const openApiRoutes: string[] = [];
    const seenOperationIds = new Set<string>();
    const validMethods = new Set(['get', 'post', 'put', 'patch', 'delete']);

    const components = spec['components'] as Record<string, YamlValue>;
    const schemas = components['schemas'] as Record<string, YamlValue>;
    const responses = components['responses'] as Record<string, YamlValue>;

    const assertRefsResolve = (node: YamlValue): void => {
      if (Array.isArray(node)) {
        for (const item of node) {
          assertRefsResolve(item);
        }
        return;
      }
      if (!isPlainObject(node)) {
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && typeof v === 'string') {
          if (v.startsWith('#/components/schemas/')) {
            const name = v.slice('#/components/schemas/'.length);
            expect(Object.hasOwn(schemas, name), `Unresolved schema $ref: ${v}`).toBe(true);
          } else if (v.startsWith('#/components/responses/')) {
            const name = v.slice('#/components/responses/'.length);
            expect(Object.hasOwn(responses, name), `Unresolved response $ref: ${v}`).toBe(true);
          } else {
            throw new Error(`Unexpected $ref target: ${v}`);
          }
        } else {
          assertRefsResolve(v);
        }
      }
    };

    for (const [openApiPath, pathItem] of Object.entries(paths)) {
      expect(isPlainObject(pathItem), `Path item must be object: ${openApiPath}`).toBe(true);
      const pathParams = [...openApiPath.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);

      for (const [method, operationVal] of Object.entries(pathItem as Record<string, YamlValue>)) {
        expect(validMethods.has(method), `Unexpected method ${method} on ${openApiPath}`).toBe(true);
        expect(isPlainObject(operationVal)).toBe(true);
        const op = operationVal as Record<string, YamlValue>;

        const routeKey = `${method.toUpperCase()} ${openApiPath}`;
        openApiRoutes.push(routeKey);

        expect(typeof op['operationId']).toBe('string');
        const opId = op['operationId'] as string;
        expect(seenOperationIds.has(opId), `Duplicate operationId: ${opId}`).toBe(false);
        seenOperationIds.add(opId);

        expect(op['x-opc-adr']).toBe('ADR-0044');
        expect(typeof op['x-opc-source-file']).toBe('string');
        expect(existsSync(join(REPO_ROOT, op['x-opc-source-file'] as string))).toBe(true);

        if (pathParams.length > 0) {
          const declaredParams = Array.isArray(op['parameters']) ? op['parameters'] : [];
          const declaredPathParamNames = declaredParams
            .filter(isPlainObject)
            .filter((p) => p['in'] === 'path' && p['required'] === true)
            .map((p) => String(p['name']));
          expect(declaredPathParamNames).toEqual(pathParams);
        }

        assertRefsResolve(op);
      }
    }

    openApiRoutes.sort();
    const openApiSet = new Set(openApiRoutes);
    const liveSet = new Set(staticRouteKeys);
    const missingFromOpenApi = staticRouteKeys.filter((r) => !openApiSet.has(r));
    const fabricatedInOpenApi = openApiRoutes.filter((r) => !liveSet.has(r));

    expect(missingFromOpenApi, 'Routes missing from docs/api/OPENAPI.yaml').toEqual([]);
    expect(fabricatedInOpenApi, 'Fabricated routes in docs/api/OPENAPI.yaml').toEqual([]);
    expect(openApiRoutes).toHaveLength(228);
    expect(openApiRoutes).toEqual(staticRouteKeys);
  });

  it('2. Enforces OpenAPI 3.1.0 security schemes, public/media exceptions, accurate server/route contracts, and strict CreateTask schemas omitting taskId/stepId', () => {
    const spec = parseStrictYaml(readFileSync(OPENAPI_PATH, 'utf8'));

    // Local default server URL matches apps/server/src/index.ts DEFAULT_HOST/DEFAULT_PORT (127.0.0.1:3001)
    const servers = spec['servers'];
    expect(Array.isArray(servers)).toBe(true);
    const serverEntries = (servers as YamlValue[]).filter(isPlainObject);
    expect(serverEntries.length).toBeGreaterThanOrEqual(1);
    expect(serverEntries[0]!['url']).toBe('http://127.0.0.1:3001');

    // Global default BearerAuth security
    expect(spec['security']).toEqual([{ BearerAuth: [] }]);

    const components = spec['components'] as Record<string, YamlValue>;
    const securitySchemes = components['securitySchemes'] as Record<string, YamlValue>;
    expect(securitySchemes['BearerAuth']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(securitySchemes['MediaStreamTicket']).toMatchObject({
      type: 'apiKey',
      in: 'query',
      name: 'ticket',
    });

    const paths = spec['paths'] as Record<string, YamlValue>;

    // GET /api/health explicitly unauthenticated
    const healthPath = paths['/api/health'] as Record<string, YamlValue>;
    const healthGet = healthPath['get'] as Record<string, YamlValue>;
    expect(healthGet['security']).toEqual([]);

    // GET /api/media/{id}/content accepts BearerAuth OR MediaStreamTicket
    const mediaPath = paths['/api/media/{id}/content'] as Record<string, YamlValue>;
    const mediaGet = mediaPath['get'] as Record<string, YamlValue>;
    expect(mediaGet['security']).toEqual([{ BearerAuth: [] }, { MediaStreamTicket: [] }]);

    // Detailed core schemas exist
    const schemas = components['schemas'] as Record<string, YamlValue>;
    for (const requiredSchema of [
      'ErrorResponse',
      'CreateTaskRequest',
      'CreateTaskStepInput',
      'CreateTaskResponse',
      'TransitionTaskRequest',
      'VerifyStepRequest',
      'ApproveActionRequest',
      'ReconcileActionRequest',
      'SetQuotaRequest',
      'StopCompanyRequest',
      'RearmCompanyRequest',
    ]) {
      expect(Object.hasOwn(schemas, requiredSchema), `Missing schema ${requiredSchema}`).toBe(true);
    }

    // CreateTaskRequest & CreateTaskStepInput MUST be strict and MUST NOT define taskId/stepId
    const createTaskReq = schemas['CreateTaskRequest'] as Record<string, YamlValue>;
    expect(createTaskReq['additionalProperties']).toBe(false);
    const createTaskReqDesc = String(createTaskReq['description'] ?? '');
    expect(createTaskReqDesc).toContain('idempotencyKey');
    expect(createTaskReqDesc).toContain('Idempotency-Key');
    expect(createTaskReqDesc).toContain('precedence');
    expect(createTaskReqDesc).toContain('400 VALIDATION_ERROR');
    const createTaskProps = createTaskReq['properties'] as Record<string, YamlValue>;
    expect(Object.hasOwn(createTaskProps, 'taskId')).toBe(false);
    expect(Object.hasOwn(createTaskProps, 'title')).toBe(true);
    expect(Object.hasOwn(createTaskProps, 'steps')).toBe(true);

    const createStepInput = schemas['CreateTaskStepInput'] as Record<string, YamlValue>;
    expect(createStepInput['additionalProperties']).toBe(false);
    const createStepProps = createStepInput['properties'] as Record<string, YamlValue>;
    expect(Object.hasOwn(createStepProps, 'stepId')).toBe(false);
    expect(Object.hasOwn(createStepProps, 'stepKey')).toBe(true);

    // POST /api/tasks declares optional Idempotency-Key header, precedence docs, valid example, and 200+201 CreateTaskResponse
    const tasksPath = paths['/api/tasks'] as Record<string, YamlValue>;
    const createTaskOp = tasksPath['post'] as Record<string, YamlValue>;
    const createTaskOpDesc = String(createTaskOp['description'] ?? '');
    expect(createTaskOpDesc).toContain('idempotencyKey');
    expect(createTaskOpDesc).toContain('Idempotency-Key');
    expect(createTaskOpDesc).toContain('precedence');
    expect(createTaskOpDesc).toContain('400 VALIDATION_ERROR');

    const createTaskParams = (Array.isArray(createTaskOp['parameters']) ? createTaskOp['parameters'] : []).filter(
      isPlainObject,
    );
    const idemHeaderParam = createTaskParams.find(
      (p) => p['name'] === 'Idempotency-Key' && p['in'] === 'header',
    );
    expect(idemHeaderParam).toBeDefined();
    expect(idemHeaderParam!['required']).toBe(false);
    expect(idemHeaderParam!['schema']).toMatchObject({ type: 'string', minLength: 1 });

    const createTaskReqBody = createTaskOp['requestBody'] as Record<string, YamlValue>;
    const createTaskJsonContent = (createTaskReqBody['content'] as Record<string, YamlValue>)[
      'application/json'
    ] as Record<string, YamlValue>;
    const createTaskExample = createTaskJsonContent['example'];
    expect(isPlainObject(createTaskExample)).toBe(true);
    const exampleObj = createTaskExample as Record<string, YamlValue>;
    expect(typeof exampleObj['idempotencyKey']).toBe('string');
    expect((exampleObj['idempotencyKey'] as string).trim().length).toBeGreaterThan(0);
    expect(typeof exampleObj['title']).toBe('string');
    expect((exampleObj['title'] as string).trim().length).toBeGreaterThan(0);
    expect(Object.hasOwn(exampleObj, 'taskId')).toBe(false);
    expect(Array.isArray(exampleObj['steps'])).toBe(true);
    const exampleSteps = (exampleObj['steps'] as YamlValue[]).filter(isPlainObject);
    expect(exampleSteps.length).toBeGreaterThanOrEqual(1);
    for (const step of exampleSteps) {
      expect(typeof step['stepKey']).toBe('string');
      expect((step['stepKey'] as string).trim().length).toBeGreaterThan(0);
      expect(Object.hasOwn(step, 'stepId')).toBe(false);
    }

    const createTaskResponses = createTaskOp['responses'] as Record<string, YamlValue>;
    for (const statusCode of ['200', '201'] as const) {
      const resp = createTaskResponses[statusCode] as Record<string, YamlValue>;
      expect(isPlainObject(resp), `POST /api/tasks missing ${statusCode} response`).toBe(true);
      const respJson = (resp['content'] as Record<string, YamlValue>)['application/json'] as Record<
        string,
        YamlValue
      >;
      expect(respJson['schema']).toEqual({ $ref: '#/components/schemas/CreateTaskResponse' });
    }

    // POST /api/founder-desk/attachments declares required x-opc-filename header, QueryAuthorizedView + view.query/task.create grants, and 201 response
    const attachmentsPath = paths['/api/founder-desk/attachments'] as Record<string, YamlValue>;
    const uploadAttachmentOp = attachmentsPath['post'] as Record<string, YamlValue>;
    expect(uploadAttachmentOp['x-opc-command']).toBe('QueryAuthorizedView');
    expect(uploadAttachmentOp['x-opc-grants']).toEqual(['view.query', 'task.create']);
    const uploadParams = (
      Array.isArray(uploadAttachmentOp['parameters']) ? uploadAttachmentOp['parameters'] : []
    ).filter(isPlainObject);
    const filenameHeaderParam = uploadParams.find(
      (p) => p['name'] === 'x-opc-filename' && p['in'] === 'header',
    );
    expect(filenameHeaderParam).toBeDefined();
    expect(filenameHeaderParam!['required']).toBe(true);
    expect(filenameHeaderParam!['schema']).toMatchObject({ type: 'string', minLength: 1 });
    const uploadResponses = uploadAttachmentOp['responses'] as Record<string, YamlValue>;
    expect(isPlainObject(uploadResponses['201'])).toBe(true);
    expect(Object.hasOwn(uploadResponses, '200')).toBe(false);

    // POST /api/self-rd/diagnose declares both 200 (idempotent replay) and 201 (initial execution)
    const diagnosePath = paths['/api/self-rd/diagnose'] as Record<string, YamlValue>;
    const diagnoseOp = diagnosePath['post'] as Record<string, YamlValue>;
    expect(diagnoseOp['x-opc-command']).toBe('RouteOrgRequest');
    expect(diagnoseOp['x-opc-matrix-op']).toBe('Diagnose');
    const diagnoseResponses = diagnoseOp['responses'] as Record<string, YamlValue>;
    expect(isPlainObject(diagnoseResponses['200'])).toBe(true);
    expect(isPlainObject(diagnoseResponses['201'])).toBe(true);

    // Cross-check routes.ts source does not forward body.taskId or s.stepId
    const routesSrc = readFileSync(join(SERVER_SRC_DIR, 'routes.ts'), 'utf8');
    expect(routesSrc).not.toContain('body.taskId');
    expect(routesSrc).not.toContain('s.stepId');
  });

  it('3. Verifies formal ADR-0044 exists and codifies all 8 signed Option A Stage 1 dispositions and honest M0 gate boundaries', () => {
    expect(existsSync(ADR0044_PATH)).toBe(true);
    const adr = readFileSync(ADR0044_PATH, 'utf8');

    // Status, provenance, Anti-Inflation Principle, and all 18 live commands
    expect(adr).toContain('Accepted (Founder Option A Signed 2026-12-10T12:28Z; BLK-E02 Stage 1 Delivered)');
    expect(adr).toContain('8fe7db1db29ec6fae86dadf516472c58199d025d1b509b392bf18a37444466ee');
    expect(adr).toContain('Anti-Inflation Principle');
    expect(adr).toContain('COMMAND_POLICY_REGISTRY');
    for (const cmd of CORE_COMMAND_NAMES) {
      expect(adr, `ADR-0044 must document live command ${cmd}`).toContain(cmd);
    }

    // All 8 signed Option A Stage 1 dispositions
    // 1. Incremental /api/* + OPENAPI.yaml + #1 CreateTask HTTP 400 strip + #20 Diagnose + #43 ConfigureEventSubscription
    expect(adr).toContain('docs/api/OPENAPI.yaml');
    expect(adr).toContain('#1 CreateTask');
    expect(adr).toContain('HTTP 400 VALIDATION_ERROR');
    expect(adr).toContain('#20 Diagnose');
    expect(adr).toContain('POST /api/self-rd/diagnose');
    expect(adr).toContain('org.request.route');
    expect(adr).toContain('#43 ConfigureEventSubscription');
    expect(adr).toContain('GET /api/events/stream');

    // 2. §3.1 KERNEL_INTERNAL 20 operations (13 + 7)
    expect(adr).toContain('KERNEL_INTERNAL');
    expect(adr).toContain('13 + 7 = 20');

    // 3. #11 AssembleContext pure deterministic in-process helper
    expect(adr).toContain('#11 AssembleContext');
    expect(adr).toContain('packages/runtime/src/context-assembler.ts:143-321');

    // 4. #32 RearmCompany Stage 2 + out-of-band vaulted human recovery principal break-glass
    expect(adr).toContain('#32 RearmCompany');
    expect(adr).toContain('stopped_by_principal_id');
    expect(adr).toContain('approver_principal_id !== stopper_principal_id');
    expect(adr).toContain('out-of-band vaulted human recovery principal');

    // 5. #39 PromoteMemory Stage 2 Option A strict not_producer
    expect(adr).toContain('#39 PromoteMemory');
    expect(adr).toContain('not_producer');

    // 6. #28 CloseEnvelope Stage 2 M1 Hardening retained kernel-internal
    expect(adr).toContain('#28 CloseEnvelope');
    expect(adr).toContain('closeEnvelope');

    // 7. #9 CreateSession & #10 TransitionSession deferred to Stage 3 M2+ (0012+ opc.agent_session FORCE RLS)
    expect(adr).toContain('#9 CreateSession');
    expect(adr).toContain('#10 TransitionSession');
    expect(adr).toContain('opc.agent_session');
    expect(adr).toContain('FORCE RLS');

    // 8. BLK-E07 retains Stage 2 M1 Hardening schedule
    expect(adr).toContain('BLK-E07');
    expect(adr).toContain('onDeniedAuditFailure');
    expect(adr).toContain('aud_2bdda2c65c345707');
    expect(adr).toContain('F-006');

    // Honest non-claim: M0 remains NOT_CLOSED / DO NOT ENTER M1
    expect(adr).toContain('NOT_CLOSED / DO NOT ENTER M1');

    // Acceptance criteria reference matches Test 13 in batch5-api-auth-matrix.test.ts
    expect(adr).toContain('Test 13 proves');
    expect(adr).not.toContain('Test 12 proves');
  });
});
