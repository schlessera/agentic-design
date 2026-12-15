import React, { createContext, useContext, useState } from 'react'
import { Select, SelectContent, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import './styles.css'

export const Space = createContext('Destination')
const choices = ['Personal', 'Team', 'Shared with the entire studio']

export default function Picker({ initial = 'Team', onSelect, disabled = false }) {
  const [value, setValue] = useState(initial)
  const title = useContext(Space)
  return <div data-component="Picker">
    <Select value={value} items={choices} disabled={disabled} onValueChange={name => {
      setValue(name)
      onSelect?.(name)
    }}>
      <SelectLabel className="label">{title}</SelectLabel>
      <SelectTrigger className="select" data-design-sync="destination"><SelectValue /><span aria-hidden>⌄</span></SelectTrigger>
      <SelectContent className="list">
        {choices.map(name => <SelectItem className="option" data-design-sync={name} key={name} value={name}>{name}</SelectItem>)}
      </SelectContent>
    </Select>
  </div>
}
