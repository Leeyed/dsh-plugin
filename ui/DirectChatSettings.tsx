import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { SegmentedTabs, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { ArchiveSettings } from './ArchiveSettings.tsx'
import { EngineSettings } from './EngineSettings.tsx'
import { SessionConfigSettings } from './SessionConfigSettings.tsx'
import { GlobalInstructionsManager, HistoryMigrationBanner, SkillsManager, latestAssetReport } from './SharedAssetsSettings.tsx'
import { readGlobalInstructionsApi, scanSharedAssetsApi } from './chat-api.mts'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { createSidebarHistory } from './sidebar-history.mts'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'

type Props = {
  engineSource: ReturnType<typeof createEngineCatalog>; history: ReturnType<typeof createSidebarHistory>
  navigation?: React.ComponentProps<typeof ArchiveSettings>['navigation']; focusedEngine?: string
  initialTab?: 'engines' | 'session-configs' | 'archive' | 'skills' | 'instructions' | 'sync'; t: Translate
}

export const directChatSettingsCopy = {
  en: {
    'directSettings.nav': 'Direct Chat',
    'directSettings.title': 'Direct Chat',
    'directSettings.tabsLabel': 'Direct Chat settings sections',
    'directSettings.tab.engines': 'Engines & Accounts',
    'directSettings.tab.sessionConfigs': 'Session Configs',
    'directSettings.tab.skills': 'Skills',
    'directSettings.tab.instructions': 'Global Instructions',
    'directSettings.tab.archive': 'Archive',
    'sessionConfigs.add': 'New configuration',
    'sessionConfigs.edit': 'Edit',
    'sessionConfigs.editTitle': 'Edit configuration',
    'sessionConfigs.name': 'Name',
    'sessionConfigs.skills': 'Skills',
    'sessionConfigs.mcpServers': 'MCP servers',
    'sessionConfigs.mcpBindingLabel': 'MCP origin for {name}',
    'sessionConfigs.mcpBindingSummary': '{name} ({binding})',
    'sessionConfigs.mcpBinding.claude': 'Fixed: Claude',
    'sessionConfigs.mcpBinding.agy': 'Fixed: AGY',
    'sessionConfigs.mcpBinding.engine': 'Follow engine',
    'sessionConfigs.none': 'None',
    'sessionConfigs.unavailable': '{name} (unavailable)',
    'sessionConfigs.readOnly': 'Read-only',
    'sessionConfigs.loading': 'Loading session configurations...',
    'sessionConfigs.empty': 'No session configurations.',
    'sessionConfigs.deleteTitle': 'Delete configuration?',
    'sessionConfigs.deletePrompt': 'Delete “{name}”?',
    'sessionConfigs.loadFailed': 'Could not load session configurations.',
    'sessionConfigs.saveFailed': 'Could not save the configuration.',
    'sessionConfigs.deleteFailed': 'Could not delete the configuration.',
    'sessionConfigs.config_in_use': 'A session still uses this configuration. It cannot be deleted.',
    'sessionConfigs.config_active': 'Close sessions running with this configuration before editing it.',
    'sessionConfigs.config_duplicate_name': 'A configuration with this name already exists. Choose another name.',
    'sessionConfigs.config_claude_mcp_unavailable': 'Cannot read Claude MCP settings. Check .claude.json.',
    'sessionConfigs.config_agy_mcp_unavailable': 'Cannot read AGY MCP settings. Check mcp_config.json.',
    'sessionConfigs.config_saved_unavailable': 'Cannot read saved Direct Chat session configurations. Check session-configs.json.',
    'sessionConfigs.config_resources_unavailable': 'A selected skill or MCP server is no longer available. Refresh the list and select again.',
    'sessionConfigs.refreshFailed': 'The change was saved, but the engine catalog did not refresh.',
    'sessionConfigs.saved': 'Configuration saved.',
    'sessionConfigs.deleted': 'Configuration deleted.',
  },
  zh: {
    'directSettings.nav': 'CLI 直连',
    'directSettings.title': 'CLI 直连',
    'directSettings.tabsLabel': 'CLI 直连设置分页',
    'directSettings.tab.engines': '引擎与账号',
    'directSettings.tab.sessionConfigs': '会话配置',
    'directSettings.tab.skills': 'Skills',
    'directSettings.tab.instructions': '全局提示词',
    'directSettings.tab.archive': '会话归档',
    'sessionConfigs.add': '新建配置',
    'sessionConfigs.edit': '编辑',
    'sessionConfigs.editTitle': '编辑配置',
    'sessionConfigs.name': '名称',
    'sessionConfigs.skills': 'Skills',
    'sessionConfigs.mcpServers': 'MCP 服务器',
    'sessionConfigs.mcpBindingLabel': '{name} 的 MCP 来源',
    'sessionConfigs.mcpBindingSummary': '{name}（{binding}）',
    'sessionConfigs.mcpBinding.claude': '固定：Claude',
    'sessionConfigs.mcpBinding.agy': '固定：AGY',
    'sessionConfigs.mcpBinding.engine': '跟随引擎',
    'sessionConfigs.none': '无',
    'sessionConfigs.unavailable': '{name}（不可用）',
    'sessionConfigs.readOnly': '只读',
    'sessionConfigs.loading': '正在加载会话配置…',
    'sessionConfigs.empty': '暂无会话配置。',
    'sessionConfigs.deleteTitle': '删除配置？',
    'sessionConfigs.deletePrompt': '删除“{name}”？',
    'sessionConfigs.loadFailed': '无法加载会话配置。',
    'sessionConfigs.saveFailed': '无法保存配置。',
    'sessionConfigs.deleteFailed': '无法删除配置。',
    'sessionConfigs.config_in_use': '仍有会话引用这份配置，不能删除。',
    'sessionConfigs.config_active': '请先关闭正在使用这份配置的会话，再编辑。',
    'sessionConfigs.config_duplicate_name': '已有同名配置，请换一个名称。',
    'sessionConfigs.config_claude_mcp_unavailable': '无法读取 Claude 的 MCP 设置，请检查 .claude.json。',
    'sessionConfigs.config_agy_mcp_unavailable': '无法读取 AGY 的 MCP 设置，请检查 mcp_config.json。',
    'sessionConfigs.config_saved_unavailable': '无法读取 Direct Chat 保存的会话配置，请检查 session-configs.json。',
    'sessionConfigs.config_resources_unavailable': '所选技能或 MCP 服务器已不可用，请刷新后重新选择。',
    'sessionConfigs.refreshFailed': '更改已保存，但未能刷新引擎列表。',
    'sessionConfigs.saved': '配置已保存。',
    'sessionConfigs.deleted': '配置已删除。',
  },
}

export function DirectChatSettings({ engineSource, history, navigation, focusedEngine, initialTab = 'engines', t }: Props) {
  const baseId = useId()
  const normalizedInitial = initialTab === 'sync' ? 'skills' : initialTab
  const [tab, setTab] = useState(focusedEngine ? 'engines' : normalizedInitial)
  const [visitedConfigs, setVisitedConfigs] = useState(tab === 'session-configs')
  const [report, setReport] = useState<Awaited<ReturnType<typeof scanSharedAssetsApi>> | null>(null)
  const [instructionsData, setInstructionsData] = useState<Awaited<ReturnType<typeof readGlobalInstructionsApi>> | null>(null)
  const [prefetched, setPrefetched] = useState<typeof instructionsData>(null)
  const [scanning, setScanning] = useState(false)
  const scanRevision = useRef(0)
  const instructionSaves = useRef({ started: 0, published: 0 })

  useEffect(() => {
    if (focusedEngine) setTab('engines')
  }, [focusedEngine])

  const publishReport = useCallback((next: typeof report, optimistic = false) => {
    // A local projection has no new server timestamp. Invalidate reads that predate it.
    if (optimistic) {
      scanRevision.current++
      setScanning(false)
    }
    setReport(current => latestAssetReport(current, next))
  }, [])

  // Tabs remount independently. Only a newer successful save supersedes a pending one.
  const beginInstructionSave = useCallback(() => {
    const order = instructionSaves.current
    const revision = ++order.started
    return () => {
      if (revision <= order.published) return false
      order.published = revision
      return true
    }
  }, [])

  const runScan = useCallback(async (signal?: AbortSignal) => {
    const revision = ++scanRevision.current
    setScanning(true)
    try {
      const next = await scanSharedAssetsApi(signal)
      if (!signal?.aborted && scanRevision.current === revision) publishReport(next)
    } catch {
      // Ignore background scan errors; each tab surfaces errors on direct interaction.
    } finally {
      if (!signal?.aborted && scanRevision.current === revision) setScanning(false)
    }
  }, [publishReport])

  useEffect(() => {
    const controller = new AbortController()
    void runScan(controller.signal)
    void readGlobalInstructionsApi(controller.signal).then(next => {
      if (!controller.signal.aborted) setPrefetched(next)
    }).catch(() => {})
    return () => controller.abort()
  }, [runScan])

  const summary = report?.summary
  const historyNeedsAttention = Boolean(summary?.profilesNeedingMigration || summary?.orphansWithHistory || summary?.orphansUnverified)
  const skillsNeedAttention = (summary?.skillsNeedingSync ?? 0) > 0

  const items = [
    {
      value: 'engines',
      label: <span className="dchat-settings-tab-label">
        <span>{t('directSettings.tab.engines')}</span>
        {historyNeedsAttention && <StateDot state="warning" size={6} />}
      </span>,
      id: `${baseId}-tab-engines`,
      panelId: `${baseId}-panel-engines`,
    },
    {
      value: 'session-configs',
      label: t('directSettings.tab.sessionConfigs'),
      id: `${baseId}-tab-session-configs`,
      panelId: `${baseId}-panel-session-configs`,
    },
    {
      value: 'skills',
      label: <span className="dchat-settings-tab-label">
        <span>{t('directSettings.tab.skills')}</span>
        {skillsNeedAttention && <StateDot state="warning" size={6} />}
      </span>,
      id: `${baseId}-tab-skills`,
      panelId: `${baseId}-panel-skills`,
    },
    {
      value: 'instructions',
      label: t('directSettings.tab.instructions'),
      id: `${baseId}-tab-instructions`,
      panelId: `${baseId}-panel-instructions`,
    },
    {
      value: 'archive',
      label: t('directSettings.tab.archive'),
      id: `${baseId}-tab-archive`,
      panelId: `${baseId}-panel-archive`,
    },
  ] as const

  return <section className="dchat-archive-settings dchat-unified-settings" aria-labelledby={`${baseId}-heading`}>
    <div className="dchat-unified-header">
      <h2 id={`${baseId}-heading`}>{t('directSettings.title')}</h2>
      <div className="dchat-settings-tabs-scroll">
        <SegmentedTabs
          items={items}
          value={tab}
          onChange={next => {
            if (next === 'session-configs') setVisitedConfigs(true)
            setTab(next)
          }}
          label={t('directSettings.tabsLabel')}
          className="dchat-settings-tabs"
        />
      </div>
    </div>

    {tab !== 'session-configs' && <div
      role="tabpanel"
      id={`${baseId}-panel-${tab}`}
      aria-labelledby={`${baseId}-tab-${tab}`}
      className="dchat-settings-panel"
    >
      {tab === 'engines' && <div className="dchat-settings-stack">
        <HistoryMigrationBanner report={report} onReportChange={publishReport} engineSource={engineSource} history={history} t={t} />
        <EngineSettings embedded engineSource={engineSource} focusedEngine={focusedEngine} t={t} />
      </div>}
      {tab === 'skills' && <SkillsManager
        report={report}
        loading={scanning && !report}
        onRescan={() => void runScan()}
        onReportChange={publishReport}
        t={t}
      />}
      {tab === 'instructions' && <GlobalInstructionsManager initialData={instructionsData} prefetched={prefetched}
        onDataChange={setInstructionsData} beginSave={beginInstructionSave} t={t} />}
      {tab === 'archive' && <ArchiveSettings embedded history={history.archive} engineSource={engineSource} navigation={navigation} t={t} />}
    </div>}
    {visitedConfigs && <div role="tabpanel" hidden={tab !== 'session-configs'}
      id={`${baseId}-panel-session-configs`} aria-labelledby={`${baseId}-tab-session-configs`} className="dchat-settings-panel">
      <SessionConfigSettings active={tab === 'session-configs'} engineSource={engineSource} t={t} />
    </div>}
  </section>
}
