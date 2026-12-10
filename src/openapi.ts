import type { AnyContract } from './contract.js'
import { toJsonSchema } from './schema.js'
import { STATUS_TEXT } from './status.js'

export interface OpenApiServer {
  readonly url: string
  readonly description?: string
}

export interface OpenApiInfo {
  readonly title: string
  readonly version: string
  readonly description?: string
  readonly servers?: readonly OpenApiServer[]
}

export interface OpenApiDocument {
  readonly openapi: '3.1.0'
  readonly info: {
    readonly title: string
    readonly version: string
    readonly description?: string
  }
  readonly servers?: readonly OpenApiServer[]
  readonly paths: Record<string, Record<string, unknown>>
}

const PROBLEM_JSON_SCHEMA = {
  type: 'object',
  required: ['type', 'title', 'status'],
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    instance: { type: 'string' },
    traceId: { type: 'string' },
    requestId: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'message'],
        properties: {
          path: { type: 'array', items: { type: ['string', 'integer'] } },
          message: { type: 'string' },
          code: { type: 'string' },
        },
      },
    },
  },
} as const

function stripMetaSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (!('$schema' in schema)) return schema
  const copy: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema)) {
    if (k !== '$schema') copy[k] = v
  }
  return copy
}

function toOpenApiPath(path: string): { openApiPath: string; pathParamNames: string[] } {
  const pathParamNames: string[] = []
  const openApiPath = path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
    pathParamNames.push(name)
    return `{${name}}`
  })
  return { openApiPath, pathParamNames }
}

function extractObjectProperties(schema: Record<string, unknown> | undefined): {
  properties: Record<string, unknown>
  required: Set<string>
} {
  if (!schema || typeof schema !== 'object') {
    return { properties: {}, required: new Set() }
  }
  const properties =
    typeof schema.properties === 'object' && schema.properties !== null
      ? (schema.properties as Record<string, unknown>)
      : {}
  const required = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  )
  return { properties, required }
}

function sanitizeIdSegment(raw: string): string {
  return raw
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

export function generateOpenApi(
  contracts: readonly AnyContract[],
  info: OpenApiInfo,
): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {}

  // Count base operationIds first so single/unique names remain untouched while collisions across
  // multiple contracts are deterministically disambiguated per OpenAPI 3.1 §4.7.10.
  const baseIdCounts = new Map<string, number>()
  for (let c = 0; c < contracts.length; c++) {
    const contract = contracts[c]
    if (!contract) continue
    for (const [opName, op] of Object.entries(contract.operations)) {
      const base = op.name ?? opName
      baseIdCounts.set(base, (baseIdCounts.get(base) ?? 0) + 1)
    }
  }
  const usedOperationIds = new Set<string>()

  const allocateOperationId = (contractPrefix: string, base: string, method: string): string => {
    let candidate = base
    if ((baseIdCounts.get(base) ?? 0) > 1 || usedOperationIds.has(candidate)) {
      const prefixSlug = sanitizeIdSegment(contractPrefix)
      candidate =
        prefixSlug.length > 0 ? `${prefixSlug}_${base}` : `${method.toLowerCase()}_${base}`
    }
    if (usedOperationIds.has(candidate)) {
      let suffix = 2
      while (usedOperationIds.has(`${candidate}_${suffix}`)) {
        suffix++
      }
      candidate = `${candidate}_${suffix}`
    }
    usedOperationIds.add(candidate)
    return candidate
  }

  for (let c = 0; c < contracts.length; c++) {
    const contract = contracts[c]
    if (!contract) continue

    for (const [opName, op] of Object.entries(contract.operations)) {
      const { openApiPath, pathParamNames } = toOpenApiPath(op.fullPath)
      let pathItem = paths[openApiPath]
      if (!pathItem) {
        pathItem = {}
        paths[openApiPath] = pathItem
      }

      const parameters: Record<string, unknown>[] = []

      // Path parameters
      const paramsSchema = op.spec.params
        ? toJsonSchema(op.spec.params, 'input', 'draft-2020-12')
        : undefined
      const paramsObj = extractObjectProperties(paramsSchema)
      for (let i = 0; i < pathParamNames.length; i++) {
        const name = pathParamNames[i]
        if (!name) continue
        const propSchema = paramsObj.properties[name]
        parameters.push({
          name,
          in: 'path',
          required: true,
          schema:
            propSchema && typeof propSchema === 'object'
              ? stripMetaSchema(propSchema as Record<string, unknown>)
              : { type: 'string' },
        })
      }

      // Query parameters
      if (op.spec.query) {
        const querySchema = toJsonSchema(op.spec.query, 'input', 'draft-2020-12')
        const queryObj = extractObjectProperties(querySchema)
        for (const [name, propSchema] of Object.entries(queryObj.properties)) {
          parameters.push({
            name,
            in: 'query',
            required: queryObj.required.has(name),
            schema:
              propSchema && typeof propSchema === 'object'
                ? stripMetaSchema(propSchema as Record<string, unknown>)
                : {},
          })
        }
      }

      // Header parameters
      if (op.spec.headers) {
        const headersSchema = toJsonSchema(op.spec.headers, 'input', 'draft-2020-12')
        const headersObj = extractObjectProperties(headersSchema)
        for (const [name, propSchema] of Object.entries(headersObj.properties)) {
          parameters.push({
            name,
            in: 'header',
            required: headersObj.required.has(name),
            schema:
              propSchema && typeof propSchema === 'object'
                ? stripMetaSchema(propSchema as Record<string, unknown>)
                : { type: 'string' },
          })
        }
      }

      const successStatus = op.spec.status ?? 200
      const successDesc = STATUS_TEXT[successStatus] ?? 'Success'
      const responses: Record<string, unknown> = {}

      if (successStatus === 204) {
        responses['204'] = { description: successDesc }
      } else {
        const resSchema = op.spec.response
          ? toJsonSchema(op.spec.response, 'output', 'draft-2020-12')
          : undefined
        responses[String(successStatus)] = {
          description: successDesc,
          content: {
            'application/json': {
              schema: resSchema ? stripMetaSchema(resSchema) : {},
            },
          },
        }
      }

      responses.default = {
        description: 'Error response (RFC 9457 Problem Details)',
        content: {
          'application/problem+json': {
            schema: PROBLEM_JSON_SCHEMA,
          },
        },
      }

      const operationObj: Record<string, unknown> = {
        operationId: allocateOperationId(contract.prefix, op.name ?? opName, op.method),
        ...(op.spec.summary !== undefined ? { summary: op.spec.summary } : {}),
        ...(op.spec.description !== undefined ? { description: op.spec.description } : {}),
        ...(op.spec.tags !== undefined ? { tags: [...op.spec.tags] } : {}),
        ...(op.spec.deprecated !== undefined ? { deprecated: op.spec.deprecated } : {}),
        ...(parameters.length > 0 ? { parameters } : {}),
        responses,
      }

      if (op.spec.body) {
        const bodySchema = toJsonSchema(op.spec.body, 'input', 'draft-2020-12')
        operationObj.requestBody = {
          required: true,
          content: {
            'application/json': {
              schema: bodySchema ? stripMetaSchema(bodySchema) : {},
            },
          },
        }
      }

      pathItem[op.method.toLowerCase()] = operationObj
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: info.title,
      version: info.version,
      ...(info.description !== undefined ? { description: info.description } : {}),
    },
    ...(info.servers !== undefined ? { servers: [...info.servers] } : {}),
    paths,
  }
}
