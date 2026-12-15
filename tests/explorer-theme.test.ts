import assert from 'node:assert/strict'
import { test } from 'node:test'
import { themedUrl } from '../sdk/explorer.ts'

test('A comparison preview loads in its theme instead of switching after load', () => {
  const story = 'http://a.localhost:1/iframe.html?id=x--y&viewMode=story&globals=theme%3Adark%3Boutline%3Afalse'
  const light = new URL(themedUrl(story, 'system', false))
  assert.equal(light.searchParams.get('globals'), 'outline:false;theme:light')
  assert.equal(light.searchParams.get('designTheme'), 'system')
  assert.equal(new URL(themedUrl(story, 'light', true)).searchParams.get('globals'), 'outline:false;theme:light')
  assert.equal(new URL(themedUrl('http://a.localhost:1/', 'dark', false)).searchParams.get('designTheme'), 'dark')
  assert.equal(themedUrl(story, undefined, true), story)
  const chosen = story + '&designTheme=dark'
  assert.equal(themedUrl(chosen, 'light', false), chosen, 'A selected example keeps its recorded theme')
})
