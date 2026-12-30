import { type Credentials, EMPTY_TRACKING, ok, type TokenImporter, type TokenVerifier, type TrackingState, type TrackingStore } from './ports.ts'

export type Call = { method: string; args: unknown[] }

/** Records every call to the port's methods, including those a test replaces later. */
function recorded<P extends object>(port: P): P & { calls: Call[] } {
  const calls: Call[] = []
  const methods = new Set<string | symbol>(Object.keys(port))
  return new Proxy(Object.assign(port, { calls }), {
    get(target, name) {
      const member: unknown = Reflect.get(target, name)
      if (!methods.has(name) || typeof member !== 'function') return member
      return (...args: unknown[]) => {
        calls.push({ method: String(name), args })
        return member(...args)
      }
    }
  })
}

export function fakeCredentials(token: string | null = null) {
  let stored = token
  return recorded<Credentials>({
    token: async () => stored,
    store: async (next) => {
      stored = next
      return ok(undefined)
    },
    clear: async () => {
      stored = null
    }
  })
}

export function fakeVerifier() {
  return recorded<TokenVerifier>({ verify: async () => ok({ login: 'octo-dev' }) })
}

export function fakeImporter() {
  return recorded<TokenImporter>({ importToken: async () => ok('mut_test_0000') })
}

export function fakeStore(initial: TrackingState = EMPTY_TRACKING) {
  // Cloned both ways, as real storage does, so no test passes through a shared reference.
  let saved = structuredClone(initial)
  const port = recorded<TrackingStore>({
    load: async () => structuredClone(saved),
    save: async (state) => {
      saved = structuredClone(state)
    }
  })
  return Object.assign(port, { current: () => saved })
}
