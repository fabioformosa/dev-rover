import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

/** Default lifetime of a bootstrap token: short, single-use, delivered only in the URL fragment. */
export const DEFAULT_TOKEN_TTL_MS = 60_000
/** Default absolute lifetime of a server-side browser session. */
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60_000

export interface AuthStoreOptions {
  readonly tokenTtlMs?: number
  readonly sessionTtlMs?: number
  readonly now?: () => number
  readonly secret?: Buffer
}

interface DigestEntry {
  readonly digest: Buffer
  readonly expiresAt: number
}

/**
 * In-memory bootstrap tokens and browser sessions.
 *
 * The instance secret is generated with `node:crypto` and never leaves this object: tokens and
 * session cookies are stored only as HMAC-SHA-256 digests, and a presented value is compared to
 * every stored digest with `timingSafeEqual`. Raw tokens and session ids exist only in the URL and
 * the browser cookie. Disposal clears every token, every session and the secret itself.
 */
export class AuthStore {
  private secret: Buffer | undefined
  private readonly tokenTtlMs: number
  private readonly sessionTtlMs: number
  private readonly now: () => number
  private tokens: DigestEntry[] = []
  private sessions: DigestEntry[] = []

  constructor(options: AuthStoreOptions = {}) {
    this.secret = options.secret ? Buffer.from(options.secret) : randomBytes(32)
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Mints one cryptographically random single-use bootstrap token. */
  mintToken(): string {
    this.requireSecret()
    this.purgeExpired()
    const token = randomBytes(32).toString("base64url")
    this.tokens.push({ digest: this.digest(token), expiresAt: this.now() + this.tokenTtlMs })
    return token
  }

  /** Consumes a token exactly once; unknown, reused and expired tokens all return false. */
  consumeToken(token: string): boolean {
    const secret = this.secret
    if (!secret || !token) return false
    this.purgeExpired()
    const candidate = this.digest(token, secret)
    const index = this.tokens.findIndex((entry) => sameDigest(entry.digest, candidate))
    if (index === -1) return false
    const [entry] = this.tokens.splice(index, 1)
    return entry !== undefined && entry.expiresAt > this.now()
  }

  /** Creates an independent server-side session and returns the cookie value and its max-age. */
  createSession(): { value: string; maxAgeSeconds: number } {
    const secret = this.requireSecret()
    this.purgeExpired()
    const value = randomBytes(32).toString("base64url")
    this.sessions.push({ digest: this.digest(value, secret), expiresAt: this.now() + this.sessionTtlMs })
    return { value, maxAgeSeconds: Math.max(0, Math.floor(this.sessionTtlMs / 1000)) }
  }

  /** Whether a session cookie names a live, unexpired session. Expiry is absolute, never extended. */
  hasSession(value: string | undefined): boolean {
    const secret = this.secret
    if (!secret || !value) return false
    this.purgeExpired()
    const candidate = this.digest(value, secret)
    return this.sessions.some((entry) => sameDigest(entry.digest, candidate) && entry.expiresAt > this.now())
  }

  /** Clears all tokens, sessions and the instance secret. Idempotent. */
  dispose(): void {
    this.tokens = []
    this.sessions = []
    if (this.secret) {
      this.secret.fill(0)
      this.secret = undefined
    }
  }

  private requireSecret(): Buffer {
    if (!this.secret) throw new Error("auth store is disposed")
    return this.secret
  }

  private digest(value: string, secret = this.requireSecret()): Buffer {
    return createHmac("sha256", secret).update(value).digest()
  }

  private purgeExpired(): void {
    const now = this.now()
    this.tokens = this.tokens.filter((entry) => entry.expiresAt > now)
    this.sessions = this.sessions.filter((entry) => entry.expiresAt > now)
  }
}

function sameDigest(stored: Buffer, candidate: Buffer): boolean {
  return stored.length === candidate.length && timingSafeEqual(stored, candidate)
}
