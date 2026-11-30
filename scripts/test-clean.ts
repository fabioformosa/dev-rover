import { cleanStale } from "../test/support/temp.ts"

/**
 * Removes what test runs left in the temp folder before fixtures cleaned up after themselves, plus
 * the full check logs no run can still be writing.
 *
 * Five minutes of grace for a fixture: no live suite is older than that without holding its own lock,
 * and the alternative (deleting a directory a running process still owns) breaks a suite that is not
 * at fault. Check logs carry no pid, so they get a day instead of five minutes: a check may run for
 * its 30-minute timeout, and deleting the log under a live run would break the pointer its card shows.
 */
const { removed, remaining, logs } = cleanStale()
const logPart = logs > 0 ? ` and ${logs} check logs older than a day` : ""
const remainingPart = remaining > 0 ? `, ${remaining} still there (a live process owns them, or they are too young to judge)` : ""
console.log(`removed ${removed} leftover temp folders${logPart}${remainingPart}`)
