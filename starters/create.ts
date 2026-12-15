import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { starters } from '../adapters/explorers/discover.ts'

type Starter = typeof starters[number]
type Settings = { explorer?:'app'|'storybook'|'histoire'; title?:string; library?:'ui-sdk'|'native' }
const root = fileURLToPath(new URL('.',import.meta.url))
const frameworks = {
  react: {dependencies:{react:'19.3.1','react-dom':'19.3.1'},plugin:'6.3.1',ext:'jsx',renderer:'react-vite',hist:'HstReact'},
  vue: {dependencies:{vue:'3.5.47'},plugin:'6.1.1',ext:'vue',renderer:'vue3-vite',hist:'HstVue'},
}
const examples = {
  Picker: { Default:{}, LongOption:{initial:'Shared with the entire studio'}, Disabled:{disabled:true} },
  App: { Choose:{step:0}, Annotate:{step:1}, Review:{step:2} },
}

function histoireStory(component: keyof typeof examples, vue: boolean) {
  const cases = Object.entries(examples[component])
  const content = cases.map(([name,props]) => {
    if (!vue) {
      const state = component === 'Picker' ? {initial:'Team',disabled:false,...props} : props
      return `<Variant id="${name.toLowerCase()}" title="${name}" initState={() => (${JSON.stringify(state)})}>
      {({ state }) => <${component} key={state.${component === 'Picker' ? 'initial' : 'step'}} {...state} />}
    </Variant>`
    }
    const attrs = Object.entries(props).map(([key,value]) =>
      typeof value === 'string' ? key+'="'+value+'"' : ':'+key+'="'+value+'"').join(' ')
    return `<Variant id="${name.toLowerCase()}" title="${name}"><${component} ${attrs}/></Variant>`
  }).join('\n    ')
  const story = `<Story id="${component.toLowerCase()}" title="${component}">
    ${content}
  </Story>`
  return vue ? `<script setup>
import ${component} from './${component}.vue'
</script>
<template>
  ${story}
</template>` : `import React from 'react'
import { Story, Variant } from '@histoire/plugin-react'
import ${component} from './${component}.jsx'
export default function ${component}Story() {
  return ${story}
}`
}

// This generator only writes to a new or empty project. Package installation
// and preview execution happen later in the authorized disposable build.
export async function create(destination: string, name: Starter, settings: Settings = {}) {
  if (!starters.includes(name)) throw new Error('Unknown starter. Choose ' + starters.join(', '))
  const explorer = settings.explorer ?? 'app'
  if (!['app','storybook','histoire'].includes(explorer)) throw new Error('Unknown explorer')
  if (settings.library && !['native','ui-sdk'].includes(settings.library)) throw new Error('Unknown library')
  const sdk = name.endsWith('-ui-sdk') || settings.library === 'ui-sdk'
  if (name.endsWith('-ui-sdk') && settings.library === 'native') throw new Error('This starter requires UI SDK')
  if (name === 'static' && (explorer !== 'app' || sdk)) throw new Error('Use React or Vue for an explorer or UI SDK')
  const output = resolve(destination)
  await mkdir(output,{recursive:true})
  if ((await readdir(output)).length) throw new Error('Choose an empty directory for the new project')
  const write = async (path:string, content:string) => writeFile(join(output,path), content.trim()+'\n',{flag:'wx'})
  const title = (settings.title || 'Field notes').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const page = (html:string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title></head>
<body>${html}</body></html>`
  if (name === 'static') {
    await copyFile(join(root,'common/styles.css'),join(output,'styles.css'))
    await copyFile(join(root,'common/landscape.svg'),join(output,'landscape.svg'))
    await write('index.html',page(`
<link rel="stylesheet" href="styles.css">
<main><header><small>${title}</small></header>
<h1>Save a reference</h1>
<article><img src="landscape.svg" alt="Layered green hills at dusk">
<label>Destination<select><option>Personal</option><option selected>Team</option><option>Shared with the entire studio</option></select></label>
<output>Saved in Team</output></article></main>
<script>document.querySelector('select').onchange = e => document.querySelector('output').textContent = 'Saved in ' + e.target.value</script>`))
    return {path:output,framework:'static',explorer}
  }

  const vue = name.startsWith('vue')
  const framework = vue ? 'vue' : 'react'
  const {dependencies,plugin,ext,renderer,hist} = frameworks[framework]
  const devDependencies:Record<string,string> = { vite:'8.4.3', ['@vitejs/plugin-'+framework]:plugin }
  const packages:Record<string,string> = {...dependencies}
  if (sdk) {
    packages['@ui-sdk/core'] = '0.1.0-beta.25'
    packages['@ui-sdk/'+framework] = '0.1.0-beta.25'
  }
  const scripts: Record<string,string> = {dev:'vite', build:'vite build'}
  await mkdir(join(output,'src'))
  for (const file of ['styles.css','landscape.svg']) await copyFile(join(root,'common',file),join(output,'src',file))
  await copyFile(join(root,framework,'App.'+ext),join(output,'src/App.'+ext))
  await copyFile(join(root,framework,'Picker.'+(sdk?'sdk.':'')+ext),join(output,'src/Picker.'+ext))
  await write('index.html', page('<div id="app"></div><script type="module" src="/src/main.'+(vue?'js':'jsx')+'"></script>'))
  await write('vite.config.js',`import { defineConfig } from 'vite'
import ${framework} from '@vitejs/plugin-${framework}'
export default defineConfig({ plugins: [${framework}()] })`)
  const route = "const step = Math.max(0, ['choose','annotate','review'].indexOf(new URLSearchParams(location.search).get('step')))"
  await write(vue ? 'src/main.js' : 'src/main.jsx',vue ? `import { createApp } from 'vue'
import App from './App.vue'
${route}
createApp(App,{step}).mount('#app')` : `import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
${route}
createRoot(document.querySelector('#app')).render(<App step={step} />)`)

  if (explorer === 'storybook') {
    Object.assign(devDependencies,{typescript:'5.9.3',storybook:'11.0.5',['@storybook/'+renderer]:'11.0.5'})
    scripts.storybook = 'storybook dev -p 6006'
    await mkdir(join(output,'.storybook'))
    await write('.storybook/main.js',`export default { stories: ['../src/**/*.stories.js'], framework: '@storybook/${renderer}' }`)
    for (const [component,states] of Object.entries(examples)) {
      const stories = Object.entries(states).map(([variant,args]) =>
        'export const '+variant+' = { args: '+JSON.stringify(args)+' }').join('\n')
      await write('src/'+component+'.stories.js',`import ${component} from './${component}.${ext}'
export default { title: '${component}', component: ${component} }
${stories}`)
    }
  } else if (explorer === 'histoire') {
    Object.assign(devDependencies,{histoire:'1.0.0-beta.6',['@histoire/plugin-'+framework]:'1.0.0-beta.6'})
    scripts.histoire = 'histoire dev'
    await write('histoire.config.js',`import { ${hist} } from '@histoire/plugin-${framework}'
export default { plugins: [${hist}()] }`)
    for (const component of ['Picker','App'] as const) {
      await write('src/'+component+'.story.'+ext,histoireStory(component,vue))
    }
  }
  const screens = {'app--choose':'?step=choose','app--annotate':'?step=annotate','app--review':'?step=review','picker--default':'?step=choose'}
  await write('package.json',JSON.stringify({name:'field-notes',private:true,type:'module',scripts,dependencies:packages,devDependencies,agenticDesign:{screens}},null,2))
  return {path:output,framework,explorer,library:sdk?'ui-sdk':'native'}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [destination,name='static',settings='{}'] = process.argv.slice(2)
  if (!destination) throw new Error('Usage: starters/create.ts DEST NAME [JSON]')
  console.log(JSON.stringify(await create(destination,name as Starter,JSON.parse(settings) ?? {})))
}
