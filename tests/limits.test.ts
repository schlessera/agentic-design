// scripts/limits.json holds the time limits, in seconds, that more than one
// process must agree on. The Rust service and the scripts read the same file.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import limits from '../scripts/limits.json' with { type: 'json' }

const {
  // Work
  build, // one preview build, or one command that verifies a patch
  capture, // one batch of screenshots
  upload, // sending the source of one build to a server

  // Waiting for an answer
  serverBuild, // from a server that builds a preview
  request, // from the local service
  relay, // the server, from a worker that asks its local service
  remoteRequest, // a paired computer, from the server
  tool, // an MCP client, from the command that it runs
  asset, // for one file of a shared preview

  switching, // how long an update may take to replace the service
} = limits

test('Each process waits longer than the one that it waits for', () => {
  const longest = build + capture
  for (const [inner, outer] of [
    [build, serverBuild], [longest, request], [request, relay], [relay, remoteRequest], [remoteRequest, tool],
  ]) assert.ok(outer >= inner + 10, `${outer} seconds is too short to wait for ${inner} seconds`)
  // These are short on purpose. They must end long before a build does.
  assert.ok(asset < build && switching < build)
  assert.ok(upload > build)
})
