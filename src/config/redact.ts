/** A configuration path or object key that names a credential: its value is never shown, only "[redacted]". */
export function isCredentialPath(at: string): boolean {
  return /(?:^|[._-])(?:password|token|secret|api[_-]?key|authorization|credential)s?(?:$|\.)/i.test(at)
}
