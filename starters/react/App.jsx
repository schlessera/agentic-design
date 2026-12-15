import React, { useState } from 'react'
import Picker, { Space } from './Picker.jsx'
import landscape from './landscape.svg'

export default function App({ initial = 'Team', step = 0 }) {
  const [space, setSpace] = useState(initial)
  const [page, setPage] = useState(step)
  const [caption, setCaption] = useState('Hills at dusk')
  return <Space.Provider value="Destination">
    <main data-design-step={page}>
      <header><small>Field notes</small><mark>{page + 1} of 3</mark></header>
      <h1>{['Save a reference', 'Add a note', 'Review your note'][page]}</h1>
      <article>
        <img src={landscape} alt="Layered green hills at dusk" />
        {page === 0 && <Picker initial={space} onSelect={setSpace} />}
        {page === 1 && <><label htmlFor="note">Description</label>
          <textarea id="note" value={caption} onChange={event => setCaption(event.target.value)} /></>}
        {page === 2 && <h2>{caption}</h2>}
        <output>Saved in {space}</output>
      </article>
      <footer>
        {page > 0 && <button data-design-sync="back" onClick={() => setPage(page - 1)}>Back</button>}
        <button className="primary" data-design-sync="continue" onClick={() => setPage((page + 1) % 3)}>
          {['Continue', 'Review', 'Start again'][page]}
        </button>
      </footer>
    </main>
  </Space.Provider>
}
