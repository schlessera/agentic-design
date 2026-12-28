import React, { useLayoutEffect, useRef, useState } from 'react'
import { embedComparison, embedFeedback } from '@agentic-design/sdk'

// Show the comparison beside your own conversation, and add the feedback panel
// only when you want it. Supply a trusted backend function that requests a
// fresh workspace.embed link for this task, tool and exact host origin. Render
// this component with key={taskId}, so another task starts without a selection.
function Tool({ mount, tool, taskId, requestLink, own, peer, selected, onSelect, style }) {
  const container = useRef(null)
  const [status, report] = useState('Connecting')
  const [attempt, retry] = useState(0)
  useLayoutEffect(() => {
    let active = true
    requestLink(taskId, tool).then(link => {
      if (!active) return
      own.current = mount(container.current, link, {
        onSelect(design) { onSelect(design); peer.current?.select(design) },
        onEvent({ type }) { report(type === 'agentic-design/error' ? 'Disconnected' : 'Ready') },
      })
      // A tool that opens later starts with the design that the reviewer looks at.
      if (selected.current) own.current.select(selected.current)
    }).catch(() => active && report('Unable to open'))
    return () => { active = false; own.current?.dispose(); own.current = null }
  }, [attempt])
  return <section aria-label={tool} style={style}>
    <output>{tool} · {status}</output>
    {status !== 'Ready' && status !== 'Connecting' && <button onClick={() => { report('Connecting'); retry(attempt + 1) }}>Reconnect {tool}</button>}
    <div ref={container} style={{height: 'calc(100dvh - 90px)'}} />
  </section>
}

export default function SeparateTools({ taskId, requestLink }) {
  const viewer = useRef(null)
  const panel = useRef(null)
  const selected = useRef()
  const [feedback, showFeedback] = useState(false)
  const [label, name] = useState()
  const shared = {taskId, requestLink, selected, onSelect(design) { selected.current = design; name(design.label) }}
  return <>
    <nav>
      <button aria-pressed={feedback} onClick={() => showFeedback(!feedback)}>Feedback</button>
      <output>{label ? 'Selected · ' + label : 'Nothing selected'}</output>
    </nav>
    <div style={{display: 'flex'}}>
      <Tool {...shared} tool="comparison" mount={embedComparison} own={viewer} peer={panel} style={{flex: 1, minWidth: 0}} />
      {feedback && <Tool {...shared} tool="feedback" mount={embedFeedback} own={panel} peer={viewer} style={{width: 380}} />}
    </div>
  </>
}
