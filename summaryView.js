// ==================== 摘要视图：状态变量与渲染（从 views.js 拆分） ====================

let summaryViewMode = 'list';
let summaryTimeRange = 'week';
let summaryStatus = 'all';
// 优先级 / 清单 / 标签均为多选，任选匹配；空数组表示全部。
// 与其它筛选项一样仅会话内有效。
let summaryPriorityKeys = [];
let summaryListIds = [];
let summaryFolderIds = [];
let summaryTagIds = [];
// 清单集范围栏当前查看范围：__all__ | __ungrouped__ | folderId（仅会话内）
let summaryActiveListSet = '__all__';
// 清单范围解析缓存：供 summaryMatchesList 在单次筛选循环内复用
let _summaryResolvedListSet = null;

// 摘要配置：以 DEFAULT_SETTINGS.summaryConfig 为唯一默认来源。
// 对 fields/exportPrefs 做字段级合并，旧数据缺少新字段时自动回退默认值（无感升级）。
function getSummaryConfig() {
    const defaults = (typeof DEFAULT_SETTINGS !== 'undefined' && DEFAULT_SETTINGS.summaryConfig)
        ? DEFAULT_SETTINGS.summaryConfig
        : {
            layout: 'list', sortBy: 'date', sortDir: 'desc', dateField: 'auto', tagLimit: 3,
            fields: {}, copyFormat: 'text', exportPrefs: {}
        };
    if (!settings.summaryConfig || typeof settings.summaryConfig !== 'object') {
        settings.summaryConfig = JSON.parse(JSON.stringify(defaults));
    }
    const cfg = settings.summaryConfig;
    if (!cfg.fields || typeof cfg.fields !== 'object') cfg.fields = {};
    cfg.fields = Object.assign({}, defaults.fields || {}, cfg.fields);
    if (!cfg.exportPrefs || typeof cfg.exportPrefs !== 'object') cfg.exportPrefs = {};
    cfg.exportPrefs = Object.assign({}, defaults.exportPrefs || {}, cfg.exportPrefs);
    if (!cfg.layout) cfg.layout = 'list';
    if (!cfg.sortBy) cfg.sortBy = 'date';
    if (!cfg.sortDir) cfg.sortDir = 'desc';
    if (!cfg.dateField) cfg.dateField = 'auto';
    if (!cfg.copyFormat) cfg.copyFormat = 'text';
    if (!cfg.tagLimit) cfg.tagLimit = 3;
    if (typeof cfg.fields.focusStats !== 'boolean') cfg.fields.focusStats = false;
    if (typeof cfg.showNextPlan !== 'boolean') cfg.showNextPlan = true;
    if (typeof cfg.listStatusGroup !== 'boolean') cfg.listStatusGroup = false;
    if (cfg.timeGroupBy !== 'day') cfg.timeGroupBy = 'status';
    return cfg;
}

// 优先级文案 / 排序权重 / 颜色（与过滤器的四个选项保持一致）
const SUMMARY_PRIORITY_TEXT = {
    'urgent-important': '重要紧急',
    'urgent-not-important': '紧急不重要',
    'important-not-urgent': '重要不紧急',
    'not-urgent-not-important': '不紧急不重要'
};
const SUMMARY_PRIORITY_RANK = {
    'urgent-important': 3,
    'important-not-urgent': 2,
    'urgent-not-important': 1,
    'not-urgent-not-important': 0
};
const SUMMARY_PRIORITY_COLOR = {
    'urgent-important': '#ef4444',
    'urgent-not-important': '#f59e0b',
    'important-not-urgent': '#3b82f6',
    'not-urgent-not-important': '#9ca3af'
};

// 胶囊面板选项（顺序与过滤器配置保持一致）
const SUMMARY_PRIORITY_OPTIONS = [
    { value: 'urgent-important', label: '重要紧急' },
    { value: 'urgent-not-important', label: '紧急不重要' },
    { value: 'important-not-urgent', label: '重要不紧急' },
    { value: 'not-urgent-not-important', label: '不紧急不重要' }
];

function summaryTagMap() {
    const map = new Map();
    (settings.tags || []).forEach(tag => map.set(tag.id, tag));
    return map;
}

function summaryListName(listId) {
    const list = (lists || []).find(l => l.id === listId);
    return list ? (list.name || '') : '';
}

function summaryPersonName(personId) {
    const person = (settings.people || []).find(p => p.id === personId);
    return person ? (person.name || '') : '';
}

function formatSummaryDate(date) {
    if (!date || isNaN(date.getTime())) return '';
    return (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

function formatSummaryDateTime(value) {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function formatSummaryClock(date) {
    const pad = n => String(n).padStart(2, '0');
    return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// 任务时间展示：全天任务显示「全天」，否则输出 开始 - 结束 / 开始
function formatSummaryTaskTime(task) {
    if (!task || !task.startTime) return '';
    const start = new Date(task.startTime);
    if (isNaN(start.getTime())) return '';
    if (task.isAllDay) return '全天';
    const startText = formatSummaryClock(start);
    if (task.endTime) {
        const end = new Date(task.endTime);
        if (!isNaN(end.getTime())) return startText + ' - ' + formatSummaryClock(end);
    }
    return startText;
}

// 任务进度：优先取 task.progress；没有设置但有部分子任务完成时，按子任务比例兜底
function getSummaryTaskProgress(task) {
    let progress = Number(task && task.progress);
    if (!isFinite(progress)) progress = 0;
    if (progress <= 0 && task && Array.isArray(task.subtasks)) {
        const items = task.subtasks.filter(st => st && String(st.text || '').trim());
        const done = items.filter(st => st.completed).length;
        if (done > 0 && items.length > 0) progress = Math.round((done / items.length) * 100);
    }
    return Math.max(0, Math.min(100, Math.round(progress)));
}

// 周报/清单内分组的完成态：completed | doing（有进度）| todo（无进度）
function summaryProgressBucket(task) {
    if (task.completed) return 'completed';
    return getSummaryTaskProgress(task) > 0 ? 'doing' : 'todo';
}

const SUMMARY_BUCKET_LABEL = { completed: '已完成', doing: '进行中', todo: '未完成' };

// ==================== 任务专注统计（当前摘要时间范围内） ====================
let _summaryFocusStatsCache = null;

function formatSummaryFocusDuration(minutes) {
    const total = Math.max(1, Math.round(Number(minutes) || 0));
    if (total >= 60) {
        const hours = Math.floor(total / 60);
        const rest = total % 60;
        return rest > 0 ? (hours + 'h' + rest + 'm') : (hours + 'h');
    }
    return total + 'm';
}

function getSummaryTaskFocusStats() {
    if (!getSummaryConfig().fields.focusStats) return new Map();
    if (_summaryFocusStatsCache) return _summaryFocusStatsCache;

    const map = new Map();
    const { startDate, endDate } = getSummaryRange();
    if (!startDate || !endDate) {
        _summaryFocusStatsCache = map;
        return map;
    }

    const history = typeof pomodoroHistory !== 'undefined' ? pomodoroHistory : [];
    const sessions = new Map(); // taskId -> Map(dateKey -> pomodoroCount)
    const fallbackMinutes = (typeof pomodoroState !== 'undefined' && pomodoroState.focusDuration)
        ? pomodoroState.focusDuration
        : (settings.focusDuration || 25);

    history.forEach(entry => {
        if (!entry || !entry.taskId) return;
        const entryDate = new Date(entry.date);
        if (isNaN(entryDate.getTime())) return;
        entryDate.setHours(0, 0, 0, 0);
        if (entryDate < startDate || entryDate >= endDate) return;

        const count = Number(entry.pomodoroCount) || 1;
        const item = map.get(entry.taskId) || { count: 0, minutes: 0 };
        item.minutes += Number(entry.duration) || (count * fallbackMinutes);
        map.set(entry.taskId, item);

        let perTask = sessions.get(entry.taskId);
        if (!perTask) {
            perTask = new Map();
            sessions.set(entry.taskId, perTask);
        }
        const key = entry.date || entryDate.toISOString();
        if (!perTask.has(key) || count > perTask.get(key)) perTask.set(key, count);
    });

    sessions.forEach((perTask, taskId) => {
        let total = 0;
        perTask.forEach(value => { total += value; });
        const item = map.get(taskId);
        if (item) item.count = total;
    });

    _summaryFocusStatsCache = map;
    return map;
}

function invalidateSummaryFocusStatsCache() {
    _summaryFocusStatsCache = null;
}

function formatSummaryFocusStatsText(stats, withParens = true) {
    if (!stats || stats.count <= 0 || stats.minutes <= 0) return '';
    const text = '番茄×' + stats.count + ' ' + formatSummaryFocusDuration(stats.minutes);
    return withParens ? ('(' + text + ')') : text;
}

// 清理已被删除/归档的筛选值，避免残留条件导致空结果
function sanitizeSummaryPillSelections() {
    const validPriorities = new Set(SUMMARY_PRIORITY_OPTIONS.map(option => option.value));
    summaryPriorityKeys = (summaryPriorityKeys || []).filter(key => validPriorities.has(key));

    const defs = buildListSetDefs();
    const validLists = new Set(defs.leaves.map(list => list.id));
    // 空清单集也保留引用：否则选中后变空会把筛选意外放宽为“全部清单”
    const existingFolders = new Set((lists || [])
        .filter(folder => folder && folder.isFolder && !folder.archived && !shouldHideExternalList(folder))
        .map(folder => folder.id));
    summaryListIds = (summaryListIds || []).filter(id => validLists.has(id));
    summaryFolderIds = (summaryFolderIds || []).filter(id => existingFolders.has(id));
    // 清单集与显式叶子归一化：去掉被清单集覆盖的叶子、被祖先覆盖的后代清单集
    const state = normalizeListSelectionState(
        { listIds: new Set(summaryListIds), folderIds: new Set(summaryFolderIds) },
        { dropInvalid: false }
    );
    summaryListIds = Array.from(state.listIds);
    summaryFolderIds = Array.from(state.folderIds);

    if ((summaryActiveListSet === '__ungrouped__' && !defs.ungrouped.length) ||
        (summaryActiveListSet !== '__all__' && summaryActiveListSet !== '__ungrouped__' &&
            !defs.folders.some(folder => folder.id === summaryActiveListSet))) {
        summaryActiveListSet = '__all__';
    }

    const validTags = new Set((settings.tags || []).map(tag => tag.id));
    summaryTagIds = (summaryTagIds || []).filter(id => validTags.has(id));

    // 每次有效化都重算：清单集新增/移出子清单后，选择 id 不变但范围会变
    _summaryResolvedListSet = resolveListSelectionSet({
        listIds: summaryListIds,
        folderIds: summaryFolderIds
    });
}

function summaryMatchesPriority(task) {
    if (summaryPriorityKeys.length === 0) return true;
    return summaryPriorityKeys.includes(getTaskPriority(task));
}

function summaryMatchesList(task) {
    if (summaryListIds.length === 0 && summaryFolderIds.length === 0) return true;
    const set = _summaryResolvedListSet || resolveListSelectionSet({
        listIds: summaryListIds,
        folderIds: summaryFolderIds
    });
    return set.has(task.listId);
}

function getSelectedSummaryTagIds() {
    sanitizeSummaryPillSelections();
    return summaryTagIds;
}

// 热路径：直接读当前选择，避免每个任务都重建一次有效集合。
// 有效化由各筛选入口在循环前调用 sanitizeSummaryPillSelections() 完成。
function taskMatchesSummaryTags(task) {
    if (summaryTagIds.length === 0) return true;
    const taskTags = task.tags || [];
    return summaryTagIds.some(id => taskTags.includes(id));
}

function getSummaryPriorityFilterLabel() {
    const count = summaryPriorityKeys.length;
    if (count === 0) return '所有优先级';
    if (count === 1) return SUMMARY_PRIORITY_TEXT[summaryPriorityKeys[0]] || '优先级 · 1';
    return '优先级 · ' + count;
}

function getSummaryListFilterLabel() {
    const leafCount = summaryListIds.length;
    const folderCount = summaryFolderIds.length;
    if (leafCount === 0 && folderCount === 0) return '所有清单';
    if (folderCount === 1 && leafCount === 0) {
        return '清单集：' + (summaryListName(summaryFolderIds[0]) || '1 个');
    }
    if (folderCount === 1) {
        return '清单集：' + (summaryListName(summaryFolderIds[0]) || '1 个') + ' +' + leafCount;
    }
    if (folderCount > 1) {
        return '清单集 · ' + folderCount + (leafCount > 0 ? ' +' + leafCount : '');
    }
    if (leafCount === 1) {
        return '清单：' + (summaryListName(summaryListIds[0]) || '1 个');
    }
    return '清单 · ' + leafCount;
}

function getSummaryTagFilterLabel() {
    const selected = getSelectedSummaryTagIds();
    if (selected.length === 0) return '所有标签';
    if (selected.length === 1) {
        const tag = (settings.tags || []).find(item => item.id === selected[0]);
        return '标签：' + (tag ? tag.name : '1 个');
    }
    return '标签 · ' + selected.length;
}

// 逾期：有截止时间、未完成、且早于当前范围起点
function isSummaryTaskOverdue(task, rangeStart) {
    if (!rangeStart || task.completed || !task.startTime) return false;
    const start = new Date(task.startTime);
    return !isNaN(start.getTime()) && start < rangeStart;
}

const SUMMARY_WEEKDAY_LABEL = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 显示日期口径：仅影响「显示哪一天」，不改变筛选归属（筛选仍走 getTaskDate，避免未完成任务消失）
function getSummaryDisplayDate(task, cfg) {
    const mode = (cfg && cfg.dateField) || 'auto';
    let date = null;
    if (mode === 'completed') date = task.completedAt ? new Date(task.completedAt) : null;
    else if (mode === 'start') date = task.startTime ? new Date(task.startTime) : null;
    else if (mode === 'created') date = task.createdAt ? new Date(task.createdAt) : null;
    else return getTaskDate(task);
    return (date && !isNaN(date.getTime())) ? date : null;
}



// 摘要视图任务源：离线版「显示外部日历」关闭时排除外部订阅任务（与 filterTasks 数据管线口径一致）；
// FR-02：回收站任务不参与摘要统计
function getSummaryTaskSource() {
    const src = shouldHideExternalTasks() ? tasks.filter(t => !t.extSourceId) : tasks;
    return src.filter(t => !t.deletedAt);
}

function renderSummaryView(container) {
    // 重新渲染前停止旧的彗星动画；关闭 body 级胶囊筛选浮层，避免锚点失效
    invalidateSummaryFocusStatsCache();
    stopSummaryCometAnimation();
    closeSummaryPillMenu();
    sanitizeSummaryPillSelections();
    const timeRangeOptions = [
        { value: 'today', label: '今天' },
        { value: 'yesterday', label: '昨天' },
        { value: 'last3days', label: '最近三天' },
        { value: 'week', label: '本周' },
        { value: 'lastweek', label: '上周' },
        { value: 'month', label: '本月' },
        { value: 'lastmonth', label: '上月' }
    ];

    const statusOptions = [
        { value: 'all', label: '所有完成状态' },
        { value: 'completed', label: '已完成' },
        { value: 'uncompleted', label: '未完成' }
    ];

    const cfg = getSummaryConfig();
    // 排布以持久化配置为准；非法值回退到按清单（升级前的默认）
    summaryViewMode = (cfg.layout === 'time' || cfg.layout === 'report') ? cfg.layout : 'list';
    const filteredTasks = filterTasksForSummary();
    const { title, dateRangeStr } = getSummaryHeaderInfo();
    const content = generateSummaryContent(filteredTasks, cfg);

    // 左栏数据：今日完成率（昨天时间范围时显示昨日数据，仅受清单筛选影响）
    const isYesterday = summaryTimeRange === 'yesterday';
    const todayData = getTodayCompletionData(isYesterday ? -1 : 0);
    // 左栏数据：完成趋势（跟随时间范围，仅显示已过日期，仅受清单筛选影响）
    const trendData = getCompletionTrendData();

    // 保存右侧文本摘要区滚动位置，避免定时刷新时跳回顶部
    let _savedSummaryScrollTop = 0;
    const _prevSummaryScroll = container.querySelector('#summary-content-scroll');
    if (_prevSummaryScroll) _savedSummaryScrollTop = _prevSummaryScroll.scrollTop;

    container.innerHTML = `
        <div class="summary-container h-full flex flex-col">
            ${typeof isMobileView === 'function' && isMobileView() ? `
            <div class="flex items-center justify-between px-4 py-3 border-b border-theme/30 flex-shrink-0">
                <h1 class="text-lg font-bold text-theme-primary">摘要</h1>
                <button onclick="switchView('task')" class="w-9 h-9 rounded-full border-2 border-slate-400 text-slate-500 flex items-center justify-center hover:bg-slate-400 hover:text-white active:bg-slate-500 active:scale-95 transition" title="返回">
                    <i class="fas fa-arrow-left"></i>
                </button>
            </div>
            ` : ''}
            <div class="flex items-center justify-between p-4 pb-2">
                <div class="flex items-center gap-4 flex-wrap">
                    <select id="summary-time-range" class="summary-filter-select">
                        ${timeRangeOptions.map(opt => `<option value="${opt.value}" ${summaryTimeRange === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
                    </select>

                    <button type="button" id="summary-priority-filter-btn" class="summary-filter-select text-left max-w-[12rem] truncate" title="按优先级筛选">
                        ${escapeHtml(getSummaryPriorityFilterLabel())}
                    </button>

                    <button type="button" id="summary-list-filter-btn" class="summary-filter-select text-left max-w-[14rem] truncate" title="按清单筛选">
                        ${escapeHtml(getSummaryListFilterLabel())}
                    </button>

                    <button type="button" id="summary-tag-filter-btn" class="summary-filter-select text-left max-w-[12rem] truncate" title="按标签筛选">
                        ${escapeHtml(getSummaryTagFilterLabel())}
                    </button>

                    <select id="summary-status" class="summary-filter-select">
                        ${statusOptions.map(opt => `<option value="${opt.value}" ${summaryStatus === opt.value ? 'selected' : ''}>${opt.label}</option>`).join('')}
                    </select>

                    <!-- 排布切换：图标按钮，与筛选栏同级 -->
                    <div class="flex bg-theme-tertiary rounded-lg p-0.5 ml-auto">
                        <button id="summary-view-time" class="w-9 h-9 rounded-md transition flex items-center justify-center ${summaryViewMode === 'time' ? 'bg-accent text-white summary-view-toggle-active' : 'text-theme-primary hover:text-theme-secondary'}" title="按时间排布">
                            <i class="fas fa-clock"></i>
                        </button>
                        <button id="summary-view-list" class="w-9 h-9 rounded-md transition flex items-center justify-center ${summaryViewMode === 'list' ? 'bg-accent text-white summary-view-toggle-active' : 'text-theme-primary hover:text-theme-secondary'}" title="按清单排布">
                            <i class="fas fa-list-ul"></i>
                        </button>
                        <button id="summary-view-report" class="w-9 h-9 rounded-md transition flex items-center justify-center ${summaryViewMode === 'report' ? 'bg-accent text-white summary-view-toggle-active' : 'text-theme-primary hover:text-theme-secondary'}" title="周报">
                            <i class="fas fa-file-lines"></i>
                        </button>
                    </div>
                </div>
            </div>

            <div class="flex-1 min-h-0 flex gap-4 px-4 pb-4">
                <!-- 左栏：数据洞察与可视化 (45%) -->
                <div class="flex flex-col gap-4" style="width: 45%; min-width: 0;">
                    <!-- 模块一：今日/昨日概况（整合任务+专注） -->
                    <div id="summary-today-card" class="bg-theme-secondary rounded-xl shadow-theme p-5 flex-shrink-0">
                        ${renderTodayOverviewCard(todayData, isYesterday)}
                    </div>
                    <!-- 模块二：完成趋势 -->
                    <div id="summary-trend-card" class="bg-theme-secondary rounded-xl shadow-theme p-5 flex-1 min-h-0 flex flex-col">
                        ${renderCompletionTrendCard(trendData)}
                    </div>
                </div>

                <!-- 右栏：标题区常驻，正文独立滚动 -->
                <div id="summary-right-card" class="bg-theme-secondary rounded-xl shadow-theme flex-1 min-h-0 flex flex-col">
                    <div class="summary-right-header flex items-center justify-between gap-2 px-6 pt-6 pb-3 flex-wrap flex-shrink-0">
                        <div>
                            <h1 class="text-2xl font-bold text-theme-primary mb-1">${title}</h1>
                            <h2 class="text-theme-muted">${dateRangeStr}</h2>
                        </div>
                        <div class="flex items-center gap-2 flex-shrink-0">
                            <div class="summary-export-group" id="summary-export-group">
                                <button id="summary-export-btn" class="w-10 h-10 rounded-full border-2 border-green-500 text-green-500 flex items-center justify-center hover:bg-green-500 hover:text-white active:bg-green-600 active:scale-95 transition" title="导出摘要" aria-haspopup="menu" aria-expanded="false">
                                    <i class="fas fa-upload"></i>
                                </button>
                                <div class="summary-export-pop"></div>
                            </div>
                            <button id="summary-config-btn" class="w-10 h-10 rounded-full border-2 border-indigo-500 text-indigo-500 flex items-center justify-center hover:bg-indigo-500 hover:text-white active:bg-indigo-600 active:scale-95 transition" title="摘要配置">
                                <i class="fas fa-sliders-h"></i>
                            </button>
                            <button id="summary-copy-btn" class="w-10 h-10 rounded-full border-2 border-accent text-accent flex items-center justify-center hover:bg-accent hover:text-white active:scale-95 transition" title="复制文本">
                                <i class="fas fa-copy"></i>
                            </button>
                        </div>
                    </div>

                    <div id="summary-content-scroll" class="px-6 pb-6 pt-1 flex-1 min-h-0 overflow-y-auto">
                        <div id="summary-content" class="max-w-none text-sm">
                            ${content}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    // 同步恢复滚动位置，避免刷新时跳回顶部（无感知刷新）
    const _newSummaryScroll = container.querySelector('#summary-content-scroll');
    if (_newSummaryScroll && _savedSummaryScrollTop > 0) {
        _newSummaryScroll.scrollTop = _savedSummaryScrollTop;
    }

    setTimeout(() => {
        document.getElementById('summary-time-range').addEventListener('change', handleSummaryFilterChange);
        document.getElementById('summary-status').addEventListener('change', handleSummaryFilterChange);
        document.getElementById('summary-priority-filter-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            toggleSummaryPillMenu('priority', document.getElementById('summary-priority-filter-btn'));
        });
        document.getElementById('summary-list-filter-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            toggleSummaryPillMenu('list', document.getElementById('summary-list-filter-btn'));
        });
        document.getElementById('summary-tag-filter-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            toggleSummaryPillMenu('tag', document.getElementById('summary-tag-filter-btn'));
        });
        updateSummaryPillFilterLabels();
        document.getElementById('summary-view-time').addEventListener('click', () => setSummaryLayout('time', container));
        document.getElementById('summary-view-list').addEventListener('click', () => setSummaryLayout('list', container));
        document.getElementById('summary-view-report').addEventListener('click', () => setSummaryLayout('report', container));
        document.getElementById('summary-copy-btn').addEventListener('click', copySummaryText);
        document.getElementById('summary-export-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            toggleSummaryExportMenu();
        });
        document.getElementById('summary-config-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            toggleSummaryConfig();
        });
        // 预先创建导出面板，让 CSS 悬浮展开在鼠标移入时立即可用
        ensureSummaryExportMenu();
        const exportGroup = document.getElementById('summary-export-group');
        if (exportGroup) {
            exportGroup.addEventListener('pointerenter', (e) => {
                if (e.pointerType !== 'mouse') return;
                const btn = document.getElementById('summary-export-btn');
                if (btn) btn.setAttribute('aria-expanded', 'true');
            });
            exportGroup.addEventListener('pointerleave', (e) => {
                if (e.pointerType !== 'mouse') return;
                const btn = document.getElementById('summary-export-btn');
                if (btn) btn.setAttribute('aria-expanded', exportGroup.classList.contains('more-open') ? 'true' : 'false');
            });
        }
        // 今日完成圆环启动动画
        animateSummaryRingStart();
        // 彗星拖尾动画：等待圆环填充完成后启动
        scheduleSummaryComet();
    }, 50);
}

// ==================== 摘要左栏：今日完成率 ====================

// 今日完成率数据口径：
// 今日总任务 = 今天新创建且已完成的任务 + 截止日期是今天的任务（无论是否完成） + 从过去延期到今天的未完成任务
// 排除未来日期的任务，以及没有设置日期且不在今天执行的任务
// 仅受清单筛选影响，不受优先级/状态/时间范围筛选影响
// dateOffset: 0=今天（默认），-1=昨天
function getTodayCompletionData(dateOffset = 0) {
    sanitizeSummaryPillSelections();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    today.setDate(today.getDate() + dateOffset);

    const todayTasks = getSummaryTaskSource().filter(task => {
        // 清单筛选（多选）
        if (!summaryMatchesList(task)) return false;
        // 排除已归档清单
        const taskList = lists.find(l => l.id === task.listId);
        if (taskList && taskList.archived) return false;

        // 今天新创建且已完成
        if (task.createdAt) {
            const created = new Date(task.createdAt);
            created.setHours(0, 0, 0, 0);
            if (created.getTime() === today.getTime() && task.completed) return true;
        }

        // 截止日期是今天（无论是否完成）
        if (task.startTime) {
            const start = new Date(task.startTime);
            start.setHours(0, 0, 0, 0);
            if (start.getTime() === today.getTime()) return true;
            // 从过去延期到今天的未完成任务
            if (start.getTime() < today.getTime() && !task.completed) return true;
        }

        return false;
    });

    const completed = todayTasks.filter(t => t.completed).length;
    const total = todayTasks.length;
    const remaining = total - completed;
    const importantCompleted = todayTasks.filter(t => t.completed && t.important).length;

    // 今日新增任务数（按 createdAt 统计，仅受清单筛选影响）
    const todayKey = today.getTime();
    let newCount = 0;
    getSummaryTaskSource().forEach(task => {
        if (!summaryMatchesList(task)) return;
        const taskList = lists.find(l => l.id === task.listId);
        if (taskList && taskList.archived) return;
        if (task.createdAt) {
            const created = new Date(task.createdAt);
            created.setHours(0, 0, 0, 0);
            if (created.getTime() === todayKey) newCount++;
        }
    });

    return { completed, total, remaining, importantCompleted, newCount };
}

function renderTodayOverviewCard(data, isYesterday = false) {
    const percent = data.total > 0 ? Math.round((data.completed / data.total) * 100) : 0;
    const isAllClear = data.total > 0 && data.completed === data.total;
    const overviewTitle = isYesterday ? '昨日概况' : '今日概况';
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

    // 基础参数
    const radius = 52;
    const circumference = 2 * Math.PI * radius;
    const dashOffset = circumference * (1 - percent / 100);
    // 启动动画：圆环从 0% 填充到实际进度，百分比数字从 0% 递增到实际值
    const startOffset = circumference; // 0% 时的 dashoffset

    // 颜色设定：圆环使用主题强调色，彗星用白色高亮以区别于圆环底色
    // （全清状态保留金黄色庆祝效果）
    const baseColor = isAllClear ? '#fbbf24' : 'var(--accent-color)';
    const brightColor = isAllClear ? '#fef3c7' : '#ffffff';

    // 彗星几何参数（JS rAF 驱动，长度动态变化）：
    // dasharray = "L C"，图案总长 PL = L + C
    // dashoffset = 2*L + C - H 时，彗星头部在圆位 H，尾部在 H-L
    const progressLength = (circumference * percent) / 100;
    // 彗星峰值长度：进度很短时收缩，避免越过进度末端落到灰色轨道上
    let maxCometLength = circumference * 0.15;
    if (progressLength > 0 && progressLength < maxCometLength) {
        maxCometLength = Math.max(progressLength, 6);
    }
    // 最短长度（周期起止时的长度）
    const minCometLength = Math.max(maxCometLength * 0.25, 4);

    // 专注数据（根据 isYesterday 切换为昨日数据）
    const focusDate = new Date();
    focusDate.setHours(0, 0, 0, 0);
    if (isYesterday) focusDate.setDate(focusDate.getDate() - 1);
    const history = typeof pomodoroHistory !== 'undefined' ? pomodoroHistory : [];
    const focusPomodoros = history.filter(p => {
        const pDate = new Date(p.date);
        pDate.setHours(0, 0, 0, 0);
        return pDate.getTime() === focusDate.getTime();
    }).length;
    const focusDuration = (typeof pomodoroState !== 'undefined' && pomodoroState.focusDuration)
        ? pomodoroState.focusDuration
        : (settings.focusDuration || 25);
    const focusMinutes = focusPomodoros * focusDuration;
    const focusLabel = isYesterday ? '昨日专注' : '今日专注';
    const durationLabel = isYesterday ? '昨日时长' : '今日时长';

    // 信息项：统一使用数字在上、标签在下的样式，无独立底色
    // valueClass 可选，用于在特定条件下给数字加强调色（如高优完成>4时变橙色）
    const infoItem = (value, label, extraAttrs = '', valueClass = 'text-theme-primary') =>
        `<div class="text-center" ${extraAttrs}>
            <div class="text-lg font-bold ${valueClass}">${value}</div>
            <div class="text-xs text-theme-muted mt-0.5">${label}</div>
        </div>`;

    let html = `
        <div class="flex items-center justify-between mb-3">
            <h3 class="text-base font-semibold text-theme-primary">${overviewTitle}</h3>
        </div>
    `;

    // 圆环 SVG
    let ringSvg = '';
    if (data.total === 0) {
        ringSvg = `
            <svg viewBox="0 0 120 120" class="w-24 h-24">
                <circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--bg-tertiary)" stroke-width="8"/>
                <text x="60" y="60" text-anchor="middle" dy=".3em" font-size="22" font-weight="bold" fill="var(--text-muted)">0%</text>
            </svg>
        `;
    } else {
        const showComet = !isAllClear && percent > 0;
        ringSvg = `
            <svg viewBox="0 0 120 120" class="w-24 h-24 ${isAllClear ? 'ring-complete-glow' : ''}">
                <defs>
                    <filter id="pulse-glow" x="-30%" y="-30%" width="160%" height="160%">
                        <feGaussianBlur stdDeviation="4" result="blur"/>
                        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
                    </filter>
                    <filter id="comet-head-glow" x="-50%" y="-50%" width="200%" height="200%">
                        <feGaussianBlur stdDeviation="2" result="blur"/>
                        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
                    </filter>
                </defs>
                <circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--bg-tertiary)" stroke-width="8" transform="rotate(-90 60 60)"/>
                <circle id="summary-progress-ring" cx="60" cy="60" r="${radius}" fill="none" stroke="${baseColor}" stroke-width="8"
                    stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${startOffset.toFixed(2)}"
                    stroke-linecap="round" transform="rotate(-90 60 60)"
                    data-target-offset="${dashOffset.toFixed(2)}"
                    data-target-percent="${percent}"
                    style="transition: stroke-dashoffset 1s cubic-bezier(0.4, 0, 0.2, 1)"/>
                ${showComet ? `
                <circle id="summary-comet-tail" cx="60" cy="60" r="${radius}" fill="none" stroke="${brightColor}" stroke-width="5"
                    stroke-dasharray="${minCometLength.toFixed(2)} ${circumference.toFixed(2)}" stroke-linecap="round"
                    transform="rotate(-90 60 60)"
                    data-circumference="${circumference.toFixed(2)}"
                    data-progress-length="${progressLength.toFixed(2)}"
                    data-min-length="${minCometLength.toFixed(2)}"
                    data-max-length="${maxCometLength.toFixed(2)}"
                    style="opacity: 0;"/>
                <circle id="summary-comet-head" cx="60" cy="60" r="${radius}" fill="none" stroke="#ffffff" stroke-width="6"
                    stroke-dasharray="0.1 ${circumference.toFixed(2)}" stroke-linecap="round" filter="url(#comet-head-glow)"
                    transform="rotate(-90 60 60)"
                    data-circumference="${circumference.toFixed(2)}"
                    data-progress-length="${progressLength.toFixed(2)}"
                    style="opacity: 0;"/>
                ` : ''}
                <text id="summary-ring-percent" x="60" y="60" text-anchor="middle" dy=".3em" font-size="24" font-weight="bold" fill="${isAllClear ? '#fbbf24' : 'var(--text-primary)'}">0%</text>
            </svg>
        `;
    }

    html += `
        <div class="flex items-center gap-4">
            <div class="relative flex-shrink-0">
                ${ringSvg}
            </div>
            <div class="flex-1 min-w-0 grid grid-cols-3 gap-x-2 gap-y-3 summary-stat-grid">
                ${infoItem(data.completed + '<span class="text-xs text-theme-muted"> / ' + data.total + '</span>', '已完成')}
                ${infoItem(data.importantCompleted, '高优完成', 'title="高优任务指标记为重要的任务" style="cursor:help"', data.importantCompleted > 4 ? 'text-orange-500' : 'text-theme-primary')}
                ${infoItem(data.remaining, '剩余待办')}
                ${infoItem(data.newCount || 0, '新增任务')}
                ${infoItem(focusPomodoros, focusLabel, 'onclick="openPomodoroStats()" style="cursor:pointer" title="查看番茄专注统计"')}
                ${infoItem(formatFocusMinutes(focusMinutes), durationLabel, 'onclick="openPomodoroStats()" style="cursor:pointer" title="查看番茄专注统计"')}
            </div>
        </div>
    `;

    return html;
}

/**
 * 今日完成圆环启动动画
 * 圆环从 0% 填充到实际进度，百分比数字从 0% 递增到实际值，持续 1 秒
 * 每次打开摘要界面都会触发
 */
function animateSummaryRingStart() {
    const ring = document.getElementById('summary-progress-ring');
    const textEl = document.getElementById('summary-ring-percent');
    if (!ring || !textEl) return;

    const targetOffset = parseFloat(ring.getAttribute('data-target-offset'));
    const targetPercent = parseInt(ring.getAttribute('data-target-percent'), 10);

    // 强制重绘，确保初始 0% 状态已渲染
    void ring.getBoundingClientRect();

    // 启动圆环填充动画（CSS transition 处理）
    ring.style.strokeDashoffset = targetOffset;

    // 数字递增动画
    const duration = 1000; // 1秒
    const startTime = performance.now();
    function tick(now) {
        const elapsed = now - startTime;
        const progress = Math.min(elapsed / duration, 1);
        // ease-out 缓动，与圆环过渡节奏一致
        const eased = 1 - Math.pow(1 - progress, 3);
        const current = Math.round(targetPercent * eased);
        textEl.textContent = current + '%';
        if (progress < 1) requestAnimationFrame(tick);
        else textEl.textContent = targetPercent + '%';
    }
    requestAnimationFrame(tick);
}

/**
 * 彗星拖尾动态长度动画（JS rAF 驱动）
 * 采用"图层叠加法 (Layer Stacking)"解决 SVG 无法沿弧线渐变的物理限制：
 * JS 自动克隆 4 层彗尾（共 5 层），长度依次递减、透明度依次叠加，形成沿弧线消散的渐变。
 * 彗头为高亮圆点 + 发光滤镜，顶在最前端。
 *
 * 节奏：彗星扫过（随机 2-4s）→ 5s 空闲周期 → 下一轮
 */
let _summaryCometRafId = null;
let _summaryCometCycleStart = 0; // 当前周期起点（含空闲期）
let _summaryCometSweepDuration = 0; // 当前扫过时长（2-4s 随机）
let _summaryCometLayers = null; // 图层叠加法：缓存的彗尾图层节点数组
let _summaryCometStartTimer = null; // 延迟启动定时器（圆环填充后再启动）

function scheduleSummaryComet() {
    if (_summaryCometStartTimer) clearTimeout(_summaryCometStartTimer);
    _summaryCometStartTimer = setTimeout(() => {
        _summaryCometStartTimer = null;
        animateSummaryComet();
    }, 1000);
}

function animateSummaryComet() {
    const cometTail = document.getElementById('summary-comet-tail');
    const cometHead = document.getElementById('summary-comet-head');
    const comet = cometTail || document.getElementById('summary-comet');
    if (!comet) return;

    const C = parseFloat(comet.getAttribute('data-circumference'));
    const progressLength = parseFloat(comet.getAttribute('data-progress-length'));
    const minL = parseFloat(comet.getAttribute('data-min-length'));
    const maxL = parseFloat(comet.getAttribute('data-max-length'));

    if (!C || !progressLength || progressLength <= 0) return;

    // --- 图层叠加法初始化 ---
    // 每次启动时检查并构建叠加图层（避免重复构建）
    let tailLayers = [];
    if (cometTail) {
        // 清理旧图层（防止 SVG 重建后引用游离节点）
        if (_summaryCometLayers) {
            _summaryCometLayers.forEach(layer => {
                if (layer !== cometTail && layer.parentNode) layer.parentNode.removeChild(layer);
            });
            _summaryCometLayers = null;
        }
        // 构建新的叠加图层：原始彗尾 + 4 个克隆，共 5 层
        tailLayers.push(cometTail);
        const parent = cometTail.parentNode;
        for (let i = 0; i < 4; i++) {
            const clone = cometTail.cloneNode(true);
            clone.removeAttribute('id'); // 移除 id 避免冲突
            // 克隆图层插入到彗尾之后、彗头之前，确保彗头在最上层
            parent.insertBefore(clone, cometHead || cometTail.nextSibling);
            tailLayers.push(clone);
        }
        _summaryCometLayers = tailLayers;
    }

    const IDLE_DURATION = 5000; // 空闲周期 5 秒
    // 首轮立即开始扫过，不等待空闲
    _summaryCometCycleStart = performance.now();
    _summaryCometSweepDuration = 2000 + Math.random() * 2000; // 2-4 秒随机

    // Quart Ease-in-out：起始和结束更慢，中段爆发速度更强
    function easeInOut(t) {
        return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2;
    }

    function tick(now) {
        const elapsed = now - _summaryCometCycleStart;

        if (elapsed < _summaryCometSweepDuration) {
            // 扫过阶段
            const p = elapsed / _summaryCometSweepDuration; // 0 → 1
            const headP = easeInOut(p);
            const H = headP * progressLength;

            // 速度与长度挂钩：速度最快时（p=0.5 附近）彗尾最长
            const speedFactor = Math.sin(p * Math.PI);
            const lengthFactor = Math.pow(speedFactor, 0.5);
            const baseL = minL + (maxL - minL) * lengthFactor;

            // 整体透明度：首尾 20% 渐隐渐现，中段保持满亮
            const globalOpacity = p < 0.2 ? (p / 0.2) : (p > 0.8 ? (1 - p) / 0.2 : 1);

            // 1. 更新彗尾（多图层叠加渐变）
            if (tailLayers.length > 0) {
                const numLayers = tailLayers.length;
                for (let i = 0; i < numLayers; i++) {
                    // currentRatio 从 1.0 (最长，i=0) 到 0.2 (最短，i=4)
                    const currentRatio = 1 - (i / numLayers);
                    // 当前图层长度
                    const layerL = baseL * currentRatio;
                    const tailOffset = 2 * layerL + C - H;
                    // 透明度：越长的图层（拖尾末端）透明度越低，越短的（靠近头部）越高
                    // currentRatio=1.0 → 0.1；currentRatio=0.2 → 0.5
                    const layerBaseOpacity = 0.6 - (currentRatio * 0.5);
                    const finalOpacity = globalOpacity * layerBaseOpacity;

                    const layerEl = tailLayers[i];
                    layerEl.setAttribute('stroke-dasharray', `${layerL.toFixed(2)} ${C.toFixed(2)}`);
                    layerEl.style.strokeDashoffset = tailOffset.toFixed(2);
                    layerEl.style.opacity = finalOpacity.toFixed(3);
                }
            } else {
                // 回退兼容：单一元素同时承担头尾
                const dashoffset = 2 * baseL + C - H;
                comet.setAttribute('stroke-dasharray', `${baseL.toFixed(2)} ${C.toFixed(2)}`);
                comet.style.strokeDashoffset = dashoffset.toFixed(2);
                comet.style.opacity = (globalOpacity * Math.min(1, speedFactor * 1.8)).toFixed(3);
            }

            // 2. 更新彗头（极短高亮圆点，顶在彗尾最前端）
            if (cometHead) {
                const headDotLength = 0.1; // 极短长度 + stroke-linecap="round" = 圆点
                const headOffset = 2 * headDotLength + C - H;
                cometHead.setAttribute('stroke-dasharray', `${headDotLength} ${C.toFixed(2)}`);
                cometHead.style.strokeDashoffset = headOffset.toFixed(2);
                cometHead.style.opacity = globalOpacity.toFixed(3);
            }

        } else if (elapsed < _summaryCometSweepDuration + IDLE_DURATION) {
            // 空闲周期：隐藏所有图层
            if (tailLayers.length > 0) {
                tailLayers.forEach(layer => layer.style.opacity = '0');
            } else {
                comet.style.opacity = '0';
            }
            if (cometHead) cometHead.style.opacity = '0';
        } else {
            // 进入下一轮：随机新的扫过时长
            _summaryCometCycleStart = now;
            _summaryCometSweepDuration = 2000 + Math.random() * 2000; // 2-4 秒随机
        }

        _summaryCometRafId = requestAnimationFrame(tick);
    }
    _summaryCometRafId = requestAnimationFrame(tick);
}

function stopSummaryCometAnimation() {
    if (_summaryCometStartTimer) {
        clearTimeout(_summaryCometStartTimer);
        _summaryCometStartTimer = null;
    }
    if (_summaryCometRafId) {
        cancelAnimationFrame(_summaryCometRafId);
        _summaryCometRafId = null;
    }
    // 清理图层叠加法生成的克隆节点，避免 SVG 重建后残留游离节点
    if (_summaryCometLayers) {
        const cometTail = document.getElementById('summary-comet-tail');
        _summaryCometLayers.forEach(layer => {
            if (layer !== cometTail && layer.parentNode) layer.parentNode.removeChild(layer);
        });
        _summaryCometLayers = null;
    }
}

// ==================== 摘要左栏：完成趋势 ====================

// 完成趋势数据口径：
// 严格跟随顶部时间范围筛选，仅显示已过日期（包括今天）
// 柱状：每天实际完成任务数（按 completedAt 统计）
// 折线：每天新创建任务数（按 createdAt 统计）
// 仅受清单筛选影响，不受优先级/状态筛选影响
function getCompletionTrendData() {
    sanitizeSummaryPillSelections();
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const today = new Date(now);
    // 任务源在 map 外取一次：离线版「显示外部日历」关闭时排除外部订阅任务
    const taskSource = getSummaryTaskSource();

    let dates = [];
    let labels = [];

    switch (summaryTimeRange) {
        case 'today':
        case 'yesterday':
        case 'last3days':
        case 'week':
            // 这些选项统一展示过去 7 天（到今天）的统计信息
            for (let i = 6; i >= 0; i--) {
                const d = new Date(today);
                d.setDate(d.getDate() - i);
                dates.push(d);
                labels.push((d.getMonth() + 1) + '/' + d.getDate());
            }
            break;
        case 'lastweek': {
            const dayOffset = settings.weekStart === 'monday' ? 1 : 0;
            let weekStart = new Date(today);
            weekStart.setDate(weekStart.getDate() - weekStart.getDay() + dayOffset);
            if (today.getDay() === 0 && dayOffset === 1) weekStart.setDate(weekStart.getDate() - 7);
            weekStart.setDate(weekStart.getDate() - 7);
            const dayNames = settings.weekStart === 'monday'
                ? ['一', '二', '三', '四', '五', '六', '日']
                : ['日', '一', '二', '三', '四', '五', '六'];
            for (let i = 0; i < 7; i++) {
                const d = new Date(weekStart);
                d.setDate(d.getDate() + i);
                dates.push(d);
                labels.push(dayNames[i]);
            }
            break;
        }
        case 'month':
        case 'lastmonth': {
            const refDate = summaryTimeRange === 'lastmonth'
                ? new Date(today.getFullYear(), today.getMonth() - 1, 1)
                : new Date(today.getFullYear(), today.getMonth(), 1);
            const daysInMonth = new Date(refDate.getFullYear(), refDate.getMonth() + 1, 0).getDate();
            for (let i = 1; i <= daysInMonth; i++) {
                const d = new Date(refDate.getFullYear(), refDate.getMonth(), i);
                // 上月全部显示；本月仅显示到今天
                if (summaryTimeRange === 'lastmonth' || d <= today) {
                    dates.push(d);
                    labels.push(i + '');
                }
            }
            break;
        }
    }

    // 统计每天完成数、创建数和完成率
    // 完成率口径：当天到期（startTime 落在当天）的任务中已完成的占比
    const dailyData = dates.map(date => {
        const dayStart = new Date(date);
        dayStart.setHours(0, 0, 0, 0);
        const dayEnd = new Date(dayStart);
        dayEnd.setDate(dayEnd.getDate() + 1);

        let completedCount = 0;
        let createdCount = 0;
        let dueCount = 0;
        let completedOfDue = 0;

        taskSource.forEach(task => {
            // 清单筛选（多选）
            if (!summaryMatchesList(task)) return;
            // 排除已归档清单
            const taskList = lists.find(l => l.id === task.listId);
            if (taskList && taskList.archived) return;

            // 完成数（按 completedAt）
            if (task.completed && task.completedAt) {
                const completedDate = new Date(task.completedAt);
                if (completedDate >= dayStart && completedDate < dayEnd) {
                    completedCount++;
                }
            }

            // 创建数（按 createdAt）
            if (task.createdAt) {
                const createdDate = new Date(task.createdAt);
                if (createdDate >= dayStart && createdDate < dayEnd) {
                    createdCount++;
                }
            }

            // 当天到期任务（按 startTime 落在当天）
            if (task.startTime) {
                const startDate = new Date(task.startTime);
                if (startDate >= dayStart && startDate < dayEnd) {
                    dueCount++;
                    if (task.completed) completedOfDue++;
                }
            }
        });

        const completionRate = dueCount > 0 ? Math.round((completedOfDue / dueCount) * 100) : null;
        return { completedCount, createdCount, dueCount, completedOfDue, completionRate };
    });

    return { dates, labels, dailyData };
}

function renderCompletionTrendCard(trendData) {
    const { dates, labels, dailyData } = trendData;

    let html = `
        <div class="flex items-center justify-between mb-3">
            <h3 class="text-base font-semibold text-theme-primary">完成趋势</h3>
        </div>
    `;

    if (dates.length === 0 || dailyData.every(d => d.completedCount === 0 && d.createdCount === 0 && d.completionRate === null)) {
        html += '<div class="flex-1 flex items-center justify-center text-theme-muted text-sm">暂无数据</div>';
        return html;
    }

    // 单调三次插值（Fritsch-Carlson 方法）：保证曲线平滑且不超出数据点 y 范围
    // 无过冲、无震荡，局部极值处切线自动归零，首末段与中段曲率一致
    function generateSmoothPath(points) {
        if (points.length < 2) return '';
        if (points.length === 2) {
            return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)} L ${points[1].x.toFixed(1)} ${points[1].y.toFixed(1)}`;
        }
        const n = points.length;
        // 1. 计算相邻点间的斜率
        const slopes = [];
        for (let i = 0; i < n - 1; i++) {
            const dx = points[i + 1].x - points[i].x;
            slopes.push(dx !== 0 ? (points[i + 1].y - points[i].y) / dx : 0);
        }
        // 2. 计算每个点的切线：端点取相邻斜率，内部点在极值处归零
        const tangents = new Array(n);
        tangents[0] = slopes[0];
        tangents[n - 1] = slopes[n - 2];
        for (let i = 1; i < n - 1; i++) {
            tangents[i] = (slopes[i - 1] * slopes[i] <= 0) ? 0 : (slopes[i - 1] + slopes[i]) / 2;
        }
        // 3. 单调性约束：防止切线过陡导致过冲
        for (let i = 0; i < n - 1; i++) {
            if (slopes[i] === 0) {
                tangents[i] = 0;
                tangents[i + 1] = 0;
            } else {
                const alpha = tangents[i] / slopes[i];
                const beta = tangents[i + 1] / slopes[i];
                const h = Math.hypot(alpha, beta);
                if (h > 3) {
                    const tau = 3 / h;
                    tangents[i] = tau * alpha * slopes[i];
                    tangents[i + 1] = tau * beta * slopes[i];
                }
            }
        }
        // 4. 转换为 cubic bezier 路径（Hermite → Bezier）
        let path = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
        for (let i = 0; i < n - 1; i++) {
            const p1 = points[i];
            const p2 = points[i + 1];
            const dx = (p2.x - p1.x) / 3;
            const cp1x = p1.x + dx;
            const cp1y = p1.y + tangents[i] * dx;
            const cp2x = p2.x - dx;
            const cp2y = p2.y - tangents[i + 1] * dx;
            path += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
        }
        return path;
    }

    // 通用图表参数
    // viewBox 宽高比尽量接近容器实际比例（约 2.5:1），减少 meet 模式下的留白
    const chartHeight = 200;
    const padding = { top: 20, right: 16, bottom: 26, left: 32 };
    const innerHeight = chartHeight - padding.top - padding.bottom;
    // 保证最小宽高比为 2.5:1，使图表横向充分展开
    const minChartWidth = chartHeight * 2.5;
    const chartWidth = Math.max(dates.length * 40 + 48, minChartWidth);
    const innerWidth = chartWidth - padding.left - padding.right;
    const colWidth = innerWidth / dates.length;

    // === 1. 折线图（已完成任务） ===
    const maxCompleted = Math.max(...dailyData.map(d => d.completedCount), 0);
    const displayMaxCompleted = Math.max(maxCompleted, 3);

    let barSvg = '';
    barSvg += `<defs><linearGradient id="trend-completed-gradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--accent-color)" stop-opacity="0.4"/><stop offset="100%" stop-color="var(--accent-color)" stop-opacity="0"/></linearGradient></defs>`;
    for (let i = 0; i <= 2; i++) {
        const y = padding.top + innerHeight * (1 - i / 2);
        const value = Math.round(displayMaxCompleted * i / 2);
        barSvg += `<line x1="${padding.left}" y1="${y.toFixed(1)}" x2="${(chartWidth - padding.right).toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--border-color)" stroke-width="0.5" stroke-dasharray="2,2"/>`;
        barSvg += `<text x="${padding.left - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--text-muted)">${value}</text>`;
    }
    const completedPoints = dailyData.map((d, i) => {
        const x = padding.left + colWidth * (i + 0.5);
        const y = padding.top + innerHeight * (1 - d.completedCount / displayMaxCompleted);
        return { x, y, value: d.completedCount };
    });
    if (completedPoints.length >= 2) {
        const smoothPath = generateSmoothPath(completedPoints);
        // 面积填充基线在图表底部（0 值位置），填充曲线下方区域
        const baselineY = padding.top + innerHeight;
        const areaPath = smoothPath + ` L ${completedPoints[completedPoints.length - 1].x.toFixed(1)} ${baselineY.toFixed(1)} L ${completedPoints[0].x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
        barSvg += `<path d="${areaPath}" fill="url(#trend-completed-gradient)"/>`;
        barSvg += `<path d="${smoothPath}" fill="none" stroke="var(--accent-color)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    completedPoints.forEach(p => {
        if (p.value > 0) {
            barSvg += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" fill="var(--accent-color)" stroke="var(--bg-secondary)" stroke-width="1.5"/>`;
            barSvg += `<text x="${p.x.toFixed(1)}" y="${(p.y - 8).toFixed(1)}" text-anchor="middle" font-size="9" fill="var(--accent-color)" font-weight="600">${p.value}</text>`;
        }
    });
    labels.forEach((label, i) => {
        const x = padding.left + colWidth * (i + 0.5);
        barSvg += `<text x="${x.toFixed(1)}" y="${(chartHeight - 6).toFixed(1)}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${label}</text>`;
    });

    // === 2. 柱状图（完成率趋势） ===
    const barWidth = Math.min(18, colWidth * 0.5);
    let rateSvg = '';
    [0, 50, 100].forEach(value => {
        const y = padding.top + innerHeight * (1 - value / 100);
        rateSvg += `<line x1="${padding.left}" y1="${y.toFixed(1)}" x2="${(chartWidth - padding.right).toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--border-color)" stroke-width="0.5" stroke-dasharray="2,2"/>`;
        rateSvg += `<text x="${padding.left - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--text-muted)">${value}%</text>`;
    });
    dailyData.forEach((d, i) => {
        const x = padding.left + colWidth * (i + 0.5);
        const barH = d.completionRate != null ? (d.completionRate / 100) * innerHeight : 0;
        const barY = padding.top + innerHeight - barH;
        if (d.completionRate != null) {
            rateSvg += `<rect x="${(x - barWidth / 2).toFixed(1)}" y="${barY.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="var(--accent-secondary)" opacity="0.85"/>`;
            rateSvg += `<text x="${x.toFixed(1)}" y="${(barY - 3).toFixed(1)}" text-anchor="middle" font-size="9" fill="var(--text-secondary)" font-weight="600">${d.completionRate}%</text>`;
        }
        rateSvg += `<text x="${x.toFixed(1)}" y="${(chartHeight - 6).toFixed(1)}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${labels[i]}</text>`;
    });

    // === 3. 折线图（新建任务）——已移除，仅保留柱状图和完成率折线图 ===

    // 两个图表上下堆叠，各占一半高度，自适应填满容器
    html += `
        <div class="flex-1 min-h-0 flex flex-col gap-2">
            <div class="flex flex-col flex-1 min-h-0">
                <div class="text-xs text-theme-secondary mb-1 flex items-center gap-1 flex-shrink-0">
                    <span class="inline-block w-4 h-0.5" style="background: var(--accent-color)"></span>已完成任务
                </div>
                <div class="flex-1 min-h-0 overflow-hidden">
                    <svg viewBox="0 0 ${chartWidth} ${chartHeight}" class="w-full h-full" preserveAspectRatio="xMidYMid meet">
                        ${barSvg}
                    </svg>
                </div>
            </div>
            <div class="flex flex-col flex-1 min-h-0">
                <div class="text-xs text-theme-secondary mb-1 flex items-center gap-1 flex-shrink-0">
                    <span class="inline-block w-3 h-3 rounded-sm" style="background: var(--accent-secondary)"></span>完成率趋势
                </div>
                <div class="flex-1 min-h-0 overflow-hidden">
                    <svg viewBox="0 0 ${chartWidth} ${chartHeight}" class="w-full h-full" preserveAspectRatio="xMidYMid meet">
                        ${rateSvg}
                    </svg>
                </div>
            </div>
        </div>
    `;

    return html;
}

function handleSummaryFilterChange() {
    summaryTimeRange = document.getElementById('summary-time-range').value;
    summaryStatus = document.getElementById('summary-status').value;
    renderSummaryView(document.getElementById('view-container'));
}

function getSummaryHeaderInfo() {
    const now = new Date();
    let title = '';
    let startDate = null;
    let endDate = null;

    switch (summaryTimeRange) {
        case 'today':
            title = '今天';
            startDate = now;
            endDate = now;
            break;
        case 'yesterday':
            const yesterday = new Date(now);
            yesterday.setDate(yesterday.getDate() - 1);
            title = '昨天';
            startDate = yesterday;
            endDate = yesterday;
            break;
        case 'last3days':
            title = '最近三天';
            startDate = new Date(now);
            startDate.setDate(startDate.getDate() - 2);
            endDate = now;
            break;
        case 'week':
            title = '本周';
            const weekStart = new Date(now);
            const dayOffset = settings.weekStart === 'monday' ? 1 : 0;
            weekStart.setDate(weekStart.getDate() - weekStart.getDay() + dayOffset);
            if (now.getDay() === 0 && dayOffset === 1) weekStart.setDate(weekStart.getDate() - 7);
            startDate = weekStart;
            endDate = new Date(weekStart);
            endDate.setDate(endDate.getDate() + 6);
            break;
        case 'lastweek':
            title = '上周';
            const lastWeekStart = new Date(now);
            lastWeekStart.setDate(lastWeekStart.getDate() - lastWeekStart.getDay() + (settings.weekStart === 'monday' ? 1 : 0) - 7);
            if (now.getDay() === 0 && settings.weekStart === 'monday') lastWeekStart.setDate(lastWeekStart.getDate() - 7);
            startDate = lastWeekStart;
            endDate = new Date(lastWeekStart);
            endDate.setDate(endDate.getDate() + 6);
            break;
        case 'month':
            title = '本月';
            startDate = new Date(now.getFullYear(), now.getMonth(), 1);
            endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0);
            break;
        case 'lastmonth':
            title = '上月';
            startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
            endDate = new Date(now.getFullYear(), now.getMonth(), 0);
            break;
    }

    const formatDateRange = (date) => `${(date.getMonth() + 1)}月${date.getDate()}日`;
    const dateRangeStr = startDate && endDate
        ? (startDate.getTime() === endDate.getTime() ? formatDateRange(startDate) : `${formatDateRange(startDate)} - ${formatDateRange(endDate)}`)
        : '';

    return { title, dateRangeStr };
}

// 当前时间范围 → [startDate, endDate)，供筛选、周报下阶段推导与统计共用
function getSummaryRange() {
    const now = new Date();
    let startDate = null;
    let endDate = null;

    switch (summaryTimeRange) {
        case 'today':
            startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
            endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
            break;
        case 'yesterday':
            startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
            endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
            break;
        case 'last3days':
            startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2);
            endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
            break;
        case 'week': {
            const weekStart = new Date(now);
            const dayOffset = settings.weekStart === 'monday' ? 1 : 0;
            weekStart.setDate(weekStart.getDate() - weekStart.getDay() + dayOffset);
            if (now.getDay() === 0 && dayOffset === 1) weekStart.setDate(weekStart.getDate() - 7);
            startDate = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate());
            endDate = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + 7);
            break;
        }
        case 'lastweek': {
            const lastWeekStart = new Date(now);
            lastWeekStart.setDate(lastWeekStart.getDate() - lastWeekStart.getDay() + (settings.weekStart === 'monday' ? 1 : 0) - 7);
            if (now.getDay() === 0 && settings.weekStart === 'monday') lastWeekStart.setDate(lastWeekStart.getDate() - 7);
            startDate = new Date(lastWeekStart.getFullYear(), lastWeekStart.getMonth(), lastWeekStart.getDate());
            endDate = new Date(lastWeekStart.getFullYear(), lastWeekStart.getMonth(), lastWeekStart.getDate() + 7);
            break;
        }
        case 'month':
            startDate = new Date(now.getFullYear(), now.getMonth(), 1);
            endDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            break;
        case 'lastmonth':
            startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
            endDate = new Date(now.getFullYear(), now.getMonth(), 1);
            break;
    }

    return { startDate, endDate };
}

function filterTasksForSummary() {
    const { startDate, endDate } = getSummaryRange();
    sanitizeSummaryPillSelections(); // 剔除已被删除/归档的筛选值

    return getSummaryTaskSource().filter(task => {
        // 过滤已归档清单的任务
        const taskList = lists.find(l => l.id === task.listId);
        if (taskList && taskList.archived) return false;

        if (summaryStatus === 'completed' && !task.completed) return false;
        if (summaryStatus === 'uncompleted' && task.completed) return false;

        if (!summaryMatchesPriority(task)) return false;
        if (!summaryMatchesList(task)) return false;
        if (!taskMatchesSummaryTags(task)) return false;

        if (!startDate || !endDate) return true;

        const taskDate = getTaskDate(task);
        return taskDate >= startDate && taskDate < endDate;
    });
}

// 逾期未完成：有截止时间且早于当前范围起点；周报「进行中」段并入展示
function getSummaryOverdueTasks(rangeStart) {
    if (!rangeStart) return [];
    sanitizeSummaryPillSelections();
    return getSummaryTaskSource().filter(task => {
        if (task.completed || !task.startTime) return false;
        const taskList = lists.find(l => l.id === task.listId);
        if (taskList && taskList.archived) return false;
        if (!summaryMatchesList(task)) return false;
        if (!summaryMatchesPriority(task)) return false;
        if (!taskMatchesSummaryTags(task)) return false;
        const start = new Date(task.startTime);
        return !isNaN(start.getTime()) && start < rangeStart;
    });
}

function getTaskPriority(task) {
    const important = task.important;
    const urgent = task.urgent;
    if (important && urgent) return 'urgent-important';
    if (urgent && !important) return 'urgent-not-important';
    if (important && !urgent) return 'important-not-urgent';
    return 'not-urgent-not-important';
}

function getTaskDate(task) {
    if (task.completedAt) {
        return new Date(task.completedAt);
    }
    if (task.startTime) {
        return new Date(task.startTime);
    }
    return new Date(task.createdAt);
}

// ==================== 摘要行模型（界面渲染 / 复制 / 导出共用） ====================
// 单一模型层：先算出一行任务的完整信息，HTML、纯文本、Markdown、Word/Excel 只做序列化，
// 避免「预览与复制/导出不一致」。

function buildSummaryRow(task, cfg) {
    const fields = cfg.fields || {};
    const date = getSummaryDisplayDate(task, cfg);
    const tagMap = summaryTagMap();
    const tags = (task.tags || [])
        .map(id => tagMap.get(id))
        .filter(Boolean)
        .map(tag => ({ name: tag.name || '', color: tag.color || '#6b7280' }));
    const subtasks = (task.subtasks || [])
        .filter(st => st && String(st.text || '').trim())
        .map(st => ({ text: String(st.text).trim(), completed: !!st.completed }));
    const waitingNames = (task.waitingForIds || []).map(summaryPersonName).filter(Boolean);
    const priorityKey = getTaskPriority(task);
    // 子任务模式下 notes 会把子任务拼进正文，详情正文应读 description，避免重复
    const notesRaw = (task.mode === 'subtasks') ? (task.description || '') : (task.notes || '');
    const notesText = notesRaw
        ? (typeof mdToPlainText === 'function' ? mdToPlainText(notesRaw) : String(notesRaw))
        : '';
    const dateText = formatSummaryDate(date);
    const listName = summaryListName(task.listId);
    const timeText = formatSummaryTaskTime(task);
    const progress = getSummaryTaskProgress(task);
    const isOverdue = isSummaryTaskOverdue(task, getSummaryRange().startDate);
    const focusStatsPlain = fields.focusStats
        ? formatSummaryFocusStatsText(getSummaryTaskFocusStats().get(task.id), false)
        : '';
    const focusStatsText = focusStatsPlain ? ('(' + focusStatsPlain + ')') : '';

    const metaParts = [];
    if (fields.date && dateText) metaParts.push('日期：' + dateText);
    if (fields.status) metaParts.push('状态：' + (task.completed ? '已完成' : '未完成'));
    if (fields.priority) metaParts.push('优先级：' + SUMMARY_PRIORITY_TEXT[priorityKey]);
    if (fields.progress && !task.completed && progress > 0) metaParts.push('进度：' + progress + '%');
    if (fields.focusStats && focusStatsPlain) metaParts.push('专注统计：' + focusStatsPlain);
    if (isOverdue) metaParts.push('逾期');
    if (fields.tags && tags.length) metaParts.push('标签：' + tags.map(t => '#' + t.name).join(' '));
    if (fields.listName && listName) metaParts.push('清单：' + listName);
    if (fields.time && timeText) metaParts.push('时间：' + timeText);
    if (fields.waiting && waitingNames.length) metaParts.push('等待：' + waitingNames.join('、'));

    return {
        taskId: task.id,
        index: 0,
        title: task.title || '未命名任务',
        completed: !!task.completed,
        date: date,
        dateText: dateText,
        priorityKey: priorityKey,
        priorityText: SUMMARY_PRIORITY_TEXT[priorityKey],
        progress: progress,
        isOverdue: isOverdue,
        focusStatsPlain: focusStatsPlain,
        focusStatsText: focusStatsText,
        tags: tags,
        listName: listName,
        timeText: timeText,
        waitingNames: waitingNames,
        notesRaw: notesRaw,
        notesText: notesText,
        subtasks: subtasks,
        subtaskDone: subtasks.filter(st => st.completed).length,
        subtaskTotal: subtasks.length,
        startDate: task.startTime ? new Date(task.startTime) : null,
        endDate: task.endTime ? new Date(task.endTime) : null,
        createdAt: task.createdAt ? new Date(task.createdAt) : null,
        modifiedAt: task.modifiedAt ? new Date(task.modifiedAt) : null,
        completedAt: task.completedAt ? new Date(task.completedAt) : null,
        metaParts: metaParts
    };
}

// 组内排序：空值恒排末尾，相同键按原顺序稳定兜底，避免定时刷新时任务跳动
function sortSummaryRows(rows, cfg) {
    const dir = cfg.sortDir === 'desc' ? -1 : 1;
    const valueOf = (row) => {
        switch (cfg.sortBy) {
            case 'status': return row.completed ? 1 : 0;
            case 'progress': return row.progress || 0;
            case 'completedAt': return row.completedAt ? row.completedAt.getTime() : null;
            case 'createdAt': return row.createdAt ? row.createdAt.getTime() : null;
            case 'modifiedAt': return row.modifiedAt ? row.modifiedAt.getTime() : null;
            case 'title': return row.title || '';
            case 'priority': return SUMMARY_PRIORITY_RANK[row.priorityKey] || 0;
            case 'tag': return row.tags.length ? row.tags[0].name : '';
            case 'list': return row.listName || '';
            case 'time': return row.startDate && !isNaN(row.startDate.getTime()) ? row.startDate.getTime() : null;
            case 'date':
            default:
                return row.date && !isNaN(row.date.getTime()) ? row.date.getTime() : null;
        }
    };

    return rows
        .map((row, order) => ({ row: row, order: order, key: valueOf(row) }))
        .sort((a, b) => {
            const aNil = a.key === null || a.key === undefined || a.key === '';
            const bNil = b.key === null || b.key === undefined || b.key === '';
            if (aNil && bNil) return a.order - b.order;
            if (aNil) return 1;
            if (bNil) return -1;
            let cmp;
            if (typeof a.key === 'string' || typeof b.key === 'string') {
                cmp = String(a.key).localeCompare(String(b.key), 'zh-CN');
            } else {
                cmp = a.key === b.key ? 0 : (a.key < b.key ? -1 : 1);
            }
            return (cmp * dir) || (a.order - b.order);
        })
        .map((item, index) => {
            item.row.index = index + 1;
            return item.row;
        });
}

function rowsOfSummaryTasks(taskList, cfg) {
    return sortSummaryRows(taskList.map(task => buildSummaryRow(task, cfg)), cfg);
}

// 按时间排布：默认按完成状态分组；可切换为按天分组（日期取筛选口径 getTaskDate）
function buildTimeSummarySections(filteredTasks, cfg) {
    if (cfg.timeGroupBy === 'day') return buildTimeDaySections(filteredTasks, cfg);

    const sections = [];
    const completed = filteredTasks.filter(t => t.completed);
    const uncompleted = filteredTasks.filter(t => !t.completed);
    if (summaryStatus !== 'uncompleted' && completed.length > 0) {
        sections.push({ key: 'completed', title: '已完成', tasks: rowsOfSummaryTasks(completed, cfg) });
    }
    if (summaryStatus !== 'completed' && uncompleted.length > 0) {
        sections.push({ key: 'uncompleted', title: '未完成', tasks: rowsOfSummaryTasks(uncompleted, cfg) });
    }
    return sections;
}

function buildTimeDaySections(filteredTasks, cfg) {
    const groups = new Map();
    filteredTasks.forEach(task => {
        const date = getTaskDate(task);
        let key = 'nodate';
        let sortKey = Infinity;
        let label = '无日期';
        if (date && !isNaN(date.getTime())) {
            const year = date.getFullYear();
            const month = date.getMonth() + 1;
            const day = date.getDate();
            key = year + '-' + _summaryPad(month) + '-' + _summaryPad(day);
            sortKey = new Date(year, month - 1, day).getTime();
            label = month + '月' + day + '日 ' + SUMMARY_WEEKDAY_LABEL[date.getDay()];
        }
        if (!groups.has(key)) groups.set(key, { key: key, label: label, sortKey: sortKey, tasks: [] });
        groups.get(key).tasks.push(task);
    });

    const dayDir = cfg.sortDir === 'desc' ? -1 : 1;
    return Array.from(groups.values())
        .sort((a, b) => {
            if (a.sortKey === Infinity && b.sortKey === Infinity) return 0;
            if (a.sortKey === Infinity) return 1;
            if (b.sortKey === Infinity) return -1;
            return (a.sortKey - b.sortKey) * dayDir;
        })
        .map(group => ({
            key: 'day:' + group.key,
            title: group.label,
            tasks: rowsOfSummaryTasks(group.tasks, cfg)
        }));
}

function buildListSummarySections(filteredTasks, cfg) {
    const groups = new Map();
    const visibleLists = (lists || []).filter(l => !l.archived && !l.isFolder && !shouldHideExternalList(l));
    visibleLists.forEach(list => groups.set(list.id, { name: list.name || '', tasks: [] }));
    filteredTasks.forEach(task => {
        const group = groups.get(task.listId);
        if (group) group.tasks.push(task);
    });

    const entries = Array.from(groups.entries())
        .sort((a, b) => a[1].name.localeCompare(b[1].name, 'zh-CN'))
        .filter(entry => entry[1].tasks.length > 0);

    // 清单内二级分组：已完成 / 进行中（有进度）/ 未完成（无进度）
    if (cfg.listStatusGroup) {
        const sections = [];
        const bucketOrder = ['completed', 'doing', 'todo'];
        entries.forEach(entry => {
            const buckets = { completed: [], doing: [], todo: [] };
            entry[1].tasks.forEach(task => buckets[summaryProgressBucket(task)].push(task));
            bucketOrder.forEach(bucket => {
                if (buckets[bucket].length === 0) return;
                sections.push({
                    key: 'list:' + entry[0] + ':' + bucket,
                    title: (entry[1].name || '未命名清单') + ' · ' + SUMMARY_BUCKET_LABEL[bucket],
                    tasks: rowsOfSummaryTasks(buckets[bucket], cfg)
                });
            });
        });
        return sections;
    }

    return entries.map(entry => ({
        key: 'list:' + entry[0],
        title: entry[1].name || '未命名清单',
        tasks: rowsOfSummaryTasks(entry[1].tasks, cfg)
    }));
}

function getReportTitles() {
    const map = {
        today: { done: '今日完成', next: '明日计划' },
        yesterday: { done: '昨日完成', next: '今日计划' },
        last3days: { done: '近三日完成', next: '后续三天计划' },
        week: { done: '本周完成', next: '下周计划' },
        lastweek: { done: '上周完成', next: '本周计划' },
        month: { done: '本月完成', next: '下月计划' },
        lastmonth: { done: '上月完成', next: '本月计划' }
    };
    return map[summaryTimeRange] || map.week;
}

// 下阶段范围：由当前范围自动推导（周→下一周、月→下一月、今天→明天、最近三天→之后三天）
function getNextSummaryPeriod() {
    const { endDate } = getSummaryRange();
    if (!endDate) return null;
    const start = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
    let stop;
    if (summaryTimeRange === 'month' || summaryTimeRange === 'lastmonth') {
        stop = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    } else if (summaryTimeRange === 'last3days') {
        stop = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 3);
    } else if (summaryTimeRange === 'week' || summaryTimeRange === 'lastweek') {
        stop = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
    } else {
        stop = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
    }
    return { startDate: start, endDate: stop };
}

function getNextPeriodTasks() {
    const period = getNextSummaryPeriod();
    if (!period) return [];
    sanitizeSummaryPillSelections();
    return getSummaryTaskSource().filter(task => {
        if (task.completed || !task.startTime) return false;
        const taskList = lists.find(l => l.id === task.listId);
        if (taskList && taskList.archived) return false;
        if (!summaryMatchesList(task)) return false;
        if (!summaryMatchesPriority(task)) return false;
        if (!taskMatchesSummaryTags(task)) return false;
        const start = new Date(task.startTime);
        return !isNaN(start.getTime()) && start >= period.startDate && start < period.endDate;
    });
}

function buildReportSummarySections(filteredTasks, cfg) {
    const sections = [];
    const titles = getReportTitles();

    const completed = filteredTasks.filter(t => t.completed);
    if (summaryStatus !== 'uncompleted' && completed.length > 0) {
        sections.push({ key: 'report-done', title: titles.done, tasks: rowsOfSummaryTasks(completed, cfg) });
    }

    if (summaryStatus !== 'completed') {
        const { startDate } = getSummaryRange();
        // 范围外逾期任务并入未完成池，再按进度拆分为「进行中 / 未完成」
        const poolMap = new Map();
        filteredTasks.filter(t => !t.completed).forEach(t => poolMap.set(t.id, t));
        getSummaryOverdueTasks(startDate).forEach(t => {
            if (!poolMap.has(t.id)) poolMap.set(t.id, t);
        });
        const pool = Array.from(poolMap.values());
        const doing = pool.filter(t => getSummaryTaskProgress(t) > 0);
        const todo = pool.filter(t => getSummaryTaskProgress(t) === 0);

        if (doing.length > 0) {
            sections.push({ key: 'report-doing', title: '进行中', tasks: rowsOfSummaryTasks(doing, cfg) });
        }

        // 未完成不再单独成组，统一并入下一阶段计划段
        if (cfg.showNextPlan !== false) {
            const nextMap = new Map();
            todo.forEach(t => nextMap.set(t.id, t));
            getNextPeriodTasks().forEach(t => {
                if (!nextMap.has(t.id)) nextMap.set(t.id, t);
            });
            const nextTasks = Array.from(nextMap.values());
            if (nextTasks.length > 0) {
                sections.push({ key: 'report-next', title: titles.next, tasks: rowsOfSummaryTasks(nextTasks, cfg) });
            }
        }
    }

    return sections;
}

function buildSummarySections(filteredTasks, cfg) {
    if (cfg.layout === 'report') return buildReportSummarySections(filteredTasks, cfg);
    if (cfg.layout === 'time') return buildTimeSummarySections(filteredTasks, cfg);
    return buildListSummarySections(filteredTasks, cfg);
}

function generateSummaryContent(filteredTasks, cfg) {
    const sections = buildSummarySections(filteredTasks, cfg).filter(section => section.tasks.length > 0);
    if (sections.length === 0) {
        return '<p class="text-theme-muted text-center py-8">暂无符合条件的摘要内容，请调整筛选条件。</p>';
    }
    return sections.map(section => renderSummarySectionHtml(section, cfg)).join('');
}

function renderSummarySectionHtml(section, cfg) {
    // 与截图一致：分组标题只显示状态，不带数量
    return '<div class="mb-4">' +
        '<div class="font-bold text-theme-primary mb-2">' +
        escapeHtml(section.title || '') +
        '</div>' +
        section.tasks.map(row => renderSummaryRowHtml(row, cfg)).join('') +
        '</div>';
}

function renderSummaryNotesMarkdown(src) {
    if (typeof mdInline !== 'function') {
        return escapeHtml(typeof mdToPlainText === 'function' ? mdToPlainText(src) : src);
    }
    return String(src || '').split(/\r?\n/).map(line => mdInline(line)).join('<br>');
}

function renderSummaryCheckbox(completed) {
    return '<span class="inline-flex items-center justify-center w-3.5 h-3.5 rounded-[3px] border align-middle flex-shrink-0 ' +
        (completed ? 'bg-accent border-accent text-white' : 'border-theme text-transparent') + '" ' +
        'style="vertical-align:-2px" title="' + (completed ? '已完成' : '未完成') + '">' +
        '<span class="text-[9px] leading-none font-bold">✓</span></span>';
}

// 截图格式：[日期] [进度] 标题[子任务进度] <清单> #标签 · 优先级 · 时间 · 等待 · 逾期
// 完成状态开启时，序号位置替换为勾选框；否则按序号配置显示数字或圆点。
function renderSummaryRowHtml(row, cfg) {
    const fields = cfg.fields || {};
    const parts = buildSummaryLineParts(row, cfg);
    const useSequence = fields.sequence !== false;
    const indent = '1.6rem';

    let markerHtml;
    if (parts.showStatus) {
        markerHtml = renderSummaryCheckbox(parts.completed);
    } else {
        markerHtml = '<span class="text-theme-muted">' +
            escapeHtml(useSequence ? (row.index + '.') : '•') + '</span>';
    }

    const headTokens = [];
    if (parts.dateText) headTokens.push('[' + parts.dateText + ']');
    if (parts.progressText) headTokens.push('[' + parts.progressText + ']');
    const head = headTokens.length ? headTokens.join(' ') + ' ' : '';
    const listHtml = parts.listName ? ' &lt;' + escapeHtml(parts.listName) + '&gt;' : '';
    const tagsHtml = parts.tagsText ? ' ' + escapeHtml(parts.tagsText) : '';
    const subtaskProgressHtml = parts.subtaskProgressText
        ? '<span class="text-theme-muted">' + escapeHtml(parts.subtaskProgressText) + '</span>'
        : '';
    const focusStatsHtml = parts.focusStatsText
        ? '<span class="text-theme-muted"> ' + escapeHtml(parts.focusStatsText) + '</span>'
        : '';
    const suffixHtml = parts.suffixParts.length
        ? ' <span class="text-theme-muted">· ' + escapeHtml(parts.suffixParts.join(' · ')) + '</span>'
        : '';

    let html = '<div class="summary-task-row mb-1.5 leading-relaxed">' +
        markerHtml + ' ' +
        (head ? '<span class="text-theme-primary">' + escapeHtml(head) + '</span>' : '') +
        '<span class="font-semibold text-theme-primary">' + escapeHtml(parts.title) + '</span>' +
        subtaskProgressHtml + focusStatsHtml +
        listHtml + tagsHtml + suffixHtml +
        '</div>';

    if (fields.notes && row.notesRaw) {
        const content = fields.notesMode === 'markdown'
            ? renderSummaryNotesMarkdown(row.notesRaw)
            : escapeHtml(row.notesText);
        const rawLines = Number(fields.notesLines);
        const lines = Number.isFinite(rawLines) ? rawLines : 2;
        // 0 = 显示全部；1–3 = 行数截断
        const clampStyle = lines > 0
            ? 'display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:' + Math.min(3, lines) + ';overflow:hidden;'
            : '';
        html += '<div class="summary-task-notes mt-1 text-sm text-theme-muted leading-relaxed" ' +
            'style="margin-left:' + indent + ';' + clampStyle + 'word-break:break-word;">' + content + '</div>';
    }

    if (fields.notes && row.subtaskTotal > 0) {
        // 子任务属于任务详情描述的一部分：固定逐条列出；进度数字已加在标题后
        html += '<div class="summary-task-subtasks mt-0.5 text-sm text-theme-muted" style="margin-left:' + indent + '">' +
            row.subtasks.map(st =>
                '<div class="' + (st.completed ? 'line-through opacity-60' : '') + '">◦ ' +
                escapeHtml(st.text) + '</div>'
            ).join('') +
            '</div>';
    }

    return html;
}

// 排布切换：写入配置并立即持久化（排布属于用户偏好，和字段配置一起记忆）
function setSummaryLayout(layout, container) {
    const cfg = getSummaryConfig();
    cfg.layout = layout;
    summaryViewMode = layout;
    saveData();
    renderSummaryView(container || document.getElementById('view-container'));
}

// ==================== 导出文档模型 ====================

function summarySafeFilename(name) {
    return String(name || '摘要')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim().slice(0, 120) || '摘要';
}

function _summaryPad(n) { return String(n).padStart(2, '0'); }

// Markdown 紧凑元信息：日期 → 状态/进度 → 优先级 → 清单 → 标签 → 时间 → 等待 → 逾期
// 与界面字段开关同源；已完成任务若已显示完成日期，不再重复输出“已完成”。
// 截图格式的行模型：
// [任务日期] [进度] **标题**[子任务进度] <清单> #标签 · 优先级 · 时间 · 等待: 某人 · 逾期
// 完成状态开启时，序号位置由调用方替换为勾选框。
function buildSummaryLineParts(row, cfg) {
    const fields = cfg.fields || {};
    const showSubtaskProgress = fields.notes && row.subtaskTotal > 0;
    const parts = {
        showStatus: fields.status === true,
        completed: row.completed,
        dateText: fields.date ? (row.dateText || '') : '',
        // 子任务进度已在标题后显示 [1/3] 时，不再重复显示任务级百分比
        progressText: (!row.completed && fields.progress && row.progress > 0 && !showSubtaskProgress)
            ? (row.progress + '%') : '',
        // 子任务进度紧跟任务标题：[1/3]
        subtaskProgressText: showSubtaskProgress
            ? ('[' + row.subtaskDone + '/' + row.subtaskTotal + ']')
            : '',
        focusStatsText: row.focusStatsText || '',
        title: row.title,
        listName: (fields.listName && row.listName) ? row.listName : '',
        tagsText: '',
        suffixParts: []
    };
    if (fields.tags && row.tags.length > 0) {
        // 标签数量上限与配置一致；超出的用 +N 表示
        const max = Math.max(1, Number(cfg.tagLimit) || 3);
        const shown = row.tags.slice(0, max);
        let tagText = shown.map(tag => '#' + tag.name).join(' ');
        if (row.tags.length > shown.length) tagText += ' +' + (row.tags.length - shown.length);
        parts.tagsText = tagText;
    }
    // 优先级排在标签之后；其余附加信息收尾，统一用 · 分隔
    if (fields.priority && row.priorityText) parts.suffixParts.push(row.priorityText);
    if (fields.time && row.timeText) parts.suffixParts.push(row.timeText);
    if (fields.waiting && row.waitingNames.length > 0) {
        parts.suffixParts.push('等待: ' + row.waitingNames.join('、'));
    }
    if (row.isOverdue) parts.suffixParts.push('逾期');
    return parts;
}

function buildExportFilename(layoutPrefix, title) {
    const { startDate, endDate } = getSummaryRange();
    const dayText = d => d ? (d.getFullYear() + '-' + _summaryPad(d.getMonth() + 1) + '-' + _summaryPad(d.getDate())) : '';
    let endInclusive = null;
    if (endDate) {
        endInclusive = new Date(endDate.getTime());
        endInclusive.setDate(endInclusive.getDate() - 1);
    }
    return summarySafeFilename(layoutPrefix + '_' + title + '_' + dayText(startDate) + '_' + dayText(endInclusive));
}

// 构造导出文档：sections 与界面同源；table 供 Excel 使用。
// 任务详情描述（描述文本 + 子任务）严格跟随当前视图配置，不再提供导出覆盖开关。
function buildExportDocument(options) {
    options = options || {};
    invalidateSummaryFocusStatsCache();
    const cfg = getSummaryConfig();
    const filteredTasks = filterTasksForSummary();
    const sections = buildSummarySections(filteredTasks, cfg).filter(section => section.tasks.length > 0);
    const { title, dateRangeStr } = getSummaryHeaderInfo();
    const includeTaskDetails = cfg.fields.notes === true;
    const layoutPrefix = cfg.layout === 'report' ? '周报' : '摘要';

    const exportSections = sections.map(section => ({
        key: section.key,
        title: section.title,
        note: section.note || '',
        tasks: section.tasks.map(row => ({
            index: row.index,
            title: row.title,
            completed: row.completed,
            dateText: cfg.fields.date ? row.dateText : '',
            metaParts: row.metaParts.slice(),
            lineParts: buildSummaryLineParts(row, cfg),
            notes: includeTaskDetails ? row.notesRaw : '',
            notesPlain: includeTaskDetails ? row.notesText : '',
            subtasks: includeTaskDetails ? row.subtasks.slice() : [],
            // 以下字段供 Excel 表格序列化使用（metaParts 已给人读格式，表格需要原始值）
            priorityText: row.priorityText,
            progress: row.progress,
            isOverdue: row.isOverdue,
            focusStats: row.focusStatsPlain,
            tags: row.tags.map(tag => ({ name: tag.name })),
            listName: row.listName,
            timeText: row.timeText,
            waitingNames: row.waitingNames.slice(),
            createdAt: row.createdAt ? row.createdAt.toISOString() : '',
            completedAt: row.completedAt ? row.completedAt.toISOString() : ''
        }))
    }));

    const doc = {
        meta: {
            title: cfg.layout === 'report' ? ('周报 · ' + title) : (title + '摘要'),
            rangeLabel: dateRangeStr,
            generatedAt: new Date().toISOString(),
            filenameBase: buildExportFilename(layoutPrefix, title)
        },
        sections: exportSections,
        stats: options.includeStats ? buildExportStats() : null
    };
    if (options.forTable) {
        doc.table = buildExportTable(exportSections, cfg);
    }
    return doc;
}

function buildExportStats() {
    const cfg = getSummaryConfig();
    const filtered = filterTasksForSummary();
    const completed = filtered.filter(t => t.completed).length;

    // 周报「进行中」并入了逾期任务，统计口径需同步，避免正文有任务但剩余待办对不上
    let extraOverdue = 0;
    const { startDate, endDate } = getSummaryRange();
    if (cfg.layout === 'report' && summaryStatus !== 'completed') {
        const visibleIds = new Set(filtered.map(t => t.id));
        extraOverdue = getSummaryOverdueTasks(startDate).filter(t => !visibleIds.has(t.id)).length;
    }
    const total = filtered.length + extraOverdue;
    const remaining = total - completed;
    const completionRate = total > 0 ? Math.round((completed / total) * 100) : 0;

    const source = getSummaryTaskSource();
    let created = 0;
    source.forEach(task => {
        const taskList = lists.find(l => l.id === task.listId);
        if (taskList && taskList.archived) return;
        if (!summaryMatchesList(task)) return;
        if (!taskMatchesSummaryTags(task)) return;
        if (!task.createdAt) return;
        const createdDate = new Date(task.createdAt);
        if (startDate && endDate && createdDate >= startDate && createdDate < endDate) created++;
    });

    let focusCount = 0;
    const history = typeof pomodoroHistory !== 'undefined' ? pomodoroHistory : [];
    if (startDate && endDate) {
        history.forEach(entry => {
            const entryDate = new Date(entry.date);
            entryDate.setHours(0, 0, 0, 0);
            if (entryDate >= startDate && entryDate < endDate) focusCount++;
        });
    }
    const focusDuration = (typeof pomodoroState !== 'undefined' && pomodoroState.focusDuration)
        ? pomodoroState.focusDuration
        : (settings.focusDuration || 25);

    const trendData = getCompletionTrendData();
    const trend = (trendData.dailyData || []).map((day, index) => ({
        label: (trendData.labels || [])[index] || '',
        completedCount: day.completedCount || 0,
        dueCount: day.dueCount || 0,
        completionRate: day.completionRate
    }));

    return {
        total: total,
        completed: completed,
        remaining: remaining,
        created: created,
        completionRate: completionRate,
        focusCount: focusCount,
        focusMinutes: focusCount * focusDuration,
        trend: trend
    };
}

function buildExportTable(sections, cfg) {
    const fields = cfg.fields || {};
    const columns = [
        { key: 'group', label: '分组', width: 14, wrap: true },
        { key: 'index', label: '序号', width: 6, wrap: false }
    ];
    if (fields.date) columns.push({ key: 'date', label: '日期', width: 12, wrap: false });
    columns.push({ key: 'title', label: '标题', width: 40, wrap: true });
    if (fields.status) columns.push({ key: 'status', label: '状态', width: 12, wrap: false });
    if (fields.priority) columns.push({ key: 'priority', label: '优先级', width: 12, wrap: false });
    if (fields.progress) columns.push({ key: 'progress', label: '进度', width: 10, wrap: false });
    if (fields.focusStats) columns.push({ key: 'focusStats', label: '专注统计', width: 14, wrap: false });
    // 逾期是周报关键信息：Excel 用独立列承载，避免受「完成状态」显示开关影响
    columns.push({ key: 'overdue', label: '逾期', width: 8, wrap: false });
    if (fields.tags) columns.push({ key: 'tags', label: '标签', width: 22, wrap: true });
    if (fields.listName) columns.push({ key: 'list', label: '清单', width: 14, wrap: false });
    if (fields.time) columns.push({ key: 'time', label: '时间', width: 16, wrap: false });
    if (fields.waiting) columns.push({ key: 'waiting', label: '等待对象', width: 16, wrap: true });

    // 时间戳属于结构化导出字段，始终保留；任务详情描述跟随视图配置
    columns.push({ key: 'created', label: '创建时间', width: 18, wrap: false });
    columns.push({ key: 'completedAt', label: '完成时间', width: 18, wrap: false });
    if (fields.notes) {
        columns.push({ key: 'notes', label: '任务详情描述', width: 46, wrap: true });
        columns.push({ key: 'subtasks', label: '子任务', width: 34, wrap: true });
    }

    const rows = [];
    sections.forEach(section => {
        section.tasks.forEach(task => {
            rows.push(columns.map(column => {
                switch (column.key) {
                    case 'group': return section.title;
                    case 'index': return task.index;
                    case 'date': return task.dateText;
                    case 'title': return task.title;
                    case 'status': return task.completed ? '已完成' : '未完成';
                    case 'priority': return task.priorityText || '';
                    case 'progress': return (!task.completed && task.progress > 0) ? (task.progress + '%') : '';
                    case 'focusStats': return task.focusStats || '';
                    case 'overdue': return task.isOverdue ? '是' : '';
                    case 'tags': return (task.tags || []).map(tag => '#' + tag.name).join(' ');
                    case 'list': return task.listName || '';
                    case 'time': return task.timeText || '';
                    case 'waiting': return (task.waitingNames || []).join('、');
                    case 'created': return task.createdAt ? formatSummaryDateTime(task.createdAt) : '';
                    case 'completedAt': return task.completedAt ? formatSummaryDateTime(task.completedAt) : '';
                    case 'notes': return task.notesText || '';
                    case 'subtasks': return (task.subtasks || [])
                        .map(st => (st.completed ? '[x] ' : '[ ] ') + st.text).join('\n');
                    default: return '';
                }
            }));
        });
    });

    return { columns: columns, rows: rows };
}

// ==================== 序列化：纯文本 / Markdown / 打印 HTML ====================

function _indentSummaryBlock(text, prefix) {
    return String(text || '').split(/\r?\n/).map(line => prefix + line).join('\n');
}



function renderExportPlainText(doc) {
    let out = doc.meta.title + '\n';
    if (doc.meta.rangeLabel) out += doc.meta.rangeLabel + '\n';
    out += '\n';
    if (!doc.sections.length) return out + '暂无符合条件的任务。\n';
    doc.sections.forEach(section => {
        out += section.title + '（' + section.tasks.length + ' 项）\n';
        section.tasks.forEach(task => {
            let line = task.index + '. ';
            if (task.dateText) line += '[' + task.dateText + '] ';
            line += task.title;
            out += line + '\n';
            const meta = (task.metaParts || []).filter(part => !part.startsWith('日期：'));
            if (meta.length) out += '   ' + meta.join(' ｜ ') + '\n';
            if (task.notesPlain) out += _indentSummaryBlock(task.notesPlain, '   ') + '\n';
            if (task.subtasks && task.subtasks.length) {
                const done = task.subtasks.filter(st => st.completed).length;
                out += '   子任务 ' + done + '/' + task.subtasks.length + '\n';
                task.subtasks.forEach(st => {
                    out += '   ' + (st.completed ? '[x] ' : '[ ] ') + st.text + '\n';
                });
            }
        });
        out += '\n';
    });
    return out.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// TXT 导出：纯文本排版，尽量贴近界面与 Markdown 的阅读顺序。
// 头部 → 统计概览 → 分组标题 → 任务行 → 缩进备注/子任务。
function renderExportTxt(doc) {
    const cfg = getSummaryConfig();
    const useSequence = cfg.fields.sequence !== false;
    const lines = [];

    lines.push(doc.meta.title || '摘要');
    if (doc.meta.rangeLabel) lines.push(doc.meta.rangeLabel);
    lines.push('');

    if (doc.stats) {
        lines.push('统计概览');
        lines.push('已完成：' + doc.stats.completed + ' / ' + doc.stats.total + '（' + doc.stats.completionRate + '%）');
        lines.push('剩余待办：' + doc.stats.remaining);
        lines.push('新增任务：' + doc.stats.created);
        lines.push('专注：' + doc.stats.focusCount + ' 次 / ' + doc.stats.focusMinutes + ' 分钟');
        if (doc.stats.trend && doc.stats.trend.length) {
            lines.push('');
            lines.push('日期 | 完成数 | 到期数 | 完成率');
            doc.stats.trend.forEach(day => {
                lines.push(day.label + ' | ' + day.completedCount + ' | ' + day.dueCount +
                    ' | ' + (day.completionRate == null ? '-' : day.completionRate + '%'));
            });
        }
        lines.push('');
    }

    if (!doc.sections.length) {
        lines.push('暂无符合条件的任务。');
        return lines.join('\n').trim() + '\n';
    }

    doc.sections.forEach(section => {
        lines.push(section.title);
        section.tasks.forEach(task => {
            const parts = task.lineParts || {};
            let marker;
            if (parts.showStatus) {
                marker = parts.completed ? '[x] ' : '[ ] ';
            } else if (useSequence) {
                marker = task.index + '. ';
            } else {
                marker = '• ';
            }
            const indent = ' '.repeat(marker.length);
            const headTokens = [];
            if (parts.dateText) headTokens.push('[' + parts.dateText + ']');
            if (parts.progressText) headTokens.push('[' + parts.progressText + ']');

            let line = marker + (headTokens.length ? headTokens.join(' ') + ' ' : '') +
                task.title + (parts.subtaskProgressText || '') +
                (parts.focusStatsText ? ' ' + parts.focusStatsText : '');
            if (parts.listName) line += ' <' + parts.listName + '>';
            if (parts.tagsText) line += ' ' + parts.tagsText;
            if (parts.suffixParts && parts.suffixParts.length) {
                line += ' · ' + parts.suffixParts.join(' · ');
            }
            lines.push(line);

            if (task.notesPlain) {
                String(task.notesPlain).split(/\r?\n/).forEach(noteLine => {
                    lines.push(indent + noteLine);
                });
            }
            if (task.subtasks && task.subtasks.length) {
                task.subtasks.forEach(st => {
                    lines.push(indent + '◦ ' + (st.completed ? '[x] ' : '[ ] ') + st.text);
                });
            }
            if (task.notesPlain || (task.subtasks && task.subtasks.length)) lines.push('');
        });
        lines.push('');
    });

    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function renderStatsMarkdown(stats) {
    if (!stats) return '';
    let out = '## 统计概览\n';
    out += '- 已完成：' + stats.completed + ' / ' + stats.total + '（' + stats.completionRate + '%）\n';
    out += '- 剩余待办：' + stats.remaining + '\n';
    out += '- 新增任务：' + stats.created + '\n';
    out += '- 专注：' + stats.focusCount + ' 次 / ' + stats.focusMinutes + ' 分钟\n';
    if (stats.trend && stats.trend.length) {
        out += '\n| 日期 | 完成数 | 到期数 | 完成率 |\n|---|---|---|---|\n';
        stats.trend.forEach(day => {
            out += '| ' + day.label + ' | ' + day.completedCount + ' | ' + day.dueCount +
                ' | ' + (day.completionRate == null ? '-' : day.completionRate + '%') + ' |\n';
        });
    }
    return out + '\n';
}

function renderExportMarkdown(doc, options) {
    options = options || {};
    const markdownCfg = getSummaryConfig();
    const useSequence = markdownCfg.fields.sequence !== false;
    let out = '# ' + doc.meta.title + '\n\n';
    if (doc.meta.rangeLabel) {
        out += '> ' + doc.meta.rangeLabel + ' ｜ 导出时间 ' +
            formatSummaryDateTime(doc.meta.generatedAt) + '\n\n';
    }
    if (options.includeStats !== false && doc.stats) {
        out += renderStatsMarkdown(doc.stats) + '\n';
    }
    if (!doc.sections.length) return out + '暂无符合条件的任务。\n';

    doc.sections.forEach(section => {
        out += '## ' + section.title + '\n\n';
        section.tasks.forEach(task => {
            const parts = task.lineParts || {};
            // 完成状态开启时用任务列表勾选框替换序号；否则按序号配置显示数字或无序列表
            let marker;
            let contentIndent;
            if (parts.showStatus) {
                marker = parts.completed ? '- [x] ' : '- [ ] ';
                contentIndent = '  ';
            } else if (useSequence) {
                marker = task.index + '. ';
                contentIndent = ' '.repeat(String(task.index).length + 2);
            } else {
                marker = '- ';
                contentIndent = '  ';
            }

            const headTokens = [];
            if (parts.dateText) headTokens.push('[' + parts.dateText + ']');
            if (parts.progressText) headTokens.push('[' + parts.progressText + ']');
            let line = marker + (headTokens.length ? headTokens.join(' ') + ' ' : '') +
                '**' + task.title + '**' + (parts.subtaskProgressText || '') +
                (parts.focusStatsText ? ' ' + parts.focusStatsText : '');
            if (parts.listName) line += ' <' + parts.listName + '>';
            if (parts.tagsText) line += ' ' + parts.tagsText;
            if (parts.suffixParts && parts.suffixParts.length) {
                line += ' · ' + parts.suffixParts.join(' · ');
            }
            out += line + '\n';

            // 备注改为普通缩进段落（与截图一致，不再使用引用块）
            if (task.notes) {
                out += _indentSummaryBlock(task.notes, contentIndent) + '\n';
                if (task.subtasks && task.subtasks.length) out += '\n';
            }
            if (task.subtasks && task.subtasks.length) {
                // 固定逐条列出；进度数字已加在标题后
                task.subtasks.forEach(st => {
                    out += contentIndent + '◦ ' +
                        (st.completed ? '~~' + st.text + '~~' : st.text) + '\n';
                });
            }
            // 有备注/子任务时留空行分隔，纯任务行之间保持紧凑
            if (task.notes || (task.subtasks && task.subtasks.length)) out += '\n';
        });
        out += '\n';
    });
    return out.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function renderStatsPrintHtml(stats) {
    if (!stats) return '';
    let html = '<h2>统计概览</h2><table><tbody>' +
        '<tr><th>已完成</th><td>' + stats.completed + ' / ' + stats.total +
        '（' + stats.completionRate + '%）</td></tr>' +
        '<tr><th>剩余待办</th><td>' + stats.remaining + '</td></tr>' +
        '<tr><th>新增任务</th><td>' + stats.created + '</td></tr>' +
        '<tr><th>专注</th><td>' + stats.focusCount + ' 次 / ' + stats.focusMinutes + ' 分钟</td></tr>' +
        '</tbody></table>';
    if (stats.trend && stats.trend.length) {
        html += '<table><thead><tr><th>日期</th><th>完成数</th><th>到期数</th><th>完成率</th></tr></thead><tbody>' +
            stats.trend.map(day =>
                '<tr><td>' + escapeHtml(day.label) + '</td><td>' + day.completedCount +
                '</td><td>' + day.dueCount + '</td><td>' +
                (day.completionRate == null ? '-' : day.completionRate + '%') + '</td></tr>'
            ).join('') + '</tbody></table>';
    }
    return html;
}

function renderExportPrintHtml(doc) {
    const esc = escapeHtml;
    const sectionsHtml = doc.sections.map(section => {
        const tasksHtml = section.tasks.map(task => {
            const meta = (task.metaParts && task.metaParts.length)
                ? '<div class="meta">' + esc(task.metaParts.join(' ｜ ')) + '</div>' : '';
            const notes = task.notesPlain
                ? '<div class="notes">' + esc(task.notesPlain) + '</div>' : '';
            const subtasks = (task.subtasks && task.subtasks.length)
                ? '<ul class="subtasks">' + task.subtasks.map(st =>
                    '<li class="' + (st.completed ? 'done' : '') + '">' +
                    (st.completed ? '☑' : '☐') + ' ' + esc(st.text) + '</li>'
                ).join('') + '</ul>' : '';
            return '<div class="task"><div class="task-title">' + task.index + '. ' +
                esc(task.title) + '</div>' + meta + notes + subtasks + '</div>';
        }).join('');
        const note = section.note ? ' <span class="section-note">（' + esc(section.note) + '）</span>' : '';
        return '<section><h2>' + esc(section.title) + note +
            ' <span class="count">' + section.tasks.length + ' 项</span></h2>' + tasksHtml + '</section>';
    }).join('');

    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<title>' + esc(doc.meta.title) + '</title><style>' +
        '@page{size:A4;margin:16mm}' +
        '*{box-sizing:border-box}' +
        'body{font-family:"Microsoft YaHei","PingFang SC","Noto Sans CJK SC","Source Han Sans SC",sans-serif;' +
        'color:#1f2937;font-size:10.5pt;line-height:1.65;margin:0}' +
        'h1{font-size:20pt;margin:0 0 4pt}' +
        '.range{color:#6b7280;font-size:9.5pt;margin-bottom:14pt}' +
        'h2{font-size:13.5pt;margin:16pt 0 6pt;padding-bottom:3pt;border-bottom:1px solid #e5e7eb;' +
        'page-break-after:avoid;break-after:avoid}' +
        '.count{font-size:9pt;color:#9ca3af;font-weight:400}' +
        '.section-note{font-size:9pt;color:#f97316;font-weight:400}' +
        '.task{margin:0 0 8pt;page-break-inside:avoid;break-inside:avoid}' +
        '.task-title{font-weight:600}' +
        '.meta{color:#6b7280;font-size:9pt;margin-top:1pt}' +
        '.notes{color:#4b5563;font-size:9.5pt;white-space:pre-wrap;margin-top:2pt;padding-left:12pt;' +
        'border-left:2px solid #f3f4f6}' +
        '.subtasks{margin:2pt 0 0 12pt;padding:0;list-style:none;color:#4b5563;font-size:9pt}' +
        '.subtasks li{margin:0}' +
        '.subtasks .done{color:#9ca3af;text-decoration:line-through}' +
        'table{border-collapse:collapse;width:100%;font-size:9pt;margin:6pt 0 10pt}' +
        'th,td{border:1px solid #e5e7eb;padding:4pt 6pt;text-align:left}' +
        'th{background:#f3f4f6;font-weight:600}' +
        '.footer{margin-top:16pt;color:#9ca3af;font-size:8pt;text-align:center}' +
        '.empty{color:#9ca3af}' +
        '</style></head><body>' +
        '<h1>' + esc(doc.meta.title) + '</h1>' +
        '<div class="range">' + esc(doc.meta.rangeLabel || '') + ' ｜ 导出时间 ' +
        esc(formatSummaryDateTime(doc.meta.generatedAt)) + '</div>' +
        renderStatsPrintHtml(doc.stats) +
        (sectionsHtml || '<p class="empty">暂无符合条件的任务。</p>') +
        '<div class="footer">由 TackList 导出</div>' +
        '</body></html>';
}

// ==================== 下载与导出分发 ====================

function downloadBlobFile(filename, blob) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = summarySafeFilename(filename);
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function downloadTextFile(filename, text, mime) {
    downloadBlobFile(filename, new Blob([text], { type: mime || 'text/plain;charset=utf-8' }));
}

async function requestSummaryFile(format, doc) {
    if (window.location.protocol === 'file:') {
        throw new Error('当前以文件方式打开，无法使用服务端导出，请改用 Markdown 或 PDF');
    }
    const response = await fetch('/api/summary/export?format=' + encodeURIComponent(format), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(doc)
    });
    if (!response.ok) {
        let message = '导出失败';
        try {
            const data = await response.json();
            if (data && data.error) message = data.error;
        } catch (e) { /* 非 JSON 错误体 */ }
        throw new Error(message + '（HTTP ' + response.status + '）');
    }
    const blob = await response.blob();
    downloadBlobFile(doc.meta.filenameBase + '.' + format, blob);
}

function printSummaryDocument(doc) {
    const html = renderExportPrintHtml(doc);
    let iframe = document.getElementById('summary-print-frame');
    if (iframe) iframe.remove();
    iframe = document.createElement('iframe');
    iframe.id = 'summary-print-frame';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);

    const win = iframe.contentWindow;
    win.document.open();
    win.document.write(html);
    win.document.close();

    const cleanup = () => {
        setTimeout(() => { if (iframe.parentNode) iframe.remove(); }, 500);
    };
    const trigger = () => {
        try {
            win.focus();
            win.print();
            try { win.addEventListener('afterprint', cleanup, { once: true }); }
            catch (e) { setTimeout(cleanup, 60000); }
        } catch (e) {
            cleanup();
            // 移动端/受限浏览器回退：新窗口承载打印页
            try {
                const popup = window.open('', '_blank');
                if (popup) {
                    popup.document.open();
                    popup.document.write(html);
                    popup.document.close();
                    setTimeout(() => {
                        try { popup.focus(); popup.print(); } catch (err) { /* 用户手动打印 */ }
                    }, 300);
                    return;
                }
            } catch (err) { /* 弹窗被拦截，走下方提示 */ }
            showToast('当前浏览器不支持直接打印，请改用 Markdown 导出', 'error');
        }
    };
    if (win.document.readyState === 'complete') setTimeout(trigger, 150);
    else iframe.onload = () => setTimeout(trigger, 150);
    setTimeout(cleanup, 120000); // 兜底清理，避免用户取消打印后残留隐藏 iframe
}

async function exportSummary(format) {
    closeSummaryExportMenu();
    const cfg = getSummaryConfig();
    const prefs = cfg.exportPrefs || {};
    const doc = buildExportDocument({
        includeStats: prefs.includeStats !== false,
        forTable: format === 'xlsx'
    });

    if (format === 'md') {
        downloadTextFile(doc.meta.filenameBase + '.md', renderExportMarkdown(doc), 'text/markdown;charset=utf-8');
        showToast('已导出 Markdown', 'success');
        return;
    }
    if (format === 'txt') {
        downloadTextFile(doc.meta.filenameBase + '.txt', renderExportTxt(doc), 'text/plain;charset=utf-8');
        showToast('已导出 TXT', 'success');
        return;
    }
    if (format === 'pdf') {
        printSummaryDocument(doc);
        showToast('已打开打印窗口，请在目标打印机中选择「另存为 PDF」', 'info');
        return;
    }
    try {
        await requestSummaryFile(format, doc);
        showToast(format === 'docx' ? '已导出 Word' : '已导出 Excel', 'success');
    } catch (error) {
        showToast('导出失败：' + (error.message || '未知错误'), 'error');
    }
}

function copySummaryText() {
    const cfg = getSummaryConfig();
    const doc = buildExportDocument({
        includeStats: false,
        forTable: false
    });
    const text = cfg.copyFormat === 'markdown'
        ? renderExportMarkdown(doc, { includeStats: false })
        : renderExportPlainText(doc);
    navigator.clipboard.writeText(text.trim()).then(() => {
        showToast('已复制汇总', 'success');
    }).catch(() => {
        showToast('无法复制', 'error');
    });
}

// ==================== 导出浮层 ====================

let _summaryExportMenuBound = false;

function ensureSummaryExportMenu() {
    let menu = document.getElementById('summary-export-menu');
    if (menu) return menu;
    menu = document.createElement('div');
    menu.id = 'summary-export-menu';
    menu.className = 'w-72 rounded-xl bg-theme-secondary border border-theme shadow-2xl p-2';
    const item = (format, icon, label, hint) =>
        '<button type="button" class="summary-export-item w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-theme-tertiary text-theme-primary text-sm transition" data-format="' + format + '">' +
        '<i class="fas ' + icon + ' w-4 text-center text-theme-secondary"></i>' +
        '<span class="flex-1 text-left">' + label + '</span>' +
        '<span class="text-[11px] text-theme-muted">' + hint + '</span>' +
        '</button>';
    menu.innerHTML =
        item('md', 'fa-file-lines', 'Markdown', '.md') +
        item('txt', 'fa-file-alt', 'TXT', '.txt') +
        item('pdf', 'fa-file-pdf', 'PDF', '.pdf') +
        item('docx', 'fa-file-word', 'Word', '.docx') +
        item('xlsx', 'fa-file-excel', 'Excel', '.xlsx');

    // 面板作为导出按钮组的子元素，才能复用「更多」的 CSS 悬浮展开/收起
    const host = document.querySelector('#summary-export-group .summary-export-pop');
    (host || document.body).appendChild(menu);

    menu.querySelectorAll('.summary-export-item').forEach(button => {
        button.addEventListener('click', () => exportSummary(button.dataset.format));
    });
    if (!_summaryExportMenuBound) {
        document.addEventListener('pointerdown', onSummaryExportOutside, true);
        document.addEventListener('keydown', onSummaryExportKeydown, true);
        _summaryExportMenuBound = true;
    }
    return menu;
}

function toggleSummaryExportMenu() {
    const group = document.getElementById('summary-export-group');
    if (!group) return;
    const open = group.classList.toggle('more-open');
    const button = document.getElementById('summary-export-btn');
    if (button) button.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function closeSummaryExportMenu() {
    const group = document.getElementById('summary-export-group');
    if (group) group.classList.remove('more-open');
    const button = document.getElementById('summary-export-btn');
    if (button) button.setAttribute('aria-expanded', 'false');
}

function onSummaryExportOutside(event) {
    const group = document.getElementById('summary-export-group');
    if (!group || !group.classList.contains('more-open')) return;
    if (group.contains(event.target)) return;
    closeSummaryExportMenu();
}

function onSummaryExportKeydown(event) {
    if (event.key === 'Escape') closeSummaryExportMenu();
}

// ==================== 多选胶囊筛选浮层（优先级 / 清单 / 标签） ====================
// 视觉与交互复刻过滤器配置：filter-pill-group + detail-tag-pill 胶囊，多选任选匹配、未选为全部。

let _summaryPillMenuKind = '';
let _summaryPillMenuBound = false;

function _summaryPillArray(kind) {
    if (kind === 'priority') return summaryPriorityKeys;
    if (kind === 'list') return summaryListIds;
    return summaryTagIds;
}

function _setSummaryPillArray(kind, values) {
    if (kind === 'priority') summaryPriorityKeys = values;
    else if (kind === 'list') summaryListIds = values;
    else summaryTagIds = values;
}

// 当前清单集范围下的叶子清单（顺序沿用 lists 先序）
function _summaryListScopeItems() {
    const defs = buildListSetDefs();
    let ids;
    if (summaryActiveListSet === '__ungrouped__') ids = defs.ungrouped;
    else if (summaryActiveListSet === '__all__') ids = defs.leaves.map(l => l.id);
    else {
        const def = defs.folders.find(f => f.id === summaryActiveListSet);
        ids = def ? def.leafIds : defs.leaves.map(l => l.id);
    }
    const byId = new Map(defs.leaves.map(l => [l.id, l]));
    return ids.map(id => byId.get(id)).filter(Boolean).map(list => ({
        id: list.id,
        label: list.name || '未命名清单',
        color: list.color || '#6b7280'
    }));
}

function _summaryPillItems(kind) {
    if (kind === 'priority') {
        return SUMMARY_PRIORITY_OPTIONS.map(option => ({
            id: option.value,
            label: option.label,
            color: SUMMARY_PRIORITY_COLOR[option.value] || '#6b7280'
        }));
    }
    if (kind === 'list') return _summaryListScopeItems();
    return [...(settings.tags || [])]
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'))
        .map(tag => ({
            id: tag.id,
            label: tag.name || '',
            color: tag.color || '#6b7280'
        }));
}

function _summaryPillMenuTitle(kind) {
    if (kind === 'priority') return '按优先级筛选';
    if (kind === 'list') return '按清单筛选';
    return '按标签筛选';
}

function ensureSummaryPillMenu() {
    let menu = document.getElementById('summary-pill-menu');
    if (menu) return menu;
    menu = document.createElement('div');
    menu.id = 'summary-pill-menu';
    menu.className = 'fixed z-50 w-80 max-w-[92vw] rounded-xl bg-theme-secondary border border-theme shadow-xl p-2 hidden';
    menu.innerHTML =
        '<div class="flex items-center justify-between px-2 py-1">' +
        '<div class="flex items-center min-w-0">' +
        '<span id="summary-pill-menu-title" class="text-sm font-medium text-theme-primary"></span>' +
        '<i id="summary-pill-menu-info" class="fas fa-info-circle text-theme-muted text-xs ml-1 cursor-help" title="可多选；未选择表示全部。"></i>' +
        '</div>' +
        '<button type="button" id="summary-pill-menu-clear" class="text-xs text-accent hover:underline">清除全部</button>' +
        '</div>' +
        '<div id="summary-pill-set-bar" class="flex flex-wrap items-center gap-3 px-2 pt-1 border-b border-theme" style="display:none"></div>' +
        '<div id="summary-pill-menu-list" class="filter-pill-group flex flex-wrap gap-1.5 p-2 max-h-64 overflow-y-auto"></div>';
    document.body.appendChild(menu);

    menu.querySelector('#summary-pill-menu-clear').addEventListener('click', () => {
        const kind = _summaryPillMenuKind;
        if (!kind) return;
        if (kind === 'list') {
            summaryListIds = [];
            summaryFolderIds = [];
            sanitizeSummaryPillSelections();
            renderSummaryPillMenuList('list');
            applySummaryPillFilters('list');
            return;
        }
        _setSummaryPillArray(kind, []);
        renderSummaryPillMenuList(kind);
        applySummaryPillFilters(kind);
    });

    const setBarEl = menu.querySelector('#summary-pill-set-bar');
    setBarEl.addEventListener('click', event => {
        const action = event.target.closest('[data-set-action]');
        if (action) {
            event.stopPropagation();
            const folderId = action.dataset.setActionScope || summaryActiveListSet;
            if (!folderId || folderId === '__all__' || folderId === '__ungrouped__') return;
            const state = { listIds: new Set(summaryListIds), folderIds: new Set(summaryFolderIds) };
            const info = getFolderSelectionState(state, folderId);
            const wantAll = action.dataset.setAction === 'all';
            let changed = false;
            if (wantAll && info.state !== 'all') changed = toggleListSelectionFolder(state, folderId);
            else if (!wantAll && info.state === 'all') changed = toggleListSelectionFolder(state, folderId);
            if (changed) {
                summaryListIds = Array.from(state.listIds);
                summaryFolderIds = Array.from(state.folderIds);
                sanitizeSummaryPillSelections();
                renderSummaryPillMenuList('list');
                applySummaryPillFilters('list');
                const next = setBarEl.querySelector('[data-set-action]');
                if (next) next.focus();
            }
            return;
        }
        const scopeBtn = event.target.closest('[data-set-scope]');
        if (scopeBtn) {
            event.stopPropagation();
            const scope = scopeBtn.dataset.setScope || '__all__';
            summaryActiveListSet = scope;
            renderSummaryPillMenuList('list');
            const safeScope = (window.CSS && CSS.escape) ? CSS.escape(scope) : scope;
            const next = setBarEl.querySelector('[data-set-scope="' + safeScope + '"]');
            if (next) next.focus();
        }
    });

    const listEl = menu.querySelector('#summary-pill-menu-list');
    listEl.addEventListener('click', event => {
        const button = event.target.closest('.filter-pill');
        if (!button || !listEl.contains(button)) return;
        event.stopPropagation();
        const kind = _summaryPillMenuKind;
        if (!kind) return;
        const id = button.dataset.pillId;
        if (kind === 'list') {
            const state = { listIds: new Set(summaryListIds), folderIds: new Set(summaryFolderIds) };
            if (toggleListSelectionLeaf(state, id)) {
                summaryListIds = Array.from(state.listIds);
                summaryFolderIds = Array.from(state.folderIds);
                sanitizeSummaryPillSelections();
                renderSummaryPillMenuList('list');
                applySummaryPillFilters('list');
                const safeId = (window.CSS && CSS.escape) ? CSS.escape(id) : id;
                const next = listEl.querySelector('[data-pill-id="' + safeId + '"]');
                if (next) next.focus();
            }
            return;
        }
        const current = _summaryPillArray(kind);
        const on = !current.includes(id);
        _setSummaryPillArray(kind, on ? current.concat([id]) : current.filter(item => item !== id));
        button.classList.toggle('detail-tag-pill-selected', on);
        button.classList.toggle('detail-tag-pill', !on);
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
        applySummaryPillFilters(kind);
    });
    return menu;
}

function renderSummaryPillMenuList(kind) {
    const menu = ensureSummaryPillMenu();
    const titleEl = menu.querySelector('#summary-pill-menu-title');
    const listEl = menu.querySelector('#summary-pill-menu-list');
    const setBarEl = menu.querySelector('#summary-pill-set-bar');
    const infoEl = menu.querySelector('#summary-pill-menu-info');
    if (!titleEl || !listEl) return;
    titleEl.textContent = _summaryPillMenuTitle(kind);

    let listState = null;
    if (kind === 'list') {
        sanitizeSummaryPillSelections();
        listState = { listIds: new Set(summaryListIds), folderIds: new Set(summaryFolderIds) };
        if (setBarEl) {
            const setBarHtml = buildListSetChipsHtml(listState, summaryActiveListSet);
            setBarEl.style.display = setBarHtml ? 'flex' : 'none';
            setBarEl.innerHTML = setBarHtml;
        }
    } else if (setBarEl) {
        setBarEl.style.display = 'none';
        setBarEl.innerHTML = '';
    }

    if (infoEl) {
        let tip = '可多选；未选择表示全部。';
        if (kind === 'list') {
            const n = _summaryResolvedListSet ? _summaryResolvedListSet.size : 0;
            const hasSelection = summaryListIds.length > 0 || summaryFolderIds.length > 0;
            if (hasSelection) {
                tip += n > 0 ? '当前已选 ' + n + ' 个清单。' : '所选清单集暂无清单。';
            }
        }
        infoEl.title = tip;
    }

    const selected = new Set(_summaryPillArray(kind));
    const items = _summaryPillItems(kind);
    if (items.length === 0) {
        let emptyText = kind === 'list' ? '暂无清单' : kind === 'tag' ? '暂无标签' : '暂无可选项';
        if (kind === 'list') {
            emptyText = summaryActiveListSet === '__ungrouped__'
                ? '暂无独立清单'
                : (summaryActiveListSet !== '__all__' ? '该清单集暂无清单' : '暂无清单');
        }
        listEl.innerHTML = '<span class="px-1 py-2 text-sm text-theme-muted">' + emptyText + '</span>';
        return;
    }
    listEl.innerHTML = items.map(item => {
        const on = listState ? listSelectionHasLeaf(listState, item.id) : selected.has(item.id);
        return '<button type="button" class="filter-pill ' + (on ? 'detail-tag-pill-selected' : 'detail-tag-pill') + '" ' +
            'data-pill-id="' + escapeHtml(item.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '" ' +
            'style="--tag-color:' + escapeHtml(item.color) + ';' + getTagSolidStyle(item.color) + '">' +
            escapeHtml(item.label) + '</button>';
    }).join('');
}

function _setSummaryFilterButtonLabel(buttonId, label, active) {
    const button = document.getElementById(buttonId);
    if (!button) return;
    button.innerHTML = escapeHtml(label);
    // .summary-filter-select 自带 color 声明，用内联样式确保选中态强调色生效
    button.style.color = active ? 'var(--accent-color)' : '';
}

function updateSummaryPillFilterLabels() {
    sanitizeSummaryPillSelections();
    _setSummaryFilterButtonLabel('summary-priority-filter-btn', getSummaryPriorityFilterLabel(), summaryPriorityKeys.length > 0);
    _setSummaryFilterButtonLabel('summary-list-filter-btn', getSummaryListFilterLabel(), summaryListIds.length > 0 || summaryFolderIds.length > 0);
    _setSummaryFilterButtonLabel('summary-tag-filter-btn', getSummaryTagFilterLabel(), summaryTagIds.length > 0);
}

// 左栏统计只受清单筛选影响；清单多选变化时同步刷新左栏，优先级/标签只重算右栏
function refreshSummaryLeftStats() {
    const isYesterday = summaryTimeRange === 'yesterday';
    const todayCard = document.getElementById('summary-today-card');
    if (todayCard) {
        todayCard.innerHTML = renderTodayOverviewCard(getTodayCompletionData(isYesterday ? -1 : 0), isYesterday);
    }
    const trendCard = document.getElementById('summary-trend-card');
    if (trendCard) {
        trendCard.innerHTML = renderCompletionTrendCard(getCompletionTrendData());
    }
    stopSummaryCometAnimation();
    animateSummaryRingStart();
    scheduleSummaryComet();
}

function applySummaryPillFilters(kind) {
    updateSummaryPillFilterLabels();
    const contentEl = document.getElementById('summary-content');
    if (contentEl) {
        const cfg = getSummaryConfig();
        contentEl.innerHTML = generateSummaryContent(filterTasksForSummary(), cfg);
    }
    if (kind === 'list') refreshSummaryLeftStats();
}

function openSummaryPillMenu(kind, anchor) {
    if (!anchor) return;
    _summaryPillMenuKind = kind;
    const menu = ensureSummaryPillMenu();
    renderSummaryPillMenuList(kind);
    menu.classList.remove('hidden');
    const rect = anchor.getBoundingClientRect();
    // 与浮层 w-80 / max-w-[92vw] 保持一致，避免依赖 Tailwind 动态类的首次测量时机
    const width = Math.min(320, Math.floor(window.innerWidth * 0.92));
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    let top = rect.bottom + 8;
    if (top + menu.offsetHeight > window.innerHeight - 8) {
        top = Math.max(8, rect.top - menu.offsetHeight - 8);
    }
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    if (!_summaryPillMenuBound) {
        document.addEventListener('mousedown', onSummaryPillOutside, true);
        document.addEventListener('keydown', onSummaryPillKeydown, true);
        _summaryPillMenuBound = true;
    }
}

function closeSummaryPillMenu() {
    const menu = document.getElementById('summary-pill-menu');
    if (menu) menu.classList.add('hidden');
    _summaryPillMenuKind = '';
    if (_summaryPillMenuBound) {
        document.removeEventListener('mousedown', onSummaryPillOutside, true);
        document.removeEventListener('keydown', onSummaryPillKeydown, true);
        _summaryPillMenuBound = false;
    }
}

function toggleSummaryPillMenu(kind, anchor) {
    const menu = document.getElementById('summary-pill-menu');
    const isOpen = menu && !menu.classList.contains('hidden') && _summaryPillMenuKind === kind;
    if (isOpen) closeSummaryPillMenu();
    else openSummaryPillMenu(kind, anchor);
}

function onSummaryPillOutside(event) {
    const menu = document.getElementById('summary-pill-menu');
    if (!menu || menu.classList.contains('hidden')) return;
    if (menu.contains(event.target)) return;
    const anchorIds = ['summary-priority-filter-btn', 'summary-list-filter-btn', 'summary-tag-filter-btn'];
    for (const id of anchorIds) {
        const anchor = document.getElementById(id);
        if (anchor && anchor.contains(event.target)) return;
    }
    closeSummaryPillMenu();
}

function onSummaryPillKeydown(event) {
    if (event.key === 'Escape') closeSummaryPillMenu();
}

// ==================== 摘要配置面板（复用视图配置框架） ====================

function ensureSummaryConfigPanel() {
    if (document.getElementById('summaryConfigPanel')) return;
    const fieldRow = (id, label, title) =>
        '<div class="flex items-center justify-between">' +
        '<span id="' + id + '-label" class="text-sm text-theme-primary"' + (title ? ' title="' + title + '"' : '') + '>' + label + '</span>' +
        '<label class="relative inline-flex items-center cursor-pointer">' +
        '<input type="checkbox" id="' + id + '" aria-labelledby="' + id + '-label" onchange="onSummaryConfigChange()" class="sr-only peer">' +
        '<div class="ui-switch"></div>' +
        '</label></div>';

    const aside = document.createElement('aside');
    aside.id = 'summaryConfigPanel';
    aside.className = 'fixed top-0 right-0 h-screen w-96 max-w-[92vw] bg-theme-secondary border-l border-theme shadow-none z-40 flex flex-col translate-x-full';
    aside.style.transition = 'transform 0.3s ease';
    aside.innerHTML =
        '<div class="flex items-center justify-between p-4 border-b border-theme flex-shrink-0">' +
        '<h3 class="text-lg font-semibold text-theme-primary">摘要视图配置</h3>' +
        '<button onclick="closeSummaryConfig()" class="p-2 hover:bg-theme-tertiary rounded-lg transition"><i class="fas fa-times text-theme-muted"></i></button>' +
        '</div>' +
        '<div class="flex-1 overflow-y-auto p-4 space-y-5">' +
        '<div>' +
        '<label for="sc-sortby" class="block text-sm text-theme-secondary mb-1">排序依据</label>' +
        '<select id="sc-sortby" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme">' +
        '<option value="date">日期</option>' +
        '<option value="status">完成状态</option>' +
        '<option value="progress">进度</option>' +
        '<option value="completedAt">完成时间</option>' +
        '<option value="createdAt">创建时间</option>' +
        '<option value="modifiedAt">修改时间</option>' +
        '<option value="title">标题名称</option>' +
        '<option value="priority">优先级</option>' +
        '<option value="tag">标签</option>' +
        '<option value="list">清单</option>' +
        '<option value="time">任务时间</option>' +
        '</select>' +
        '<label class="block text-sm text-theme-secondary mt-3 mb-1">排序方式</label>' +
        '<div class="flex gap-4">' +
        '<label class="flex items-center gap-1 text-theme-primary cursor-pointer"><input type="radio" name="sc-sortdir" id="sc-sortdir-asc" value="asc" onchange="onSummaryConfigChange()"> 升序</label>' +
        '<label class="flex items-center gap-1 text-theme-primary cursor-pointer"><input type="radio" name="sc-sortdir" id="sc-sortdir-desc" value="desc" onchange="onSummaryConfigChange()"> 降序</label>' +
        '</div>' +
        '<label for="sc-datefield" class="block text-sm text-theme-secondary mt-3 mb-1">日期显示<i class="fas fa-info-circle text-theme-muted text-xs ml-1 cursor-help" title="自动选择：优先显示完成日期；未完成时显示任务日期；两者都没有时显示创建日期。"></i></label>' +
        '<select id="sc-datefield" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme">' +
        '<option value="auto">自动选择</option>' +
        '<option value="completed">完成日期</option>' +
        '<option value="start">截止日期</option>' +
        '<option value="created">创建日期</option>' +
        '</select>' +
        '</div>' +
        '<div class="border-t border-theme pt-4 space-y-3">' +
        '<div class="text-sm font-semibold text-theme-primary">显示字段</div>' +
        fieldRow('sc-f-sequence', '序号') +
        fieldRow('sc-f-date', '日期') +
        fieldRow('sc-f-status', '完成状态') +
        fieldRow('sc-f-priority', '优先级') +
        fieldRow('sc-f-progress', '进度') +
        fieldRow('sc-f-focusstats', '专注统计') +
        fieldRow('sc-f-tags', '标签') +
        '<div id="sc-taglimit-wrap">' +
        '<label for="sc-taglimit" class="block text-sm text-theme-secondary mb-1">标签最多显示</label>' +
        '<select id="sc-taglimit" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme">' +
        '<option value="1">1 个</option><option value="2">2 个</option><option value="3">3 个</option>' +
        '<option value="4">4 个</option><option value="5">5 个</option>' +
        '</select></div>' +
        fieldRow('sc-f-list', '清单名') +
        fieldRow('sc-f-time', '任务时间') +
        fieldRow('sc-f-notes', '任务详情描述') +
        '<div id="sc-notes-options" class="pl-3 space-y-2">' +
        '<div>' +
        '<label for="sc-notesmode" class="block text-xs text-theme-secondary mb-1">描述显示方式</label>' +
        '<select id="sc-notesmode" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme text-sm">' +
        '<option value="text">纯文本</option><option value="markdown">Markdown</option>' +
        '</select></div>' +
        '<div>' +
        '<label for="sc-noteslines" class="block text-xs text-theme-secondary mb-1">最多显示行数</label>' +
        '<select id="sc-noteslines" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme text-sm">' +
        '<option value="1">1 行</option><option value="2">2 行</option><option value="3">3 行</option>' +
        '<option value="0">显示全部</option>' +
        '</select></div>' +
        '</div>' +
        fieldRow('sc-f-waiting', '等待对象') +
        '</div>' +
        '<div class="border-t border-theme pt-4 space-y-3">' +
        '<div class="text-sm font-semibold text-theme-primary">排布细节</div>' +
        '<div>' +
        '<label for="sc-timegroupby" class="block text-sm text-theme-secondary mb-1">时间排布分组</label>' +
        '<select id="sc-timegroupby" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme">' +
        '<option value="status">完成状态</option><option value="day">按天</option>' +
        '</select></div>' +
        fieldRow('sc-liststatusgroup', '清单内按完成状态分组', '按清单排布时，每个清单内再分已完成 / 进行中 / 未完成') +
        fieldRow('sc-shownextplan', '周报显示下阶段计划') +
        '</div>' +
        '<div class="border-t border-theme pt-4 space-y-3">' +
        '<div class="text-sm font-semibold text-theme-primary">复制与导出</div>' +
        '<div>' +
        '<label for="sc-copyformat" class="block text-sm text-theme-secondary mb-1">复制格式</label>' +
        '<select id="sc-copyformat" onchange="onSummaryConfigChange()" class="w-full px-3 py-2 rounded-lg bg-theme-tertiary text-theme-primary border border-theme">' +
        '<option value="text">纯文本</option><option value="markdown">Markdown</option>' +
        '</select></div>' +
        fieldRow('sc-export-stats', '导出时包含统计概览') +
        '<div class="pt-2 border-t border-theme">' +
        '<button onclick="resetViewConfigWithConfirm(this, resetSummaryViewConfig)" class="w-full px-3 py-2 rounded-lg border border-theme text-theme-secondary hover:bg-theme-tertiary hover:text-theme-primary transition text-sm">' +
        '<i class="fas fa-rotate-left mr-1"></i>恢复默认配置</button>' +
        '</div>' +
        '</div>' +
        '</div>';
    document.body.appendChild(aside);
}

function updateSummaryConfigOptionsVisibility() {
    const notes = document.getElementById('sc-f-notes');
    const tags = document.getElementById('sc-f-tags');
    const notesWrap = document.getElementById('sc-notes-options');
    const tagWrap = document.getElementById('sc-taglimit-wrap');
    if (notesWrap) notesWrap.classList.toggle('hidden', !(notes && notes.checked));
    if (tagWrap) tagWrap.classList.toggle('hidden', !(tags && tags.checked));
}

function openSummaryConfig() {
    ensureSummaryConfigPanel();
    const cfg = getSummaryConfig();
    const setChecked = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.checked = !!value;
    };
    const setValue = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.value = value;
    };
    const fields = cfg.fields;
    setChecked('sc-f-sequence', fields.sequence !== false);
    setChecked('sc-f-date', fields.date !== false);
    setChecked('sc-f-status', fields.status);
    setChecked('sc-f-priority', fields.priority);
    setChecked('sc-f-progress', fields.progress);
    setChecked('sc-f-focusstats', fields.focusStats);
    setChecked('sc-f-tags', fields.tags);
    setChecked('sc-f-list', fields.listName);
    setChecked('sc-f-time', fields.time);
    setChecked('sc-f-notes', fields.notes);
    setChecked('sc-f-waiting', fields.waiting);
    setChecked('sc-export-stats', cfg.exportPrefs.includeStats !== false);
    setChecked('sc-liststatusgroup', cfg.listStatusGroup === true);
    setChecked('sc-shownextplan', cfg.showNextPlan !== false);
    setValue('sc-timegroupby', cfg.timeGroupBy === 'day' ? 'day' : 'status');
    setValue('sc-taglimit', String(cfg.tagLimit || 3));
    setValue('sc-notesmode', fields.notesMode === 'markdown' ? 'markdown' : 'text');
    const notesLines = Number(fields.notesLines);
    setValue('sc-noteslines', Number.isFinite(notesLines) ? String(notesLines) : '2');
    setValue('sc-sortby', cfg.sortBy || 'date');
    setValue('sc-datefield', cfg.dateField || 'auto');
    setValue('sc-copyformat', cfg.copyFormat === 'markdown' ? 'markdown' : 'text');
    const asc = document.getElementById('sc-sortdir-asc');
    const desc = document.getElementById('sc-sortdir-desc');
    if (asc) asc.checked = cfg.sortDir !== 'desc';
    if (desc) desc.checked = cfg.sortDir === 'desc';
    updateSummaryConfigOptionsVisibility();
    openViewConfigPanel('summary', (forSwitch) => {
        saveData(); // 延迟保存：变更实时预览，关闭面板时统一落盘
        if (!forSwitch) renderView();
    });
}

function closeSummaryConfig() {
    closeViewConfigPanel('summary');
}

function toggleSummaryConfig() {
    if (_viewConfigPanels.summary && _viewConfigPanels.summary.open) closeSummaryConfig();
    else openSummaryConfig();
}

function onSummaryConfigChange() {
    const cfg = getSummaryConfig();
    const checked = id => {
        const el = document.getElementById(id);
        return !!(el && el.checked);
    };
    const value = (id, fallback) => {
        const el = document.getElementById(id);
        return el ? el.value : fallback;
    };
    cfg.fields.sequence = checked('sc-f-sequence');
    cfg.fields.date = checked('sc-f-date');
    cfg.fields.status = checked('sc-f-status');
    cfg.fields.priority = checked('sc-f-priority');
    cfg.fields.progress = checked('sc-f-progress');
    cfg.fields.focusStats = checked('sc-f-focusstats');
    cfg.fields.tags = checked('sc-f-tags');
    cfg.fields.listName = checked('sc-f-list');
    cfg.fields.time = checked('sc-f-time');
    cfg.fields.notes = checked('sc-f-notes');
    cfg.fields.waiting = checked('sc-f-waiting');
    cfg.fields.notesMode = value('sc-notesmode', 'text') === 'markdown' ? 'markdown' : 'text';
    const parsedNotesLines = parseInt(value('sc-noteslines', '2'), 10);
    cfg.fields.notesLines = isNaN(parsedNotesLines) ? 2 : parsedNotesLines;
    cfg.tagLimit = parseInt(value('sc-taglimit', '3'), 10) || 3;
    cfg.sortBy = value('sc-sortby', 'date');
    cfg.sortDir = checked('sc-sortdir-desc') ? 'desc' : 'asc';
    cfg.dateField = value('sc-datefield', 'auto');
    cfg.copyFormat = value('sc-copyformat', 'text') === 'markdown' ? 'markdown' : 'text';
    cfg.exportPrefs.includeStats = checked('sc-export-stats');
    cfg.listStatusGroup = checked('sc-liststatusgroup');
    cfg.showNextPlan = checked('sc-shownextplan');
    cfg.timeGroupBy = value('sc-timegroupby', 'status') === 'day' ? 'day' : 'status';
    updateSummaryConfigOptionsVisibility();
    renderView(); // 实时预览；保存延迟到面板关闭
}

function resetSummaryViewConfig() {
    _resetViewConfigToDefault('summaryConfig');
    summaryViewMode = getSummaryConfig().layout;
    saveData();
    renderView();
    openSummaryConfig();
    showToast('已恢复摘要默认配置', 'success');
}

if (typeof _registerViewConfig === 'function') {
    _registerViewConfig('summary', 'summaryConfigPanel', 'summary-config-btn');
}
