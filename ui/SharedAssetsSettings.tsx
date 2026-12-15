import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ComponentPropsWithoutRef, type KeyboardEvent,
} from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconRefreshOutlineRegular,
  Input,
  MarkdownText,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
  Tooltip,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  cleanOrphanProfilesApi, deleteSkillApi, migrateSharedHistoryApi, readGlobalInstructionsApi, readSkillApi,
  saveEngineInstructionApi, saveSharedInstructionApi, saveSkillApi, type scanSharedAssetsApi,
} from './chat-api.mts'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { createSidebarHistory } from './sidebar-history.mts'

export const sharedAssetsCopy = {
  en: {
    'sharedAssets.title': 'Skills & Sync',
    'sharedAssets.scan': 'Rescan',
    'sharedAssets.scanning': 'Loading…',
    'sharedAssets.loadFailed': 'Could not check sync status.',
    'sharedAssets.historyActionTitle': '{count} account(s) have unmerged history',
    'sharedAssets.cacheActionTitle': '{count} deleted account cache folder(s) can be cleaned',
    'sharedAssets.unverifiedTitle': '{count} deleted account folder(s) retained because their contents could not be verified',
    'sharedAssets.historyHint': 'Manual repair for separate conversation history only. Before merging, close any external CLI using that history.',
    'sharedAssets.migrateBtn': 'Merge History',
    'sharedAssets.migrating': 'Merging…',
    'sharedAssets.cleanOrphansBtn': 'Clean Cache',
    'sharedAssets.cleaning': 'Cleaning…',
    'sharedAssets.detailsShow': 'Details',
    'sharedAssets.detailsHide': 'Hide',
    'sharedAssets.status.needsMigration': 'Unmerged',
    'sharedAssets.status.orphanHistory': 'Deleted · unmerged history',
    'sharedAssets.status.orphanCache': 'Old cache leftover',
    'sharedAssets.status.orphanUnverified': 'Retained · unverified',
    'sharedAssets.cleanupReason.history': 'Contains unmerged history',
    'sharedAssets.cleanupReason.unverified': 'Contains unverified contents',
    'sharedAssets.cleanupReason.inspectionFailed': 'Folder inspection failed',
    'sharedAssets.migratedOk': 'Merged history for {count} account(s).',
    'sharedAssets.migratedPartial': 'History merge incomplete. Completed: {count}. Close any CLI using the remaining histories and retry.',
    'sharedAssets.migratedNone': 'No separate history needed merging.',
    'sharedAssets.cleanedOk': 'Cleaned {count} old cache folder(s).',
    'sharedAssets.cleanedPartial': 'Cleaned {cleaned} cache folder(s); retained {retained} folder(s).',
    'sharedAssets.cleanedNoneRetained': 'No cache folders were cleaned; retained {retained} folder(s).',
    'sharedAssets.cleanRetainedReasons': '{result} Reasons for retention: {reasons}.',
    'sharedAssets.copyBackup': 'Copy backup path',
    'sharedAssets.copied': 'Copied',
    'sharedAssets.skillsTitle': 'Skills',
    'sharedAssets.skillsAddBtn': 'New',
    'sharedAssets.skillsDedupeBtn': 'Dedupe',
    'sharedAssets.skillsDedupeAllBtn': 'Dedupe ({count})',
    'sharedAssets.skillsSearch': 'Search skills…',
    'sharedAssets.skillsScopeShared': 'Shared',
    'sharedAssets.skillsPaneAvailableShared': 'Non-shared',
    'sharedAssets.skillsPaneActiveShared': 'Shared',
    'sharedAssets.skillsPaneAvailableAgent': 'Available to Add',
    'sharedAssets.skillsPaneActiveAgent': 'Active',
    'sharedAssets.skillsGoAddShared': 'Browse Non-shared',
    'sharedAssets.skillsGoAddAgent': 'Add Skills for {engine}',
    'sharedAssets.skillsGroupSpecific': 'Selected for {engine}',
    'sharedAssets.skillsGroupInherited': 'Inherited from Shared',
    'sharedAssets.skillsManageShared': 'Manage Shared',
    'sharedAssets.skillsUnassigned': 'Unassigned',
    'sharedAssets.skillsUsedBy': '{engines}',
    'sharedAssets.skillsAlsoUsedBy': '+ {engines}',
    'sharedAssets.skillsActionPromote': 'Share',
    'sharedAssets.skillsActionAdd': 'Add',
    'sharedAssets.skillsActionRemove': 'Remove',
    'sharedAssets.skillsEmptyLeft': 'No other non-shared skills.',
    'sharedAssets.skillsEmptyRightShared': 'No shared skills yet.',
    'sharedAssets.skillsEmptyRightAgent': 'No specific skills selected for {engine} yet.',
    'sharedAssets.skillsPromoted': 'Promoted "{name}" to Shared.',
    'sharedAssets.skillsPromotedMerged': 'Promoted "{name}" to Shared (previous {engines} copies deduplicated & backed up).',
    'sharedAssets.skillsUnshared': 'Removed "{name}" from Shared (kept safely in Unassigned).',
    'sharedAssets.skillsAddedToAgent': 'Enabled "{name}" for {engine}.',
    'sharedAssets.skillsAddedNowShared': 'Enabled "{name}" for {engine} (now enabled for all agents → Shared).',
    'sharedAssets.skillsRemovedFromAgent': 'Removed "{name}" from {engine}.',
    'sharedAssets.skillsRemovedUnassigned': 'Removed "{name}" from {engine} (kept safely in Unassigned).',
    'sharedAssets.skillsDedupedOne': 'Removed duplicate copy of "{name}" (backup saved).',
    'sharedAssets.skillsDedupedMany': 'Deduplicated {count} skill(s) (backup saved).',
    'sharedAssets.skillsResolveConflictFirst': 'This skill has conflicting copies. Open it to pick which version to save.',
    'sharedAssets.syncing': 'Syncing…',
    'sharedAssets.syncedOk': 'Deduplicated and synced {count} skill(s) (backup saved).',
    'sharedAssets.noSkills': 'No user skills yet. Click New to create one.',
    'sharedAssets.noMatch': 'No skills match your search.',
    'sharedAssets.conflict': 'Conflict',
    'sharedAssets.duplicate': 'Duplicate',
    'sharedAssets.duplicateIn': '{engines} duplicate',
    'sharedAssets.duplicateHint': '{engines} has a separate local copy alongside ~/.agents/skills, which causes duplicate loading or shadowing.',
    'sharedAssets.nameCollision': 'Name collision',
    'sharedAssets.backToList': 'Back to Skills',
    'sharedAssets.newSkillTitle': 'New Skill',
    'sharedAssets.skillNameLabel': 'Folder name',
    'sharedAssets.skillNamePlaceholder': 'e.g. code-review',
    'sharedAssets.skillDescLabel': 'Description (optional)',
    'sharedAssets.skillDescPlaceholder': 'When should agents use this skill?',
    'sharedAssets.skillScopeLabel': 'Assignment',
    'sharedAssets.skillScopeSharedBtn': 'Shared (All)',
    'sharedAssets.skillScopeNoneBtn': 'Unassigned',
    'sharedAssets.skillScopeHint': 'Shared = ~/.agents/skills · Specific = only selected agents · Unassigned = kept safely without loading in any agent.',
    'sharedAssets.skillContentLabel': 'SKILL.md',
    'sharedAssets.skillSourceLabel': 'Compare version',
    'sharedAssets.modeEdit': 'Edit',
    'sharedAssets.modePreview': 'Preview',
    'sharedAssets.emptyContent': 'Empty',
    'sharedAssets.unsaved': 'Unsaved changes',
    'sharedAssets.skillSaved': 'Saved "{name}".',
    'sharedAssets.skillCreated': 'Created "{name}".',
    'sharedAssets.skillDeleted': 'Deleted "{name}" (backup saved).',
    'sharedAssets.skillScopeUpdated': 'Updated "{name}" → {engines}.',
    'sharedAssets.skillDeleteBtn': 'Delete',
    'sharedAssets.skillDeleteConfirm': 'Delete skill "{name}"? A backup copy is saved automatically.',
    'sharedAssets.skillDeleteConfirmBtn': 'Confirm delete',
    'sharedAssets.saveBtn': 'Save',
    'sharedAssets.saving': 'Saving…',
    'sharedAssets.editBtn': 'Edit',
    'sharedAssets.instructionsTitle': 'Global Instructions',
    'sharedAssets.inst.tabShared': 'Shared',
    'sharedAssets.inst.sharedTitle': 'Shared Global Instructions',
    'sharedAssets.inst.sharedHint': 'Saving automatically updates every agent with "Include shared" enabled, while keeping each agent’s specific rules.',
    'sharedAssets.inst.usedBy': 'Included by: {engines}',
    'sharedAssets.inst.usedByNone': 'Not included by any agent yet',
    'sharedAssets.inst.saveShared': 'Save & Sync',
    'sharedAssets.inst.sharedSaved': 'Saved shared instructions and updated linked agents.',
    'sharedAssets.inst.engineSaved': 'Saved {engine} instructions.',
    'sharedAssets.inst.includeShared': 'Include shared instructions (~/.agents/AGENTS.md)',
    'sharedAssets.inst.previewSharedToggle': 'Preview shared block',
    'sharedAssets.inst.jumpEditShared': 'Edit shared',
    'sharedAssets.inst.specificLabel': '{engine}-specific instructions (optional)',
    'sharedAssets.inst.specificPlaceholder': 'Rules that apply only to {engine}. Leave empty to use shared instructions only.',
    'sharedAssets.inst.linked': 'Shared',
    'sharedAssets.inst.composed': 'Shared + Specific',
    'sharedAssets.inst.custom': 'Specific only',
    'sharedAssets.inst.missing': 'Unset',
    'sharedAssets.inst.copyPath': 'Copy path',
    'sharedAssets.inst.effectivePreview': 'Effective',
    'sharedAssets.inst.effectiveLabel': '{engine} effective instructions (Shared + Specific)',
    'sharedAssets.inst.specificEmptyShared': 'No {engine}-specific rules configured (using shared instructions only).',
    'sharedAssets.inst.matchesSharedHint': 'This file currently has the exact same content as Shared, but is an unlinked copy (edits to Shared will not auto-sync).',
    'sharedAssets.inst.convertToSharedBtn': 'Link to Shared',
    'sharedAssets.inst.codexOverrideWarn': 'Codex prioritizes non-empty AGENTS.override.md over AGENTS.md, so edits below will be ignored until that file is removed or emptied.',
    'sharedAssets.inst.copyOverridePath': 'Copy override path',
    'engineSettings.moreActions': 'More actions',
    'engineSettings.confirmDeleteTitle': 'Delete account "{name}"?',
    'engineSettings.confirmDeleteHint': 'Deleting an account does not delete conversation history. If separate history blocks deletion, use Merge History in Engines & Accounts.',
    'engineSettings.confirmDeleteBtn': 'Delete account',
  },
  zh: {
    'sharedAssets.title': 'Skills 与同步',
    'sharedAssets.scan': '重新扫描',
    'sharedAssets.scanning': '加载中…',
    'sharedAssets.loadFailed': '无法获取同步状态。',
    'sharedAssets.historyActionTitle': '检测到 {count} 个账号有旧会话可合并',
    'sharedAssets.cacheActionTitle': '发现 {count} 个旧账号缓存残留',
    'sharedAssets.unverifiedTitle': '有 {count} 个已删除账号的目录因内容无法核验而保留',
    'sharedAssets.historyHint': '仅用于手动修复单独保存的会话历史。合并前请关闭正在使用这些历史的外部 CLI。',
    'sharedAssets.migrateBtn': '合并旧会话',
    'sharedAssets.migrating': '合并中…',
    'sharedAssets.cleanOrphansBtn': '清理缓存',
    'sharedAssets.cleaning': '清理中…',
    'sharedAssets.detailsShow': '详情',
    'sharedAssets.detailsHide': '收起',
    'sharedAssets.status.needsMigration': '待合并',
    'sharedAssets.status.orphanHistory': '已删账号 · 含旧会话',
    'sharedAssets.status.orphanCache': '旧账号缓存残留',
    'sharedAssets.status.orphanUnverified': '已保留 · 未核验',
    'sharedAssets.cleanupReason.history': '含未合并的旧会话',
    'sharedAssets.cleanupReason.unverified': '含未核验的内容',
    'sharedAssets.cleanupReason.inspectionFailed': '目录检查失败',
    'sharedAssets.migratedOk': '已合并 {count} 个账号的会话历史。',
    'sharedAssets.migratedPartial': '历史合并未全部完成，已完成 {count} 个账号。请关闭占用其余历史的 CLI 后重试。',
    'sharedAssets.migratedNone': '没有需要合并的独立会话历史。',
    'sharedAssets.cleanedOk': '已清理 {count} 个旧账号缓存目录。',
    'sharedAssets.cleanedPartial': '已清理 {cleaned} 个缓存目录，保留了 {retained} 个目录。',
    'sharedAssets.cleanedNoneRetained': '未清理任何缓存目录，保留了 {retained} 个目录。',
    'sharedAssets.cleanRetainedReasons': '{result}保留原因：{reasons}。',
    'sharedAssets.copyBackup': '复制备份路径',
    'sharedAssets.copied': '已复制',
    'sharedAssets.skillsTitle': 'Skills',
    'sharedAssets.skillsAddBtn': '新建',
    'sharedAssets.skillsDedupeBtn': '去重',
    'sharedAssets.skillsDedupeAllBtn': '去重 ({count})',
    'sharedAssets.skillsSearch': '搜索 Skill…',
    'sharedAssets.skillsScopeShared': '公用',
    'sharedAssets.skillsPaneAvailableShared': '未公用',
    'sharedAssets.skillsPaneActiveShared': '已公用',
    'sharedAssets.skillsPaneAvailableAgent': '可添加',
    'sharedAssets.skillsPaneActiveAgent': '已生效',
    'sharedAssets.skillsGoAddShared': '去选入未公用 Skill',
    'sharedAssets.skillsGoAddAgent': '去添加 {engine} 专属 Skill',
    'sharedAssets.skillsGroupSpecific': '{engine} 选用',
    'sharedAssets.skillsGroupInherited': '来自公用（自动生效）',
    'sharedAssets.skillsManageShared': '管理公用',
    'sharedAssets.skillsUnassigned': '未分配',
    'sharedAssets.skillsUsedBy': '{engines}',
    'sharedAssets.skillsAlsoUsedBy': '同时用于 {engines}',
    'sharedAssets.skillsActionPromote': '设为公用',
    'sharedAssets.skillsActionAdd': '选用',
    'sharedAssets.skillsActionRemove': '移出',
    'sharedAssets.skillsEmptyLeft': '暂无其他非公用 Skill。',
    'sharedAssets.skillsEmptyRightShared': '暂无公用 Skill。',
    'sharedAssets.skillsEmptyRightAgent': '{engine} 暂未单独选用专属 Skill。',
    'sharedAssets.skillsPromoted': '已将「{name}」设为公用。',
    'sharedAssets.skillsPromotedMerged': '已将「{name}」收编为公用（原 {engines} 副本已备份并去重）。',
    'sharedAssets.skillsUnshared': '已将「{name}」移出公用，暂存至未分配池（文件未删除）。',
    'sharedAssets.skillsAddedToAgent': '已为 {engine} 启用「{name}」。',
    'sharedAssets.skillsAddedNowShared': '已为 {engine} 启用「{name}」（已覆盖全部端，自动转为公用）。',
    'sharedAssets.skillsRemovedFromAgent': '已从 {engine} 移出「{name}」。',
    'sharedAssets.skillsRemovedUnassigned': '已从 {engine} 移出「{name}」，暂存至未分配池（文件未删除）。',
    'sharedAssets.skillsDedupedOne': '已清理「{name}」的重复副本（已备份）。',
    'sharedAssets.skillsDedupedMany': '已清理 {count} 个 Skill 的重复副本（已备份）。',
    'sharedAssets.skillsResolveConflictFirst': '该 Skill 在多个端存在内容冲突，请先选择以哪个版本为准。',
    'sharedAssets.syncing': '处理中…',
    'sharedAssets.syncedOk': '已完成 {count} 个 Skill 的统一去重（已备份）。',
    'sharedAssets.noSkills': '暂无用户 Skill，点击「新建」即可创建。',
    'sharedAssets.noMatch': '没有匹配的 Skill。',
    'sharedAssets.conflict': '有冲突',
    'sharedAssets.duplicate': '有重复',
    'sharedAssets.duplicateIn': '{engines} 有重复副本',
    'sharedAssets.duplicateHint': '{engines} 本地目录与 ~/.agents/skills 同时存在独立副本，可能导致重复加载或覆盖。',
    'sharedAssets.nameCollision': '名称重名',
    'sharedAssets.backToList': '返回列表',
    'sharedAssets.newSkillTitle': '新建 Skill',
    'sharedAssets.skillNameLabel': '目录名',
    'sharedAssets.skillNamePlaceholder': '例如 code-review',
    'sharedAssets.skillDescLabel': '简介（选填）',
    'sharedAssets.skillDescPlaceholder': '说明什么场景下触发这个 Skill',
    'sharedAssets.skillScopeLabel': '分配范围',
    'sharedAssets.skillScopeSharedBtn': '公用（全部）',
    'sharedAssets.skillScopeNoneBtn': '暂存未分配',
    'sharedAssets.skillScopeHint': '公用 = 全体生效 · 特定端 = 仅选中端可见 · 未分配 = 安全暂存，任何端均不加载。',
    'sharedAssets.skillContentLabel': 'SKILL.md',
    'sharedAssets.skillSourceLabel': '切换冲突版本',
    'sharedAssets.modeEdit': '编辑',
    'sharedAssets.modePreview': '预览',
    'sharedAssets.emptyContent': '（空）',
    'sharedAssets.unsaved': '有未保存更改',
    'sharedAssets.skillSaved': '已保存「{name}」。',
    'sharedAssets.skillCreated': '已新建「{name}」。',
    'sharedAssets.skillDeleted': '已删除「{name}」（已自动备份）。',
    'sharedAssets.skillScopeUpdated': '已更新「{name}」生效端：{engines}。',
    'sharedAssets.skillDeleteBtn': '删除',
    'sharedAssets.skillDeleteConfirm': '确定删除 Skill「{name}」？删除前会自动快照备份。',
    'sharedAssets.skillDeleteConfirmBtn': '确认删除',
    'sharedAssets.saveBtn': '保存',
    'sharedAssets.saving': '保存中…',
    'sharedAssets.editBtn': '编辑',
    'sharedAssets.instructionsTitle': '全局提示词',
    'sharedAssets.inst.tabShared': '公用',
    'sharedAssets.inst.sharedTitle': '公用全局提示词',
    'sharedAssets.inst.sharedHint': '保存后会自动同步给所有开启「叠加公用」的端，各端自己的特定规则不受影响。',
    'sharedAssets.inst.usedBy': '当前生效端：{engines}',
    'sharedAssets.inst.usedByNone': '暂无端引用公用提示词',
    'sharedAssets.inst.saveShared': '保存并同步各端',
    'sharedAssets.inst.sharedSaved': '已保存公用提示词并同步引用端。',
    'sharedAssets.inst.engineSaved': '已保存 {engine} 全局提示词。',
    'sharedAssets.inst.includeShared': '叠加公用提示词（~/.agents/AGENTS.md）',
    'sharedAssets.inst.previewSharedToggle': '查看公用提示词内容',
    'sharedAssets.inst.jumpEditShared': '去编辑公用',
    'sharedAssets.inst.specificLabel': '{engine} 特定提示词（选填）',
    'sharedAssets.inst.specificPlaceholder': '仅对 {engine} 生效的规则；留空则纯用公用提示词。',
    'sharedAssets.inst.linked': '仅公用',
    'sharedAssets.inst.composed': '公用 + 特定',
    'sharedAssets.inst.custom': '仅特定',
    'sharedAssets.inst.missing': '未配置',
    'sharedAssets.inst.copyPath': '复制路径',
    'sharedAssets.inst.effectivePreview': '最终生效',
    'sharedAssets.inst.effectiveLabel': '{engine} 最终生效内容（公用 + 特定）',
    'sharedAssets.inst.specificEmptyShared': '未配置 {engine} 特定提示词（当前直接使用公用提示词）。',
    'sharedAssets.inst.matchesSharedHint': '当前文件内容与公用提示词完全一致，但属于独立副本（修改公用时不会自动同步）。',
    'sharedAssets.inst.convertToSharedBtn': '转为引用公用',
    'sharedAssets.inst.codexOverrideWarn': '检测到非空的 AGENTS.override.md。Codex 会优先读取它并忽略 AGENTS.md，需移除或清空后下方配置才会生效。',
    'sharedAssets.inst.copyOverridePath': '复制 override 路径',
    'engineSettings.moreActions': '更多操作',
    'engineSettings.confirmDeleteTitle': '确定删除账号「{name}」？',
    'engineSettings.confirmDeleteHint': '删除账号不会删除会话历史。若独立保存的历史阻止删除，可在「引擎与账号」中手动合并旧会话。',
    'engineSettings.confirmDeleteBtn': '确认删除',
  },
}

type Translate = (key: string, params?: Record<string, string | number>) => string
type Report = Awaited<ReturnType<typeof scanSharedAssetsApi>>

export function latestAssetReport(current: Report | null, next: Report | null) {
  return current && (!next || current.scannedAt > next.scannedAt) ? current : next
}
type Instructions = Awaited<ReturnType<typeof readGlobalInstructionsApi>>
type Skill = Report['skills']['skills'][number]
type SkillDetail = Awaited<ReturnType<typeof readSkillApi>>
type Engine = Skill['enabledEngines'][number]
type Scope = 'shared' | Engine
type EditorMode = 'preview' | 'edit'
type Notice = { text: string; error: boolean; backupDir?: string }
type ReportProps = { report: Report | null; onReportChange?: (report: Report | null, optimistic?: boolean) => void; t: Translate }

const ENGINE_KEYS: Engine[] = ['dsh', 'claude', 'codex', 'agy']
const ENGINE_SHORT_LABELS = { dsh: 'DSH', claude: 'Claude', codex: 'Codex', agy: 'AGY', canonical: '共享源', scoped: '部分共享' }

function failureNotice(error: unknown, t: Translate): Notice {
  const message = error && typeof error === 'object' && 'message' in error ? error.message : undefined
  return { text: typeof message === 'string' && message || t('request.failed'), error: true }
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function buildNewSkillTemplate(name: string, description: string, body: string) {
  const safeName = (name || '').trim()
  const safeDesc = (description || '').trim()
  const safeBody = (body || '').trim()
  const fm = ['---', `name: ${safeName}`]
  if (safeDesc) fm.push(`description: ${safeDesc}`)
  fm.push('---', '')
  return fm.join('\n') + (safeBody ? `${safeBody}\n` : `# ${safeName}\n\n`)
}

function splitFrontmatter(raw: string) {
  const text = String(raw || '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!match) return { meta: [], body: text }
  const meta = []
  for (const line of match[1].split('\n')) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim())
    if (kv) meta.push({ key: kv[1], value: kv[2].trim().replace(/^['"]|['"]$/g, '') })
  }
  return { meta, body: text.slice(match[0].length) }
}

function MarkdownPreviewBox({ text, compact = false, emptyLabel, t }: {
  text?: string; compact?: boolean; emptyLabel: string; t: Translate
}) {
  const labels = useMemo(() => ({
    footnotes: t('footnotes'),
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
  }), [t])
  const trimmed = String(text || '').trim()
  const cls = compact ? 'dchat-markdown-preview dchat-markdown-preview--compact' : 'dchat-markdown-preview'
  if (!trimmed) {
    return <div className={cls}><span className="dchat-transfer-empty">{emptyLabel}</span></div>
  }
  const { meta, body } = splitFrontmatter(trimmed)
  return <div className={cls}>
    {meta.length > 0 && <dl className="dchat-fm-meta">
      {meta.map(item => <div key={item.key} className="dchat-fm-row">
        <dt>{item.key}</dt>
        <dd>{item.value}</dd>
      </div>)}
    </dl>}
    {body.trim() && <div className="dchat-preview-markdown"><MarkdownText text={body.trim()} labels={labels} /></div>}
  </div>
}

function AutoGrowTextarea({ value, className, minRows = 8, ...props }: ComponentPropsWithoutRef<'textarea'> & { minRows?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let scroller = el.parentElement
    while (scroller && scroller !== document.body) {
      const style = window.getComputedStyle(scroller)
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') break
      scroller = scroller.parentElement
    }
    const prevTop = scroller?.scrollTop
    el.style.height = 'auto'
    el.style.height = `${Math.max(el.scrollHeight, minRows * 18 + 18)}px`
    if (scroller && prevTop != null && scroller.scrollTop !== prevTop) {
      scroller.scrollTop = prevTop
    }
  }, [value, minRows])
  return <textarea ref={ref} rows={minRows} className={className} value={value} {...props} />
}

function useCopyText() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyText = async (key: string, text?: string) => {
    if (!text) return
    try {
      await writeClipboard(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(cur => cur === key ? null : cur), 1500)
    } catch {}
  }
  return { copiedKey, copyText }
}

function NoticeBar({ notice, copiedKey, copyText, onDismiss, floating = false, t }: ReturnType<typeof useCopyText> & {
  notice: Notice | null; onDismiss?: () => void; floating?: boolean; t: Translate
}) {
  if (!notice) return null
  const cls = [
    'dchat-shared-feedback',
    notice.error ? 'dchat-archive-error' : '',
    floating ? 'dchat-floating-notice' : '',
  ].filter(Boolean).join(' ')
  return <div role={notice.error ? 'alert' : 'status'} className={cls}>
    <span className="dchat-feedback-text">{notice.text}</span>
    <div className="dchat-editor-actions">
      {notice.backupDir && <Button variant="ghost" size="sm" onClick={() => void copyText('backup', notice.backupDir)}>
        {t(copiedKey === 'backup' ? 'sharedAssets.copied' : 'sharedAssets.copyBackup')}
      </Button>}
      {onDismiss && <Button variant="ghost" size="sm" aria-label={t('cancel')} onClick={onDismiss}>×</Button>}
    </div>
  </div>
}

function cleanupReasonKey(reason?: string) {
  switch (reason) {
    case 'contains_unmigrated_history': return 'sharedAssets.cleanupReason.history'
    case 'unverified_contents': return 'sharedAssets.cleanupReason.unverified'
    case 'inspection_failed': return 'sharedAssets.cleanupReason.inspectionFailed'
    default: return null
  }
}

export function HistoryMigrationBanner({ report, onReportChange, engineSource, history, t }: ReportProps & {
  engineSource?: Pick<ReturnType<typeof createEngineCatalog>, 'refreshAfterChange'>
  history?: Pick<ReturnType<typeof createSidebarHistory>, 'refresh'>
}) {
  const [busy, setBusy] = useState<'migrate' | 'clean' | null>(null)
  const [showDetails, setShowDetails] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const { copiedKey, copyText } = useCopyText()

  const summary = report?.summary
  const migrateIssues = (summary?.profilesNeedingMigration || 0) + (summary?.orphansWithHistory || 0)
  const cacheOrphans = summary?.orphansCacheOnly || 0
  const unverifiedOrphans = summary?.orphansUnverified || 0
  const hasAction = migrateIssues > 0 || cacheOrphans > 0
  const hasIssues = hasAction || unverifiedOrphans > 0
  const actionableRows = useMemo(() => [
    ...(report?.profiles || []).filter(p => p.needsMigration).map(p => ({ ...p, isOrphan: false as const })),
    ...(report?.orphans || []).map(o => ({ ...o, isOrphan: true as const })),
  ], [report])

  if (!hasIssues && !notice) return null

  const handleMigrate = async () => {
    if (busy) return
    setBusy('migrate')
    setNotice(null)
    try {
      const res = await migrateSharedHistoryApi({ includeOrphans: true })
      if (res.scan) onReportChange?.(res.scan)
      const message = !res.ok ? 'sharedAssets.migratedPartial' : res.migratedCount > 0 ? 'sharedAssets.migratedOk' : 'sharedAssets.migratedNone'
      setNotice({
        text: t(message, { count: res.migratedCount }),
        backupDir: res.backupDir,
        error: !res.ok,
      })
      void engineSource?.refreshAfterChange?.()
      void history?.refresh?.()
    } catch (error) {
      setNotice(failureNotice(error, t))
    } finally {
      setBusy(null)
    }
  }

  const handleCleanOrphans = async () => {
    if (busy) return
    setBusy('clean')
    setNotice(null)
    try {
      const res = await cleanOrphanProfilesApi({})
      if (res.scan) onReportChange?.(res.scan)
      const cleaned = res.cleaned?.length || 0
      const skipped = res.skipped || []
      const retained = skipped.length
      const result = retained > 0
        ? t(cleaned > 0 ? 'sharedAssets.cleanedPartial' : 'sharedAssets.cleanedNoneRetained', { cleaned, retained })
        : t('sharedAssets.cleanedOk', { count: cleaned })
      const reasonKeys = new Set(skipped.map(row => cleanupReasonKey(row.reason)).filter(key => key !== null))
      const reasons = [...reasonKeys].map(key => t(key)).join(' / ')
      setNotice({ text: reasons ? t('sharedAssets.cleanRetainedReasons', { result, reasons }) : result, error: false })
    } catch (error) {
      setNotice(failureNotice(error, t))
    } finally {
      setBusy(null)
    }
  }

  return <>
    <NoticeBar notice={notice} copiedKey={copiedKey} copyText={copyText} t={t} />
    {hasIssues && <div className="dchat-archive-row dchat-engine-row dchat-action-banner">
      <div className="dchat-engine-header">
        <div className="dchat-archive-detail">
          {hasAction && <span className="dchat-shared-card-title">
            {migrateIssues > 0
              ? t('sharedAssets.historyActionTitle', { count: migrateIssues })
              : t('sharedAssets.cacheActionTitle', { count: cacheOrphans })}
          </span>}
          {unverifiedOrphans > 0 && <span className={hasAction ? 'dchat-archive-meta' : 'dchat-shared-card-title'}>
            {t('sharedAssets.unverifiedTitle', { count: unverifiedOrphans })}
          </span>}
          {migrateIssues > 0 && <span className="dchat-archive-meta">{t('sharedAssets.historyHint')}</span>}
        </div>
        <div className="dchat-engine-actions">
          {migrateIssues > 0 && <Button variant="primary" size="sm" disabled={Boolean(busy)} onClick={() => void handleMigrate()}>
            {busy === 'migrate' ? t('sharedAssets.migrating') : t('sharedAssets.migrateBtn')}
          </Button>}
          {cacheOrphans > 0 && <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => void handleCleanOrphans()}>
            {busy === 'clean' ? t('sharedAssets.cleaning') : t('sharedAssets.cleanOrphansBtn')}
          </Button>}
          <Button variant="ghost" size="sm" aria-expanded={showDetails} onClick={() => setShowDetails(v => !v)}>
            {t(showDetails ? 'sharedAssets.detailsHide' : 'sharedAssets.detailsShow')}
          </Button>
        </div>
      </div>

      {showDetails && actionableRows.length > 0 && <ul className="dchat-shared-sublist">
        {actionableRows.map(row => {
          let badge: { tone: 'warning' | 'neutral'; key: string } = { tone: 'warning', key: 'sharedAssets.status.needsMigration' }
          if (row.isOrphan) {
            if (row.classification === 'cache_only') badge = { tone: 'neutral', key: 'sharedAssets.status.orphanCache' }
            else if (row.classification === 'has_history') badge = { tone: 'warning', key: 'sharedAssets.status.orphanHistory' }
            else badge = { tone: 'warning', key: 'sharedAssets.status.orphanUnverified' }
          }
          const reasonKey = row.isOrphan ? cleanupReasonKey(row.cleanupReason) : null
          return <li key={`${row.engineId}:${row.profileId}`} className="dchat-shared-subrow">
            <div className="dchat-shared-subinfo">
              <span className="dchat-archive-engine">{ENGINE_SHORT_LABELS[row.engineId] || row.engineId}</span>
              <span>{(!row.isOrphan && row.name) || row.profileId.slice(0, 8)}</span>
              <Tag tone={badge.tone}>{t(badge.key)}</Tag>
            </div>
            {reasonKey && <span className="dchat-archive-meta">{t(reasonKey)}</span>}
            <span className="dchat-archive-meta">
              {(row.divergedFiles ?? 0) > 0 ? `${row.divergedFiles} file(s)` : formatBytes(row.isOrphan ? row.bytes : 0)}
            </span>
          </li>
        })}
      </ul>}
    </div>}
  </>
}

/**
 * Dedicated Skills tab:
 * - Top scope selector ([Shared] [DSH] [Claude] [Codex] [AGY]) scales cleanly to any number of agents.
 * - Dual-pane transfer list:
 *   - In Shared: Left = non-shared skills (tagged if used by specific agents); Right = shared skills.
 *   - In Agent A: Left = non-shared skills not used by A; Right = A's selected skills + inherited shared skills.
 * - Clicking any skill name opens a full-width editor/preview/conflict-resolver.
 */
function projectSkillMove(report: Report | null, skillName: string, nextEngines: Engine[]): Report | null {
  if (!report?.skills?.skills) return report
  const nextSet = new Set(nextEngines)
  const skills = report.skills.skills.map((s): Skill => {
    if (s.name !== skillName) return s
    const engines = { ...s.engines }
    for (const k of ENGINE_KEYS) {
      engines[k] = nextSet.has(k) ? (nextEngines.length === 1 ? 'local' : 'linked') : 'missing'
    }
    const inCanonical = nextEngines.length === ENGINE_KEYS.length
    const scope = inCanonical
      ? 'all'
      : nextEngines.length === 1
        ? 'single'
        : nextEngines.length > 1
          ? 'partial'
          : 'unassigned'
    return {
      ...s,
      inCanonical,
      hasDuplicate: false,
      duplicateEngines: [],
      engines,
      enabledEngines: nextEngines,
      scope,
    }
  })
  const needsSyncCount = skills.filter(s => s.hasConflict || s.hasDuplicate || s.duplicateFrontmatterName).length
  const duplicateCount = skills.filter(s => s.hasDuplicate || s.duplicateFrontmatterName).length
  return {
    ...report,
    skills: { ...report.skills, skills, needsSyncCount, duplicateCount },
    summary: report.summary ? { ...report.summary, skillsNeedingSync: needsSyncCount } : report.summary,
  }
}

type SkillView = { mode: 'create' } | { mode: 'edit'; name: string; selectedSource?: SkillDetail['sourceEngine'] }
type SkillAction = {
  metaTag?: string
  actionLabel?: string
  onAction?: (skill: Skill) => void
  actionVariant?: 'outline' | 'ghost'
}

export function SkillsManager({ report, loading, onRescan, onReportChange, t }: ReportProps & {
  loading: boolean; onRescan?: () => void
}) {
  const [busy, setBusy] = useState<'save-skill' | 'delete-skill' | 'dedupe-all' | null>(null)
  const [pendingMoves, setPendingMoves] = useState(() => new Set<string>())
  const [notice, setNotice] = useState<Notice | null>(null)
  const { copiedKey, copyText } = useCopyText()
  const [activeScope, setActiveScope] = useState<Scope>('shared')
  const paneId = useId()
  const editorId = useId()
  const [paneTab, setPaneTab] = useState<'active' | 'available'>('active')
  const [query, setQuery] = useState('')
  const [showInherited, setShowInherited] = useState(false)

  const [view, setView] = useState<SkillView | null>(null)
  const [editorMode, setEditorMode] = useState<EditorMode>('preview')
  const [skillDetail, setSkillDetail] = useState<SkillDetail | null>(null)
  const [loadingSource, setLoadingSource] = useState(false)

  // Form state for create / edit
  const [draftName, setDraftName] = useState('')
  const [draftDesc, setDraftDesc] = useState('')
  const [draftContent, setDraftContent] = useState('')
  const [draftEngines, setDraftEngines] = useState(ENGINE_KEYS)
  const [savedSnapshot, setSavedSnapshot] = useState<{ content: string; engines: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const reportRef = useRef(report)
  reportRef.current = report
  const inFlightMovesRef = useRef(0)
  const moveResult = useRef<Report | null>(null)
  const editorRevision = useRef(0)

  const allSkills = report?.skills?.skills || []
  const dedupableSkills = useMemo(() => allSkills.filter(s => s.hasDuplicate && !s.hasConflict), [allSkills])

  const isSharedSkill = (s: Skill) => s.scope === 'all' && !s.hasConflict
  const enabledOf = (s: Skill) => s.enabledEngines || ENGINE_KEYS.filter(k => s.engines[k] !== 'missing')
  const matchesQuery = useCallback((s: Skill) => {
    const needle = query.trim().toLowerCase()
    if (!needle) return true
    return s.name.toLowerCase().includes(needle) || (s.description || '').toLowerCase().includes(needle)
  }, [query])

  const sharedSkills = useMemo(() => allSkills.filter(isSharedSkill), [allSkills])
  const nonSharedSkills = useMemo(() => allSkills.filter(s => !isSharedSkill(s)), [allSkills])

  const filteredShared = useMemo(() => sharedSkills.filter(matchesQuery), [sharedSkills, matchesQuery])
  const filteredNonShared = useMemo(() => [...nonSharedSkills.filter(matchesQuery)].sort((a, b) => {
    const rank = (item: Skill) => (item.hasConflict || item.hasDuplicate || item.duplicateFrontmatterName ? 0 : enabledOf(item).length > 0 ? 1 : 2)
    return rank(a) - rank(b) || a.name.localeCompare(b.name)
  }), [nonSharedSkills, matchesQuery])

  const agentAvailable = useMemo(() => {
    if (activeScope === 'shared') return []
    return filteredNonShared.filter(s => !enabledOf(s).includes(activeScope))
  }, [activeScope, filteredNonShared])

  const agentSelected = useMemo(() => {
    if (activeScope === 'shared') return []
    return filteredNonShared.filter(s => enabledOf(s).includes(activeScope))
  }, [activeScope, filteredNonShared])

  const specificCountFor = (eng: Engine) => nonSharedSkills.filter(s => enabledOf(s).includes(eng)).length

  const openCreate = () => {
    editorRevision.current++
    setLoadingSource(false)
    setNotice(null)
    setConfirmDelete(false)
    setEditorMode('edit')
    setSkillDetail(null)
    setDraftName('')
    setDraftDesc('')
    setDraftContent('')
    setDraftEngines(activeScope === 'shared' ? ENGINE_KEYS : [activeScope])
    setSavedSnapshot(null)
    setView({ mode: 'create' })
  }

  const openEdit = async (name: string, sourceEngine?: SkillDetail['sourceEngine'], pendingTargetEngines?: Engine[]) => {
    const token = ++editorRevision.current
    if (sourceEngine) {
      setLoadingSource(true)
      setNotice(null)
      setView({ mode: 'edit', name })
    }
    try {
      const detail = await readSkillApi(name, sourceEngine)
      if (editorRevision.current !== token) return
      // The server may fall back to another copy if the requested source disappeared.
      if (sourceEngine && detail.sourceEngine !== sourceEngine) {
        setNotice({ text: t('sharedAssets.skillsResolveConflictFirst'), error: true })
        return
      }
      const currentEngines = detail.enabledEngines || []
      const nextEngines = Array.isArray(pendingTargetEngines) ? pendingTargetEngines : currentEngines
      setConfirmDelete(false)
      if (!view) setEditorMode('preview')
      setSkillDetail(detail)
      setDraftContent(detail.content || '')
      setDraftEngines(nextEngines)
      setSavedSnapshot({ content: detail.content || '', engines: currentEngines.join(',') })
      setView({ mode: 'edit', name, selectedSource: sourceEngine })
    } catch (error) {
      if (editorRevision.current !== token) return
      setNotice(failureNotice(error, t))
    } finally {
      if (editorRevision.current === token) setLoadingSource(false)
    }
  }

  const closeDetail = () => {
    editorRevision.current++
    setLoadingSource(false)
    setView(null)
    setSkillDetail(null)
    setConfirmDelete(false)
  }

  const runSkillMove = async (
    skill: Skill, nextEngines: Engine[], buildNoticeText: (result: Awaited<ReturnType<typeof saveSkillApi>>) => string,
  ) => {
    if (pendingMoves.has(skill.name) || busy === 'dedupe-all') return
    if (skill.hasConflict) {
      void openEdit(skill.name, undefined, nextEngines)
      return
    }
    // Optimistically project the move immediately so the UI never flashes/freezes or dims unrelated buttons
    const projected = projectSkillMove(reportRef.current, skill.name, nextEngines)
    reportRef.current = projected
    onReportChange?.(projected, true)

    inFlightMovesRef.current++
    setPendingMoves(prev => {
      const next = new Set(prev)
      next.add(skill.name)
      return next
    })
    try {
      const res = await saveSkillApi({ name: skill.name, engines: nextEngines })
      moveResult.current = latestAssetReport(moveResult.current, res.scan)
      const text = buildNoticeText(res)
      if (text) {
        setNotice({ text, backupDir: res.backupDir, error: false })
      }
    } catch (error) {
      setNotice(failureNotice(error, t))
      void onRescan?.()
    } finally {
      inFlightMovesRef.current--
      if (!inFlightMovesRef.current && moveResult.current) {
        reportRef.current = latestAssetReport(reportRef.current, moveResult.current)
        moveResult.current = null
        onReportChange?.(reportRef.current)
      }
      setPendingMoves(prev => {
        if (!prev.has(skill.name)) return prev
        const next = new Set(prev)
        next.delete(skill.name)
        return next
      })
    }
  }

  // Promote a non-shared skill to Shared.
  const handlePromoteToShared = async (skill: Skill) => {
    const prevEngines = enabledOf(skill)
    await runSkillMove(skill, ENGINE_KEYS, () =>
      prevEngines.length
        ? t('sharedAssets.skillsPromotedMerged', { name: skill.name, engines: prevEngines.map(k => ENGINE_SHORT_LABELS[k]).join(' · ') })
        : t('sharedAssets.skillsPromoted', { name: skill.name }),
    )
  }

  // Remove a skill from Shared -> safely move to Unassigned pool (never deletes files)
  const handleUnshare = async (skill: Skill) => {
    await runSkillMove(skill, [], () => t('sharedAssets.skillsUnshared', { name: skill.name }))
  }

  // Add a non-shared skill to a specific agent A
  const handleAddToAgent = async (skill: Skill, eng: Engine) => {
    const prev = enabledOf(skill)
    const next = ENGINE_KEYS.filter(k => k === eng || prev.includes(k))
    const engLabel = ENGINE_SHORT_LABELS[eng] || eng
    await runSkillMove(skill, next, () =>
      next.length === ENGINE_KEYS.length
        ? t('sharedAssets.skillsAddedNowShared', { name: skill.name, engine: engLabel })
        : t('sharedAssets.skillsAddedToAgent', { name: skill.name, engine: engLabel }),
    )
  }

  // Remove a specific skill from agent A (if last agent, safely keeps it in Unassigned pool)
  const handleRemoveFromAgent = async (skill: Skill, eng: Engine) => {
    const prev = enabledOf(skill)
    const next = prev.filter(k => k !== eng)
    const engLabel = ENGINE_SHORT_LABELS[eng] || eng
    await runSkillMove(skill, next, () =>
      next.length === 0
        ? t('sharedAssets.skillsRemovedUnassigned', { name: skill.name, engine: engLabel })
        : t('sharedAssets.skillsRemovedFromAgent', { name: skill.name, engine: engLabel }),
    )
  }

  const toggleDraftEngine = (eng: Engine) => {
    setDraftEngines(prev => prev.includes(eng)
      ? prev.filter(k => k !== eng)
      : ENGINE_KEYS.filter(k => k === eng || prev.includes(k)))
  }

  const needsSource = view?.mode === 'edit' && skillDetail?.hasConflict && !view.selectedSource

  const handleSaveDetail = async () => {
    if (busy || loadingSource || needsSource || confirmDelete) return
    const token = editorRevision.current
    if (view?.mode === 'create') {
      if (!draftName.trim()) return
      setBusy('save-skill')
      setNotice(null)
      try {
        const name = draftName.trim()
        const content = draftContent.trim().startsWith('---')
          ? draftContent
          : buildNewSkillTemplate(name, draftDesc, draftContent)
        const res = await saveSkillApi({ name, content, engines: draftEngines, isNew: true })
        if (res.scan) onReportChange?.(res.scan)
        if (editorRevision.current !== token) return
        setNotice({ text: t('sharedAssets.skillCreated', { name }), error: false })
        closeDetail()
      } catch (error) {
        if (editorRevision.current === token) setNotice(failureNotice(error, t))
      } finally {
        setBusy(null)
      }
      return
    }
    if (view?.mode === 'edit') {
      setBusy('save-skill')
      setNotice(null)
      try {
        const res = await saveSkillApi({
          name: view.name,
          content: draftContent,
          engines: draftEngines,
          sourceEngine: skillDetail?.sourceEngine,
        })
        if (res.scan) onReportChange?.(res.scan)
        if (editorRevision.current !== token) return
        const refreshed = await readSkillApi(view.name).catch(() => null)
        if (editorRevision.current !== token) return
        if (refreshed) {
          const engines = refreshed.enabledEngines || []
          setView({ mode: 'edit', name: view.name })
          setSkillDetail(refreshed)
          setDraftContent(current => current === draftContent ? refreshed.content || '' : current)
          setDraftEngines(current => current === draftEngines ? engines : current)
          setSavedSnapshot({ content: refreshed.content || '', engines: engines.join(',') })
        }
        setNotice({ text: t('sharedAssets.skillSaved', { name: view.name }), backupDir: res.backupDir, error: false })
      } catch (error) {
        if (editorRevision.current === token) setNotice(failureNotice(error, t))
      } finally {
        setBusy(null)
      }
    }
  }

  const handleDeleteDetail = async () => {
    if (busy || loadingSource || view?.mode !== 'edit') return
    const token = editorRevision.current
    setBusy('delete-skill')
    setNotice(null)
    try {
      const res = await deleteSkillApi(view.name)
      if (res.scan) onReportChange?.(res.scan)
      if (editorRevision.current !== token) return
      setNotice({ text: t('sharedAssets.skillDeleted', { name: view.name }), backupDir: res.backupDir, error: false })
      closeDetail()
    } catch (error) {
      if (editorRevision.current === token) setNotice(failureNotice(error, t))
    } finally {
      setBusy(null)
    }
  }

  const handleDedupeSkill = async (skill: Skill) => {
    await runSkillMove(skill, enabledOf(skill), () => t('sharedAssets.skillsDedupedOne', { name: skill.name }))
  }

  const handleDedupeAll = async () => {
    if (busy || inFlightMovesRef.current || dedupableSkills.length === 0) return
    setBusy('dedupe-all')
    try {
      let lastScan: Report | null = null
      let lastBackup: string | undefined
      let count = 0
      for (const { name } of dedupableSkills) {
        const skill = latestAssetReport(reportRef.current, lastScan)?.skills.skills.find(item => item.name === name)
        if (!skill?.hasDuplicate || skill.hasConflict) continue
        const res = await saveSkillApi({ name: skill.name, engines: enabledOf(skill) })
        if (res.scan) lastScan = res.scan
        if (res.backupDir) lastBackup = res.backupDir
        count++
      }
      if (lastScan) {
        reportRef.current = latestAssetReport(reportRef.current, lastScan)
        onReportChange?.(reportRef.current)
      }
      setNotice({ text: t('sharedAssets.skillsDedupedMany', { count }), backupDir: lastBackup, error: false })
    } catch (error) {
      setNotice(failureNotice(error, t))
    } finally {
      setBusy(null)
    }
  }

  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      void handleSaveDetail()
    }
  }

  const isDirty = view?.mode === 'edit' && savedSnapshot &&
    (draftContent !== savedSnapshot.content || draftEngines.join(',') !== savedSnapshot.engines || skillDetail?.hasConflict || skillDetail?.hasDuplicate)

  // Detail View (Create or Edit Skill — spacious, zero nested scroll)
  if (view) {
    const isCreate = view.mode === 'create'
    const previewText = isCreate
      ? (draftContent.trim().startsWith('---') ? draftContent : buildNewSkillTemplate(draftName || 'my-skill', draftDesc, draftContent))
      : draftContent

    return <div className="dchat-settings-stack">
      <div className="dchat-archive-row dchat-engine-row">
        <div className="dchat-detail-topbar">
          <div className="dchat-detail-title-group">
            <Button variant="ghost" size="sm" onClick={closeDetail}>← {t('sharedAssets.backToList')}</Button>
            <strong className="dchat-detail-title">{isCreate ? t('sharedAssets.newSkillTitle') : view.name}</strong>
            {isDirty && <Tag tone="warning">{t('sharedAssets.unsaved')}</Tag>}
          </div>
          <div className="dchat-editor-actions">
            {skillDetail?.path && <Button variant="ghost" size="sm" onClick={() => void copyText('skill-path', skillDetail.path)}>
              {t(copiedKey === 'skill-path' ? 'sharedAssets.copied' : 'sharedAssets.inst.copyPath')}
            </Button>}
          </div>
        </div>

        <div className="dchat-detail-body">
          {isCreate && <div className="dchat-form-grid-2">
            <div className="dchat-profile-field">
              <span className="dchat-profile-field-label">{t('sharedAssets.skillNameLabel')}</span>
              <Input type="text" className="dchat-profile-input-wrap" value={draftName}
                onChange={e => setDraftName(e.target.value)} placeholder={t('sharedAssets.skillNamePlaceholder')} />
            </div>
            <div className="dchat-profile-field">
              <span className="dchat-profile-field-label">{t('sharedAssets.skillDescLabel')}</span>
              <Input type="text" className="dchat-profile-input-wrap" value={draftDesc}
                onChange={e => setDraftDesc(e.target.value)} placeholder={t('sharedAssets.skillDescPlaceholder')} />
            </div>
          </div>}

          <div className="dchat-profile-field">
            <span className="dchat-profile-field-label">{t('sharedAssets.skillScopeLabel')}</span>
            <div className="dchat-engine-pill-group">
              <button type="button" className="dchat-engine-pill-btn"
                disabled={loadingSource}
                data-active={draftEngines.length === ENGINE_KEYS.length || undefined}
                onClick={() => setDraftEngines(ENGINE_KEYS)}>
                {t('sharedAssets.skillScopeSharedBtn')}
              </button>
              <button type="button" className="dchat-engine-pill-btn"
                disabled={loadingSource}
                data-active={draftEngines.length === 0 || undefined}
                onClick={() => setDraftEngines([])}>
                {t('sharedAssets.skillScopeNoneBtn')}
              </button>
              <span className="dchat-pill-divider" aria-hidden="true" />
              {ENGINE_KEYS.map(key => {
                const active = draftEngines.includes(key)
                return <button key={key} type="button" className="dchat-engine-pill-btn" disabled={loadingSource}
                  data-active={active || undefined} aria-pressed={active}
                  onClick={() => toggleDraftEngine(key)}>
                  {ENGINE_SHORT_LABELS[key]}
                </button>
              })}
            </div>
            <p className="dchat-profile-field-hint">{t('sharedAssets.skillScopeHint')}</p>
          </div>

          {needsSource && <p className="dchat-profile-field-hint" role="status">{t('sharedAssets.skillsResolveConflictFirst')}</p>}
          {!isCreate && skillDetail && skillDetail.sources?.length > 1 && <div className="dchat-profile-field">
            <span className="dchat-profile-field-label">{t('sharedAssets.skillSourceLabel')}</span>
            <div className="dchat-source-pills">
              {skillDetail.sources.map(src => <Button
                key={src.engine}
                variant={!needsSource && skillDetail.sourceEngine === src.engine ? 'primary' : 'outline'}
                aria-pressed={!needsSource && skillDetail.sourceEngine === src.engine}
                disabled={Boolean(busy) || confirmDelete}
                size="sm"
                onClick={() => void openEdit(view.name, src.engine, draftEngines)}
              >
                {ENGINE_SHORT_LABELS[src.engine] || src.engine}
              </Button>)}
            </div>
          </div>}

          <div className="dchat-profile-field">
            <div className="dchat-field-head">
              <span className="dchat-profile-field-label">{t('sharedAssets.skillContentLabel')}</span>
              <SegmentedControl
                id={editorId}
                value={editorMode}
                onChange={setEditorMode}
                label={t('sharedAssets.skillContentLabel')}
                options={[
                  { value: 'preview', label: t('sharedAssets.modePreview') },
                  { value: 'edit', label: t('sharedAssets.modeEdit') },
                ]}
              />
            </div>
            {editorMode === 'edit' ? (
              <AutoGrowTextarea minRows={10} className="dchat-code-textarea" value={draftContent} readOnly={Boolean(needsSource || loadingSource)}
                onChange={e => setDraftContent(e.target.value)} onKeyDown={onEditorKeyDown}
                placeholder="# Instructions…" />
            ) : (
              <MarkdownPreviewBox text={previewText} emptyLabel={t('sharedAssets.emptyContent')} t={t} />
            )}
          </div>

          {confirmDelete && !isCreate ? <div className="dchat-confirm-bar" role="alertdialog">
            <span>{t('sharedAssets.skillDeleteConfirm', { name: view.name })}</span>
            <div className="dchat-editor-actions">
              <Button variant="outline" size="sm" className="dchat-profile-danger" disabled={Boolean(busy)} onClick={() => void handleDeleteDetail()}>
                {t('sharedAssets.skillDeleteConfirmBtn')}
              </Button>
              <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => setConfirmDelete(false)}>
                {t('cancel')}
              </Button>
            </div>
          </div> : <div className="dchat-editor-footer">
            <div className="dchat-editor-actions">
              <Button variant="primary" size="sm"
                disabled={Boolean(busy || loadingSource || needsSource) || (isCreate && !draftName.trim()) || (!isCreate && !isDirty)}
                onClick={() => void handleSaveDetail()}>
                {busy === 'save-skill' ? t('sharedAssets.saving') : t('sharedAssets.saveBtn')}
              </Button>
              <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={closeDetail}>
                {t('cancel')}
              </Button>
            </div>
            {!isCreate && <Button variant="ghost" size="sm" className="dchat-profile-danger" disabled={Boolean(busy) || loadingSource} onClick={() => setConfirmDelete(true)}>
              {t('sharedAssets.skillDeleteBtn')}
            </Button>}
          </div>}
        </div>
      </div>
      <NoticeBar notice={notice} copiedKey={copiedKey} copyText={copyText} onDismiss={() => setNotice(null)} floating t={t} />
    </div>
  }

  // Scope-first Transfer View (clean vertical stack, optimistic updates, zero layout jump)
  const activeEngLabel = activeScope === 'shared' ? t('sharedAssets.skillsScopeShared') : (ENGINE_SHORT_LABELS[activeScope] || activeScope)
  const renderSkillItem = (skill: Skill, { metaTag, actionLabel, onAction, actionVariant = 'outline' }: SkillAction) => {
    const movingThis = pendingMoves.has(skill.name) || busy === 'dedupe-all'
    const dupEnginesText = (skill.duplicateEngines || []).map(k => ENGINE_SHORT_LABELS[k] || k).join(' · ')
    return <li key={skill.name} className="dchat-transfer-item">
      <button type="button" className="dchat-transfer-item-main" onClick={() => void openEdit(skill.name)}>
        <div className="dchat-skill-name-row">
          <span className="dchat-skill-title-text">{skill.name}</span>
          {metaTag && <span className="dchat-transfer-usage-tag">{metaTag}</span>}
          {skill.hasConflict && <Tag tone="warning">{t('sharedAssets.conflict')}</Tag>}
          {skill.hasDuplicate && !skill.hasConflict && <Tooltip
            label={t('sharedAssets.duplicateHint', { engines: dupEnginesText || 'CLI' })}
            side="top"
          >
            <Tag tone="warning">
              {dupEnginesText ? t('sharedAssets.duplicateIn', { engines: dupEnginesText }) : t('sharedAssets.duplicate')}
            </Tag>
          </Tooltip>}
          {skill.duplicateFrontmatterName && <Tag tone="warning">{t('sharedAssets.nameCollision')}</Tag>}
        </div>
        {skill.description && <div className="dchat-skill-desc" title={skill.description}>{skill.description}</div>}
      </button>
      <div className="dchat-transfer-item-actions">
        {skill.hasDuplicate && !skill.hasConflict && <Button variant="outline" size="sm" className="dchat-transfer-action-btn"
          disabled={movingThis} onClick={() => void handleDedupeSkill(skill)}>
          {t('sharedAssets.skillsDedupeBtn')}
        </Button>}
        {onAction && <Button variant={actionVariant} size="sm" className="dchat-transfer-action-btn"
          disabled={movingThis} onClick={() => void onAction(skill)}>
          {actionLabel}
        </Button>}
      </div>
    </li>
  }

  const selectScope = (next: Scope) => {
    setActiveScope(next)
    setPaneTab('active')
  }

  const activePaneCount = activeScope === 'shared'
    ? filteredShared.length
    : (agentSelected.length + filteredShared.length)
  const availablePaneCount = activeScope === 'shared'
    ? filteredNonShared.length
    : agentAvailable.length

  return <div className="dchat-settings-stack">
    {/* Row 1: Scope Selector (scalable to any number of agents) */}
    <div className="dchat-scope-bar" role="tablist" aria-label={t('sharedAssets.skillsTitle')}>
      <button type="button" role="tab" aria-selected={activeScope === 'shared'}
        className="dchat-filter-pill" data-active={activeScope === 'shared' || undefined}
        onClick={() => selectScope('shared')}>
        <span>{t('sharedAssets.skillsScopeShared')}</span>
        <span className="dchat-pill-count">{sharedSkills.length}</span>
      </button>
      {ENGINE_KEYS.map(eng => {
        const specCount = specificCountFor(eng)
        return <button key={eng} type="button" role="tab" aria-selected={activeScope === eng}
          className="dchat-filter-pill" data-active={activeScope === eng || undefined}
          onClick={() => selectScope(eng)}>
          <span>{ENGINE_SHORT_LABELS[eng]}</span>
          {specCount > 0 && <span className="dchat-pill-count">+{specCount}</span>}
        </button>
      })}
    </div>

    {/* Row 2: Search + Actions */}
    <div className="dchat-skills-toolbar">
      {allSkills.length > 0 ? <Input type="text" className="dchat-skills-search" value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder={t('sharedAssets.skillsSearch')} aria-label={t('sharedAssets.skillsSearch')} /> : <span />}
      <div className="dchat-editor-actions">
        {dedupableSkills.length > 0 && <Button variant="outline" size="sm" disabled={Boolean(busy) || pendingMoves.size > 0} onClick={() => void handleDedupeAll()}>
          {busy === 'dedupe-all' ? t('sharedAssets.syncing') : t('sharedAssets.skillsDedupeAllBtn', { count: dedupableSkills.length })}
        </Button>}
        <Button variant="primary" size="sm" onClick={openCreate}>
          + {t('sharedAssets.skillsAddBtn')}
        </Button>
        <Tooltip label={loading ? t('sharedAssets.scanning') : t('sharedAssets.scan')} side="bottom">
          <Button variant="outline" size="sm" className="dchat-engine-icon-btn" disabled={loading}
            aria-label={t('sharedAssets.scan')} onClick={() => void onRescan?.()}>
            <IconRefreshOutlineRegular size={14} />
          </Button>
        </Tooltip>
      </div>
    </div>

    {allSkills.length === 0 && !loading ? (
      <div className="dchat-archive-row dchat-engine-row">
        <p className="dchat-shared-hint">{t('sharedAssets.noSkills')}</p>
      </div>
    ) : (
      /* Single full-width card with instant Active / Available toggle — scales cleanly to 100+ skills */
      <div className="dchat-archive-row dchat-engine-row dchat-skill-card">
        <div className="dchat-transfer-pane-head">
          <SegmentedControl
            id={paneId}
            value={paneTab}
            onChange={setPaneTab}
            label={activeEngLabel}
            options={[
              {
                value: 'active',
                label: `${activeScope === 'shared' ? t('sharedAssets.skillsPaneActiveShared') : t('sharedAssets.skillsPaneActiveAgent')} (${activePaneCount})`,
              },
              {
                value: 'available',
                label: `${activeScope === 'shared' ? t('sharedAssets.skillsPaneAvailableShared') : t('sharedAssets.skillsPaneAvailableAgent')} (${availablePaneCount})`,
              },
            ]}
          />
          {activeScope !== 'shared' && paneTab === 'active' && filteredShared.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => selectScope('shared')}>
              {t('sharedAssets.skillsManageShared')}
            </Button>
          )}
        </div>

        {activeScope === 'shared' ? (
          paneTab === 'active' ? (
            filteredShared.length > 0 ? <ul className="dchat-transfer-list">
              {filteredShared.map(skill => renderSkillItem(skill, {
                actionLabel: t('sharedAssets.skillsActionRemove'),
                actionVariant: 'ghost',
                onAction: handleUnshare,
              }))}
            </ul> : <div className="dchat-empty-row">
              <span className="dchat-transfer-empty">{t(query ? 'sharedAssets.noMatch' : 'sharedAssets.skillsEmptyRightShared')}</span>
              {!query && filteredNonShared.length > 0 && <Button variant="outline" size="sm" onClick={() => setPaneTab('available')}>
                {t('sharedAssets.skillsGoAddShared')}
              </Button>}
            </div>
          ) : (
            filteredNonShared.length > 0 ? <ul className="dchat-transfer-list">
              {filteredNonShared.map(skill => {
                const used = enabledOf(skill)
                const metaTag = used.length
                  ? t('sharedAssets.skillsUsedBy', { engines: used.map(k => ENGINE_SHORT_LABELS[k]).join(' · ') })
                  : t('sharedAssets.skillsUnassigned')
                return renderSkillItem(skill, {
                  metaTag,
                  actionLabel: t('sharedAssets.skillsActionPromote'),
                  onAction: handlePromoteToShared,
                })
              })}
            </ul> : <p className="dchat-transfer-empty">{t(query ? 'sharedAssets.noMatch' : 'sharedAssets.skillsEmptyLeft')}</p>
          )
        ) : (
          paneTab === 'active' ? <>
            {agentSelected.length > 0 ? <ul className="dchat-transfer-list">
              {agentSelected.map(skill => {
                const others = enabledOf(skill).filter(k => k !== activeScope)
                const metaTag = others.length
                  ? t('sharedAssets.skillsAlsoUsedBy', { engines: others.map(k => ENGINE_SHORT_LABELS[k]).join(' · ') })
                  : undefined
                return renderSkillItem(skill, {
                  metaTag,
                  actionLabel: t('sharedAssets.skillsActionRemove'),
                  actionVariant: 'ghost',
                  onAction: s => handleRemoveFromAgent(s, activeScope),
                })
              })}
            </ul> : <div className="dchat-empty-row">
              <span className="dchat-transfer-empty">{t(query ? 'sharedAssets.noMatch' : 'sharedAssets.skillsEmptyRightAgent', { engine: activeEngLabel })}</span>
              {!query && agentAvailable.length > 0 && <Button variant="outline" size="sm" onClick={() => setPaneTab('available')}>
                {t('sharedAssets.skillsGoAddAgent', { engine: activeEngLabel })}
              </Button>}
            </div>}

            {filteredShared.length > 0 && <div className="dchat-transfer-inherited">
              <div className="dchat-transfer-subhead">
                <button type="button" className="dchat-advanced-toggle" onClick={() => setShowInherited(v => !v)}>
                  {showInherited ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
                  <span>{t('sharedAssets.skillsGroupInherited')} ({filteredShared.length})</span>
                </button>
              </div>
              {showInherited && <ul className="dchat-transfer-list dchat-transfer-list--muted">
                {filteredShared.map(skill => renderSkillItem(skill, {}))}
              </ul>}
            </div>}
          </> : (
            agentAvailable.length > 0 ? <ul className="dchat-transfer-list">
              {agentAvailable.map(skill => {
                const used = enabledOf(skill)
                const metaTag = used.length
                  ? t('sharedAssets.skillsUsedBy', { engines: used.map(k => ENGINE_SHORT_LABELS[k]).join(' · ') })
                  : t('sharedAssets.skillsUnassigned')
                return renderSkillItem(skill, {
                  metaTag,
                  actionLabel: t('sharedAssets.skillsActionAdd'),
                  onAction: s => handleAddToAgent(s, activeScope),
                })
              })}
            </ul> : <p className="dchat-transfer-empty">{t(query ? 'sharedAssets.noMatch' : 'sharedAssets.skillsEmptyLeft')}</p>
          )
        )}
      </div>
    )}
    <NoticeBar notice={notice} copiedKey={copiedKey} copyText={copyText} onDismiss={() => setNotice(null)} floating t={t} />
  </div>
}

/**
 * Dedicated Global Instructions tab: top scope selector ([Shared] [DSH] [Claude] [Codex] [AGY])
 * with spacious editor, shared-block preview, and Cmd/Ctrl+S saving.
 */
export function GlobalInstructionsManager({ initialData, prefetched, onDataChange, beginSave, t }: {
  initialData: Instructions | null
  prefetched: Instructions | null
  onDataChange: (data: Instructions) => void
  beginSave: () => () => boolean
  t: Translate
}) {
  const seed = initialData ?? prefetched
  const [data, setData] = useState(seed)
  const [loading, setLoading] = useState(!seed)
  const [busy, setBusy] = useState<'save-shared' | `save:${Engine}` | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const { copiedKey, copyText } = useCopyText()
  const [activeTarget, setActiveTarget] = useState<Scope>('shared')
  const editorId = useId()
  const [editorMode, setEditorMode] = useState<EditorMode | 'effective'>('preview')
  const [showSharedPreview, setShowSharedPreview] = useState(false)

  // Drafts
  const [sharedDraft, setSharedDraft] = useState(() => seed?.canonicalContent || '')
  const [engineIncludeShared, setEngineIncludeShared] = useState(true)
  const [engineSpecific, setEngineSpecific] = useState('')
  const readRevision = useRef(0)
  const draftRevision = useRef({ text: 0, includeShared: 0 })
  const targetRef = useRef(activeTarget)

  const syncDraftForTarget = useCallback((instData: Instructions | null, target: Scope, draft = draftRevision.current) => {
    if (!instData) return
    const updateText = draft.text === draftRevision.current.text
    if (target === 'shared') {
      if (updateText) setSharedDraft(instData.canonicalContent || '')
      return
    }
    const item = instData.items?.find(i => i.engine === target)
    if (draft.includeShared === draftRevision.current.includeShared) setEngineIncludeShared(Boolean(item?.includeShared))
    if (updateText) setEngineSpecific(item?.specificContent || '')
  }, [])

  const publish = useCallback((next: Instructions, draft: typeof draftRevision.current) => {
    onDataChange(next)
    setData(next)
    // Refresh the saved baseline without resetting edits made while the request was pending.
    syncDraftForTarget(next, targetRef.current, draft)
  }, [onDataChange, syncDraftForTarget])

  const load = useCallback(async ({ silent = false } = {}) => {
    const revision = ++readRevision.current
    const draft = { ...draftRevision.current }
    if (!silent) setLoading(true)
    try {
      const res = await readGlobalInstructionsApi()
      if (readRevision.current === revision) publish(res, draft)
    } catch (error) {
      if (!silent && readRevision.current === revision) setNotice(failureNotice(error, t))
    } finally {
      if (!silent && readRevision.current === revision) setLoading(false)
    }
  }, [publish, t])

  useEffect(() => {
    void load({ silent: Boolean(seed) })
    return () => { readRevision.current++ }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const selectTarget = (next: Scope) => {
    targetRef.current = next
    setActiveTarget(next)
    setEditorMode('preview')
    setNotice(null)
    syncDraftForTarget(data, next)
  }

  const handleSave = async (convertToShared = false) => {
    if (busy || !data) return
    readRevision.current++
    setLoading(false)
    const draft = { ...draftRevision.current }
    const acceptSave = beginSave()
    setBusy(activeTarget === 'shared' ? 'save-shared' : `save:${activeTarget}`)
    try {
      const res = activeTarget === 'shared'
        ? await saveSharedInstructionApi(sharedDraft)
        : await saveEngineInstructionApi({
          engine: activeTarget,
          includeShared: convertToShared || engineIncludeShared,
          specificContent: convertToShared ? '' : engineSpecific,
        })
      if (!acceptSave()) return
      publish(res.instructions, draft)
      if (targetRef.current === activeTarget) setNotice({
        text: activeTarget === 'shared' ? t('sharedAssets.inst.sharedSaved')
          : t('sharedAssets.inst.engineSaved', { engine: ENGINE_SHORT_LABELS[activeTarget] || activeTarget }),
        backupDir: 'backupDir' in res ? res.backupDir : undefined,
        error: false,
      })
    } catch (error) {
      if (targetRef.current === activeTarget) setNotice(failureNotice(error, t))
    } finally {
      setBusy(null)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      void handleSave()
    }
  }

  const items = data?.items || []
  const linkedEngines = items.filter(i => i.includeShared).map(i => ENGINE_SHORT_LABELS[i.engine])
  const currentItem = activeTarget === 'shared' ? null : items.find(i => i.engine === activeTarget)

  const isDirty = activeTarget === 'shared'
    ? sharedDraft !== (data?.canonicalContent || '')
    : Boolean(currentItem && (engineIncludeShared !== Boolean(currentItem.includeShared) || engineSpecific !== (currentItem.specificContent || '')))

  // A save can finish after this tab was closed and reopened, superseding its new read.
  const previousData = useRef(initialData)
  useLayoutEffect(() => {
    if (initialData === previousData.current) return
    previousData.current = initialData
    if (!initialData || initialData === data) return
    readRevision.current++
    setLoading(false)
    setData(initialData)
    if (!isDirty) syncDraftForTarget(initialData, activeTarget)
  }, [initialData, data, activeTarget, isDirty, syncDraftForTarget])

  const effectivePreview = activeTarget === 'shared'
    ? sharedDraft
    : [
        engineIncludeShared ? (data?.canonicalContent || '').trim() : '',
        engineSpecific.trim(),
      ].filter(Boolean).join('\n\n')

  const activePath = activeTarget === 'shared'
    ? (data?.canonicalPath || '~/.agents/AGENTS.md')
    : (currentItem?.path || '')

  const statusTone = (status?: string) => status === 'linked' || status === 'composed' ? 'done' : 'idle'

  return <div className="dchat-settings-stack">
    {/* Top Scope Selector outside card for clean flat hierarchy */}
    <div className="dchat-inst-selector-bar">
      <div className="dchat-scope-bar" role="tablist" aria-label={t('sharedAssets.instructionsTitle')}>
        <button type="button" role="tab" aria-selected={activeTarget === 'shared'}
          className="dchat-filter-pill" data-active={activeTarget === 'shared' || undefined}
          onClick={() => selectTarget('shared')}>
          {t('sharedAssets.inst.tabShared')}
        </button>
        {ENGINE_KEYS.map(eng => {
          const item = items.find(i => i.engine === eng)
          return <button key={eng} type="button" role="tab" aria-selected={activeTarget === eng}
            className="dchat-filter-pill dchat-inst-tab-pill" data-active={activeTarget === eng || undefined}
            onClick={() => selectTarget(eng)}>
            <StateDot state={item?.shadowedByOverride ? 'warning' : statusTone(item?.status)} size={6} />
            <span>{ENGINE_SHORT_LABELS[eng]}</span>
          </button>
        })}
      </div>
      <Tooltip label={loading ? t('sharedAssets.scanning') : t('sharedAssets.scan')} side="bottom">
        <Button variant="outline" size="sm" className="dchat-engine-icon-btn" disabled={loading || Boolean(busy)}
          aria-label={t('sharedAssets.scan')} onClick={() => void load()}>
          <IconRefreshOutlineRegular size={14} />
        </Button>
      </Tooltip>
    </div>

    <div className="dchat-archive-row dchat-engine-row">
      {loading && !data ? <span className="dchat-archive-meta">{t('sharedAssets.scanning')}</span> : <div className="dchat-detail-body">
        <div className="dchat-inst-header">
          <div className="dchat-detail-title-group">
            <strong className="dchat-detail-title">
              {activeTarget === 'shared' ? t('sharedAssets.inst.sharedTitle') : ENGINE_SHORT_LABELS[activeTarget]}
            </strong>
            {currentItem && <Tag tone={currentItem.status === 'linked' || currentItem.status === 'composed' ? 'info' : currentItem.status === 'custom' ? 'neutral' : 'warning'}>
              {t('sharedAssets.inst.' + (currentItem.status === 'composed' && !currentItem.specificContent ? 'linked' : currentItem.status))}
            </Tag>}
            {isDirty && <Tag tone="warning">{t('sharedAssets.unsaved')}</Tag>}
          </div>
          <div className="dchat-path-strip">
            <code className="dchat-path-code" title={activePath}>{activePath}</code>
            <Button variant="ghost" size="sm" onClick={() => void copyText('inst-path', activePath)}>
              {t(copiedKey === 'inst-path' ? 'sharedAssets.copied' : 'sharedAssets.inst.copyPath')}
            </Button>
          </div>
        </div>

        {currentItem?.shadowedByOverride && <div className="dchat-override-warning" role="alert">
          <span>{t('sharedAssets.inst.codexOverrideWarn')}</span>
          <Button variant="outline" size="sm" onClick={() => void copyText('override-path', currentItem.overridePath)}>
            {t(copiedKey === 'override-path' ? 'sharedAssets.copied' : 'sharedAssets.inst.copyOverridePath')}
          </Button>
        </div>}

        {activeTarget === 'shared' ? <>
          <p className="dchat-profile-field-hint">
            {t('sharedAssets.inst.sharedHint')}{' '}
            {linkedEngines.length
              ? t('sharedAssets.inst.usedBy', { engines: linkedEngines.join(' · ') })
              : t('sharedAssets.inst.usedByNone')}
          </p>
          <div className="dchat-profile-field">
            <div className="dchat-field-head">
              <span className="dchat-profile-field-label">AGENTS.md</span>
              <SegmentedControl
                id={editorId}
                value={editorMode}
                onChange={setEditorMode}
                label={t('sharedAssets.inst.sharedTitle')}
                options={[
                  { value: 'preview', label: t('sharedAssets.modePreview') },
                  { value: 'edit', label: t('sharedAssets.modeEdit') },
                ]}
              />
            </div>
            {editorMode === 'edit' ? (
              <AutoGrowTextarea minRows={10} className="dchat-code-textarea" value={sharedDraft}
                onChange={e => { draftRevision.current.text++; setSharedDraft(e.target.value) }} onKeyDown={onKeyDown} />
            ) : (
              <MarkdownPreviewBox text={sharedDraft} emptyLabel={t('sharedAssets.emptyContent')} t={t} />
            )}
          </div>
          <div className="dchat-editor-actions">
            <Button variant="primary" size="sm" disabled={Boolean(busy) || !isDirty} onClick={() => void handleSave()}>
              {busy === 'save-shared' ? t('sharedAssets.saving') : t('sharedAssets.inst.saveShared')}
            </Button>
          </div>
        </> : <>
          <div className="dchat-switch-row dchat-inst-switch-card">
            <div className="dchat-profile-field">
              <span className="dchat-profile-field-label">{t('sharedAssets.inst.includeShared')}</span>
            </div>
            <Switch checked={engineIncludeShared} onChange={checked => {
              draftRevision.current.includeShared++
              setEngineIncludeShared(checked)
              if (!checked && editorMode === 'effective') setEditorMode('preview')
            }}
              label={t('sharedAssets.inst.includeShared')} />
          </div>

          {currentItem && 'matchesShared' in currentItem && currentItem.matchesShared && !engineIncludeShared && <div className="dchat-shared-preview-box">
            <div className="dchat-field-head">
              <span className="dchat-profile-field-hint">{t('sharedAssets.inst.matchesSharedHint')}</span>
              <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => void handleSave(true)}>
                {t('sharedAssets.inst.convertToSharedBtn')}
              </Button>
            </div>
          </div>}

          {engineIncludeShared && <div className="dchat-shared-preview-box">
            <div className="dchat-field-head">
              <button type="button" className="dchat-advanced-toggle" onClick={() => setShowSharedPreview(v => !v)}>
                {showSharedPreview ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
                <span>{t('sharedAssets.inst.previewSharedToggle')}</span>
              </button>
              <Button variant="ghost" size="sm" onClick={() => selectTarget('shared')}>
                {t('sharedAssets.inst.jumpEditShared')}
              </Button>
            </div>
            {showSharedPreview && <MarkdownPreviewBox text={data?.canonicalContent} compact emptyLabel={t('sharedAssets.emptyContent')} t={t} />}
          </div>}

          <div className="dchat-profile-field">
            <div className="dchat-field-head">
              <span className="dchat-profile-field-label">
                {editorMode === 'effective'
                  ? t('sharedAssets.inst.effectiveLabel', { engine: ENGINE_SHORT_LABELS[activeTarget] })
                  : t('sharedAssets.inst.specificLabel', { engine: ENGINE_SHORT_LABELS[activeTarget] })}
              </span>
              <SegmentedControl
                id={editorId}
                value={editorMode}
                onChange={setEditorMode}
                label={t('sharedAssets.inst.specificLabel', { engine: ENGINE_SHORT_LABELS[activeTarget] })}
                options={[
                  { value: 'preview', label: t('sharedAssets.modePreview') },
                  ...(engineIncludeShared ? [{ value: 'effective' as const, label: t('sharedAssets.inst.effectivePreview') }] : []),
                  { value: 'edit', label: t('sharedAssets.modeEdit') },
                ]}
              />
            </div>
            {editorMode === 'edit' ? (
              <AutoGrowTextarea minRows={8} className="dchat-code-textarea" value={engineSpecific}
                onChange={e => { draftRevision.current.text++; setEngineSpecific(e.target.value) }} onKeyDown={onKeyDown}
                placeholder={t('sharedAssets.inst.specificPlaceholder', { engine: ENGINE_SHORT_LABELS[activeTarget] })} />
            ) : editorMode === 'effective' ? (
              <MarkdownPreviewBox text={effectivePreview} emptyLabel={t('sharedAssets.emptyContent')} t={t} />
            ) : (
              <MarkdownPreviewBox
                t={t}
                text={engineSpecific}
                emptyLabel={engineIncludeShared
                  ? t('sharedAssets.inst.specificEmptyShared', { engine: ENGINE_SHORT_LABELS[activeTarget] })
                  : t('sharedAssets.emptyContent')}
              />
            )}
          </div>

          <div className="dchat-editor-actions">
            <Button variant="primary" size="sm" disabled={Boolean(busy) || !isDirty} onClick={() => void handleSave()}>
              {busy === `save:${activeTarget}` ? t('sharedAssets.saving') : t('sharedAssets.saveBtn')}
            </Button>
          </div>
        </>}
      </div>}
    </div>
    <NoticeBar notice={notice} copiedKey={copiedKey} copyText={copyText} onDismiss={() => setNotice(null)} floating t={t} />
  </div>
}
