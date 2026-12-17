import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vue from '@vitejs/plugin-vue'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'vite'
// A selector can still look right if an edit disconnects the real parent. Keep
// these assertions outside the fixture and prove they fail on a broken copy.
async function selectAndReport(page:Page, name:string) {
  const box=page.getByRole('combobox',{name,exact:true})
  await box.focus()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  assert.equal(await box.inputValue(),'Personal')
  assert.equal(await page.getByTestId(name).textContent(),'Personal 1','parent did not receive exactly one selection')
}

export async function assertConsumers(input:string,framework:'react'|'vue') {
  const temp=await mkdtemp(join(tmpdir(),'design-consumers-'))
  let browser:Browser|undefined
  try {
    const isVue=framework==='vue'
    const ext=isVue?'vue':'jsx'
    const root=join(temp,'application')
    await cp(input,root,{recursive:true,verbatimSymlinks:true})
    // Resolve only the test runner's installed libraries. The opt-in native
    // explorer tests install and exercise the real project-specific versions.
    await symlink(resolve('node_modules'),join(temp,'node_modules'),'dir')
    const source=join(root,'src')
    const broken=isVue
      ? '<script setup>import Picker from "./Picker.vue"; defineEmits(["select"])</script><template><Picker><template #label><slot name="label"/></template></Picker></template>'
      : 'import React from "react"; import Picker from "./Picker.jsx"; export default function Broken({onSelect,...props}) { return <Picker {...props}/> }'
    await writeFile(join(source,'Broken.'+ext),broken)
    if (isVue) {
      await writeFile(join(source,'Consumers.vue'),`<script setup>
import { ref } from 'vue'
import Picker from './Picker.vue'
import Broken from './Broken.vue'
const mutated=location.search.includes('mutated')
const results=ref({})
function record(name, value) {results.value[name] = value+' '+(1+Number(results.value[name]?.split(' ')[1] || 0))}
</script><template>
<div v-for="name in ['Private','Team settings','Disabled']" :key="name">
  <component :is="mutated && name==='Team settings' ? Broken : Picker" :disabled="name==='Disabled'" @select="record(name,$event)">
    <template #label>{{name}}</template>
  </component>
  <output :data-testid="name">{{results[name]}}</output>
</div></template>`)
      await writeFile(join(source,'main.js'),`import {createApp} from 'vue'
import App from './App.vue'
import Consumers from './Consumers.vue'
createApp(location.search ? Consumers : App).mount('#app')`)
    } else {
      await writeFile(join(source,'main.jsx'),`import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import App from './App.jsx'
import Picker, { Space } from './Picker.jsx'
import Broken from './Broken.jsx'
function Consumer({name}) {
  const mutated=location.search.includes('mutated') && name==='Team settings'
  const View=mutated?Broken:Picker
  const Label=Space
  const [result,set]=useState({value:'',count:0})
  return <Label.Provider value={name}>
    <View disabled={name==='Disabled'} onSelect={value=>set(old=>({value,count:old.count+1}))}/>
    <output data-testid={name}>{result.value} {result.count}</output>
  </Label.Provider>
}
createRoot(document.querySelector('#app')).render(location.search
  ? ['Private','Team settings','Disabled'].map(name=><Consumer key={name} name={name}/>) : <App/>)`)
    }
    const outDir=join(temp,'site')
    await mkdir(outDir)
    await build({root,configFile:false,plugins:isVue?[vue()]:[],logLevel:'error',build:{outDir}})
    browser=await chromium.launch()
    const page=await browser.newPage({viewport:{width:390,height:640}})
    page.setDefaultTimeout(5000)
    const origin='http://implementation.localhost'
    await page.route('**/*',route=>{
      const url=new URL(route.request().url())
      if (url.origin!==origin) return route.abort()
      return route.fulfill({path:join(outDir,url.pathname)}).catch(()=>route.abort())
    })
    await page.goto(origin+'/index.html')
    await page.getByRole('combobox').selectOption({label:'Shared with the entire studio'})
    await page.getByRole('button',{name:'Continue'}).click()
    await page.getByRole('button',{name:'Back'}).click()
    assert.equal(await page.getByRole('combobox').inputValue(),'Shared with the entire studio')
    for (const mutation of [false,true]) {
      await page.goto(origin+'/index.html?'+(mutation?'mutated':'baseline'))
      assert.equal(await page.getByRole('combobox',{name:'Disabled'}).isDisabled(),true)
      await selectAndReport(page,'Private')
      if (mutation) await assert.rejects(selectAndReport(page,'Team settings'),/parent did not receive/)
      else await selectAndReport(page,'Team settings')
    }
  } finally {
    await browser?.close()
    await rm(temp,{recursive:true,force:true})
  }
}
