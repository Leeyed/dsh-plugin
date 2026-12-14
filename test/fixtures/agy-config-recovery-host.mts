import assert from 'node:assert/strict'
import { once } from 'node:events'
import { prepareAgyConfigDirectory } from '../../server/agy-config-directory.mjs'

assert.ok(process.send)
process.on('disconnect', () => process.exit(0))
const [input] = await once(process, 'message')
const lease = await prepareAgyConfigDirectory(input)
process.send(lease.geminiDirectory)
const [childPid] = await once(process, 'message')
lease.recordChild(childPid)
process.send('registered')
