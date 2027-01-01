// Fails when the file-based seed and the embedded SEED_SQL drift apart.
// Reads files only; never connects to a database.
//
//   npm run check:sql-sync

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

function normalize(sql) {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
}

const embedded = readFileSync(join(root, "lib/migrate-sql.ts"), "utf8").match(
  /export const SEED_SQL = `([\s\S]*?)`/,
)
if (!embedded) {
  console.error("check-sql-sync: could not find SEED_SQL in lib/migrate-sql.ts")
  process.exit(1)
}

const fromTs = normalize(embedded[1])
const fromFile = normalize(readFileSync(join(root, "scripts/002-seed-contractors.sql"), "utf8"))

const problems = []

if (fromTs !== fromFile) {
  problems.push("scripts/002-seed-contractors.sql and SEED_SQL in lib/migrate-sql.ts differ (comments and whitespace ignored).")
}

// NOT EXISTS cannot see rows from the same statement, so a repeated email inside
// the VALUES list would still insert twice.
const emails = [...fromTs.matchAll(/'([^'\s]+@[^'\s]+)'/g)].map((match) => match[1].toLowerCase())
const repeated = emails.filter((email, index) => emails.indexOf(email) !== index)
if (repeated.length) {
  problems.push(`Seed repeats these emails: ${[...new Set(repeated)].join(", ")}`)
}

if (!/WHERE NOT EXISTS \( SELECT 1 FROM contractors c WHERE lower\(c\.email\) = lower\(seed\.email\) \)/.test(fromTs)) {
  problems.push("Seed is missing the lower(email) NOT EXISTS guard.")
}

if (problems.length) {
  for (const problem of problems) console.error(`check-sql-sync: ${problem}`)
  process.exit(1)
}

console.log(`check-sql-sync: ok (${emails.length} contractors, file and embedded seed match)`)
