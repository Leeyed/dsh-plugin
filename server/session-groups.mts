import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'

type Group = { id: string; cwd: string; name: string; nativeIds: string[] }
type Membership = { id: string; name: string; workspace: string }
type GroupChange =
  | { action: 'create'; cwd: string; name: string }
  | { action: 'rename'; groupId: string; name: string }
  | { action: 'remove'; groupId: string }
  | { action: 'move'; groupId: string | null; cwd: string; kind: 'native' | 'direct' }

const fail = (status: number, message: string) => Object.assign(new Error(message),{status})

function text(value: unknown) {
  if (typeof value !== 'string') throw new Error('Invalid session group metadata')
  return value
}

function transaction(db: DatabaseSync, fn: () => void) {
  db.exec('BEGIN IMMEDIATE')
  try { fn(); db.exec('COMMIT') }
  catch (error) { db.exec('ROLLBACK'); throw error }
}

export function sessionGroupStore(path: string) {
  let connection: DatabaseSync | undefined
  function open(create=false) {
    if (connection || (!create && !existsSync(path))) return connection
    closeSync(openSync(path,'a',0o600))
    const db = new DatabaseSync(path)
    try {
      db.exec(`PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, cwd TEXT NOT NULL,
          name TEXT NOT NULL, name_key TEXT NOT NULL, UNIQUE(workspace,name_key));
        CREATE TABLE IF NOT EXISTS members (kind TEXT NOT NULL, session_id TEXT NOT NULL,
          group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, PRIMARY KEY(kind,session_id));`)
    } catch (error) {
      db.close()
      throw error
    }
    connection = db
    return db
  }
  function list() {
    const db = open()
    if (!db) return []
    const groups = new Map<string, Group>()
    for (const row of db.prepare(`SELECT g.id,g.cwd,g.name,m.session_id FROM groups g LEFT JOIN members m
      ON m.group_id=g.id AND m.kind='native' ORDER BY g.name_key,g.id,m.session_id`).all()) {
      const id = text(row.id)
      let group = groups.get(id)
      if (!group) {
        group = { id, cwd: text(row.cwd), name: text(row.name), nativeIds: [] }
        groups.set(id, group)
      }
      if (row.session_id) group.nativeIds.push(text(row.session_id))
    }
    return [...groups.values()]
  }
  function directMembers() {
    const rows = open()?.prepare(`SELECT session_id,id,name,workspace FROM members JOIN groups
      ON group_id=id WHERE kind='direct'`).all() ?? []
    return new Map<string, Membership>(rows.map(row => [text(row.session_id), {
      id: text(row.id), name: text(row.name), workspace: text(row.workspace),
    }]))
  }
  function requireWorkspace(groupId: string, cwd: string) {
    const group=open()?.prepare('SELECT workspace FROM groups WHERE id=?').get(groupId)
    if (!group) throw fail(404,'Unknown session group')
    if (group.workspace!==normalizeCwdKey(cwd)) throw fail(409,'Choose a group in the same workspace')
  }
  function change(input: GroupChange, memberIds: readonly string[] = []) {
    const {action}=input
    const groupId = action === 'create' ? undefined : input.groupId
    const name='name' in input && typeof input.name==='string' ? input.name.trim().normalize('NFC') : ''
    if (['create','rename'].includes(action) && (!name || name.length>80 || /[\p{Cc}\u2028\u2029]/u.test(name))) throw fail(400,'Expected a group name of 1 to 80 characters')
    if (action!=='create' && !(action==='move' && groupId===null) && typeof groupId!=='string') throw fail(400,'Expected a group ID')
    const db = open(action==='create')
    if (!db) {
      if (action==='move' && groupId===null) return []
      throw fail(404,'Unknown session group')
    }
    transaction(db, ()=>{
      const group=typeof groupId==='string' ? db.prepare('SELECT * FROM groups WHERE id=?').get(groupId) : undefined
      if (typeof groupId==='string' && !group) throw fail(404,'Unknown session group')
      if (action==='create' || action==='rename') {
        const workspace=action==='create' ? normalizeCwdKey(input.cwd) : text(group?.workspace)
        const key=name.toLowerCase()
        const existing=db.prepare('SELECT id FROM groups WHERE workspace=? AND name_key=?').get(workspace,key)
        if (existing && existing.id!==group?.id) throw fail(409,'A group with this name already exists in the workspace')
        if (action==='rename') db.prepare('UPDATE groups SET name=?,name_key=? WHERE id=?').run(name,key,input.groupId)
        else db.prepare('INSERT INTO groups VALUES(?,?,?,?,?)').run(randomUUID(),workspace,input.cwd,name,key)
      } else if (action==='remove') db.prepare('DELETE FROM groups WHERE id=?').run(input.groupId)
      else if (action==='move') {
        const {kind, cwd, groupId} = input
        if (group && group.workspace!==normalizeCwdKey(cwd)) throw fail(409,'Choose a group in the same workspace')
        const clear=db.prepare('DELETE FROM members WHERE kind=? AND session_id=?')
        for (const id of memberIds) clear.run(kind,id)
        if (group) db.prepare('INSERT INTO members VALUES(?,?,?)').run(kind,memberIds[0],groupId)
      } else throw fail(400,'Unknown session group action')
    })
    return list()
  }
  function forgetDirect(ids: Iterable<string>) {
    const db = open()
    if (db) transaction(db, ()=>{
      const clear=db.prepare("DELETE FROM members WHERE kind='direct' AND session_id=?")
      for (const id of ids) clear.run(id)
    })
  }
  return {list,directMembers,requireWorkspace,change,forgetDirect,close:()=>{ connection?.close(); connection=undefined }}
}
