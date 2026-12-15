import React, { useLayoutEffect, useRef, useState } from 'react'
import { embedWorkspace } from '@agentic-design/sdk'

// Supply task summaries and a trusted backend function that requests a fresh
// workspace.embed link for the selected task and this exact host origin.
export default function EmbeddedWorkspace({ tasks, requestLink }) {
  const panel = useRef(null)
  const embed = useRef(null)
  const request = useRef(0)
  const [selected, select] = useState('')
  const [status, report] = useState('Choose a task')

  function dispose() {
    ++request.current
    embed.current?.dispose()
    embed.current = null
  }
  useLayoutEffect(() => dispose, [])

  async function open(id) {
    const pending = ++request.current
    report('Connecting')
    try {
      const link = await requestLink(id)
      if (request.current !== pending) return
      if (embed.current) embed.current.navigate(link)
      else embed.current = embedWorkspace(panel.current, link, {
        onEvent({ type, taskId }) {
          const task = tasks.find(t => t.id === taskId)
          if (type === 'agentic-design/error') report('Disconnected')
          else report((type === 'agentic-design/ready' ? 'Ready' : 'Updated') + ' · ' + (task?.name ?? taskId))
        },
      })
      select(id)
      embed.current.focus()
    } catch {
      if (request.current !== pending) return
      dispose()
      select('')
      report('Unable to open task')
    }
  }

  return <>
    <nav aria-label="Design tasks">
      {tasks.map(task => <button key={task.id} aria-pressed={selected === task.id}
        onClick={() => open(task.id)}>{task.name}</button>)}
      {selected && <>
        <button onClick={() => open(selected)}>Reconnect</button>
        <button onClick={() => embed.current?.navigate()}>Refresh</button>
        <button onClick={() => { dispose(); select(''); report('Choose a task') }}>Close</button>
      </>}
      <output>{status}</output>
    </nav>
    <div ref={panel} style={{height: 'calc(100dvh - 52px)'}} />
  </>
}
