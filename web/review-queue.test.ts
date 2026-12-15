import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewQueue } from './review-queue.ts'
import type { StateCase } from '../sdk/client'

test('Review queue excludes current passes and separates changed cases from first reviews', () => {
  const items: StateCase[] = [
    {id:'1', title:'Accepted', status:'ready', history:['old']},
    {id:'2', title:'New', status:'pending', history:[]},
    {id:'3', title:'Layout changed', status:'pending', history:['prior']},
    {id:'4', title:'Broken', status:'failed', history:['prior']},
    {id:'5', title:'No preview', status:'missing', history:[]},
    {id:'6', title:'Same title', status:'pending', history:['old']},
  ]
  assert.deepEqual(reviewQueue(items).map(g=>[g.label,g.cases.map(item=>item.id)]), [
    ['failed',['4']],['missing',['5']],['changed',['3','6']],['unchecked',['2']],
  ])
  assert.deepEqual(reviewQueue(items.slice(0,1)),[])
  assert.deepEqual(reviewQueue([]),[])
})
