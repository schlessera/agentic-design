// This adapter runs in a disposable copy. It never writes to the selected checkout.
import { printBuild, runBuildCommand } from './commands.ts'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { discover, selectPackage, type Package } from './discover.ts'
import { histoireCatalog, picker, selectExample, storybookCatalog, type Built, type Example, type Options } from './catalog.ts'
import { brainKitBuild, prepareBrainKit } from '../storybook/build.ts'

function run(cwd: string, command: string, ...args: string[]) {
  runBuildCommand(command,args,{
    cwd, stdio:['ignore',2,2],
    env: { ...process.env, CI: '1', STORYBOOK_DISABLE_TELEMETRY:'1', HST_DISABLE_TELEMETRY:'1' },
  })
}
function install(root: string, filters: string[] = []) {
  const has = (name:string) => existsSync(join(root,name))
  if (!has('package.json')) return
  if (has('bun.lock') || has('bun.lockb')) run(root,'bun','install','--frozen-lockfile','--ignore-scripts', ...filters.flatMap(name=>['--filter',name]))
  else if (has('pnpm-lock.yaml')) run(root,'pnpm','install','--frozen-lockfile','--ignore-scripts')
  else if (has('yarn.lock')) run(root,'yarn','install','--frozen-lockfile','--ignore-scripts')
  else run(root, 'npm', has('package-lock.json') ? 'ci' : 'install', '--ignore-scripts','--prefer-offline','--no-fund','--no-audit',
    ...(filters.length ? ['--include-workspace-root',...filters.map(name=>'--workspace='+name)] : []))
}
function executable(root: string, base: string, name: string) {
  const found = [base,root].map(dir => join(dir,'node_modules','.bin',name)).find(path => existsSync(path))
  if (!found) throw new Error('Install ' + name + ' in the selected workspace')
  return found
}

export function temporarySubject(pkg:Package, options:Options) {
  const component = options.component ?? pkg.components.find(f => /(^|\/)App\.(vue|tsx|jsx)$/.test(f))
    ?? pkg.components.find(f => !/(^|\/)(main|index)\.[jt]sx/.test(f))
  if (!component || !pkg.components.includes(component)) throw new Error('Choose a component in the selected package')
  if (options.exportName && !/^[$a-zA-Z_][$\w]*$/.test(options.exportName)) throw new Error('Invalid component export')
  const componentName = options.exportName ? '{ ' + options.exportName + ' as Subject }' : 'Subject'
  const renderer = pkg.framework === 'vue' ? '@storybook/vue3-vite' : '@storybook/react-vite'
  return {component,componentName,renderer}
}

// Configure a sibling harness so neither the manifest nor the patch acquires
// Storybook. The Vite project retains its aliases, CSS, and rendering plugins.
async function temporaryStorybook(root:string, base:string, pkg:Package, output:string, options:Options) {
  const {component,componentName,renderer} = temporarySubject(pkg,options)
  const dir = await mkdtemp(join(dirname(root),'.design-storybook-'))
  try {
    const vue = pkg.framework === 'vue'
    const dependencies:Record<string,string> = {
      storybook:'11.0.5', [renderer]:'11.0.5', typescript:'5.9.3', vite:'8.4.3',
    }
    const framework = vue ? ['vue'] : ['react','react-dom']
    for (const name of framework) {
      const file = [base,root].map(cwd => join(cwd,'node_modules',name,'package.json')).find(path => existsSync(path))
      if (!file) throw new Error('Missing framework ' + name)
      dependencies[name] = JSON.parse(await readFile(file,'utf8')).version
    }
    if (vue) dependencies['@vitejs/plugin-vue'] = '6.1.1'
    await writeFile(join(dir,'package.json'),JSON.stringify({name:'design-temporary',private:true,type:'module',dependencies}))
    install(dir)
    await mkdir(join(dir,'.storybook'))
    await writeFile(join(dir,'.storybook/main.mjs'),`
      import { loadConfigFromFile, mergeConfig } from 'vite'
      ${vue ? "import vue from '@vitejs/plugin-vue'" : ''}
      export default {
        framework: '${renderer}', stories:['../Example.stories.js'],
        async viteFinal(config) {
          const loaded = await loadConfigFromFile({command:'build', mode:'production'},undefined,${JSON.stringify(base)})
          const {resolve, css, define, plugins} = loaded?.config ?? {}
          const configPlugins = plugins || []
          ${vue ? "if (!configPlugins.flat(Infinity).some(p => p?.name === 'vite:vue')) configPlugins.push(vue())" : ''}
          return mergeConfig(config,{resolve: {...resolve, dedupe:${JSON.stringify(framework)}},css,define,plugins:configPlugins})
        }
      }
    `)
    const source = JSON.stringify(join(base,component))
    await writeFile(join(dir,'Example.stories.js'),`
      import ${componentName} from ${source}
      export default { title: 'Preview/Component', component: Subject }
      export const Default = {}
    `)
    buildStorybook(dir,dir,output)
    const catalog = await storybookCatalog(output, options)
    return catalog.map(entry => ({...entry,source:join(pkg.path,component),title:basename(component)+' / Default'}))
  } finally { await rm(dir,{recursive:true,force:true}) }
}

function buildStorybook(root:string, base:string, output:string, config?:string) {
  runBuildCommand(executable(root,base,'storybook'),['build','--preview-only','--quiet','--output-dir',output,
    ...config ? ['--config-dir',relative(base,config)] : []],{
    cwd:base, stdio:['ignore',2,2],
    env:{...process.env, CI:'1', STORYBOOK_DISABLE_TELEMETRY:'1', STORYBOOK_PROJECT_ROOT:root},
  })
}

// Keep native stories (including their decorators and relative imports) at
// their original paths. A temporary config must never become part of a patch.
async function buildKitStories(root:string, base:string, output:string, pkg:Package, ids:string[]) {
  const wanted = new Set(ids.map(id=>id.split('--')[0]))
  const found = new Set<string>()
  const files:string[] = []
  for (const file of pkg.stories) {
    if (!file.endsWith('.stories.tsx') && !file.endsWith('.stories.ts')) continue
    const text = await readFile(join(base,file),'utf8')
    const match = /\btitle:\s*["']([^"']+)["']/.exec(text)
    const title = match?.[1].toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')
    if (title && wanted.has(title)) {
      found.add(title)
      files.push('../'+file)
    }
  }
  // Generated or explicitly overridden IDs need the complete native index.
  if (found.size !== wanted.size) return buildStorybook(root,base,output)
  const config = await mkdtemp(join(base,'.design-stories-'))
  try {
    await writeFile(join(config,'main.ts'),"import original from '../.storybook/main.ts'\nexport default {...original, stories:"+JSON.stringify(files)+"}\n")
    await writeFile(join(config,'preview.ts'),"export { default } from '../.storybook/preview.ts'\n")
    const head = join(base,'.storybook/preview-head.html')
    if (existsSync(head)) await copyFile(head,join(config,'preview-head.html'))
    buildStorybook(root,base,output,config)
  } finally { await rm(config,{recursive:true,force:true}) }
}

async function nativeHistoire(root:string, base:string, pkg:Package, output:string, options:Options) {
  if (!pkg.config) throw new Error('Histoire configuration is missing')
  const folder = await mkdtemp(join(base,'.design-config-'))
  try {
    // The local config owns renderers and story globs. Override only the isolated output path.
    const config = join(folder,'histoire.config.mjs')
    await writeFile(config,`
      import project from '../${pkg.config}'
      export default { ...project, outDir: ${JSON.stringify(output)} }
    `)
    run(base,executable(root,base,'histoire'),'build','--config',relative(base,config))
    if (options.args && Object.keys(options.args).length) {
      // Histoire accepts control updates only from its own origin. Keep the
      // native sandbox and host it under a per-revision, same-origin parent.
      await rename(join(output,'__sandbox.html'),join(output,'__design-story.html'))
      await copyFile(new URL('./histoire-controls.html',import.meta.url),join(output,'__sandbox.html'))
    } else await copyFile(new URL('./histoire-controls.html',import.meta.url),join(output,'__design-controls.html'))
    return await histoireCatalog(output,options)
  } finally { await rm(folder,{recursive:true,force:true}) }
}

async function application(root:string, base:string, output:string, nested:boolean, options:Options) {
  const prefix = nested ? '/__app/' : '/'
  const destination = nested ? join(output,'__app') : output
  const files = await readdir(base)
  if (files.includes('package.json') && [root,base].some(cwd=>existsSync(join(cwd,'node_modules/.bin/vite')))) {
    run(base,executable(root,base,'vite'),'build','--outDir',destination,'--base',prefix,'--emptyOutDir')
  } else {
    // A plain HTML project needs no package manager. Exclude project metadata
    // and dependencies instead of recursively publishing the checkout.
    await mkdir(destination, {recursive:true})
    for (const file of files) {
      if (/^(?:assets|images|fonts|styles|scripts|public)$/.test(file) ||
          /\.(?:html|css|m?js|jpe?g|svg|webp|avif|png|gif|ico|woff2?)$/.test(file)) {
        await cp(join(base,file),join(destination,file),{recursive:true})
      }
    }
  }
  if (!existsSync(join(destination,'index.html'))) throw new Error('Expected index.html for the application view')
  return prefix+'index.html?view=screen' + (options.theme ? '&designTheme=' + encodeURIComponent(options.theme) : '')
}

// Only an explicit native route can claim that a component state has a
// corresponding app screen. Keep route resolution inside its built app.
async function appExamples(base:string, path:string):Promise<Example[]> {
  if (!existsSync(join(base,'package.json'))) return []
  const manifest = JSON.parse(await readFile(join(base,'package.json'),'utf8'))
  const entries = Object.entries(manifest.agenticDesign?.screens ?? {})
  return entries.map(([id,route]) => {
    if (typeof route !== 'string' || !/^[?#]/.test(route)) throw new Error('Use app query or hash routes for named screens')
    const url = new URL(path,'http://preview.localhost')
    if (route.startsWith('#')) url.hash = route
    else for (const [k,v] of new URLSearchParams(route)) url.searchParams.set(k,v)
    const screenPath = url.pathname + url.search + url.hash
    return {id,title:id.replaceAll('--',' / '),path:screenPath,screenPath}
  })
}

export async function build(source:string, destination:string, story:string, options:Options={}): Promise<Built> {
  const root = await realpath(source)
  if (existsSync(join(root,'.git'))) throw new Error('Use a disposable source copy without Git metadata')
  await mkdir(resolve(destination),{recursive:true})
  const output = await realpath(destination)
  if (!relative(root, output).startsWith('..'+sep) || (await readdir(output)).length) {
    throw new Error('Expected an empty preview directory outside the source copy')
  }
  const {packages} = await discover(root)
  const brainKit = packages.find(p => p.name === '@schlessera/brain-ui-kit' && p.path === 'packages/ui-kit')
  if (brainKit && (!options.package || options.package === brainKit.path) &&
    (!options.explorer || options.explorer === 'storybook') &&
    (story === 'auto' || story.startsWith('chrome-modelpicker--') || story.startsWith('agentic-composer--'))) {
    return await brainKitBuild(root,output,story,options)
  }
  // An accepted installation can add Storybook to an initially temporary
  // task. Resolve the real settings in that revision, preserving the story ID.
  const automatic = options.explorer === 'temporary' && packages.some(p =>
    (!options.package || p.path === options.package) && p.explorers.includes('storybook') &&
    p.stories.includes('Design.stories.js'))
  const {pkg,explorer} = selectPackage(packages,options.package,automatic ? 'storybook' : options.explorer,options.component)
  const base = join(root,pkg.path)
  const installAt = existsSync(join(root,'package.json')) ? root : base
  const kit = brainKit === pkg && explorer === 'storybook'
  if (kit) prepareBrainKit(root,options.workspaceFilters)
  else if (!options.staticPackage) install(installAt,options.workspaceFilters)
  // A nested example with its own lockfile can coexist with a non-workspace
  // root package. Its unhoisted explorer must resolve from its own project.
  const independent = ['package-lock.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb']
    .some(file => existsSync(join(base,file)))
  if (!options.workspaceFilters?.length && installAt !== base && !existsSync(join(base,'node_modules')) &&
    (independent || !existsSync(join(root,'node_modules'))) && existsSync(join(base,'package.json'))) install(base)
  if (explorer === 'app') {
    const path = await application(root,base,output,false,options)
    const catalog = [{id:'app',title:pkg.name,path,screenPath:path,source:join(pkg.path,'index.html')},...await appExamples(base,path)]
    return {path:selectExample(catalog,story).path,explorer,framework:pkg.framework,catalog}
  }
  let catalog
  if (explorer === 'storybook') {
    if (kit) await buildKitStories(root,base,output,pkg,options.screen ? [story,options.screen] : [story])
    else buildStorybook(root,base,output)
    catalog = await storybookCatalog(output,options)
  } else if (explorer === 'histoire') {
    catalog = await nativeHistoire(root,base,pkg,output,options)
  } else if (explorer === 'temporary') {
    catalog = await temporaryStorybook(root,base,pkg,output,options)
  } else throw new Error('No supported preview target found')
  if (explorer !== 'temporary') {
    for (const entry of catalog) {
      if (entry.source) entry.source = join(pkg.path,entry.source)
      entry.title = entry.title.trim()
    }
  }
  const selected = selectExample(catalog,story,options.variant)
  // A real application must build successfully. Only a package without a
  // consumer can use the generated settings form as its Screen observation.
  const nativeScreen = (row:Example) => kit && row.id.startsWith('screens-') &&
    !!row.source?.startsWith('packages/ui-kit/stories/screens/') && /^screens\s*\//i.test(row.title)
  const simulated = !pkg.application && !options.screen && !nativeScreen(selected)
  let screenPath
  if (options.screen) {
    selected.screenPath = screenPath = selectExample(catalog,options.screen).path
  } else if (!pkg.application) {
    for (const row of catalog) row.screenPath = nativeScreen(row) ? row.path : row.path + '&designSimulation=settings'
    screenPath = selected.screenPath
  } else if (options.useApp !== false) {
    const path = await application(root,base,output,true,options)
    const steps = await appExamples(base,path)
    for (const row of catalog) row.screenPath = steps.find(step => step.id === row.id)?.screenPath
    screenPath = selected.screenPath ?? path
  }
  // The kit's native 390×844 phone includes an exterior bezel and page padding.
  const viewport = kit && nativeScreen(selected) ? {width:448,height:912} : undefined
  return {path:selected.path,screenPath,simulated,explorer,framework:pkg.framework,catalog,viewport}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source,destination,story=picker,options='{}'] = process.argv.slice(2)
  if (!source || !destination) throw new Error('Usage: build.ts SOURCE OUTPUT [STORY [JSON]]')
  await printBuild(() => build(source,destination,story,JSON.parse(options) ?? {}))
}
