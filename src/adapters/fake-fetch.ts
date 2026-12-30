import type { FetchLike } from './mergify-http.ts'

export type FakeResponse = { status: number; body?: unknown; headers?: Record<string, string> }
/** The first route whose method and path prefix match answers; a function stands for a fetch that throws. */
export type FakeRoute = readonly [method: string, pathPrefix: string, answer: FakeResponse | (() => never)]
export type FetchCall = { url: string; method: string; headers: Record<string, string>; body: string | undefined; redirect: 'error' }

const API = 'https://api.mergify.com/v1'

/** A string body is sent as it is, so a test can answer with something that is not JSON. */
function textOf(body: unknown): string {
  if (body === undefined) return ''
  return typeof body === 'string' ? body : JSON.stringify(body)
}

export function fakeFetch(routes: readonly FakeRoute[]): FetchLike & { calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetch: FetchLike = async (url, { method, headers, body, redirect }) => {
    calls.push({ url, method, headers, body, redirect })
    if (!url.startsWith(`${API}/`)) throw new Error('off-host request')
    const path = url.slice(API.length)
    const answer = routes.find(([m, prefix]) => m === method && path.startsWith(prefix))?.[2]
    if (!answer) throw new Error(`no route for ${method} ${path}`)
    if (typeof answer === 'function') return answer()
    const sent = new Headers(answer.headers)
    return { status: answer.status, headers: sent, text: async () => textOf(answer.body) }
  }
  return Object.assign(fetch, { calls })
}
