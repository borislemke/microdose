import type { ValidationIssue } from './problem_types.js'

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1Props<Input, Output>
}

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1
  readonly vendor: string
  readonly validate: (
    value: unknown,
  ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>
  readonly types?: StandardSchemaV1Types<Input, Output> | undefined
}

export type StandardSchemaV1Result<Output> =
  | StandardSchemaV1SuccessResult<Output>
  | StandardSchemaV1FailureResult

export interface StandardSchemaV1SuccessResult<Output> {
  readonly value: Output
  readonly issues?: undefined
}

export interface StandardSchemaV1FailureResult {
  readonly issues: ReadonlyArray<StandardSchemaV1Issue>
}

export interface StandardSchemaV1Issue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | StandardSchemaV1PathSegment> | undefined
}

export interface StandardSchemaV1PathSegment {
  readonly key: PropertyKey
}

export interface StandardSchemaV1Types<Input = unknown, Output = Input> {
  readonly input: Input
  readonly output: Output
}

export type StandardJSONSchemaV1Target =
  | 'draft-2020-12'
  | 'draft-07'
  | 'openapi-3.0'
  | ({} & string)

export interface StandardJSONSchemaV1Options {
  readonly target: StandardJSONSchemaV1Target
  readonly libraryOptions?: Record<string, unknown> | undefined
}

export interface StandardJSONSchemaV1Converter {
  readonly input: (options: StandardJSONSchemaV1Options) => Record<string, unknown>
  readonly output: (options: StandardJSONSchemaV1Options) => Record<string, unknown>
}

export interface StandardJSONSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1
  readonly vendor: string
  readonly jsonSchema: StandardJSONSchemaV1Converter
  readonly types?: StandardSchemaV1Types<Input, Output> | undefined
}

export interface StandardJSONSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardJSONSchemaV1Props<Input, Output>
}

export type InferInput<S extends StandardSchemaV1> = S extends StandardSchemaV1<
  infer Input,
  unknown
>
  ? Input
  : never

export type InferOutput<S extends StandardSchemaV1> = S extends StandardSchemaV1<
  unknown,
  infer Output
>
  ? Output
  : never

export type SchemaValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false
  }
  const std = (value as { '~standard'?: unknown })['~standard']
  if (typeof std !== 'object' || std === null) return false
  const props = std as { version?: unknown; validate?: unknown }
  return props.version === 1 && typeof props.validate === 'function'
}

export function hasStandardJsonSchema(value: unknown): value is StandardJSONSchemaV1 {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false
  }
  const std = (value as { '~standard'?: unknown })['~standard']
  if (typeof std !== 'object' || std === null) return false
  const props = std as { version?: unknown; jsonSchema?: unknown }
  if (props.version !== 1 || typeof props.jsonSchema !== 'object' || props.jsonSchema === null) {
    return false
  }
  const conv = props.jsonSchema as { input?: unknown; output?: unknown }
  return typeof conv.input === 'function' && typeof conv.output === 'function'
}

function normalizePathSegment(segment: PropertyKey | StandardSchemaV1PathSegment): string | number {
  const key =
    typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment
  return typeof key === 'number' ? key : String(key)
}

export async function validateSchema<S extends StandardSchemaV1>(
  schema: S,
  value: unknown,
  pathPrefix: readonly (string | number)[] = [],
): Promise<SchemaValidationResult<InferOutput<S>>> {
  const result = await schema['~standard'].validate(value)
  if ('issues' in result && result.issues !== undefined) {
    const issues: ValidationIssue[] = result.issues.map((issue) => {
      const issuePath = issue.path ? issue.path.map(normalizePathSegment) : []
      return {
        path: pathPrefix.length > 0 ? [...pathPrefix, ...issuePath] : issuePath,
        message: issue.message,
      }
    })
    return { ok: false, issues }
  }
  return { ok: true, value: result.value as InferOutput<S> }
}

export function toJsonSchema(
  schema: unknown,
  io: 'input' | 'output' = 'input',
  target: StandardJSONSchemaV1Target = 'draft-2020-12',
): Record<string, unknown> | undefined {
  if (!hasStandardJsonSchema(schema)) return undefined
  const converter = schema['~standard'].jsonSchema[io]
  try {
    return converter({ target })
  } catch {
    try {
      return converter({ target, libraryOptions: { unrepresentable: 'any' } })
    } catch {
      return undefined
    }
  }
}
