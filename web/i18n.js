const STORAGE_KEY = 'famlr.lang'

/**
 * @type {Record<'zh-CN' | 'en', Record<string, string>>}
 */
const DICT = {
  'zh-CN': {
    'nav.board': '◫ 看板',
    'nav.inbox': '⚡ 收件箱',
    'nav.goals': '◎ 目标',
    'nav.workspace': '工作区',
    'nav.chat': '💬 对话',
    'nav.wiki': '▤ Wiki',
    'nav.system': '系统',
    'nav.control': '⚙ 控制',
    'nav.logs': '≡ 日志',
    'title.board': '看板',
    'title.inbox': '收件箱 · 待你处理',
    'title.goals': '长期目标',
    'title.chat': '与 famlr-main 对话',
    'title.wiki': 'Wiki 与记忆',
    'title.control': '控制面',
    'title.logs': '系统日志',
    'top.chatBtn': '+ 发消息给 Main',
    'daemon.running': 'Daemon 运行中 · Rev {rev}',
    'daemon.paused': 'Policy 已暂停 · Rev {rev}',
    'daemon.offline': 'Daemon 未连接',
    'daemon.slots': '{used}/{max} 槽位',
    'daemon.pauseBtn': '暂停 Policy',
    'daemon.resumeBtn': '恢复 Policy',
    'board.allSources': '全部来源',
    'board.allGoals': '所有 Goal',
    'board.noGoal': '无 Goal 临时任务',
    'board.kanban': '看板',
    'board.list': '列表',
    'board.col.active': '进行中',
    'board.col.attention': '待确认',
    'board.col.waiting': '等待中',
    'board.col.done': '已完成',
    'board.empty': '当前筛选条件下暂无工单。',
    'inbox.emptyList': '暂无待处理项',
    'inbox.emptyDetail': '当前没有需要你确认的阻塞工单或暂停的 Goal。',
    'inbox.ticketTag': '需要确认',
    'inbox.goalTag': 'Goal 已自动暂停',
    'inbox.reasonTitle': '阻塞原因与回复',
    'inbox.replyPlaceholder': '直接回复一句话让 Worker 继续...',
    'inbox.replyBtn': '回复并继续',
    'inbox.stopTicket': '停止工单',
    'inbox.stepsTitle': '已执行步骤',
    'inbox.techDetails': '查看终端输出与 Worktree Diff（技术细节）',
    'inbox.resumeGoal': '恢复 Goal 为 Active',
    'goals.all': '全部',
    'goals.active': 'Active',
    'goals.paused': 'Paused',
    'goals.newBtn': '+ 新建',
    'goals.newPrompt': '输入新 Goal 标题：',
    'goals.empty': '暂无匹配的 Goal。',
    'goals.failures': '连续失败 {count} 次',
    'goals.linkedCount': '{count} 个关联工单',
    'goals.pause': 'Pause (级联停用)',
    'goals.resume': 'Resume',
    'goals.achieve': 'Achieve',
    'goals.cancel': 'Cancel',
    'goals.probesTitle': '关联 Cron / 0-Token Probe',
    'goals.noProbe': '尚未绑定定时探针或源',
    'goals.ticketsTitle': '关联工单 ({count})',
    'goals.noTickets': '暂无关联工单',
    'goals.wikiTitle': 'Goal Wiki 锚点 ({path})',
    'goals.saveWiki': '保存 Wiki',
    'chat.placeholder': '给 famlr-main 发消息（直接回复或派发后台任务）...',
    'chat.send': '发送',
    'chat.sending': '发送中...',
    'chat.welcome': '在这里直接向 famlr-main 发消息，或创建后台工单。',
    'chat.viewTicket': '查看详情 →',
    'chat.noReply': '消息已提交，后台正在处理。',
    'wiki.empty': 'wiki 目录下暂无 Markdown 文件',
    'wiki.save': '保存并提交 Git',
    'control.policyTitle': 'Policy 配置 (Revision {rev})',
    'control.maxWorkers': '最大并发 Worker 槽位',
    'control.executorDriver': '默认 Executor Driver',
    'control.acceptMode': '准入模式 (acceptMode)',
    'control.rollback': '策略版本历史',
    'control.rollbackBtn': '回滚至 Rev {rev}',
    'control.sourcesTitle': 'Sources 接入',
    'control.enabled': '已启用',
    'control.disabled': '已停用',
    'control.builtin': '内置入口',
    'logs.refresh': '刷新日志',
    'logs.empty': '暂无日志输出。',
    'modal.stop': '停止',
    'modal.retry': '重试',
    'modal.close': '关闭',
    'modal.progress': '当前进展',
    'modal.followupPlaceholder': '补充一句指令...',
    'modal.send': '发送',
    'modal.trace': '执行与 Trace 时间线',
    'modal.noTrace': '暂无 Trace 记录',
    'modal.tech': '查看终端输出与 Worktree Diff（技术细节）',
    'modal.noTerm': '(暂无终端快照)',
    'modal.noDiff': '(暂无 Worktree Diff)',
    'toast.saved': '已保存',
    'toast.stopped': '已停止工单',
    'toast.retried': '已触发重试',
    'toast.replied': '已发送回复',
    'toast.policyUpdated': 'Policy 已更新',
    'toast.policyRolledBack': '已回滚至 Policy Rev {rev}',
    'toast.sourceToggled': 'Source {id} 状态已更新',
    'toast.goalCreated': '已创建 Goal {id}',
    'toast.goalUpdated': 'Goal {id} 已更新为 {status}',
    'toast.wikiSaved': '已保存 {path}',
  },
  'en': {
    'nav.board': '◫ Board',
    'nav.inbox': '⚡ Inbox',
    'nav.goals': '◎ Goals',
    'nav.workspace': 'Workspace',
    'nav.chat': '💬 Chat',
    'nav.wiki': '▤ Wiki',
    'nav.system': 'System',
    'nav.control': '⚙ Control',
    'nav.logs': '≡ Logs',
    'title.board': 'Board',
    'title.inbox': 'Inbox · Needs You',
    'title.goals': 'Goals',
    'title.chat': 'Chat with famlr-main',
    'title.wiki': 'Wiki & Memory',
    'title.control': 'Control Plane',
    'title.logs': 'Logs',
    'top.chatBtn': '+ Message Main',
    'daemon.running': 'Daemon Running · Rev {rev}',
    'daemon.paused': 'Policy Paused · Rev {rev}',
    'daemon.offline': 'Daemon Disconnected',
    'daemon.slots': '{used}/{max} Slots',
    'daemon.pauseBtn': 'Pause Policy',
    'daemon.resumeBtn': 'Resume Policy',
    'board.allSources': 'All Sources',
    'board.allGoals': 'All Goals',
    'board.noGoal': 'No Goal (Ad-hoc)',
    'board.kanban': 'Kanban',
    'board.list': 'List',
    'board.col.active': 'Active',
    'board.col.attention': 'Attention',
    'board.col.waiting': 'Waiting',
    'board.col.done': 'Done',
    'board.empty': 'No tickets match the current filters.',
    'inbox.emptyList': 'Nothing needs attention',
    'inbox.emptyDetail': 'No blocked tickets or paused goals require your action.',
    'inbox.ticketTag': 'Needs Attention',
    'inbox.goalTag': 'Goal Auto-Paused',
    'inbox.reasonTitle': 'Blocker & Reply',
    'inbox.replyPlaceholder': 'Reply to unblock and resume worker...',
    'inbox.replyBtn': 'Reply & Continue',
    'inbox.stopTicket': 'Stop Ticket',
    'inbox.stepsTitle': 'Execution Timeline',
    'inbox.techDetails': 'Terminal Snapshot & Worktree Diff',
    'inbox.resumeGoal': 'Resume Goal',
    'goals.all': 'All',
    'goals.active': 'Active',
    'goals.paused': 'Paused',
    'goals.newBtn': '+ New',
    'goals.newPrompt': 'Enter new Goal title:',
    'goals.empty': 'No matching goals.',
    'goals.failures': '{count} consecutive failures',
    'goals.linkedCount': '{count} linked tickets',
    'goals.pause': 'Pause (Cascade)',
    'goals.resume': 'Resume',
    'goals.achieve': 'Achieve',
    'goals.cancel': 'Cancel',
    'goals.probesTitle': 'Linked Cron / 0-Token Probes',
    'goals.noProbe': 'No linked cron probe or source',
    'goals.ticketsTitle': 'Linked Tickets ({count})',
    'goals.noTickets': 'No linked tickets',
    'goals.wikiTitle': 'Goal Wiki Anchor ({path})',
    'goals.saveWiki': 'Save Wiki',
    'chat.placeholder': 'Message famlr-main (direct reply or dispatch worker)...',
    'chat.send': 'Send',
    'chat.sending': 'Sending...',
    'chat.welcome': 'Send a message to famlr-main or dispatch a background ticket.',
    'chat.viewTicket': 'View Ticket →',
    'chat.noReply': 'Message submitted; processing in background.',
    'wiki.empty': 'No Markdown files in wiki directory',
    'wiki.save': 'Save & Commit Git',
    'control.policyTitle': 'Policy Config (Revision {rev})',
    'control.maxWorkers': 'Max Concurrent Worker Slots',
    'control.executorDriver': 'Default Executor Driver',
    'control.acceptMode': 'Accept Mode',
    'control.rollback': 'Policy Version History',
    'control.rollbackBtn': 'Rollback to Rev {rev}',
    'control.sourcesTitle': 'Sources',
    'control.enabled': 'Enabled',
    'control.disabled': 'Disabled',
    'control.builtin': 'builtin',
    'logs.refresh': 'Refresh',
    'logs.empty': 'No log output.',
    'modal.stop': 'Stop',
    'modal.retry': 'Retry',
    'modal.close': 'Close',
    'modal.progress': 'Current Progress',
    'modal.followupPlaceholder': 'Send a follow-up instruction...',
    'modal.send': 'Send',
    'modal.trace': 'Trace Timeline',
    'modal.noTrace': 'No trace entries',
    'modal.tech': 'Terminal Snapshot & Worktree Diff',
    'modal.noTerm': '(No terminal snapshot available)',
    'modal.noDiff': '(No worktree diff available)',
    'toast.saved': 'Saved',
    'toast.stopped': 'Ticket stopped',
    'toast.retried': 'Ticket retry triggered',
    'toast.replied': 'Reply sent',
    'toast.policyUpdated': 'Policy updated',
    'toast.policyRolledBack': 'Rolled back to Policy Rev {rev}',
    'toast.sourceToggled': 'Source {id} updated',
    'toast.goalCreated': 'Created Goal {id}',
    'toast.goalUpdated': 'Goal {id} updated to {status}',
    'toast.wikiSaved': 'Saved {path}',
  },
}

/**
 * @type {{ lang: 'zh-CN' | 'en' }}
 */
const i18nState = { lang: resolveInitialLang() }

/**
 * @returns {'zh-CN' | 'en'} Initial UI language
 */
function resolveInitialLang() {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (saved === 'zh-CN' || saved === 'en') {
      return saved
    }
  }
  catch {
    // ignore storage errors
  }
  const navLang = globalThis.navigator?.language ?? 'en'
  return navLang.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

/**
 * @returns {'zh-CN' | 'en'} Current UI language
 */
export function getLang() {
  return i18nState.lang
}

/**
 * @param {string} lang
 * @returns {'zh-CN' | 'en'} Updated UI language
 */
export function setLang(lang) {
  i18nState.lang = lang === 'zh-CN' ? 'zh-CN' : 'en'
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, i18nState.lang)
  }
  catch {
    // ignore storage errors
  }
  return i18nState.lang
}

/**
 * @returns {'zh-CN' | 'en'} Toggled UI language
 */
export function toggleLang() {
  return setLang(i18nState.lang === 'zh-CN' ? 'en' : 'zh-CN')
}

/**
 * @param {string} key
 * @param {Record<string, string | number>} [parameters]
 * @returns {string} Translated text
 */
export function t(key, parameters = {}) {
  const table = DICT[i18nState.lang] ?? DICT.en
  let text = table[key] ?? DICT.en[key] ?? key
  for (const [parameterKey, parameterValue] of Object.entries(parameters)) {
    text = text.split(`{${parameterKey}}`).join(String(parameterValue))
  }
  return text
}
