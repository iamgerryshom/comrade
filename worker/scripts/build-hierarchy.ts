/**
 * Writes worker/src/generated/hierarchy.json: Kisii University's structure (institution, schools,
 * faculties/departments, courses, units, course-unit links) and the default app settings.
 * Generated with the same deterministic generator the app uses, so ids match everywhere.
 * Run: npx tsx worker/scripts/build-hierarchy.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import structure from '../../src/data/kisii-structure.json'
import { generateDataset, type KisiiStructure } from '../../src/data/generate'

const ds = generateDataset(structure as KisiiStructure, { ackTimeoutSeconds: 60 })
const out = {
  institutions: ds.institutions,
  schools: ds.schools,
  faculties: ds.faculties,
  courses: ds.courses,
  units: ds.units,
  courseUnits: ds.courseUnits,
  settings: ds.settings[0],
}
mkdirSync(new URL('../src/generated/', import.meta.url), { recursive: true })
writeFileSync(new URL('../src/generated/hierarchy.json', import.meta.url), JSON.stringify(out))
console.log('hierarchy.json:', Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Array.isArray(v) ? v.length : 1])))
