import { cleanStale } from "../test/support/temp.ts"

/**
 * Removes what test runs left in the temp folder before fixtures cleaned up after themselves.
 *
 * Five minutes of grace: no live suite is older than that without holding its own lock, and the
 * alternative (deleting a directory a running process still owns) breaks a suite that is not at fault.
 */
const { removed, remaining } = cleanStale()
console.log(`removed ${removed} leftover temp folders${remaining > 0 ? `, ${remaining} still there (a live process owns them, or they are too young to judge)` : ""}`)
