import React, { createContext, useContext, useState } from 'react'
import './styles.css'
export const Space = createContext('Destination')
const choices = ['Personal', 'Team', 'Shared with the entire studio']

export default function Picker({ initial = 'Team', onSelect, disabled = false }) {
  const [value, setValue] = useState(initial)
  const title = useContext(Space)
  return <label data-component="Picker">{title}
    <select value={value} disabled={disabled} onChange={event => {
      setValue(event.target.value)
      onSelect?.(event.target.value)
    }}>
      {choices.map(name => <option key={name}>{name}</option>)}
    </select>
  </label>
}
