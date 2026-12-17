import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { assertConsumers } from '../scripts/implementation-consumers.ts'
import { discover } from '../adapters/explorers/discover.ts'
import { checkStory } from '../adapters/explorers/story-scope.ts'
import { create } from '../starters/create.ts'

for (const framework of ['react','vue'] as const) {
  test('Implementation preserves '+framework+' parent wiring, native examples and a second consumer',async t=>{
    const temp=await mkdtemp(join(tmpdir(),'design-implementation-'))
    t.after(()=>rm(temp,{recursive:true,force:true}))
    const isVue=framework==='vue'
    const ext=isVue?'vue':'jsx'
    for (const explorer of ['storybook','histoire'] as const) {
      const dir=join(temp,explorer)
      await create(dir,framework,{explorer})
      const storybook=explorer==='storybook'
      const file=storybook?'src/Picker.stories.js':'src/Picker.story.'+ext
      const prior=await readFile(join(dir,file),'utf8')
      const next=storybook?prior+'export const Phone = { args: {disabled:true} }\n':
        prior.replace('</Story>','<Variant id="phone" title="Phone"><Picker disabled/></Variant></Story>')
      checkStory(prior,next,file,storybook?'Phone':'phone')
      await writeFile(join(dir,file),next)
      assert.ok((await discover(dir)).packages[0].stories.includes(file))
    }
    const root=join(temp,'application')
    await create(root,framework)
    await assertConsumers(root,framework)
  })
}
