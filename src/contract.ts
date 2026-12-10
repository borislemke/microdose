import type { Context, HandlerResult } from './context.js'
import type { InferInput, InferOutput, StandardSchemaV1 } from './schema.js'
import { normalizePath } from './url.js'

export type ContractHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export const CONTRACT_BRAND = Symbol('microdose.contract')
export const OPERATION_BRAND = Symbol('microdose.contractOperation')

export interface RouteSpec {
  readonly params?: StandardSchemaV1
  readonly query?: StandardSchemaV1
  readonly body?: StandardSchemaV1
  readonly headers?: StandardSchemaV1
  readonly response?: StandardSchemaV1
  readonly status?: number
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly deprecated?: boolean
  readonly idempotent?: boolean
}

type IdentChar =
  | 'A'
  | 'B'
  | 'C'
  | 'D'
  | 'E'
  | 'F'
  | 'G'
  | 'H'
  | 'I'
  | 'J'
  | 'K'
  | 'L'
  | 'M'
  | 'N'
  | 'O'
  | 'P'
  | 'Q'
  | 'R'
  | 'S'
  | 'T'
  | 'U'
  | 'V'
  | 'W'
  | 'X'
  | 'Y'
  | 'Z'
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z'
  | '0'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | '_'

type ReadIdent<S extends string, Acc extends string = ''> = S extends `${infer C}${infer Rest}`
  ? C extends IdentChar
    ? ReadIdent<Rest, `${Acc}${C}`>
    : [Acc, S]
  : [Acc, '']

export type ExtractPathParams<TPath extends string> = string extends TPath
  ? never
  : TPath extends `${string}:${infer AfterColon}`
    ? ReadIdent<AfterColon> extends [infer Name extends string, infer Rest extends string]
      ? (Name extends '' ? never : Name) | ExtractPathParams<Rest>
      : never
    : never

export interface ContractOperation<
  TMethod extends ContractHttpMethod = ContractHttpMethod,
  TPath extends string = string,
  TSpec extends RouteSpec = RouteSpec,
  TFullPath extends string = TPath,
> {
  readonly [OPERATION_BRAND]: true
  readonly method: TMethod
  readonly path: TPath
  readonly fullPath: string
  readonly name?: string
  readonly spec: TSpec
  readonly '~fullPath'?: TFullPath
}

export type AnyContractOperation = ContractOperation<ContractHttpMethod, string, RouteSpec, string>

export type ContractOperationsMap = Readonly<Record<string, AnyContractOperation>>

export interface AnyContract {
  readonly [CONTRACT_BRAND]: true
  readonly prefix: string
  readonly operations: ContractOperationsMap
}

type JoinPathType<TPrefix extends string, TPath extends string> = TPrefix extends ''
  ? TPath
  : `${TPrefix}/${TPath}`

export type BoundContractOperations<TPrefix extends string, TOps extends ContractOperationsMap> = {
  readonly [K in keyof TOps]: TOps[K] extends ContractOperation<
    infer TMethod,
    infer TPath,
    infer TSpec,
    string
  >
    ? ContractOperation<TMethod, TPath, TSpec, JoinPathType<TPrefix, TPath>>
    : TOps[K]
}

export type Contract<
  TPrefix extends string = string,
  TOps extends ContractOperationsMap = ContractOperationsMap,
> = {
  readonly [CONTRACT_BRAND]: true
  readonly prefix: TPrefix
  readonly operations: TOps
} & TOps

export type ValidatedContext<
  TParams = Record<string, string>,
  TQuery = Record<string, string | string[]>,
  TBody = undefined,
  THeaders = Record<string, string | undefined>,
> = Omit<Context, 'params' | 'query' | 'body' | 'headers'> & {
  readonly params: TParams
  readonly query: TQuery
  readonly body: TBody
  readonly headers: THeaders
}

type SpecOf<TOp extends AnyContractOperation> = TOp['spec']

type OpFullPathOf<TOp extends AnyContractOperation> = TOp extends ContractOperation<
  ContractHttpMethod,
  string,
  RouteSpec,
  infer TFullPath
>
  ? TFullPath
  : string

type ImplicitParamNames<TOp extends AnyContractOperation> = ExtractPathParams<OpFullPathOf<TOp>>

type ImplicitContextParams<TOp extends AnyContractOperation> = [ImplicitParamNames<TOp>] extends [
  never,
]
  ? Record<string, string>
  : Record<ImplicitParamNames<TOp>, string>

type SpecOutputOr<
  TSpec extends RouteSpec,
  K extends keyof RouteSpec,
  Fallback,
> = K extends keyof TSpec
  ? [Exclude<TSpec[K], undefined>] extends [never]
    ? Fallback
    : [Exclude<TSpec[K], undefined>] extends [infer S extends StandardSchemaV1]
      ? InferOutput<S>
      : Fallback
  : Fallback

export type ContextOf<TOp extends AnyContractOperation> = ValidatedContext<
  SpecOutputOr<SpecOf<TOp>, 'params', ImplicitContextParams<TOp>>,
  SpecOutputOr<SpecOf<TOp>, 'query', Record<string, string | string[]>>,
  SpecOutputOr<SpecOf<TOp>, 'body', undefined>,
  SpecOutputOr<SpecOf<TOp>, 'headers', Record<string, string | undefined>>
>

export type ResponseOf<TOp extends AnyContractOperation> = SpecOutputOr<
  SpecOf<TOp>,
  'response',
  unknown
>

export type HandlerReturnOf<TOp extends AnyContractOperation> = SpecOutputOr<
  SpecOf<TOp>,
  'response',
  HandlerResult | undefined
>

type AllowsEmptyObject<T> = [T] extends [never]
  ? false
  : Record<never, never> extends T
    ? true
    : false

type ImplicitParamsInput<TOp extends AnyContractOperation> = [ImplicitParamNames<TOp>] extends [
  never,
]
  ? Record<never, never>
  : { readonly params: { readonly [K in ImplicitParamNames<TOp>]: string | number } }

type SpecParamsInputField<TOp extends AnyContractOperation> = 'params' extends keyof SpecOf<TOp>
  ? [Exclude<SpecOf<TOp>['params'], undefined>] extends [never]
    ? ImplicitParamsInput<TOp>
    : [Exclude<SpecOf<TOp>['params'], undefined>] extends [infer S extends StandardSchemaV1]
      ? undefined extends InferInput<S>
        ? { readonly params?: Exclude<InferInput<S>, undefined> }
        : { readonly params: InferInput<S> }
      : ImplicitParamsInput<TOp>
  : ImplicitParamsInput<TOp>

type SpecInputField<
  TSpec extends RouteSpec,
  K extends 'query' | 'body' | 'headers',
> = K extends keyof TSpec
  ? [Exclude<TSpec[K], undefined>] extends [never]
    ? Record<never, never>
    : [Exclude<TSpec[K], undefined>] extends [infer S extends StandardSchemaV1]
      ? undefined extends InferInput<S>
        ? { readonly [P in K]?: Exclude<InferInput<S>, undefined> }
        : K extends 'query' | 'headers'
          ? AllowsEmptyObject<InferInput<S>> extends true
            ? { readonly [P in K]?: InferInput<S> }
            : { readonly [P in K]: InferInput<S> }
          : { readonly [P in K]: InferInput<S> }
      : Record<never, never>
  : Record<never, never>

export type ClientInputOf<TOp extends AnyContractOperation> = SpecParamsInputField<TOp> &
  SpecInputField<SpecOf<TOp>, 'query'> &
  SpecInputField<SpecOf<TOp>, 'body'> &
  SpecInputField<SpecOf<TOp>, 'headers'>

function makeRouteBuilder<TMethod extends ContractHttpMethod>(method: TMethod) {
  return <const TPath extends string, const TSpec extends RouteSpec = Record<never, never>>(
    path: TPath,
    spec?: TSpec,
  ): ContractOperation<TMethod, TPath, TSpec> => {
    return {
      [OPERATION_BRAND]: true,
      method,
      path,
      fullPath: normalizePath(path),
      spec: (spec ?? {}) as TSpec,
    }
  }
}

export const route = {
  get: makeRouteBuilder('GET'),
  post: makeRouteBuilder('POST'),
  put: makeRouteBuilder('PUT'),
  patch: makeRouteBuilder('PATCH'),
  delete: makeRouteBuilder('DELETE'),
  head: makeRouteBuilder('HEAD'),
  options: makeRouteBuilder('OPTIONS'),
} as const

export function isContract(value: unknown): value is AnyContract {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[CONTRACT_BRAND] === true
  )
}

export function isContractOperation(value: unknown): value is AnyContractOperation {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[OPERATION_BRAND] === true
  )
}

export function defineContract<
  const TPrefix extends string,
  const TOps extends ContractOperationsMap,
>(prefix: TPrefix, operations: TOps): Contract<TPrefix, BoundContractOperations<TPrefix, TOps>> {
  const normalizedPrefix = prefix.length > 0 ? normalizePath(prefix) : ''
  const boundOps: Record<string, AnyContractOperation> = {}

  for (const [opName, op] of Object.entries(operations)) {
    if (opName === 'prefix' || opName === 'operations') {
      throw new Error(`Contract operation name "${opName}" is reserved`)
    }
    if (!isContractOperation(op)) {
      throw new TypeError(`Contract operation "${opName}" must be created with route.<method>()`)
    }
    boundOps[opName] = Object.freeze({
      ...op,
      name: opName,
      fullPath: normalizePath(normalizedPrefix, op.path),
    })
  }

  const contractObj: Record<string | symbol, unknown> = {
    [CONTRACT_BRAND]: true,
    prefix: normalizedPrefix,
    operations: Object.freeze(boundOps),
  }

  for (const [opName, op] of Object.entries(boundOps)) {
    contractObj[opName] = op
  }

  return Object.freeze(contractObj) as Contract<TPrefix, BoundContractOperations<TPrefix, TOps>>
}
