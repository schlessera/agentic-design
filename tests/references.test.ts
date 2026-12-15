import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { pilot } from './fixture.ts'
import { DesignClient, type MaterialDetail } from '../sdk/client.ts'

test('Whole-page and row captures preserve open menus, computed evidence, influences and explicit reuse', {timeout:60000},async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  const requests: string[] = []
  const site = createServer((request,response)=>{
    requests.push(request.url!)
    response.writeHead(200,{'content-type':'text/html'})
    response.end(`<!doctype html><title>Repository picker</title>
      <style>body{margin:0;min-height:820px}#row{display:flex;flex-direction:column;gap:7px;width:210px;padding:12px}
        strong{font:600 19px/24px system-ui} span{font:400 14px/18px system-ui}</style>
      <button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); document.querySelector('section').hidden=false">Choose a model</button>
      <section hidden><div id="row" role="option" aria-selected="true"><strong>Everyday</strong><span>Quick responses</span></div></section>`)
  })
  t.after(()=>site.close())
  await new Promise<void>(resolve => site.listen(0,'127.0.0.1',resolve))
  const address = site.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://127.0.0.1:' + address.port + '/picker'
  const setup = {checkout:p.checkout,trusted:true}
  const task = await p.call('task.bind',setup)
  const taskId = task.id
  const restricted = await p.call('task.bind',{...setup,options:{publicResearch:false}})
  const add = {taskId,url,open:'button',theme:'dark',width:390,height:640}
  await assert.rejects(p.call('reference.add',add),/permission/)
  await assert.rejects(p.call('reference.add',{...add,authorized:true,taskId:restricted.id}),/disabled/)
  await assert.rejects(p.call('reference.add',{taskId,url:'file:///fake',authorized:true}),/HTTP/)
  assert.equal(requests.length,0)

  const page = await p.call('reference.add',{...add,authorized:true})
  const crop = await p.call('reference.add',{...add,authorized:true,selector:'#row'})
  assert.equal(page.title,'Repository picker')
  assert.equal(page.url,url)
  assert.equal(page.height,640)
  assert.equal(page.open,'button')
  assert.equal(page.measurement,'observed')
  assert.equal(crop.bounds.width,234)
  assert.ok(requests.every(path => path === '/picker' || path === '/favicon.ico'))
  p.stop()
  const full = await p.call('reference.read',{taskId,id:page.id})
  assert.equal(full.untrustedContent,true)
  assert.ok(readFileSync(full.imagePath).readUInt32BE(20) >= 820)
  assert.ok(full.structure.some((item:{state:Record<string,string>})=>item.state['aria-expanded']==='true'))
  const row:MaterialDetail = await p.call('reference.read',{taskId,id:crop.id})
  assert.equal(Buffer.from(row.image,'base64').readUInt32BE(16),234)
  assert.equal(row.structure[0].role,'option')
  assert.equal(row.structure[0].state['aria-selected'],'true')
  assert.equal(row.structure[0].styles.gap,'7px')
  assert.equal(row.structure[1].styles.fontSize,'19px')
  assert.equal(row.structure[1].text,'Everyday')
  assert.equal(row.structure[1].rect.x,12)
  assert.equal(row.structure[2].rect.y-row.structure[1].rect.y-row.structure[1].rect.height,7)
  const current = await p.ready(taskId)
  const event = await p.call('feedback.submit',{taskId,revisionId:current.id,requestId:'grouping',text:'Explore two options using the row spacing.'})
  const round = await p.call('round.reserve',{taskId,eventId:event.id,count:2})
  const second = (await p.call('task.get',{taskId})).revisions.find((r:{label:string})=>r.label==='1b')
  assert.ok(round && second)
  const influence = {taskId,id:crop.id,revisionId:second.id,note:'Group label and description with the project spacing token.'}
  await p.call('reference.use',influence)
  assert.equal((await p.call('reference.use',influence)).uses.length,1)
  await assert.rejects(p.call('reference.read',{taskId:restricted.id,id:crop.id}),/Unknown reference/)
  assert.deepEqual(await p.call('reference.library',{taskId:restricted.id}),[])
  await p.call('reference.save',{taskId,id:crop.id})
  const library = await p.call('reference.library',{taskId:restricted.id})
  assert.equal(library.length,1)
  assert.deepEqual(library[0].uses,[])
  await p.call('reference.import',{taskId:restricted.id,id:crop.id})
  assert.equal((await p.call('reference.read',{taskId:restricted.id,id:crop.id})).image,row.image)
  const session = await p.call('session.export',{taskId})
  const restored = await p.call('session.import',{path:session.path,trusted:true,checkout:p.checkout})
  const reopened = await p.call('reference.read',{taskId:restored.id,id:crop.id})
  assert.deepEqual(reopened.structure,row.structure)
  assert.equal(reopened.material.uses[0].revisionId,second.id)
})

test('Uploaded and repository images have inferred measurements and stay scoped to the paired task', async t=>{
  const p = pilot()
  t.after(()=>p.cleanup())
  writeFileSync(join(p.checkout,'field.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="48" height="32"><rect width="48" height="32" fill="#397"/></svg>')
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,options:{publicResearch:false}})
  const taskId = task.id
  const {origin,hash} = new URL(task.url)
  const pair = await fetch(origin+'/api/workspace.pair',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({code:new URLSearchParams(hash.slice(1)).get('pair')})})
  const client = new DesignClient(origin,(await pair.json()).token)
  const asset = await client.call<{id:string}>('reference.add',{taskId,path:'field.svg'})
  const result = await client.call<MaterialDetail>('reference.read',{taskId,id:asset.id})
  assert.equal(result.material.width,48)
  assert.equal(result.material.height,32)
  assert.equal(result.material.measurement,'inferred')
  assert.equal('imagePath' in result,false)
  assert.deepEqual(result.structure,[])
  const image = await client.call<{id:string}>('reference.add',{taskId,title:'Sketch',data:'data:image/png;base64,'+result.image})
  const second = await client.call<MaterialDetail>('reference.read',{taskId,id:image.id})
  assert.equal(second.material.source,'upload')
  assert.equal(second.material.measurement,'inferred')
  assert.equal((await client.get(taskId)).materials?.length,2)
  await assert.rejects(client.call('reference.add',{taskId,path:'../field.svg'}),/project-relative/)
  await assert.rejects(client.call('reference.add',{taskId,path:'picker.txt'}),/Choose a PNG/)
  await assert.rejects(client.call('reference.add',{taskId,path:'field.svg',data:result.image}),/Supply one/)
})
