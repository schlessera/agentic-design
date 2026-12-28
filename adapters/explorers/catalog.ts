import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Explorer, Framework } from './discover.ts'

export type Example = {id:string; title:string; path:string; screenPath?:string; source?:string; storyId?:string; variantId?:string}
export type Options = {
  explorer?: Explorer
  package?: string
  fullProject?: boolean
  workspaceFilters?: string[]
  staticPackage?: boolean
  /** The project's settings, sent by the service. Checked before use. */
  previewSettings?: unknown
  component?: string
  exportName?: string
  theme?: 'light'|'dark'|'system'
  args?: Record<string, string|boolean|number>
  variant?: string
  screen?: string
  useApp?: boolean
}
export type Built = {
  viewport?: {width:number;height:number}
  path:string
  screenPath?:string
  catalog:Example[]
  framework:Framework
  explorer:Explorer
  simulated?:boolean
}

export function storyArgs(args?: Options['args']) {
  return Object.entries(args ?? {}).map(([key,value]) => {
    if (!/^[\w.-]+$/.test(key) || !['boolean','string','number'].includes(typeof value) || !/^[\w .-]+$/.test(String(value))) {
      throw new Error('Use a native fixture for complex Storybook args')
    }
    return key + ':' + value
  }).join(';')
}

export async function storybookCatalog(output: string, options: Options = {}): Promise<Example[]> {
  const index = JSON.parse(await readFile(join(output,'index.json'),'utf8'))
  type Story = { type:string; id:string; name:string; title:string; importPath:string }
  return (Object.values(index.entries ?? index.stories ?? {}) as Story[])
    .filter(story => story.type === 'story')
    .map(entry => {
      const params = new URLSearchParams({id:entry.id,viewMode:'story'})
      if (options.theme && options.theme !== 'system') params.set('globals','theme:' + options.theme)
      const args = storyArgs(options.args)
      if (args) params.set('args',args)
      return {id:entry.id,title:entry.title+' / '+entry.name,path:'/iframe.html?'+params,source:entry.importPath}
    })
}

export async function histoireCatalog(output: string, options: Options): Promise<Example[]> {
  const index = JSON.parse(await readFile(join(output,'histoire.json'),'utf8'))
  type Story = {id:string; title:string; relativePath:string; variants:Array<{id:string;title:string}>}
  return (index.stories as Story[]).flatMap(story => story.variants.map(variant => {
    const params = new URLSearchParams({storyId:story.id,variantId:variant.id,nativeScroll:'true'})
    if (options.theme) params.set('designTheme', options.theme)
    if (options.args && Object.keys(options.args).length) params.set('designArgs',JSON.stringify(options.args))
    return {id:story.id+'--'+variant.id,storyId:story.id,variantId:variant.id,title:story.title+' / '+variant.title,
      source:story.relativePath,path:'/__sandbox.html?'+params}
  }))
}

export function selectExample(catalog: Example[], story: string, variant?: string) {
  const entries = variant ? catalog.filter(e => e.variantId === variant) : catalog
  const requested = entries.filter(e => [e.id,e.storyId,e.title].includes(story))
  if (requested.length > 1 && !variant) throw new Error('Choose a variant for ' + story)
  const example = requested[0] ?? (story === 'auto' || !story ? entries[0] : undefined)
  if (!example) throw new Error('Native example not found: ' + story + (variant ? ' / ' + variant : ''))
  return example
}
