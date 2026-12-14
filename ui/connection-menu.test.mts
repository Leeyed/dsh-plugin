import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectionGroup, connectionOrder, orderedChoices } from './connection-menu.mts'

test('connection sources keep the selected and default choices ahead of other direct routes', () => {
  const choices = [
    {id:'dsh:pending',routeMode:'auto'}, {id:'dsh:direct',routeMode:'direct'},
    {id:'dsh:default',routeMode:'converted',isDefault:true}, {id:'dsh:selected',routeMode:'auto'},
  ]
  const order = connectionOrder(choices,'dsh:selected')
  assert.deepEqual(orderedChoices(choices,order).map(choice=>choice.id),['dsh:selected','dsh:default','dsh:direct','dsh:pending'])
  choices[0].routeMode = 'direct'
  assert.equal(orderedChoices(choices,order).at(-1)?.id,'dsh:pending')
  assert.deepEqual([{id:'dsh:old'}, {id:'provider:custom'}, {id:'a',kind:'isolated'}, {id:'b',kind:'env'}].map(connectionGroup),
    ['dsh','native','isolated','env'])
})
