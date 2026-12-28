// What only the project knows about its previews: the `preview` part of
// .agentic-design/project.json. The service reads it (src/packages.rs), uses
// it to choose the files that a build gets, and sends it with each build.

export type PreviewSettings = {
  /** The package to preview when a task names none. */
  package: string
  /** The story to open when a task names none. */
  story?: string
  /** Build every story, or only the files of the requested one. */
  stories?: 'all' | 'requested'
  /** What the package needs besides its workspace dependencies. */
  include?: string[]
  exclude?: string[]
  /** Generates files that are not in the checkout, such as compiled packages. */
  prepare?: { command: string[]; ignore?: string[] }
  /** Stories that show a complete screen, by the first part of their title. */
  screens?: { title: string; width?: number; height?: number }
}

const file = '.agentic-design/project.json'
const isText = (value: unknown) => typeof value === 'string' && value.length > 0
const isList = (value: unknown) => Array.isArray(value) && value.every(isText)
const isPath = (value: unknown) => value === '.' ||
  isText(value) && (value as string).split('/').every(part => part && part !== '.' && part !== '..')
const isPaths = (value: unknown) => Array.isArray(value) && value.every(isPath)
const isSize = (value: unknown) => Number.isInteger(value) && (value as number) >= 200 && (value as number) <= 4000

type Check = [valid: (value: unknown) => boolean, expected: string]
const fields: Record<string, Check> = {
  package: [isPath, 'a path inside the project'],
  story: [isText, 'a story ID'],
  stories: [value => value === 'all' || value === 'requested', '"all" or "requested"'],
  include: [isPaths, 'paths inside the project'],
  exclude: [isPaths, 'paths inside the project'],
  prepare: [value => shape(value, 'prepare', prepare, ['command']), 'an object'],
  screens: [value => shape(value, 'screens', screens, ['title']), 'an object'],
}
const prepare: Record<string, Check> = {
  command: [value => isList(value) && (value as string[]).length > 0, 'a command and its arguments'],
  ignore: [isPaths, 'paths inside the project'],
}
const screens: Record<string, Check> = {
  title: [isText, 'the first part of a story title'],
  width: [isSize, 'a number from 200 to 4000'],
  height: [isSize, 'a number from 200 to 4000'],
}

function shape(value: unknown, name: string, checks: Record<string, Check>, required: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  for (const key of required) if (!(key in value)) throw new Error(`Missing ${name}.${key} in ${file}`)
  for (const [key, field] of Object.entries(value)) {
    if (!Object.hasOwn(checks, key)) throw new Error(`Unknown setting ${name}.${key} in ${file}`)
    const [valid, expected] = checks[key]
    if (!valid(field)) throw new Error(`Expected ${name}.${key} to be ${expected} in ${file}`)
  }
  return true
}

export function previewSettings(value: unknown): PreviewSettings | undefined {
  if (value === undefined) return undefined
  if (!shape(value, 'preview', fields, ['package'])) throw new Error(`Expected preview to be an object in ${file}`)
  return value as PreviewSettings
}
