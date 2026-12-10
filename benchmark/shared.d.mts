export const HELLO_HTML: string
export const SUPPORTED_MEDIA_TYPES: readonly string[]
export const FILLER_ROUTES: ReadonlyArray<{ method: string; path: string }>
export function getEnvConfig(): { port: number; host: string; mode: 'lean' | 'parity' }
export function buildUserPayload(
  id: string,
  fields: string | null,
): { id: string; name: string; fields: string | null; active: boolean }
export function buildItemJson(id: string): { id: string; kind: string; name: string }
export function buildItemHtml(id: string): string
export function buildItemText(id: string): string
export function buildCreatedUser(body?: { name?: string; role?: string }): {
  created: boolean
  name: string
  role: string
}
