// 数据模型
let lists = [];
let tasks = [];
// FR-09 任务模板：data.json 顶层键（与 pomodoroHistory 同级），读取时 [] 兜底
let taskTemplates = [];
let settings = {};
let currentView = 'task';
let currentListId = null;
let currentFilter = null;
let currentTagIds = []; // 当前标签筛选（并集）
let currentFilterId = null;
// 周/月视图的翻页锚点。跨天后由 dayRollover.js 的 _drShiftAnchor() 推进（周视图直接回本周），
// 否则会永远停在页面加载当天。
let currentDate = new Date();
let currentTaskMode = 'text';
let holidayData = {};

// ==================== 通用工具（跨模块共用） ====================
// HTML 转义：文本节点 -> innerHTML 会转义 & < >，引号需补转义（属性值里也要安全）。
// 原先放在 commandPalette.js（最后加载），导致 utils.js 只能写 typeof 兜底；统一收到这里。
function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML.replace(/"/g, '&quot;');
}

// 「界面交互动效」总开关：设置开启且系统未请求减少动态。
// 番茄页入场/设置弹窗（pomodoro.js）与四象限场景过渡（quadrantView.js）共用同一判定，
// 原先两处各写一份同名逻辑，改一处忘另一处会出现「一边看不出一边有动效」。
function _fxFeatureOn() {
    return typeof settings !== 'undefined' && settings.featureAnimations === true
        && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
}

// 「今天」日期键：全项目判断跨天的唯一口径。dayRollover.js 的 watcher、
// getDateBounds()._sig、任务视图分组签名都以此为准，避免各自拼字符串导致口径漂移。
// 传入 Date 可计算任意一天；不传即当前系统日期。
function getTodayKey(d) {
    const x = d || new Date();
    return x.getFullYear() + '-' + (x.getMonth() + 1) + '-' + x.getDate();
}

// 日期边界缓存：避免每个任务都重复构造 todayStart/tomorrowStart 等一组 Date 对象。
// 跨天失效：缓存中记录计算时的日期签名，若取用时发现已跨天则自动重建。
let _dateBoundsCache = null;
function getDateBounds() {
    const now = new Date();
    const todaySig = getTodayKey(now);
    if (_dateBoundsCache && _dateBoundsCache._sig === todaySig) {
        // 日期边界当天可复用，但 now 必须实时：「是否已逾期」是分钟级判定，
        // 沿用当天首次计算的时刻会让早上 9 点开到下午 6 点的页面一直按 9 点判断。
        _dateBoundsCache.now = now;
        return _dateBoundsCache;
    }
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setDate(tomorrowStart.getDate() + 1);
    const dayAfterTomorrowStart = new Date(todayStart);
    dayAfterTomorrowStart.setDate(dayAfterTomorrowStart.getDate() + 2);
    const threeDaysLaterStart = new Date(todayStart);
    threeDaysLaterStart.setDate(threeDaysLaterStart.getDate() + 3);
    const sevenDaysLaterEnd = new Date(todayStart);
    sevenDaysLaterEnd.setDate(sevenDaysLaterEnd.getDate() + 7);
    sevenDaysLaterEnd.setHours(23, 59, 59, 999);
    const yesterdayStart = new Date(todayStart);
    yesterdayStart.setDate(yesterdayStart.getDate() - 1);
    // 「前天」起始边界：任务视图时间文案需要区分昨天/前天/更早，与近端相对词共用同一日期真源
    const dayBeforeYesterdayStart = new Date(todayStart);
    dayBeforeYesterdayStart.setDate(dayBeforeYesterdayStart.getDate() - 2);
    _dateBoundsCache = {
        _sig: todaySig,
        now, todayStart, tomorrowStart, dayAfterTomorrowStart,
        threeDaysLaterStart, sevenDaysLaterEnd, yesterdayStart, dayBeforeYesterdayStart
    };
    return _dateBoundsCache;
}

// ==================== 侧边栏特殊筛选项（固定清单） ====================
// 这些筛选由侧边栏固定项触发，在任务视图中按「天」分组展示、时间列只显示 HH:MM，
// 且各自拥有独立的偏好视图（settings.specialViewPrefs[filter]）。
const SPECIAL_TIME_FILTERS = ['today', 'tomorrow', 'recent3days', 'recent7days'];

// 侧边栏固定筛选项/分组的显隐默认值（settings.sidebarItems）
// show = 显示 | auto = 有内容时显示 | hide = 隐藏
const SIDEBAR_ITEM_DEFAULTS = {
    allTasks: 'show',
    today: 'hide',
    tomorrow: 'hide',
    recent3days: 'hide',
    recent7days: 'show',
    summary: 'show',
    tags: 'show',
    people: 'auto',
    filters: 'show',
    trash: 'show'
};

// 当前（或给定）筛选是否为侧边栏特殊时间筛选
function isSpecialTimeFilter(filter) {
    const f = arguments.length ? filter : currentFilter;
    return SPECIAL_TIME_FILTERS.indexOf(f) !== -1;
}

// 返回特殊时间筛选的 [start, end) 毫秒区间；非特殊筛选返回 null
// 今天 = [今天0点, 明天0点)；明天 = [明天0点, 后天0点)
// 最近3天 = [今天0点, 后天24点)；最近7天 = [今天0点, 第7天24点)
function getSpecialTimeFilterRange(filter) {
    const f = arguments.length ? filter : currentFilter;
    if (SPECIAL_TIME_FILTERS.indexOf(f) === -1) return null;
    const b = getDateBounds();
    switch (f) {
        case 'today':
            return [b.todayStart.getTime(), b.tomorrowStart.getTime()];
        case 'tomorrow':
            return [b.tomorrowStart.getTime(), b.dayAfterTomorrowStart.getTime()];
        case 'recent3days':
            return [b.todayStart.getTime(), b.threeDaysLaterStart.getTime()];
        case 'recent7days':
            return [b.todayStart.getTime(), b.sevenDaysLaterEnd.getTime()];
    }
    return null;
}

// 读取侧边栏项的显隐配置（非法值回退默认值）
function getSidebarItemVisibility(key) {
    const cfg = settings.sidebarItems || {};
    const v = cfg[key];
    return (v === 'show' || v === 'auto' || v === 'hide') ? v : (SIDEBAR_ITEM_DEFAULTS[key] || 'show');
}

// 番茄计时器状态
let pomodoroState = {
    state: 'idle',  // idle | focusing | pause | end_settlement | completed | resting | ended
    phase: 'focus',
    timeLeft: 25 * 60,
    focusDuration: 25,
    breakDuration: 5,
    shortBreakDuration: 5,
    longBreakDuration: 15,
    longBreakInterval: 4,
    continuousTomatoCount: 0,
    completedPomodoros: 0,
    timerId: null,
    currentTaskId: null,
    startedAt: null,
    totalDuration: 25 * 60,
    originalStartedAt: null,  // 首次开始时间
    taskName: '',
};
let _pomodoroCompletionHandled = false;
let _pomodoroPaused = false;
let _pomodoroPhaseTransition = false;
let _previousState = null;
let _lastProgressPhase = null;

// 正念小事状态
let boringState = {
    shownThings: [],
    currentThing: null,
    swapCount: 0
};


// 四象限顺序
let quadrantOrder = ['urgent-important', 'important-not-urgent', 'urgent-not-important', 'not-urgent-not-important'];

// 番茄历史记录
let pomodoroHistory = [];

function isDarkThemeActive() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
}

// ==================== 全屏浮层判定（详情面板「点击外部关闭」与四象限过渡共用） ====================
// 选择器覆盖：.modal-overlay = 所有居中弹窗（新增任务/设置/正念小事/答案之书/番茄补录/移动端侧边栏遮罩等）；
// #pomodoro-page = 番茄专注全屏页；#command-palette-overlay = 命令面板（动态创建，存在即打开）。
// 注意不能只用 :not(.hidden) 判定：部分浮层（如 #sidebar-overlay）以 display:none 隐藏而不带 hidden 类，
// 会被误判为「已打开」，故统一走 _isOverlayVisible 的可见性判定。
const OPEN_OVERLAY_SELECTOR = '.modal-overlay, #pomodoro-page, #command-palette-overlay';

// 浮层是否真正可见（display/visibility 双判；元素数量为个位数，开销可忽略）
function _isOverlayVisible(el) {
    if (!el) return false;
    try {
        if (el.classList && el.classList.contains('hidden')) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch (e) { return false; }
}

// 是否存在任意已打开的全屏浮层
function isAnyOverlayOpen() {
    if (typeof document === 'undefined') return false;
    try {
        const els = document.querySelectorAll(OPEN_OVERLAY_SELECTOR);
        for (let i = 0; i < els.length; i++) { if (_isOverlayVisible(els[i])) return true; }
    } catch (e) {}
    return false;
}

// 点击事件是否落在已打开的全屏浮层内部（用于区分「点击外部」与「浮层内交互」）
function isEventInsideOpenOverlay(e) {
    const t = e && e.target;
    if (!t || typeof t.closest !== 'function') return false;
    try { return _isOverlayVisible(t.closest(OPEN_OVERLAY_SELECTOR)); } catch (err) { return false; }
}

// 子任务逐行列表的「行」，不含外层容器——行间距由调用方容器统一提供，
// 这样组合块（描述 + 子任务）才能保证两类内容间距一致，不出现额外的间隔差。
// 返回 { html, total, shown }：total 是有效子任务总数，shown 是实际渲染条数。
// colorMode: 'theme'（默认，跟随主题）| 'dark'（深色背景，如 Toast）
function _buildSubtaskRows(task, colorMode = 'theme', highlightId = null, maxShow = 3) {
    // 文本模式下不显示子任务
    if (!task || task.mode === 'text') return null;
    let validSubtasks = (task.subtasks || []).filter(st => st.text && st.text.trim());
    if (validSubtasks.length === 0) return null;

    // 与任务详情栏保持一致：未完成的子任务排在已完成子任务之前，
    // 每组内部再按 originalOrder（创建/拖拽顺序）排序。
    // 缺失 originalOrder 时回退到在数组中的相对位置，保证排序稳定。
    validSubtasks.forEach((st, i) => {
        if (st.originalOrder === undefined) st.originalOrder = i;
    });
    validSubtasks = [...validSubtasks].sort((a, b) => {
        if (!a.completed && b.completed) return -1;
        if (a.completed && !b.completed) return 1;
        return (a.originalOrder || 0) - (b.originalOrder || 0);
    });

    const total = validSubtasks.length;
    const completedCount = validSubtasks.filter(st => st.completed).length;
    // 高亮的子任务（本次到点的那一个）必须出现在列表中，即使排序上排在 maxShow 条之后
    let showItems = validSubtasks.slice(0, maxShow);
    if (highlightId && !showItems.some(st => st.id === highlightId)) {
        const target = validSubtasks.find(st => st.id === highlightId);
        if (target) showItems = [...showItems.slice(0, maxShow - 1), target];
    }

    // 颜色规则（全视图统一）：未完成跟随主题色（textMuted 带主题色相），已完成用中性灰（textSecondary）作区分
    const colors = colorMode === 'dark'
        ? { completed: 'text-slate-500', uncompleted: 'text-slate-300', muted: 'text-slate-500' }
        : { completed: 'text-theme-secondary', uncompleted: 'text-theme-muted', muted: 'text-theme-muted' };

    // Markdown 开启时子任务文本做纯文本投影（去 **/#/链接标记，换行折叠空格），
    // 与同卡描述预览（mdToPlainText）同一口径：卡片是紧凑只读面，不渲染可点击 HTML
    // （<a> 会与任务卡整体点击打开详情冲突），详情面板内才是渲染态（方案A 覆盖层）。
    const mdOn = (typeof _mdIsMarkdownOn === 'function') ? _mdIsMarkdownOn() : false;

    let html = '';
    showItems.forEach(st => {
        const icon = st.completed ? 'fa-check-circle' : 'fa-circle';
        const isActive = highlightId && st.id === highlightId;
        // 到点的子任务：前置 caret 图标 + 高亮，一眼定位到是哪一步
        // ⚠️ dark（Toast 深色底）不能用 text-accent：它是深蓝，压在 bg-slate-900 上对比度不足，
        //    改用 sky-300（同为蓝系、亮度高），并加粗一档
        const activeCls = colorMode === 'dark'
            ? 'text-sky-300 font-semibold'
            : 'text-accent font-medium';
        const cls = isActive ? activeCls : (st.completed ? colors.completed : colors.uncompleted);
        const caret = isActive ? '<i class="fas fa-caret-right mt-0.5 flex-shrink-0"></i>' : '';
        const rowText = (mdOn && typeof mdInlineToPlain === 'function') ? mdInlineToPlain(st.text) : st.text;
        html += `<div class="${cls} flex items-start gap-1">${caret}<i class="far ${icon} mt-0.5 flex-shrink-0"></i><span>${escapeHtml(rowText)}</span></div>`;
    });

    if (total > maxShow) {
        html += `<div class="${colors.muted}">…… [ ${completedCount}/${total} ]</div>`;
    }

    return { html: html, total: total, shown: showItems.length };
}

// 方案A：子任务逐行列表展示（默认最多3行，超出显示"……(已完成/总数)"）
// colorMode: 'theme'（默认，跟随主题）| 'dark'（深色背景，如 Toast）
function renderSubtaskListDisplay(task, colorMode = 'theme', highlightId = null, maxShow = 3) {
    const rows = _buildSubtaskRows(task, colorMode, highlightId, maxShow);
    if (!rows) return '';
    return '<div class="text-xs mt-1 space-y-0.5">' + rows.html + '</div>';
}


// ==================== 视图任务卡「任务详情」预览块 ====================
// 任务 / 日程 / 月视图单天浮层 / 四象限（列表卡 + 矩阵卡）/ 看板 五处共用，
// 与提醒 Toast 同一套口径（utils.js buildReminderDisplayMessage + markdown.js mdToPlainText）：
//   · Markdown 源文 → mdToPlainText 纯文本投影：保留换行、列表符号（- / 1. / ☐☑）与 2 空格/级缩进，
//     去掉 ** / # / > 等标记，图片统一 [图片]，链接只留文字，代码块压成一行；
//   · 行数交给 CSS 裁剪（.task-note-preview 默认 4 行；组合块按方案 C 内联 1-3 行），
//     超出部分由 -webkit-line-clamp 打省略号，**不额外叠加任何视觉提示**（无渐隐/无遮罩）；
//   · settings.notesMarkdown 关闭时退原文，但仍受行数裁剪约束（与 Toast 的降级一致）。
// 返回 '' 表示不渲染（无备注 / 备注只有标记与空行），调用方直接拼接即可。
const _taskNotesPlainCache = new Map();
const _TASK_NOTES_PLAIN_CACHE_MAX = 400;

// notes 全文作 key：内容一变即自然失效，无需额外签名
function _taskNotesPlain(src) {
    const hit = _taskNotesPlainCache.get(src);
    if (hit !== undefined) return hit;
    const plain = (typeof mdToPlainText === 'function') ? mdToPlainText(src) : '';
    // 简单容量控制：超出即整体清空（视图渲染是批量的，LRU 精细淘汰收益很低）
    if (_taskNotesPlainCache.size >= _TASK_NOTES_PLAIN_CACHE_MAX) _taskNotesPlainCache.clear();
    _taskNotesPlainCache.set(src, plain);
    return plain;
}

// opts.source   ：'notes'（默认）| 'description' —— 取哪个字段（子任务模式的详情文本是 description）
// opts.lines    ：行数上限（1-4，默认 4）。非 4 时用内联 -webkit-line-clamp 覆盖，避免为 1/2/3 行各建一个类
// opts.clampClass：追加的行数档类名（看板传 'task-note-preview-2'）
// opts.noMargin ：不加 mt-1（放进组合块时由容器统一管间距）
function renderTaskNotesPreview(task, opts) {
    opts = opts || {};
    if (!task) return '';
    const useDesc = opts.source === 'description';
    const raw = String((useDesc ? task.description : task.notes) == null ? '' : (useDesc ? task.description : task.notes));
    if (!raw.trim()) return '';
    const markdownOn = (typeof _mdIsMarkdownOn === 'function') ? _mdIsMarkdownOn() : true;
    let text = raw;
    let md = false;
    if (markdownOn && typeof mdToPlainText === 'function') {
        const plain = _taskNotesPlain(raw);
        // 只有格式标记/空行/分割线：不占详情行（与 Toast「投影为空则不显示正文」同口径）
        if (!plain) return '';
        text = plain;
        md = true;
    }
    const lines = Math.min(4, Math.max(1, parseInt(opts.lines, 10) || 4));
    const cls = 'task-note-preview text-xs' + (opts.noMargin ? '' : ' mt-1')
        + (task.completed ? ' text-theme-secondary' : ' text-theme-muted')
        + (md ? ' task-note-preview-md' : '')
        + (opts.clampClass ? ' ' + opts.clampClass : '');
    const styleAttr = (lines === 4) ? '' : ' style="-webkit-line-clamp:' + lines + ';"';
    // 截断提示只靠 -webkit-line-clamp 自带的省略号，不套 wrapper、不加渐隐
    return '<div class="' + cls + '"' + styleAttr + '>' + escapeHtml(text) + '</div>';
}

// ==================== 文本模式 Markdown 待办计数（卡片摘要行） ====================
// notes 全文作 key，内容一变即自然失效（与 _taskNotesPlainCache 同范式）
const _taskTodoStatsCache = new Map();
const _TASK_TODO_STATS_CACHE_MAX = 400;

// 返回 { total, done }；非文本模式 / Markdown 关闭 / 无有效待办时返回 null
function _taskTextModeTodoStats(task) {
    if (!task || (task.mode || 'text') !== 'text') return null;
    if (typeof _mdIsMarkdownOn === 'function' && !_mdIsMarkdownOn()) return null;
    if (typeof mdCountTaskList !== 'function') return null;
    const src = String(task.notes == null ? '' : task.notes);
    if (!src.trim()) return null;
    let stats = _taskTodoStatsCache.get(src);
    if (stats === undefined) {
        stats = mdCountTaskList(src);
        if (_taskTodoStatsCache.size >= _TASK_TODO_STATS_CACHE_MAX) _taskTodoStatsCache.clear();
        _taskTodoStatsCache.set(src, stats);
    }
    return stats.total > 0 ? stats : null;
}

// 文本模式卡片预览区待办摘要行：…… [ 2/5 ]（与子任务卡片「…… [ 已完成/总数 ]」同款）
// tight=true 时用更小上边距紧跟备注预览。
function _buildTextModeTodoSummaryHtml(task, opts) {
    const stats = _taskTextModeTodoStats(task);
    if (!stats) return '';
    const tight = !!(opts && opts.tight);
    const colorCls = task.completed ? 'text-theme-secondary' : 'text-theme-muted';
    return '<div class="text-xs ' + (tight ? 'mt-0.5' : 'mt-1') + ' ' + colorCls + '">…… [ '
        + stats.done + '/' + stats.total + ' ]</div>';
}

// 视图任务卡「任务详情」组合块（各视图统一入口）：文本模式看备注，子任务模式看「任务详情描述 + 子任务列表」。
// 【文本口径】与提醒 Toast 一致（utils.js buildReminderDisplayMessage）：
//   子任务模式取 description，文本模式取 notes。
//   ⚠️ 子任务模式下 notes 只是「文本模式 → 子任务模式」转换时留下的原文残留，
//      在详情面板里该字段是隐藏的（tasks.js 打开子任务模式即 hidden），既看不到也不能编辑，
//      且与子任务文本重复（历史数据里 366/366 全部重复），所以视图不再把它当详情文本。
// 【行数分配（方案 C）】maxLines 默认 4（看板 2）：
//   n = 有效子任务数，显示条数 = min(n, 3)；
//   描述行数 = maxLines - 显示条数，最少 1 行 → n=1 时描述 3 行、n=2 时 2 行、n=3 及更多时 1 行；
//   n>3 时额外多一行「…… [ 已完成/总数 ]」，故组合块最多 5 行（与纯子任务列表的 4 行对齐）。
//   描述为空时行数全部让给子任务，回到改造前的表现。
// 【视觉】描述行与子任务行同容器、同行间距、同字号配色，**只靠有没有圆圈图标区分**；
//   描述不占图标位（文字顶格），不额外加 margin / 分割线。
// 【看板 2 行档】2 行放不下两类内容：有子任务时只看子任务；没有子任务时才把 2 行给描述。
function renderTaskDetailsBlock(task, opts) {
    opts = opts || {};
    const maxLines = opts.maxLines || 4;
    if (!task) return '';
    const isSubtaskMode = (task.mode !== 'text');
    // 文本模式：备注预览 + Markdown 待办摘要行（方案 D）
    // 有待办时预留 1 行给摘要，备注预览行数减 1，总行数预算与改造前一致。
    if (!isSubtaskMode) {
        const todoStats = _taskTextModeTodoStats(task);
        if (!todoStats) return renderTaskNotesPreview(task, { lines: maxLines });
        const notesHtml = renderTaskNotesPreview(task, { lines: Math.max(1, maxLines - 1) });
        return notesHtml + _buildTextModeTodoSummaryHtml(task, { tight: !!notesHtml });
    }

    const rows = _buildSubtaskRows(task, 'theme', null, 3);
    const wrap = (inner) => '<div class="text-xs mt-1 space-y-0.5">' + inner + '</div>';

    // 子任务模式但没有有效子任务：描述占满（不再回落 notes —— 那是模式转换的残留原文）
    if (!rows) return renderTaskNotesPreview(task, { source: 'description', lines: maxLines });

    // 看板：2 行预算只够一类内容
    if (maxLines <= 2) return wrap(rows.html);

    const descLines = Math.max(1, maxLines - rows.shown);
    const descHtml = renderTaskNotesPreview(task, {
        source: 'description', lines: descLines, noMargin: true
    });
    if (!descHtml) return wrap(rows.html);
    return wrap(descHtml + rows.html);
}

// ==================== Toast 标题词表（方案 A） ====================
// 口径：标题行只表达「状态」，不描述具体动作；一律由 type 派生，调用点不得手写自由文本。
//   历史问题：四个默认词语法各不相同（名词+后置形容词 QUEST COMPLETE / 名词+过去式 MISSION FAILED
//   / 形容词+名词 NEW QUEST / 单个名词 WARNING），且 QUEST 与 MISSION 指同一个「任务」，
//   属于同一概念两套说法——标题既不成体系，又常与语义错位（删除撤销弹的是 NEW QUEST）。
//   现收敛为「单词状态词」：四个词同词性、同长度，结构上不会再跑偏。
// ⚠️ 需要表达「对象 / 时间 / 原因」时写进正文（message），不要塞回标题。
// ⚠️ 唯一例外是 showReminderToast：它的标题行是「时间 · 对象」头部，属 actionable 通道，
//    不是状态标签，故不参与本词表（见 utils.js:buildReminderDisplayTitle）。
const TOAST_TITLES = Object.freeze({
    success: 'SUCCESS',
    error:   'FAILED',
    info:    'NOTICE',
    warning: 'CAUTION',
    confirm: 'CONFIRM'   // 仅 showConfirmToast 使用：交互询问，不是状态
});

// 严格模式（URL 带 ?toastdebug=1，或 localStorage['tacklist.toastDebug']='1'）下，
// 任何不在词表内的标题会 console.warn 并回落为 type 默认词——用于防止规范回退。
const _TOAST_TITLE_STRICT = (function () {
    try {
        return /[?&]toastdebug\b/.test(location.search)
            || localStorage.getItem('tacklist.toastDebug') === '1';
    } catch (e) { return false; }
})();

function resolveToastTitle(title, type) {
    const fallback = TOAST_TITLES[type] || TOAST_TITLES.info;
    if (!title) return fallback;
    const t = String(title).trim();
    if (Object.values(TOAST_TITLES).includes(t)) return t;
    if (_TOAST_TITLE_STRICT) console.warn('[toast] 标题不在词表内，已回落为 ' + fallback + '：', title);
    return fallback;
}

// ==================== 双行组合第 1 行（中文动作短语 · 英文状态词） ====================
// 双行 toast 口径：第 1 行 =「中文短语 · 状态词」，第 2 行 = 对象（任务名/清单名等），
// 长补充说明走 showToast 第 4 参 opts.note（第 2 行下方小字，text-xs）。
// ⚠️ 只有真正存在第 2 行内容的 toast 才启用组合第 1 行；纯单概念提示（已保存设置等）维持纯状态词。
// 例外：「添加任务成功」为用户明示口径，不受「成功类去掉『成功』二字」句式规则约束。
// 动态短语按模式放行（N 分钟后再次提醒 / 已选中 N 项）；系统通知标题为自由文本，
// 由调用方传 line1Check:false 跳过词表校验。
const TOAST_ACTION_LINES = Object.freeze([
    '添加任务成功', '已从模板创建',
    '已创建联系人', '已更新头像', '已归档联系人', '已取消归档联系人', '已删除联系人', '已合并联系人', '已移动联系人',
    '已创建生日倒计时', '已删除倒计时',
    '已还原', '已永久删除', '已永久删除清单', '已清空回收站',
    '已删除清单', '已删除清单集', '已归档清单', '已恢复清单',
    '发现新版本', '已是最新版本',
    '附件未上传',
    '已切换字体', '已应用上传的字体', '已移除上传的字体',
    '已删除订阅', '已跳过此周期', '已顺延过期任务',
    '已加入表单', '已从表单移除'
]);
const _TOAST_ACTION_PATTERNS = [/^\d+ 分钟后再次提醒$/, /^已选中 \d+ 项$/];

// 组合第 1 行：命中短语表/模式则返回「短语 · 状态词」，未命中仅严格模式告警（仍按原样渲染）。
// 词表外短语照常显示是刻意的：动态短语无法穷举，词表只承担 debug 自查职责。
function _resolveToastActionLine(opts, tone) {
    const line1 = String((opts && opts.line1) || '').trim();
    if (!line1) return '';
    const known = (opts && opts.line1Check === false)
        || TOAST_ACTION_LINES.indexOf(line1) !== -1
        || _TOAST_ACTION_PATTERNS.some(function (re) { return re.test(line1); });
    if (!known && _TOAST_TITLE_STRICT) console.warn('[toast] 第 1 行短语不在词表内：', line1);
    return line1 + ' · ' + resolveToastTitle(null, tone);
}

// ==================== Toast 内核 ====================
// 四个公开函数只负责「配参数」；卡片 DOM / 类名 / 进出场 / 计时 / 关闭收敛到这里。
// ⚠️ 配色只有这一张表。历史上 showToast 与 showUndoToast 各存一份逐字节相同的副本，
//    提醒卡又自带 sky/amber 两套，改色要改四处——调色一律改这里。

const TOAST_THEMES = Object.freeze({
    success: {
        color: 'text-green-400', border: 'border-green-500', bg: 'bg-green-500',
        shadow: 'shadow-[0_0_15px_rgba(34,197,94,0.3)]', shadowSoft: 'shadow-[0_0_12px_rgba(34,197,94,0.25)]', icon: 'fa-check-double'
    },
    error: {
        color: 'text-red-500', border: 'border-red-600', bg: 'bg-red-600',
        shadow: 'shadow-[0_0_15px_rgba(220,38,38,0.3)]', shadowSoft: 'shadow-[0_0_12px_rgba(220,38,38,0.25)]', icon: 'fa-skull'
    },
    info: {
        color: 'text-cyan-400', border: 'border-cyan-500', bg: 'bg-cyan-500',
        shadow: 'shadow-[0_0_15px_rgba(6,182,212,0.3)]', shadowSoft: 'shadow-[0_0_12px_rgba(6,182,212,0.25)]', icon: 'fa-scroll'
    },
    warning: {
        color: 'text-amber-400', border: 'border-amber-500', bg: 'bg-amber-500',
        shadow: 'shadow-[0_0_15px_rgba(245,158,11,0.3)]', shadowSoft: 'shadow-[0_0_12px_rgba(245,158,11,0.25)]', icon: 'fa-exclamation-triangle'
    },
    // 提醒卡两态：主任务琥珀 / 子任务蓝。不属于 type 体系，但同样登记在此。
    reminder: {
        color: 'text-amber-400', border: 'border-amber-500', bg: 'bg-amber-500',
        shadow: 'shadow-[0_0_15px_rgba(245,158,11,0.3)]', icon: 'fa-bell'
    },
    'reminder-subtask': {
        color: 'text-sky-400', border: 'border-sky-500', bg: 'bg-sky-500',
        shadow: 'shadow-[0_0_15px_rgba(14,165,233,0.3)]', icon: 'fa-list-check'
    }
});

// ==================== 日期快捷选择器（通用外壳） ====================
// 任务详情的日期输入与番茄钟「新增记录」的日期输入是同一套浮层：关闭其他浮层 → 切换显隐 →
// 渲染选项行（label + YYYY-MM-DD，点击回填并派发 change）→ 滚动到当前已选值。
// 两者只差「快捷项集合」，故外壳收在这里，buildItems(addItem, now) 由调用方提供，
// onPicked 为选中后的额外回调（不传则只派发 change）。
function _openDateQuickPicker(inputEl, pickerId, buildItems, onPicked) {
    const picker = document.getElementById(pickerId);
    if (!picker) return;

    document.querySelectorAll('.date-picker-dropdown').forEach(p => {
        if (p.id !== pickerId) p.classList.add('hidden');
    });
    // 同时关闭时间选择器
    document.querySelectorAll('.time-picker-dropdown').forEach(p => {
        p.classList.add('hidden');
    });

    if (!picker.classList.contains('hidden')) {
        picker.classList.add('hidden');
        return;
    }

    picker.innerHTML = '';
    const now = new Date();

    const addItem = (label, date) => {
        const dateStr = formatDate(date);
        const item = document.createElement('div');
        item.className = 'px-3 py-1.5 text-sm cursor-pointer text-theme-secondary hover:bg-theme-secondary hover:text-theme-primary transition flex justify-between items-center';
        const labelSpan = document.createElement('span');
        labelSpan.textContent = label;
        const dateSpan = document.createElement('span');
        dateSpan.className = 'text-xs opacity-60';
        dateSpan.textContent = dateStr;
        item.appendChild(labelSpan);
        item.appendChild(dateSpan);
        item.dataset.value = dateStr;
        item.onclick = (e) => {
            e.stopPropagation();
            inputEl.value = dateStr;
            picker.classList.add('hidden');
            inputEl.dispatchEvent(new Event('change'));
            if (typeof onPicked === 'function') onPicked();
        };
        picker.appendChild(item);
    };

    if (typeof buildItems === 'function') buildItems(addItem, now);

    picker.classList.remove('hidden');
    picker.classList.add('date-picker-dropdown');

    // 滚动到当前选中的日期
    requestAnimationFrame(() => {
        const currentValue = inputEl.value;
        if (!currentValue) return;
        const targetItem = picker.querySelector(`[data-value="${currentValue}"]`);
        if (targetItem) targetItem.scrollIntoView({ block: 'center' });
    });
}

// 正文默认转义。内核自己拼的 HTML 片段（子任务列表 / 聚合提示 / 徽标）走 raw，不经过这里。
function _toastEscape(s) {
    return escapeHtml(String(s == null ? '' : s));
}

// 时长三档：由 settings.toastPace 选一组固定值（不做乘法，便于断言与解释）
const TOAST_LIFE = Object.freeze({
    fast:   { short: 1500, normal: 3000, long: 5000 },
    normal: { short: 2500, normal: 5000, long: 8000 },
    slow:   { short: 4000, normal: 7000, long: 12000 }
});

function _toastPace() {
    const p = (typeof settings !== 'undefined' && settings && settings.toastPace) ? settings.toastPace : 'normal';
    return TOAST_LIFE[p] ? p : 'normal';
}

// life：'short'|'normal'|'long' 走节奏表；数字 = 功能性时长（撤销/确认），不随节奏缩放；0 = 常驻
function _resolveToastLife(life) {
    if (life === 0) return 0;
    if (typeof life === 'number' && life > 0) return life;
    const table = TOAST_LIFE[_toastPace()];
    return table[life] || table.normal;
}

// 堆叠档：同类提示过多时挤掉最旧的，避免刷屏。
//   flash  = success / info（最多 1 条，后来的顶掉前面的）
//   notice = error / warning（最多 3 条）
//   action = 提醒 / 撤销 / 确认（不限，需要用户处理）
const TOAST_PROFILES = Object.freeze({
    flash: { stack: 1 },
    notice: { stack: 3 },
    action: { stack: 0 }
});

function _toastProfileOfTone(tone) {
    return (tone === 'error' || tone === 'warning') ? 'notice' : 'flash';
}

function _trimToastStack(container, stackKey, max) {
    if (!max) return;
    const same = Array.prototype.filter.call(
        container.children,
        el => el.getAttribute('data-stack') === stackKey && !el.hasAttribute('data-closing')
    );
    const overflow = same.length - max + 1;
    for (let i = 0; i < overflow; i++) {
        const old = same[i];
        if (!old) break;
        old.setAttribute('data-closing', '1');
        old.style.transition = 'opacity .18s';
        old.style.opacity = '0';
        setTimeout(() => old.remove(), 200);
    }
}

// Esc 关闭最上面一张带按钮的卡（只有存在时才处理，不干扰弹窗自身的 Esc）
let _toastEscBound = false;
function _bindToastEsc() {
    if (_toastEscBound) return;
    _toastEscBound = true;
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        const list = document.querySelectorAll('#toast-container [data-toast-esc]');
        const last = list[list.length - 1];
        if (!last) return;
        // 不 stopPropagation：应用自身的 Esc（关弹窗/详情栏）应照常生效
        last.dispatchEvent(new CustomEvent('toast:close'));
    });
}

// 内核：渲染一张卡并接管生命周期，返回 { el, close, isClosed }
// cfg = {
//   tone, title, titleRaw, titleCls,
//   body, bodyCls, extraHtml, badge, icon,
//   actions: [{ label, variant, cls, onClick }],
//   layout: 'row' | 'col', variant: 'compact',
//   life: 毫秒 | 0（常驻）,
//   clickToClose, onBodyClick, onExpire
// }
function _toast(cfg) {
    const container = document.getElementById('toast-container');
    if (!container) return null;

    const tone = cfg.tone || 'info';
    const theme = TOAST_THEMES[tone] || TOAST_THEMES.info;
    const compact = cfg.variant === 'compact';
    const life = _resolveToastLife(cfg.life);
    const titleText = compact ? '' : (cfg.titleRaw ? String(cfg.title || '') : resolveToastTitle(cfg.title, tone));

    const actions = Array.isArray(cfg.actions) ? cfg.actions : [];
    const actHtml = (a, i) =>
        `<button data-toast-act="${i}" class="toast-btn toast-btn-${a.variant || 'primary'} ${a.cls || ''} relative z-10">${a.label}</button>`;

    // 堆叠档：同类提示超过上限时先挤掉最旧的
    const stackKey = cfg.stackKey || 'action';
    const stackMax = (TOAST_PROFILES[stackKey] || TOAST_PROFILES.action).stack;
    _trimToastStack(container, stackKey, stackMax);

    const el = document.createElement('div');
    el.setAttribute('data-stack', stackKey);
    // 读屏：错误用 alert（立即播报），其余用 status（排队播报）
    el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
    el.setAttribute('aria-atomic', 'true');

    if (compact) {
        el.className = `undo-toast flex items-center justify-between gap-3 px-3.5 py-2 bg-slate-900/95 backdrop-blur-sm border-l-4 ${theme.border} text-slate-200 ${theme.shadowSoft || theme.shadow} rounded-r-md w-full cursor-pointer hover:bg-slate-800 opacity-0`;
        el.innerHTML = `
        <span class="undo-msg flex-1 min-w-0 text-sm font-medium text-slate-300 truncate select-none leading-snug">${_toastEscape(cfg.body)}</span>
        ${actions.map((a, i) => actHtml(a, i)).join('')}
    `;
        // 单行 truncate 会截掉长文案，用原生 tooltip 补回全文（属性赋值，不拼 HTML）
        const msgEl = el.querySelector('.undo-msg');
        if (msgEl && cfg.body) msgEl.title = String(cfg.body);
    } else {
        const cls = ['quest-toast', 'flex', 'p-4', 'bg-slate-900/95', 'backdrop-blur-sm', 'border-l-4',
            theme.border, 'text-slate-200', theme.shadow, 'w-full'];
        if (cfg.layout === 'col') cls.push('flex-col');
        else cls.push('items-center');
        if (cfg.clickToClose) cls.push('cursor-pointer', 'hover:bg-slate-800', 'transition-colors');
        el.className = cls.join(' ');

        const orb = `
        <div class="flex-shrink-0 w-10 h-10 flex items-center justify-center rounded-full border-2 ${theme.border} ${theme.color} bg-slate-900 shadow-[0_0_10px_currentColor] mr-4 relative z-10">
            <i class="fas ${cfg.icon || theme.icon} text-lg"></i>${cfg.badge || ''}
        </div>`;
        const titleHtml = titleText
            ? `<div class="${theme.color} text-sm font-black tracking-[0.15em] uppercase mb-0.5 drop-shadow-md${cfg.titleCls ? ' ' + cfg.titleCls : ''}">${cfg.titleRaw ? _toastEscape(titleText) : titleText}</div>`
            : '';
        const bodyText = cfg.html ? (cfg.body || '') : _toastEscape(cfg.body);
        const bodyHtml = bodyText
            ? `<div class="text-sm font-medium text-slate-300 leading-snug break-words${cfg.bodyCls ? ' ' + cfg.bodyCls : ''}">${bodyText}</div>`
            : '';
        const info = `<div class="flex-1 min-w-0 relative z-10 flex flex-col justify-center">${titleHtml}${bodyHtml}${cfg.extraHtml || ''}</div>`;

        if (cfg.layout === 'col') {
            el.innerHTML = `
        <div class="flex items-center">${orb}${info}</div>
        ${actions.length ? `<div class="flex gap-2 mt-3 relative z-10 justify-end">${actions.map((a, i) => actHtml(a, i)).join('')}</div>` : ''}
    `;
        } else {
            el.innerHTML = `
        ${orb}${info}
        ${actions.length ? `<div class="flex gap-2 relative z-10 flex-shrink-0">${actions.map((a, i) => actHtml(a, i)).join('')}</div>` : ''}
        ${life > 0 && cfg.progress !== false
                    ? `<div class="toast-progress absolute bottom-0 left-0 h-1 ${theme.bg} opacity-80" style="animation: progressShrink ${life}ms linear forwards;"></div>`
                    : ''}
    `;
        }
    }

    container.appendChild(el);

    // 单行条走透明度渐变，必须先强制一次样式计算，否则首帧与目标帧合并、渐变不触发
    if (compact) {
        void el.offsetWidth;
        requestAnimationFrame(() => {
            el.classList.remove('opacity-0');
            el.classList.add('opacity-100');
        });
    }

    let closed = false;
    let timer = null, remaining = life, startedAt = 0;

    function close() {
        if (closed) return;
        closed = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (compact) {
            el.classList.remove('opacity-100');
            el.classList.add('opacity-0');
            setTimeout(() => el.remove(), 300);
        } else {
            el.classList.add('quest-toast-out');
            setTimeout(() => el.remove(), 400);
        }
    }

    function startTimer() {
        if (!remaining) return;
        startedAt = Date.now();
        timer = setTimeout(() => {
            close();
            if (typeof cfg.onExpire === 'function') cfg.onExpire();
        }, remaining);
    }

    // 重置计时：给「结果态」条子（如 UNDO 原地改写后）续一段可读时长。
    // 悬停中调用会顺带解除暂停态，与 mouseleave 后的重启口径一致。
    function renew(nextLife) {
        if (closed) return;
        if (timer) { clearTimeout(timer); timer = null; }
        remaining = _resolveToastLife(nextLife);
        el.classList.remove('toast-paused');
        startTimer();
    }

    if (life > 0) {
        startTimer();
        // 悬停暂停：进度条与计时器一起停（只停 CSS 会出现「条停住、卡照走」）
        el.addEventListener('mouseenter', () => {
            if (!timer) return;
            clearTimeout(timer); timer = null;
            remaining = Math.max(600, remaining - (Date.now() - startedAt));
            el.classList.add('toast-paused');
        });
        el.addEventListener('mouseleave', () => {
            if (closed || timer) return;
            el.classList.remove('toast-paused');
            startTimer();
        });
    }

    // 带按钮的卡可用 Esc 关闭（最上面那张）
    if (actions.length) {
        el.setAttribute('data-toast-esc', '1');
        el.tabIndex = 0;
        el.addEventListener('toast:close', close);
        _bindToastEsc();
    }

    actions.forEach((a, i) => {
        const btn = el.querySelector('[data-toast-act="' + i + '"]');
        if (!btn) return;
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            // keepOpen：点击后不自动关闭，由 onClick 自行处置
            // （撤销条结果态原地改写：UNDO → 状态文字，条子续显后自然淡出）
            if (a.keepOpen) {
                if (typeof a.onClick === 'function') a.onClick({ el: el, close: close, renew: renew });
                return;
            }
            close();
            if (typeof a.onClick === 'function') a.onClick();
        });
    });

    if (cfg.onBodyClick) {
        el.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            close();
            cfg.onBodyClick();
        });
    } else if (cfg.clickToClose) {
        el.addEventListener('click', () => close());
    }

    return { el, close, isClosed: () => closed, renew: renew };
}

// Toast通知 - 游戏任务提示风格
// 堆叠档由 type 自动决定：success/info → flash（同类顶替），error/warning → notice（最多 3 条）
// 第 4 参（可选）：
//   字符串 —— 旧签名：状态标题（仍走 TOAST_TITLES 词表校验）
//   对象   —— 双行组合：{ line1: '添加任务成功', note: '补充说明（第 3 行小字，可省）' }
//             line1 命中时第 1 行渲染为「中文短语 · 状态词」，message 本体落在第 2 行；
//             note 渲染为第 2 行下方 text-xs 小字（长补充说明的统一落点，见 TOAST_ACTION_LINES 注释）。
function showToast(message, type = 'info', customDuration = null, opts = null) {
    const extra = {};
    if (typeof opts === 'string') {
        extra.title = opts; // 旧签名兼容：自由标题仍会被词表回落
    } else if (opts && typeof opts === 'object') {
        const line1 = _resolveToastActionLine(opts, type);
        if (line1) {
            extra.titleRaw = true;
            extra.title = line1;
        }
        if (opts.note) {
            extra.extraHtml = '<div class="text-xs text-slate-400 mt-1 relative z-10">' + _toastEscape(opts.note) + '</div>';
        }
    }
    return _toast(Object.assign({
        tone: type,
        body: message,
        life: customDuration,
        stackKey: _toastProfileOfTone(type),
        clickToClose: true
    }, extra));
}

// ==================== 隐藏 iframe 打印（摘要 / 任务导出共用） ====================
// 在隐藏 iframe 中写入打印页 HTML 并调起浏览器打印，用户可在打印对话框中选择「另存为 PDF」。
// 受限浏览器（移动端等）回退到新窗口承载打印页；两种路径都带自动清理，避免残留 iframe。
function printHtmlInHiddenIframe(html, frameId, fallbackMessage) {
    let iframe = document.getElementById(frameId);
    if (iframe) iframe.remove();
    iframe = document.createElement('iframe');
    iframe.id = frameId;
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);

    const win = iframe.contentWindow;
    win.document.open();
    win.document.write(html);
    win.document.close();

    const cleanup = function () {
        setTimeout(function () { if (iframe.parentNode) iframe.remove(); }, 500);
    };
    const trigger = function () {
        try {
            win.focus();
            win.print();
            try { win.addEventListener('afterprint', cleanup, { once: true }); }
            catch (e) { setTimeout(cleanup, 60000); }
        } catch (e) {
            cleanup();
            // 移动端 / 受限浏览器回退：新窗口承载打印页
            try {
                const popup = window.open('', '_blank');
                if (popup) {
                    popup.document.open();
                    popup.document.write(html);
                    popup.document.close();
                    setTimeout(function () {
                        try { popup.focus(); popup.print(); } catch (err) { /* 用户手动打印 */ }
                    }, 300);
                    return;
                }
            } catch (err) { /* 弹窗被拦截，走下方提示 */ }
            if (fallbackMessage) showToast(fallbackMessage, 'error');
        }
    };
    if (win.document.readyState === 'complete') setTimeout(trigger, 150);
    else iframe.onload = function () { setTimeout(trigger, 150); };
    setTimeout(cleanup, 120000); // 兜底清理，避免用户取消打印后残留隐藏 iframe
}

// 带动作按钮的 Toast（精简单行版）：FR-01 撤销入口
// 设计意图：它是「可操作提示」而不是「状态播报」，视觉权重应当低于 showToast。
//   砍掉大图标 / 大写状态标题 / 倒计时条，只保留单行「文本 + 撤销按钮」，
//   内边距由 p-4 收到 px-3.5 py-2，进出场改为 0.3s 纯淡入淡出（无位移关键帧）。
// ⚠️ 不带 .quest-toast 类，所以没有切角 / 入场位移 / 扫光 / 进度条；
//    而 #toast-container 是 pointer-events-none，**必须**靠 .undo-toast 单独开启
//    pointer-events，否则整条（含 UNDO 按钮）点不动（规则见 index_offline.html）。
// ⚠️ 消息单行 truncate：超长文案（如外部订阅删除的那段说明）会被截断，这是单行设计的代价，
//    内核会给文本加原生 title 补回全文。
// 使用最低一档时长（short，随「消息显示时长」缩放），到点只关 Toast、不清撤销栈。
// 点击 UNDO：执行 undoFn()（内部完成数据回滚 + 保存 + 重渲染）→ **不弹新提示**，
//   在本条内原地改写为结果态——UNDO 按钮位置换成状态文字（已撤销 / 撤销失败），
//   并 renew('short') 续一次最短档时长后自然淡出。
//   undoFn 必须返回 _executeUndoEntry 的结果对象 { ok, reason }（见 trash.js）：
//     ok=true           成功。reason==='already-done' 表示该操作此前已被其他入口撤销过，
//                      数据确已恢复，仍按成功态展示（绿字），仅 title 补一句说明；
//     ok=false, reason  失败，reason 映射为短文案显示在正文位置：
//                        invalid    → 操作已失效
//                        exception  → 撤销时出错（异常详情进 console.error 与 title）
// 点击卡片其余区域：仅关闭（栈由 undoFn 侧自行管理，不在此清空）。
function showUndoToast(message, undoFn, opts = {}) {
    return _toast({
        variant: 'compact',
        tone: opts.type || 'info',
        body: message,
        life: 'short',
        clickToClose: true,
        actions: [{
            label: opts.actionLabel || 'UNDO',
            variant: 'primary',
            cls: 'toast-action-btn flex-shrink-0 text-xs !py-1 !px-2.5 uppercase tracking-wider',
            keepOpen: true,
            onClick: function (ctx) {
                // 结果态原地改写：UNDO 按钮 → 状态文字；失败时正文换为原因短语
                let r = null;
                try {
                    r = (typeof undoFn === 'function') ? undoFn() : null;
                } catch (e) {
                    console.error('[toast] 撤销回调执行异常：', e);
                    r = { ok: false, reason: 'exception' };
                }
                const ok = !!(r && r.ok);
                const el = (ctx && ctx.el) || null;
                if (!el) return;
                // 颜色走行内样式：Tailwind JIT 对运行时新增类有首帧延迟，
                // 左边框变色会闪一帧（历史教训见 index.html .undo-toast 注释）
                el.style.borderLeftColor = ok ? '#22c55e' : '#f59e0b';
                if (ok) {
                    _setUndoToastStatus(el, '已撤销', '#4ade80',
                        (r && r.reason === 'already-done') ? '该操作此前已撤销过' : '');
                } else {
                    const reasonText = { invalid: '操作已失效', exception: '撤销时出错' }[r && r.reason] || '撤销失败';
                    _setUndoToastStatus(el, '撤销失败', '#fbbf24', '');
                    // 失败原因写到正文位置（flex-1 比按钮位宽，truncate 前可读）
                    const msg = el.querySelector('.undo-msg');
                    if (msg) {
                        msg.textContent = reasonText;
                        msg.title = '撤销失败：' + reasonText;
                    }
                }
                // 结果态续一次最短档时长，保证「已撤销 / 撤销失败」读得完
                if (ctx && typeof ctx.renew === 'function') ctx.renew('short');
            }
        }]
    });
}

// 撤销条结果态：把 UNDO 按钮替换为纯文字状态（无交互）。
// ⚠️ 盒模型必须复刻 UNDO 按钮（padding 6px 12px + 1px 透明边框，与 .toast-btn 一致）：
//    条高由最高 flex 子元素决定，芯片若只写文字会比按钮矮一截、整条塌陷；
//    复刻盒模型后芯片与按钮等高（实测均 30px），正文截断边界也与点击前一致。
//    颜色走行内样式（防 JIT 首帧闪色）。
function _setUndoToastStatus(el, text, color, tip) {
    const btn = el.querySelector('.toast-action-btn');
    if (!btn) return;
    const span = document.createElement('span');
    span.className = 'flex-shrink-0 text-xs font-bold tracking-wider select-none';
    span.style.padding = '6px 12px';
    span.style.border = '1px solid transparent';
    span.style.color = color;
    span.textContent = text;
    if (tip) span.title = tip;
    btn.replaceWith(span);
}

// 精简单行状态条（无按钮）：与 showUndoToast 同骨架（.undo-toast 单行条），
// 省去动作按钮，只播报状态。供撤销类通知使用：
//   Ctrl+Z / 命令面板 /undo 的成功结果（tone:'success'）、空栈提示（tone:'info'）、
//   以及「撤销跳过周期 / 撤销配色编辑」等独立撤销操作的结果。
function showCompactToast(message, opts = {}) {
    return _toast({
        variant: 'compact',
        tone: opts.tone || 'info',
        body: message,
        life: opts.life || 'short',
        clickToClose: true
    });
}

// 确认卡：常驻直到用户选择；30s 未响应走 onExpire（默认 = onCancel）
// 第 4 参 opts 可选：
//   confirmLabel / cancelLabel —— 覆盖默认 YES / NO 文案；
//   html —— 正文按原始 HTML 渲染（调用方须自行 escapeHtml 动态内容），用于多行文案（<br>）；
//   onExpire —— 覆盖超时动作。⚠️ 用 hasOwnProperty 判存，传 **null 表示「超时什么都不做」**
//     （只收起卡片）；当 onCancel 具有破坏性（如丢弃未保存的修改）时必须传 null，
//     否则「用户只是走神了」会被判定成「用户选了取消」。不传则沿用 onCancel（旧行为）。
// 布局固定 layout:'col'：两个按钮排在正文下方，而不是挤在正文右侧——
//   中文动作名比 YES / NO 长得多，右侧横排会把卡片撑宽并压扁正文。
// ⚠️ 只改按钮文字与位置，不新增弹层样式——按钮仍走 .toast-btn primary / ghost 两个 variant，
//    需要中文动作名（如「应用并退出」/「直接退出」）的调用方一律复用本卡，不要另造弹层。
function showConfirmToast(message, onConfirm, onCancel, opts) {
    opts = opts || {};
    const onExpire = Object.prototype.hasOwnProperty.call(opts, 'onExpire') ? opts.onExpire : onCancel;
    return _toast({
        tone: 'info',
        icon: 'fa-question-circle',
        title: TOAST_TITLES.confirm,
        body: message,
        html: opts.html === true,
        layout: 'col',
        life: 30000,
        progress: false,
        onExpire: onExpire,
        actions: [
            { label: opts.confirmLabel || 'YES', variant: 'primary', cls: 'confirm-yes-btn', onClick: onConfirm },
            { label: opts.cancelLabel || 'NO', variant: 'ghost', cls: 'confirm-no-btn', onClick: onCancel }
        ]
    });
}

// 构造提醒Toast第2行显示文本
// 有子任务：默认清单只显示正文；非默认清单显示"清单名 | 正文"
//   正文优先取子任务模式的「详情描述」（task.description），未填写描述时回落任务名。
//   ⚠️ 描述非空时任务名就不会出现在 Toast 里了（第 1 行是服务端拼的"时间 · 子任务名"）——
//      这是用户确认过的口径：第 1 行保留子任务名，第 2 行让位给详情描述。
// 无子任务：正文取 message 里的 notes；没有 notes 时就是任务名。
// ⚠️ notes / description 现在是 Markdown 源文（受 settings.notesMarkdown 控制）：
//    提醒卡不渲染富文本，只做纯文本投影；列表保留 - / 1. / ☐☑ 与 2 空格/级缩进，
//    其余块按行保留。投影失败或关闭 Markdown 时退回原文。
//    子任务逐行列表（圆圈 + 子任务名）由 extraHtml 单独负责，本函数不碰。
// 返回 { text, full, md, hasList }：
//   text    正文（plain text）
//   full    投影后的全文，供正文 title 悬浮（可能比 text 长）
//   md      是否应用了 Markdown 投影（决定正文是否 white-space:pre-wrap）
//   hasList 投影结果是否含列表（决定 6 行截断档；普通正文仍是 2 行）
function _reminderListPrefix(task, message) {
    // 与 server.py:_list_prefix 同口径：非默认清单才有 "清单名 | " 前缀。
    // 不再用 message.split(' | ') 猜——备注/描述本身可能含 " | "。
    if (task && typeof lists !== 'undefined' && Array.isArray(lists)) {
        const list = lists.find(function (l) { return l.id === task.listId; });
        if (list && list.name && list.name !== '默认') return list.name + ' | ';
    }
    // 只有在任务不在内存里时才退回旧口径，避免误伤含 | 的备注
    if (!task && message && message.indexOf(' | ') !== -1) {
        return message.split(' | ')[0] + ' | ';
    }
    return '';
}

function buildReminderDisplayMessage(message, task, taskTitle, subtaskHtml) {
    const taskName = task ? (task.title || taskTitle) : taskTitle;
    const prefix = _reminderListPrefix(task, message);
    const markdownOn = (typeof _mdIsMarkdownOn === 'function') ? _mdIsMarkdownOn() : true;
    const canProject = markdownOn
        && typeof mdToPlainText === 'function'
        && typeof mdHasListBlocks === 'function';

    if (!subtaskHtml) {
        // 主任务：message = [清单名 | ]notes 或 [清单名 | ]任务名
        let rawBody = message;
        if (prefix) {
            if (message.indexOf(prefix) !== 0) {
                // 清单名对不上（提醒生成后清单被改名等），保守显示原文，避免误删正文
                return { text: message, full: '', md: false, hasList: false };
            }
            rawBody = message.slice(prefix.length);
        }
        if (!canProject || !rawBody.trim()) {
            return { text: message, full: '', md: false, hasList: false };
        }
        // 没有 notes 时服务端正文就是任务名：不投影，避免把任务名里的 * / # 当成 Markdown
        if (task && rawBody === taskName) {
            return { text: message, full: '', md: false, hasList: false };
        }
        const plain = mdToPlainText(rawBody);
        if (!plain) {
            // 备注只有分割线/空行等无文字内容：回落任务名，标题行逻辑会自动省略任务名
            return { text: prefix + taskName, full: '', md: false, hasList: false };
        }
        const text = prefix + plain;
        return { text: text, full: text, md: true, hasList: mdHasListBlocks(rawBody) };
    }

    // 子任务模式：正文优先取详情描述，未填写时回落任务名
    const description = (task && task.mode !== 'text') ? (task.description || '').trim() : '';
    const bodyRaw = description || taskName;
    if (canProject && description) {
        const plain = mdToPlainText(description);
        if (plain) {
            const text = prefix + plain;
            return { text: text, full: text, md: true, hasList: mdHasListBlocks(description) };
        }
        // 描述只有格式标记、没有文字：回落任务名，不把空正文塞给 Toast
        return { text: prefix + taskName, full: '', md: false, hasList: false };
    }
    return { text: prefix + bodyRaw, full: '', md: false, hasList: false };
}

// 剥掉服务端标题里的提前量时机段（「 · 30 分钟后 / · 1 小时后 / · 1 天」）。
// 该段只为系统通知栏服务（桌面通知只有一行标题，必须自带"还有多久"）；
// 应用内 Toast 的标题行要与准点提醒保持同一套规整格式，时机改由图标徽标承载。
// ⚠️ 只剥「时长」段：`09-23 09:00` 里的日期属于「任务时间」，必须保留。
// ⚠️ 提前 ≥1 天那一档服务端不带「后」（`09-23 09:00 · 1 天`），所以「后」是可选后缀。
// ⚠️ 只剥第一段（`[^·]*` 不允许跨过 ·），避免把任务名/子任务名里恰好出现的
//    「· 30 分钟后」字样一并吃掉。
function _stripAdvanceSuffix(title) {
    // 捕获组用惰性匹配，避免把「·」前的空格一起吃进 $1 而留下双空格
    return (title || '').replace(/^([^·]*?)\s*·\s*\d+\s*(?:分钟|小时|天)后?/, '$1').trim();
}

// 提前量中文全称：5 分钟 / 1 小时 / 1 天（与 server.py:_humanize_minute 同语义）
// ⚠️ 只用于徽标的 title 悬浮提示语——紧凑徽标里塞中文会把徽标撑宽，但提示语读起来要自然。
function _humanizeAdvance(minute) {
    const m = parseInt(minute, 10);
    if (!m || m <= 0) return '';
    if (m >= 1440 && m % 1440 === 0) return (m / 1440) + ' 天';
    if (m >= 60 && m % 60 === 0) return (m / 60) + ' 小时';
    return m + ' 分钟';
}

// 提前量徽标文案（原方案 A 的紧凑写法）：30′ / 1h / 1d
// ⚠️ 分钟档用 PRIME（U+2032）而不是撇号 ' / 反引号 ` / 单引号：
//    只有它是有排版语义的「分」符号，字形窄且带斜度，10px 下也不会糊成一团。
function _formatAdvanceBadge(minute) {
    const m = parseInt(minute, 10);
    if (!m || m <= 0) return '';
    if (m >= 1440 && m % 1440 === 0) return (m / 1440) + 'd';
    if (m >= 60 && m % 60 === 0) return (m / 60) + 'h';
    return m + '\u2032';
}

// 构造提醒Toast第1行
// 规则：若第2行(displayMessage)已包含任务名，则第1行只显示时间，避免重复；
//       若第2行不含任务名（如显示notes），则第1行显示"时间 任务名"
// 提前提醒标题形如 "08:30 · 30 分钟后"：先剥掉时机段 → 与准点提醒同格式（"08:30"）。
// 子任务提醒标题形如 "08:50 · 10 分钟后 · 冻结代码分支"：剥掉后为 "08:50 · 冻结代码分支"，
// 与子任务准点提醒完全一致，故含 · 时整段保留。
function buildReminderDisplayTitle(title, task, taskTitle, displayMessage) {
    const raw = _stripAdvanceSuffix(title);
    // 含 · 的标题（子任务提醒）整段显示，不做裁剪
    if (raw.includes('·')) {
        return raw;
    }
    // 任务不在内存里（提醒生成后删除等）：服务端标题已是「时间 任务名」，
    // 不要再从 body 反推任务名——body 可能是备注/Markdown，反推会把标记带进标题。
    if (!task) return raw;
    // 提取纯时间部分
    const timeMatch = raw.match(/^(\d{1,2}:\d{2})/);
    const timeOnly = timeMatch ? timeMatch[1] : raw;
    const taskName = task ? (task.title || taskTitle) : taskTitle;

    // 判断第2行是否已包含任务名
    // 子任务模式：displayMessage 为 "任务名" 或 "清单名 | 任务名"，均含任务名
    // 文本模式无notes：displayMessage 为 "任务名" 或 "清单名 | 任务名"，均含任务名
    // 文本模式有notes：displayMessage 为 "notes" 或 "清单名 | notes"，不含任务名
    const messageIncludesTaskName = displayMessage === taskName
        || (taskName && displayMessage.endsWith(' | ' + taskName));

    if (messageIncludesTaskName) {
        // 第2行已含任务名，第1行只显示时间
        return timeOnly;
    }
    // 第2行不含任务名，第1行显示"时间 任务名"
    return taskName ? `${timeOnly} ${taskName}` : timeOnly;
}

// 任务提醒Toast - 带Focus/Done/Later/OK四个按钮，不自动消失
// opts（可选）：{ subtaskId, pendingSubtasks, reminderKind, reminderMinute }
//   subtaskId 存在时进入「子任务提醒」模式：
//     - 视觉与主任务区分（蓝色 + fa-list-check）
//     - 到点的子任务在列表中高亮
//     - DONE 语义变为「勾选该子任务」而非完成整个任务
//     - 展示 5 秒窗口内同时到点的其他子任务
//   reminderKind === 'advance' 时在图标正下方（6 点钟方向）挂提前量徽标，
//   与准点提醒（无徽标）区分——标题行保持「时间 [任务名]」的规整格式，不放时机语义。
// ⚠️ 卡片由 _toast 渲染，这里只负责「算文案 + 配动作」。
//    标题行是「时间 · 对象」头部而不是状态词，故用 titleRaw 跳过方案 A 的词表校验。
// ⚠️ 第 2 行保留 .reminder-toast-body（纯 CSS，-webkit-line-clamp:2）：
//    详情描述是自由文本，不设上限时 400 字能把 Toast 撑到 534px（基线 149px）。
//    该类同时是测试脚本定位第 2 行的稳定锚点——**别用 .text-sm 定位**，
//    因为第 1 行现在也是 text-sm，querySelector 会先命中标题行。
//    Markdown 投影后追加 .reminder-toast-body-md（保留换行/缩进）；含列表时再追加
//    .reminder-toast-body-md-list，把截断放宽到 6 行；普通正文仍是 2 行。
function showReminderToast(title, message, taskId, opts = {}) {
    const subtaskId = opts.subtaskId || null;
    const pendingSubtasks = Array.isArray(opts.pendingSubtasks) ? opts.pendingSubtasks : [];
    // 提前提醒徽标文案（准点/稍后提醒为空串 → 不渲染徽标）
    const advanceBadge = opts.reminderKind === 'advance'
        ? _formatAdvanceBadge(opts.reminderMinute) : '';

    // 从message中提取任务名称（格式可能是"清单名 | 任务名"或纯任务名）
    const taskTitle = message.includes(' | ') ? message.split(' | ').pop() : message;

    // 查找任务以获取子任务信息
    const task = (typeof tasks !== 'undefined') ? tasks.find(t => t.id === taskId) : null;
    // 子任务逐行展示（深色背景模式），到点的子任务高亮
    const subtaskHtml = task ? renderSubtaskListDisplay(task, 'dark', subtaskId) : '';

    // 第2行：根据子任务情况构造显示文本（需先计算，供第1行判断是否显示任务名）
    const display = buildReminderDisplayMessage(message, task, taskTitle, subtaskHtml);
    const displayMessage = display.text;

    // 第1行：若第2行已含任务名则只显示时间，否则显示"时间 任务名"
    const displayTitle = buildReminderDisplayTitle(title, task, taskTitle, displayMessage);

    // 同时到点的其他子任务（聚合提示，避免多条 Toast 糊满屏幕）
    const pendingHtml = (subtaskId && pendingSubtasks.length)
        ? `<div class="text-xs text-slate-400 mt-1 relative z-10">另有 ${pendingSubtasks.length} 个子任务同时到点：${escapeHtml(pendingSubtasks.join('、'))}</div>`
        : '';
    const badgeHtml = advanceBadge
        ? `<span class="reminder-advance-badge" title="提前 ${escapeHtml(_humanizeAdvance(opts.reminderMinute))}提醒">${escapeHtml(advanceBadge)}</span>`
        : '';

    // 点击卡片非按钮区域：关闭 Toast 并打开任务详情栏
    const openDetail = function () {
        if (!taskId) return;
        // 若处于番茄专注页面或其他非默认视图，先切换回默认视图
        const pomodoroPage = document.getElementById('pomodoro-page');
        const fromPomodoro = !!(pomodoroPage && !pomodoroPage.classList.contains('hidden')
            && typeof closePomodoroPage === 'function');
        if (fromPomodoro) {
            // 把「要打开哪个任务」交给 closePomodoroPage 统一处理（在退出动画结束后打开）。
            // 旧写法 closePomodoroPage() + setTimeout(openTaskDetailPanel(taskId), 0) 有竞态：
            // closePomodoroPage 自己会恢复「专注关联任务 / 进入番茄页前的任务」详情，
            // 开启界面交互动效时恢复发生在退出动画之后，必然把这里的提醒任务覆盖掉。
            closePomodoroPage({ detailTaskId: taskId });
        }
        // 确保处于默认任务视图
        if (typeof currentView !== 'undefined' && currentView !== 'task') {
            if (typeof switchToTaskView === 'function') {
                switchToTaskView();
            } else {
                currentView = 'task';
                if (typeof renderView === 'function') renderView();
                if (typeof updateSidebarHighlight === 'function') updateSidebarHighlight();
            }
        }
        if (!fromPomodoro && typeof openTaskDetailPanel === 'function') {
            // 等待视图切换渲染完成后再打开详情面板
            setTimeout(() => openTaskDetailPanel(taskId), 0);
        }
    };

    const bodyCls = 'reminder-toast-body'
        + (display.md ? ' reminder-toast-body-md' : '')
        + (display.hasList ? ' reminder-toast-body-md-list' : '');

    const toast = _toast({
        layout: 'col',
        tone: subtaskId ? 'reminder-subtask' : 'reminder',
        titleRaw: true,
        title: displayTitle,
        titleCls: 'truncate',
        body: displayMessage,
        bodyCls: bodyCls,
        extraHtml: subtaskHtml + pendingHtml,
        badge: badgeHtml,
        life: 0,
        onBodyClick: openDetail,
        actions: [
            {
                // Focus: 开始/切换番茄专注（fa6b351 配色：绿色）
                label: 'FOCUS', variant: 'success', cls: 'reminder-focus-btn',
                onClick: function () {
                    if (taskId && typeof startPomodoroForTask === 'function') {
                        startPomodoroForTask(taskId);
                    }
                }
            },
            {
                // Done: 主任务提醒 → 标记任务完成；子任务提醒 → 勾选该子任务
                // （子任务场景下若沿用"完成整个任务"会造成误操作，语义必须区分）
                // fa6b351 配色：琥珀色（新增 .toast-btn-amber）
                label: 'DONE', variant: 'amber', cls: 'reminder-done-btn',
                onClick: function () {
                    if (!taskId) return;
                    if (subtaskId) {
                        if (typeof toggleSubtaskComplete === 'function') {
                            const t = (typeof tasks !== 'undefined') ? tasks.find(x => x.id === taskId) : null;
                            const st = t ? (t.subtasks || []).find(x => x.id === subtaskId) : null;
                            if (st && !st.completed) {
                                // 显式传 taskId：提醒弹出时详情面板可能未打开或显示别的任务
                                toggleSubtaskComplete(subtaskId, true, taskId);
                            }
                        }
                        return;
                    }
                    if (typeof toggleTaskComplete === 'function') {
                        const t = (typeof tasks !== 'undefined') ? tasks.find(x => x.id === taskId) : null;
                        if (t && !t.completed) toggleTaskComplete(taskId);
                    }
                }
            },
            {
                // Later: 稍后提醒（子任务场景下延迟的是该子任务）
                // fa6b351 配色：青色（primary）——四按钮各一色，不复用 FOCUS 的绿色
                label: 'LATER', variant: 'primary', cls: 'reminder-later-btn',
                onClick: function () {
                    if (!taskId) return;
                    const delayMinutes = (typeof settings !== 'undefined' && settings.snoozeDelay) ? settings.snoozeDelay : 15;
                    const payload = { taskId: taskId, delayMinutes: delayMinutes };
                    if (subtaskId) payload.subtaskId = subtaskId;
                    fetch('/api/reminder/snooze', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    }).catch(err => console.error('Snooze error:', err));
                    if (typeof showToast === 'function') {
                        const snoozeTask = (typeof tasks !== 'undefined') ? tasks.find(t => t.id === taskId) : null;
                        const snoozeMsg = snoozeTask ? buildTaskToastMessage(snoozeTask) : taskTitle;
                        // 双行：第 1 行时机（N 分钟后再次提醒），第 2 行任务对象（标题（任务时间））
                        showToast(snoozeMsg, 'info', null, { line1: delayMinutes + ' 分钟后再次提醒' });
                    }
                }
            },
            {
                // OK: 仅关闭（内核已负责关闭）
                label: 'OK', variant: 'ghost', cls: 'reminder-ok-btn',
                onClick: function () { }
            }
        ]
    });

    // 正文被 CSS 截断时，用原生 tooltip 补回投影后的全文（纯文本，不再带 Markdown 标记）
    if (toast && display.full) {
        const bodyEl = toast.el.querySelector('.reminder-toast-body');
        if (bodyEl) {
            bodyEl.title = display.full.length > 500
                ? display.full.slice(0, 499) + '…'
                : display.full;
        }
    }
    return toast;
}

let _browserNotificationPermission = 'default';

function requestNotificationPermission() {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'granted') {
        _browserNotificationPermission = 'granted';
    } else if (Notification.permission !== 'denied') {
        Notification.requestPermission().then(perm => {
            _browserNotificationPermission = perm;
        });
    } else {
        _browserNotificationPermission = Notification.permission;
    }
}


// type 由调用方按语义指定（如「专注完成」→ success、「系统休眠检测」→ warning），
// 应用内双行化：第 1 行 = 通知标题（自由文本，不进短语词表），第 2 行 = 正文。
// 桌面系统通知仍用原标题 + 正文两段（sendBackendNotification 不变）。
function showInAppNotification(title, body, type = 'info') {
    if (typeof sendBackendNotification === 'function') {
        sendBackendNotification(title, body);
    }
    if (!document.hidden) {
        showToast(body, type, 'long', { line1: title, line1Check: false });
        // 页面可见时已直接显示Toast，标记该通知为已展示，避免checkBrowserNotifications重复弹出
        // 键格式与 _notifKey 保持一致（末尾空 subtaskId）
        _displayedNotificationKeys.add(title + ':' + body + ':');
    }
}

// 记录已直接展示过的通知，避免checkBrowserNotifications重复弹出
let _displayedNotificationKeys = new Set();

// 页面不可见时缓存的通知，等页面可见时再显示
let _pendingDisplayNotifs = [];

function _displayNotification(n) {
    if (n.taskId) {
        showReminderToast(n.title || 'REMINDER', n.body || '', n.taskId, {
            subtaskId: n.subtaskId || null,
            reminderKind: n.reminderKind || null,
            reminderMinute: n.reminderMinute || 0
        });
    } else {
        showToast(n.body, 'info', 'long', { line1: n.title, line1Check: false });
    }
}

// 通知去重键：加入 subtaskId，避免同一任务同一时刻的多个子任务通知被误判为重复而丢弃
function _notifKey(n) {
    return (n.title || '') + ':' + (n.body || '') + ':' + (n.subtaskId || '');
}

// 取子任务文本（用于聚合提示）
function _subtaskTextOf(taskId, subtaskId) {
    if (typeof tasks === 'undefined') return '';
    const task = tasks.find(t => t.id === taskId);
    if (!task) return '';
    const st = (task.subtasks || []).find(s => s.id === subtaskId);
    return st ? (st.text || '') : '';
}

// 批量展示通知：同一主任务的多个子任务提醒聚合为一个 Toast，避免刷屏
function _displayNotificationBatch(notifs) {
    const subtaskGroups = new Map(); // taskId -> [notif, ...]
    notifs.forEach(n => {
        if (n.taskId && n.subtaskId) {
            if (!subtaskGroups.has(n.taskId)) subtaskGroups.set(n.taskId, []);
            subtaskGroups.get(n.taskId).push(n);
        } else {
            _displayNotification(n);
        }
    });
    subtaskGroups.forEach((group, taskId) => {
        const first = group[0];
        const pendingSubtasks = group.slice(1)
            .map(n => _subtaskTextOf(taskId, n.subtaskId))
            .filter(t => t);
        showReminderToast(first.title || 'REMINDER', first.body || '', taskId, {
            subtaskId: first.subtaskId,
            pendingSubtasks,
            reminderKind: first.reminderKind || null,
            reminderMinute: first.reminderMinute || 0
        });
    });
}

function checkBrowserNotifications() {
    fetch('/api/notifications').then(r => r.json()).then(notifs => {
        if (!notifs || notifs.length === 0) return;
        const fresh = [];
        notifs.forEach(n => {
            const key = _notifKey(n);
            if (_displayedNotificationKeys.has(key)) {
                // 已直接展示过，跳过
                _displayedNotificationKeys.delete(key);
                return;
            }
            // 番茄阶段通知覆盖：新通知到达时清除同类的缓存旧通知
            // 确保用户切回页面时只看到最新阶段的状态（如休息结束覆盖专注完成）
            if (n.category === 'pomodoro') {
                _pendingDisplayNotifs = _pendingDisplayNotifs.filter(pn => pn.category !== 'pomodoro');
            }
            if (!document.hidden) {
                fresh.push(n);
            } else {
                // 页面不可见时缓存通知，等页面可见时再显示
                _pendingDisplayNotifs.push(n);
            }
        });
        if (fresh.length) _displayNotificationBatch(fresh);
    }).catch(err => {
        console.error('Check notifications error:', err);
    });
}

// 页面变为可见时，显示缓存的通知
function flushPendingNotifications() {
    const notifs = _pendingDisplayNotifs.slice();
    _pendingDisplayNotifs = [];
    const fresh = [];
    notifs.forEach(n => {
        const key = _notifKey(n);
        if (_displayedNotificationKeys.has(key)) {
            _displayedNotificationKeys.delete(key);
            return;
        }
        fresh.push(n);
    });
    if (fresh.length) _displayNotificationBatch(fresh);
}

let bgImageBrightness = 0.5;
function analyzeBgImageBrightness() {
    const src = _getEffectiveBgImageSrc();
    if (!src) {
        bgImageBrightness = 0.5;
        updateBgTextAdaptation();
        return;
    }
    const img = new Image();
    if (!src.startsWith('data:')) {
        img.crossOrigin = 'anonymous';
    }
    img.onload = function() {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        const sampleSize = 50;
        canvas.width = sampleSize;
        canvas.height = sampleSize;
        ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
        try {
            const data = ctx.getImageData(0, 0, sampleSize, sampleSize).data;
            let totalBrightness = 0;
            const pixelCount = data.length / 4;
            for (let i = 0; i < data.length; i += 4) {
                totalBrightness += (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255;
            }
            bgImageBrightness = totalBrightness / pixelCount;
        } catch (e) {
            bgImageBrightness = 0.5;
        }
        updateBgTextAdaptation();
        renderView();
    };
    img.onerror = function() {
        bgImageBrightness = 0.5;
        updateBgTextAdaptation();
    };
    img.src = src;
}

function isDarkMode() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
}

function shouldUseLightText() {
    if (isDarkMode()) return true;
    if (typeof _getEffectiveBgImageSrc === 'function' && _getEffectiveBgImageSrc() && bgImageBrightness < 0.45) return true;
    return false;
}


// 获取优先级显示模式（含旧数据兼容）
// 'bg'=任务底色 / 'checkbox'=复选框边框(默认) / 'bar'=左侧色条 / 'none'=不显示
function getPriorityDisplayMode() {
    if (settings && settings.priorityDisplayMode) return settings.priorityDisplayMode;
    // 向后兼容旧布尔值 priorityTaskBg
    if (settings && settings.priorityTaskBg === false) return 'none';
    if (settings && settings.priorityTaskBg === true) return 'bg';
    return 'checkbox';
}

// 获取任务的四象限颜色类
// opts.forceBg=true 时强制使用优先级底色（供计划面板等不响应模式的视图使用）
function getQuadrantColorClass(task, opts) {
    const isDark = isDarkMode();
    // 有无背景图按「当前生效背景」判断（轮播模式取轮播图，单张模式取 settings.bgImage），
    // 避免轮播模式下误走无图分支导致浅色模式卡片使用不透明 bg-gray-50
    const hasBg = (typeof _getEffectiveBgImageSrc === 'function')
        ? !!_getEffectiveBgImageSrc()
        : !!settings.bgImage;
    // 底色仅在 'bg' 模式启用；forceBg 可强制开启（计划面板等保持现状的视图）
    const usePriority = (opts && opts.forceBg) || getPriorityDisplayMode() === 'bg';
    // 有背景图时，中性底色跟随图片明暗（复用 shouldUseLightText 的亮度分析），
    // 暗图用深色叠加、亮图用浅色叠加，避免固定浅灰在暗图上发雾、与自适应文字错配。
    const neutralBg = hasBg
        ? (shouldUseLightText() ? 'bg-black/25' : 'bg-white/25')
        : (isDark ? 'bg-gray-700/30' : 'bg-gray-50');
    if (task.important && task.urgent) {
        if (hasBg) return { bg: usePriority ? 'bg-red-500/25' : neutralBg, border: 'border-l-red-400', dot: 'bg-red-400', light: '#fee2e2' };
        return isDark
            ? { bg: usePriority ? 'bg-red-900/20' : neutralBg, border: 'border-l-red-400', dot: 'bg-red-400', light: '#7f1d1d' }
            : { bg: usePriority ? 'bg-red-50' : neutralBg, border: 'border-l-red-400', dot: 'bg-red-400', light: '#fee2e2' };
    } else if (task.important && !task.urgent) {
        if (hasBg) return { bg: usePriority ? 'bg-blue-500/25' : neutralBg, border: 'border-l-blue-400', dot: 'bg-blue-400', light: '#dbeafe' };
        return isDark
            ? { bg: usePriority ? 'bg-blue-900/20' : neutralBg, border: 'border-l-blue-400', dot: 'bg-blue-400', light: '#1e3a5f' }
            : { bg: usePriority ? 'bg-blue-50' : neutralBg, border: 'border-l-blue-400', dot: 'bg-blue-400', light: '#dbeafe' };
    } else if (!task.important && task.urgent) {
        if (hasBg) return { bg: usePriority ? 'bg-amber-500/25' : neutralBg, border: 'border-l-amber-400', dot: 'bg-amber-400', light: '#fef9c3' };
        return isDark
            ? { bg: usePriority ? 'bg-yellow-900/20' : neutralBg, border: 'border-l-yellow-400', dot: 'bg-yellow-400', light: '#713f12' }
            : { bg: usePriority ? 'bg-yellow-50' : neutralBg, border: 'border-l-yellow-400', dot: 'bg-yellow-400', light: '#fef9c3' };
    } else {
        // 不重要不紧急：始终用中性底色，与复选框边框/左侧色条/不显示模式保持一致（不按优先级单独上灰底）
        if (hasBg) return { bg: neutralBg, border: 'border-l-slate-400', dot: 'bg-slate-400', light: '#f3f4f6' };
        return isDark
            ? { bg: neutralBg, border: 'border-l-gray-400', dot: 'bg-gray-400', light: '#374151' }
            : { bg: neutralBg, border: 'border-l-gray-400', dot: 'bg-gray-400', light: '#f3f4f6' };
    }
}

// 统一获取任务复选框边框类（未完成态）
// 'checkbox' 模式按优先级着色；其他模式回退主题色
function getTaskCheckboxClass(task) {
    if (getPriorityDisplayMode() !== 'checkbox') {
        return 'border-accent hover:border-accent-hover';
    }
    if (task.important && task.urgent)
        return 'priority-border-red';
    if (task.important && !task.urgent)
        return 'priority-border-blue';
    if (!task.important && task.urgent)
        return 'priority-border-yellow';
    return 'priority-border-gray';
}

// 统一渲染任务勾选框（各视图共享）
// opts: {
//   taskId:     string           - 勾选回调参数（缺省时渲染为静态 div，无点击行为，用于归档列表等只读场景）
//   iconSize:   'text-xs'|'text-[10px]' - 对勾图标尺寸（默认 text-[10px]，与看板/周月视图统一）
//   boxClass:   'w-5 h-5'        - 勾选框尺寸类（默认 w-5 h-5；月/周视图等紧凑场景用 w-4 h-4）
//   draggable:  false            - 看板场景需显式 draggable="false" 防止拖拽冒泡
//   title:      '标记完成'        - 悬浮提示
//   extraClass: string           - 附加类（如看板的 flex-shrink-0、番茄页的 mt-1）
// }
function renderTaskCheckbox(task, opts = {}) {
    const {
        taskId = null,
        iconSize = 'text-[10px]',
        boxClass = 'w-5 h-5',
        draggable = false,
        title = '标记完成',
        extraClass = ''
    } = opts;
    const colorClass = task.completed ? 'bg-gray-400 border-gray-400 text-white' : getTaskCheckboxClass(task);
    const icon = task.completed ? `<i class="fas fa-check ${iconSize}"></i>` : '';
    // 无 taskId：只读静态展示（div）；有 taskId：可点击按钮
    if (taskId === null) {
        return `<div class="${boxClass} rounded-full border-2 flex items-center justify-center ${extraClass} ${colorClass}">${icon}</div>`;
    }
    return `<button onclick="event.stopPropagation(); toggleTaskComplete('${taskId}')" draggable="${draggable}" title="${title}" class="${boxClass} rounded-full border-2 flex items-center justify-center ${extraClass} transition ${colorClass}">${icon}</button>`;
}

// 统一渲染任务进度圆环 SVG（各视图徽标 + 详情面板共用）
// 圆环描边用 currentColor，自动继承调用处的主题强调色与深浅色；0% 仅显示轨道环
// opts: { size: number - 边长 px（默认 16）, className: string - 附加类（颜色类等） }
function renderTaskProgressRing(progress, opts = {}) {
    const { size = 16, className = '' } = opts;
    const p = Math.max(0, Math.min(100, Number(progress) || 0));
    const r = 5.5;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - p / 100);
    const progressCircle = p > 0
        ? `<circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" stroke-linecap="round" transform="rotate(-90 8 8)"></circle>`
        : '';
    return `<svg class="flex-shrink-0 ${className}" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true">` +
        `<circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="2.2"></circle>` +
        progressCircle +
        `</svg>`;
}

// 统一渲染任务进度徽标（各视图共享）：圆环进度图标 + 百分比文字
// opts: { iconClass: string - 圆环颜色类, extraClass: string - 外层附加类, size: number }
function renderTaskProgressBadge(progress, opts = {}) {
    const { iconClass = '', extraClass = '', size = 16 } = opts;
    const p = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
    if (p <= 0) return '';
    return `<span class="flex items-center gap-1 ${extraClass}" title="进度 ${p}%">${renderTaskProgressRing(p, { size, className: iconClass })}<span>${p}%</span></span>`;
}

// 统一获取左侧色条颜色（hex）
// 'bar' 模式按优先级着色；其他模式回退 fallbackColor（清单色）
function getTaskBarColor(task, fallbackColor) {
    if (getPriorityDisplayMode() !== 'bar') return fallbackColor;
    if (!task) return fallbackColor;
    if (task.important && task.urgent) return '#ef4444';
    if (task.important && !task.urgent) return '#3b82f6';
    if (!task.important && task.urgent) return '#eab308';
    return '#9ca3af';
}

// ==================== 外部日历订阅任务工具（共享层，双入口生效）====================
// 详见《外部日历订阅同步需求说明书.md》3.3 / 4.1 / 附录 A-1
const _CAL_SUB_COLOR_HEX = {
    blue: '#3b82f6', green: '#10b981', red: '#ef4444', purple: '#8b5cf6',
    orange: '#f59e0b', teal: '#14b8a6', pink: '#ec4899', gray: '#9ca3af'
};

function isExternalTask(task) {
    return !!(task && task.extSourceId);
}

// 外部任务色条色（订阅色）；非外部任务返回 fallbackColor
function _extTaskBarColor(task, fallbackColor) {
    if (!isExternalTask(task)) return fallbackColor;
    return (typeof getCalendarSubscriptionColorHex === 'function')
        ? getCalendarSubscriptionColorHex(task.extSourceId)
        : fallbackColor;
}

// 外部任务标题前图标 HTML（fa-calendar-day 染订阅色）；非外部任务返回空串
function _extTaskIconHtml(task) {
    if (!isExternalTask(task)) return '';
    const hex = (typeof getCalendarSubscriptionColorHex === 'function')
        ? getCalendarSubscriptionColorHex(task.extSourceId)
        : '#9ca3af';
    const name = (typeof getCalendarSubscriptionName === 'function')
        ? getCalendarSubscriptionName(task.extSourceId)
        : '外部日历';
    return `<i class="fas fa-calendar-day text-xs mr-1 flex-shrink-0" style="color:${hex}" title="来自 ${escapeHtml(name)}"></i>`;
}

// 离线版「显示外部日历」关闭时，视图数据管线须过滤外部任务；在线版始终显示（见 DEFAULT_SETTINGS 注释）
function shouldHideExternalTasks() {
    return window._WEB_VERSION !== 'online' && !!(settings && settings.showExternalCalendars === false);
}

// 清单级判定：订阅专属清单（带 extSourceId 标记）在各清单入口（侧边栏/下拉/看板列等）始终隐藏，
// 订阅入口由"外部日历"分组统一承载，避免同一订阅源在"清单"分组中重复出现
function shouldHideExternalList(list) {
    return !!(list && list.extSourceId);
}


function getCalendarSubscription(id) {
    if (!settings || !Array.isArray(settings.calendarSubscriptions)) return null;
    return settings.calendarSubscriptions.find(function (s) { return s.id === id; }) || null;
}

function getCalendarSubscriptionColorHex(id) {
    const sub = getCalendarSubscription(id);
    if (!sub) return '#9ca3af';
    return _CAL_SUB_COLOR_HEX[sub.color] || sub.color || '#3b82f6';
}

function getCalendarSubscriptionName(id) {
    const sub = getCalendarSubscription(id);
    return (sub && sub.name) || '外部日历';
}

// 删除外部任务时写黑名单（详见 3.3.3 / 附录 A-2）；由共享层 deleteTask 调用
function recordExternalTaskDeletion(task) {
    if (!task || !task.extSourceId || !task.extEventUid) return;
    if (!settings || !Array.isArray(settings.calendarSubscriptions)) return;
    const sub = settings.calendarSubscriptions.find(function (s) { return s.id === task.extSourceId; });
    if (!sub) return;
    if (!Array.isArray(sub.extDeletedUids)) sub.extDeletedUids = [];
    // 去重：兼容旧字符串格式和新对象格式
    const exists = sub.extDeletedUids.some(function (d) {
        const uid = typeof d === 'string' ? d : (d && d.uid);
        return uid === task.extEventUid;
    });
    if (!exists) {
        // 存对象快照（标题/时间/删除时刻），供展示浮层使用
        sub.extDeletedUids.push({
            uid: task.extEventUid,
            title: task.title || '',
            startTime: task.startTime || '',
            deletedAt: new Date().toISOString()
        });
    }
}

// 撤销外部订阅任务的删除（FR-01，V1-7）：把黑名单记录移除，使下次同步允许该 UID 重建。
// 与 recordExternalTaskDeletion 对称，仅由撤销栈调用。
function removeExternalTaskDeletion(task) {
    if (!task || !task.extSourceId || !task.extEventUid) return;
    if (!settings || !Array.isArray(settings.calendarSubscriptions)) return;
    const sub = settings.calendarSubscriptions.find(function (s) { return s.id === task.extSourceId; });
    if (!sub || !Array.isArray(sub.extDeletedUids)) return;
    sub.extDeletedUids = sub.extDeletedUids.filter(function (d) {
        const uid = typeof d === 'string' ? d : (d && d.uid);
        return uid !== task.extEventUid;
    });
}

// 工具函数
// filterTasks：单次遍历合并所有条件，避免链式 .filter() 重复扫描与中间数组分配。
// 取得某文件夹的全部子孙清单 id（递归，含嵌套文件夹），用于按文件夹筛选其下所有任务。
// 仅纳入未归档清单；嵌套子文件夹本身不持有任务，但其子清单需一并计入。
function getDescendantListIds(folderId) {
    const acc = new Set();
    const stack = [folderId];
    while (stack.length) {
        const pid = stack.pop();
        for (let i = 0; i < lists.length; i++) {
            const l = lists[i];
            if (!l.archived && l.parentId === pid) {
                acc.add(l.id);
                if (l.isFolder) stack.push(l.id);
            }
        }
    }
    return acc;
}

// ==================== 清单集（清单文件夹）选择解析 ====================
// 过滤器 / 摘要共用：清单集是 isFolder 节点，选中后按 folderId 动态展开其全部叶子清单。
// 约定：folderIds 存清单集引用，listIds 存显式叶子；两者并集构成最终清单范围。

// ancestorId 是否为 nodeId 的祖先（含间接）；nodeId 可以是清单或清单集
function isListAncestor(ancestorId, nodeId) {
    if (!ancestorId || !nodeId || ancestorId === nodeId) return false;
    let cur = (lists || []).find(l => l.id === nodeId);
    const guard = new Set();
    while (cur && cur.parentId && !guard.has(cur.id)) {
        guard.add(cur.id);
        if (cur.parentId === ancestorId) return true;
        cur = (lists || []).find(l => l.id === cur.parentId);
    }
    return false;
}

// 当前可见的叶子清单（未归档、非清单集、非外部订阅专属清单）
function getVisibleLeafLists() {
    return (lists || []).filter(l => l && !l.archived && !l.isFolder && !shouldHideExternalList(l));
}

// 清单集完整路径（用于重名消歧与 tooltip）
function getListFolderPath(folderId) {
    const names = [];
    const guard = new Set();
    let cur = (lists || []).find(l => l.id === folderId);
    while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        names.unshift(cur.name || '未命名清单集');
        cur = cur.parentId ? (lists || []).find(l => l.id === cur.parentId) : null;
    }
    return names.join(' / ');
}

// 顶部清单集栏数据：可见叶子 / 有可见叶子的清单集（按 lists 先序，含嵌套）/ 独立清单叶子 id
// 缓存按清单树签名失效：过滤器栏、计数、重置等会多次调用，避免重复 O(文件夹 × 清单) 遍历
let _listSetDefsCache = null;
let _listSetDefsCacheSig = '';

function _listSetDefsSignature() {
    return (lists || []).map(l => [
        l.id || '',
        l.parentId || '',
        l.isFolder ? '1' : '0',
        l.archived ? '1' : '0',
        l.name || '',
        l.color || '',
        l.extSourceId ? '1' : '0'
    ].join(':')).join('|');
}

function buildListSetDefs() {
    const sig = _listSetDefsSignature();
    if (_listSetDefsCache && sig === _listSetDefsCacheSig) return _listSetDefsCache;

    const leaves = getVisibleLeafLists();
    const folders = [];
    (lists || []).forEach(l => {
        if (!l || !l.isFolder || l.archived || shouldHideExternalList(l)) return;
        const desc = getDescendantListIds(l.id);
        const leafIds = [];
        leaves.forEach(leaf => { if (desc.has(leaf.id)) leafIds.push(leaf.id); });
        if (!leafIds.length) return;
        folders.push({
            id: l.id,
            name: l.name || '未命名清单集',
            path: getListFolderPath(l.id),
            leafIds: leafIds
        });
    });
    const ungrouped = leaves
        .filter(l => !l.parentId || !(lists || []).some(p => p.id === l.parentId))
        .map(l => l.id);
    _listSetDefsCacheSig = sig;
    _listSetDefsCache = { leaves: leaves, folders: folders, ungrouped: ungrouped };
    return _listSetDefsCache;
}

// 是否配置了清单范围条件（listIds 或 folderIds 任一非空）
function hasListFilterCondition(c) {
    return !!c && (((Array.isArray(c.listIds) && c.listIds.length > 0)) ||
        ((Array.isArray(c.folderIds) && c.folderIds.length > 0)));
}

// 解析最终清单范围：显式叶子 ∪ 清单集全部后代叶子；自动排除归档 / 隐藏清单
function resolveListSelectionSet(c, defs) {
    const out = new Set();
    if (!c) return out;
    const d = defs || buildListSetDefs();
    const leafIdSet = new Set(d.leaves.map(l => l.id));
    const folderMap = new Map(d.folders.map(f => [f.id, f]));
    (Array.isArray(c.listIds) ? c.listIds : []).forEach(id => {
        if (leafIdSet.has(id)) out.add(id);
    });
    (Array.isArray(c.folderIds) ? c.folderIds : []).forEach(fid => {
        const def = folderMap.get(fid);
        if (def) def.leafIds.forEach(id => out.add(id));
    });
    return out;
}

// 归一化选择状态（state: { listIds:Set, folderIds:Set }）
// - 清单集引用只保留最顶层，去掉被其它已选清单集覆盖的后代引用
// - 显式叶子去掉已被已选清单集覆盖的项
// - dropInvalid=true 时丢弃失效 id；过滤器保留失效 id，避免保存后条件被意外放宽
function normalizeListSelectionState(state, opts) {
    if (!state) return state;
    const dropInvalid = !!(opts && opts.dropInvalid);
    const defs = buildListSetDefs();
    const leafIdSet = new Set(defs.leaves.map(l => l.id));
    const folderMap = new Map(defs.folders.map(f => [f.id, f]));

    let folderIds = Array.from(state.folderIds || []);
    let listIds = Array.from(state.listIds || []);

    if (dropInvalid) {
        folderIds = folderIds.filter(id => folderMap.has(id));
        listIds = listIds.filter(id => leafIdSet.has(id));
    }

    folderIds = folderIds.filter(id => {
        if (!folderMap.has(id)) return true;
        return !folderIds.some(other =>
            other !== id && folderMap.has(other) && isListAncestor(other, id));
    });

    const covered = new Set();
    folderIds.forEach(fid => {
        const def = folderMap.get(fid);
        if (def) def.leafIds.forEach(id => covered.add(id));
    });
    listIds = listIds.filter(id => !covered.has(id));

    // 原地更新 Set，保证调用方持有的引用（过滤器 _filterConfigPicks）同步生效
    if (state.folderIds instanceof Set) {
        state.folderIds.clear();
        folderIds.forEach(id => state.folderIds.add(id));
    } else {
        state.folderIds = new Set(folderIds);
    }
    if (state.listIds instanceof Set) {
        state.listIds.clear();
        listIds.forEach(id => state.listIds.add(id));
    } else {
        state.listIds = new Set(listIds);
    }
    return state;
}

// 某叶子是否已在当前选择中（显式选中，或被某个已选清单集覆盖）
function listSelectionHasLeaf(state, leafId) {
    if (!state || !leafId) return false;
    if (state.listIds && state.listIds.has(leafId)) return true;
    if (!state.folderIds || !state.folderIds.size) return false;
    for (const fid of state.folderIds) {
        if (isListAncestor(fid, leafId)) return true;
    }
    return false;
}

// 覆盖 node 的已选清单集（归一化后最多一个）
function getSelectedListAncestorFolder(state, nodeId) {
    if (!state || !state.folderIds || !state.folderIds.size || !nodeId) return null;
    for (const fid of state.folderIds) {
        if (isListAncestor(fid, nodeId)) return fid;
    }
    return null;
}

// 清单集勾选态：none / some / all
function getFolderSelectionState(state, folderId, defs) {
    const d = defs || buildListSetDefs();
    const def = d.folders.find(f => f.id === folderId);
    if (!def || !def.leafIds.length) return { state: 'none', selected: 0, total: 0 };
    let selected = 0;
    def.leafIds.forEach(id => { if (listSelectionHasLeaf(state, id)) selected++; });
    return {
        state: selected === 0 ? 'none' : (selected === def.leafIds.length ? 'all' : 'some'),
        selected: selected,
        total: def.leafIds.length
    };
}

// 整组勾选 / 取消。取消被上层清单集覆盖的嵌套清单集时，降级为「上层其余叶子」的显式子集。
function toggleListSelectionFolder(state, folderId) {
    if (!state) return false;
    const defs = buildListSetDefs();
    const def = defs.folders.find(f => f.id === folderId);
    if (!def) return false;
    const info = getFolderSelectionState(state, folderId, defs);

    if (info.state !== 'all') {
        state.folderIds.add(folderId);
        def.leafIds.forEach(id => state.listIds.delete(id));
        Array.from(state.folderIds).forEach(fid => {
            if (fid !== folderId && isListAncestor(folderId, fid)) state.folderIds.delete(fid);
        });
    } else {
        const ancestor = getSelectedListAncestorFolder(state, folderId);
        if (ancestor) {
            const ancDef = defs.folders.find(f => f.id === ancestor);
            state.folderIds.delete(ancestor);
            if (ancDef) {
                ancDef.leafIds.forEach(id => {
                    if (!isListAncestor(folderId, id)) state.listIds.add(id);
                });
            }
            Array.from(state.folderIds).forEach(fid => {
                if (isListAncestor(ancestor, fid)) state.folderIds.delete(fid);
            });
        } else {
            state.folderIds.delete(folderId);
            def.leafIds.forEach(id => state.listIds.delete(id));
            Array.from(state.folderIds).forEach(fid => {
                if (isListAncestor(folderId, fid)) state.folderIds.delete(fid);
            });
        }
    }
    normalizeListSelectionState(state);
    return true;
}

// 单个清单勾选 / 取消；若被已选清单集覆盖，取消时按「整组减一项」降级为显式子集
function toggleListSelectionLeaf(state, leafId) {
    if (!state) return false;
    const defs = buildListSetDefs();
    if (!defs.leaves.some(l => l.id === leafId)) return false;

    if (listSelectionHasLeaf(state, leafId)) {
        const ancestor = getSelectedListAncestorFolder(state, leafId);
        if (ancestor) {
            const ancDef = defs.folders.find(f => f.id === ancestor);
            state.folderIds.delete(ancestor);
            if (ancDef) {
                ancDef.leafIds.forEach(id => {
                    if (id !== leafId) state.listIds.add(id);
                });
            }
            Array.from(state.folderIds).forEach(fid => {
                if (isListAncestor(ancestor, fid)) state.folderIds.delete(fid);
            });
        } else {
            state.listIds.delete(leafId);
        }
    } else {
        state.listIds.add(leafId);
    }
    normalizeListSelectionState(state);
    return true;
}

// 顶部清单集栏 HTML（过滤器与摘要共用）
function buildListSetChipsHtml(state, activeScope) {
    const defs = buildListSetDefs();
    // 没有清单集时不显示顶部范围栏，保持原有平铺清单体验
    if (!defs.folders.length) return '';
    const scope = (activeScope === '__all__' || activeScope === '__ungrouped__' ||
        defs.folders.some(f => f.id === activeScope)) ? activeScope : '__all__';
    const nameCounts = {};
    defs.folders.forEach(f => { nameCounts[f.name] = (nameCounts[f.name] || 0) + 1; });
    const parts = [];

    const tabHtml = (scopeId, label, title, active, stateHtml) =>
        '<button type="button" class="filter-list-tab' + (active ? ' is-active' : '') + '" ' +
            'data-set-scope="' + escapeHtml(scopeId) + '" ' +
            'aria-current="' + (active ? 'true' : 'false') + '" ' +
            'aria-label="' + escapeHtml(title) + '" ' +
            'title="' + escapeHtml(title) + '">' +
            '<span class="filter-list-tab-name">' + escapeHtml(label) + '</span>' +
            (stateHtml || '') +
        '</button>';

    parts.push(tabHtml('__all__', '全部', '显示所有清单', scope === '__all__', ''));

    defs.folders.forEach(f => {
        const label = nameCounts[f.name] > 1 ? f.path : f.name;
        const info = getFolderSelectionState(state, f.id, defs);
        const stateText = info.state === 'all' ? '已全选' : (info.state === 'some' ? '部分选中' : '未选中');
        const stateHtml = info.state === 'all'
            ? '<span class="filter-list-tab-state" aria-hidden="true">✓</span>'
            : (info.state === 'some'
                ? '<span class="filter-list-tab-state" aria-hidden="true">–</span>'
                : '');
        parts.push(tabHtml(
            f.id,
            label,
            f.path + ' · ' + f.leafIds.length + ' 个清单 · ' + stateText,
            scope === f.id,
            stateHtml
        ));
    });

    if (defs.ungrouped.length) {
        parts.push(tabHtml('__ungrouped__', '独立清单', '显示未归入清单集的独立清单', scope === '__ungrouped__', ''));
    }

    // 当前范围是真实清单集时，提供组级文字动作；全部/独立清单只是范围，不提供
    if (scope !== '__all__' && scope !== '__ungrouped__') {
        const def = defs.folders.find(f => f.id === scope);
        if (def) {
            const info = getFolderSelectionState(state, def.id, defs);
            const isAll = info.state === 'all';
            const actionType = isAll ? 'clear' : 'all';
            const actionLabel = isAll ? '清除' : '全选';
            const actionTitle = (isAll ? '清除清单集：' : '全选清单集：') + def.name;
            parts.push('<button type="button" class="filter-list-tab-action" ' +
                'data-set-action="' + actionType + '" data-set-action-scope="' + escapeHtml(def.id) + '" ' +
                'title="' + escapeHtml(actionTitle) + '" aria-label="' + escapeHtml(actionTitle) + '">' +
                actionLabel + '</button>');
        }
    }
    return parts.join('');
}

// 重复任务判定：统一口径（repeat 对象且 type 非空），供过滤器匹配与侧边栏计数复用
function isRecurringTask(task) {
    return !!(task && task.repeat && task.repeat.type);
}

// 各条件被预计算为闭包/集合，循环内一次判断全部通过才入结果数组。
function filterTasks(taskList, opts) {
    // 预计算各筛选条件（在循环外完成，避免每任务重复计算）
    // 订阅筛选视图（3.4）：currentListId 形如 __extsrc__:<subId>，按 task.extSourceId 聚合过滤（跨清单）
    const _isExtSrcFilter = currentListId && currentListId.indexOf('__extsrc__:') === 0;
    // 离线版「显示外部日历」关闭：过滤外部订阅任务（在线版始终显示；各视图均经由本管线取数）
    const _hideExtTasks = shouldHideExternalTasks();
    const _extSrcId = _isExtSrcFilter ? currentListId.slice('__extsrc__:'.length) : null;
    const hasListFilter = !!currentListId && !_isExtSrcFilter;
    // 当前清单若为文件夹，则筛选范围扩展到其所有子孙清单（递归）
    let listFilterSet = null;
    if (hasListFilter) {
        const fl = lists.find(l => l.id === currentListId);
        if (fl && fl.isFolder) listFilterSet = getDescendantListIds(currentListId);
    }
    const hasTagFilter = currentTagIds && currentTagIds.length > 0;
    const tagSet = hasTagFilter ? new Set(currentTagIds) : null;
    // 人员快捷筛选（FR-05）：任务提及派生字段 peopleIds 包含该成员
    const hasPersonFilter = !!currentPersonId;
    // 「我在等谁」快捷筛选（FR-08）：未完成且含等待标记
    const hasWaitingFilter = !!currentWaitingFilter;

    // 侧边栏特殊时间筛选（今天/明天/最近3天/最近7天）的时间边界
    const specialRange = getSpecialTimeFilterRange();

    // 自定义过滤器条件预解析
    let cf = null; // { listSet?, tagSet?, important?, urgent?, timeCheck?: (task)=>bool }
    if (currentFilterId) {
        const customFilter = (settings.filters || []).find(f => f.id === currentFilterId);
        if (customFilter && customFilter.conditions) {
            const c = customFilter.conditions;
            cf = {};
            // 清单范围：显式叶子 + 清单集动态展开；空解析结果也要作为“条件为空”生效
            if (hasListFilterCondition(c)) cf.listSet = resolveListSelectionSet(c);
            if (c.tagIds && c.tagIds.length > 0) cf.tagSet = new Set(c.tagIds);
            if (c.peopleIds && c.peopleIds.length > 0) cf.peopleSet = new Set(c.peopleIds);
            if (c.waitingOnly === true) cf.waitingOnly = true;
            if (c.important === true) cf.important = true;
            else if (c.important === false) cf.important = false;
            if (c.urgent === true) cf.urgent = true;
            else if (c.urgent === false) cf.urgent = false;
            if (c.recurring === true) cf.recurring = true;
            else if (c.recurring === false) cf.recurring = false;
            if (c.timeRange) {
                const b = getDateBounds();
                const dayOffset = settings.weekStart === 'monday' ? 1 : 0;
                const todayEnd = new Date(b.todayStart.getTime() + 86400000);
                let rangeStart = null, rangeEnd = null, mode = 'range'; // 'range' | 'overdue' | 'nodate'
                switch (c.timeRange) {
                    case 'today':
                        rangeStart = b.todayStart; rangeEnd = todayEnd; break;
                    case 'yesterday':
                        rangeStart = b.yesterdayStart; rangeEnd = b.todayStart; break;
                    case 'last3days':
                        rangeStart = new Date(b.todayStart.getTime() - 2 * 86400000); rangeEnd = todayEnd; break;
                    case 'week': {
                        const ws = new Date(b.todayStart);
                        ws.setDate(ws.getDate() - ws.getDay() + dayOffset);
                        if (b.todayStart.getDay() === 0 && dayOffset === 1) ws.setDate(ws.getDate() - 7);
                        rangeStart = ws; rangeEnd = new Date(ws.getTime() + 7 * 86400000); break;
                    }
                    case 'lastweek': {
                        const lws = new Date(b.todayStart);
                        lws.setDate(lws.getDate() - lws.getDay() + dayOffset - 7);
                        if (b.todayStart.getDay() === 0 && dayOffset === 1) lws.setDate(lws.getDate() - 7);
                        rangeStart = lws; rangeEnd = new Date(lws.getTime() + 7 * 86400000); break;
                    }
                    case 'month':
                        rangeStart = new Date(b.now.getFullYear(), b.now.getMonth(), 1);
                        rangeEnd = new Date(b.now.getFullYear(), b.now.getMonth() + 1, 1); break;
                    case 'lastmonth':
                        rangeStart = new Date(b.now.getFullYear(), b.now.getMonth() - 1, 1);
                        rangeEnd = new Date(b.now.getFullYear(), b.now.getMonth(), 1); break;
                    case 'overdue':
                        mode = 'overdue'; rangeEnd = b.todayStart; break;
                    case 'nodate':
                        mode = 'nodate'; break;
                    case 'custom':
                        if (c.customStartDate && c.customEndDate) {
                            rangeStart = new Date(c.customStartDate);
                            rangeEnd = new Date(c.customEndDate);
                            rangeEnd.setHours(23, 59, 59, 999);
                        }
                        break;
                }
                const _rs = rangeStart, _re = rangeEnd, _mode = mode;
                cf.timeCheck = (task) => {
                    if (_mode === 'nodate') return !task.startTime;
                    if (!task.startTime) return false;
                    const d = new Date(task.startTime);
                    if (_mode === 'overdue') return !task.completed && d < _re;
                    return d >= _rs && d < _re;
                };
            }
        }
    }

    // 归档清单集合
    const archivedSet = new Set();
    lists.forEach(l => { if (l.archived) archivedSet.add(l.id); });
    const hasArchived = archivedSet.size > 0;

    // 完成态过滤：优先使用视图级传入的 includeCompleted 覆盖；否则回退全局 settings.showCompleted
    const includeCompleted = (opts && typeof opts.includeCompleted === 'boolean')
        ? opts.includeCompleted
        : (settings.showCompleted !== false);
    const hideCompleted = !includeCompleted;

    // FR-02 回收站：默认排除软删除任务（task.deletedAt 非空）；回收站视图自身传 { includeTrashed: true }
    const _hideTrashed = !opts || opts.includeTrashed !== true;

    // 单次遍历合并所有条件
    const filtered = [];
    for (let i = 0; i < taskList.length; i++) {
        const task = taskList[i];

        // 回收站任务不进入任何常规视图（七个视图均经本管线取数）
        if (_hideTrashed && task.deletedAt) continue;

        // 离线版「显示外部日历」关闭：跳过外部订阅任务
        if (_hideExtTasks && task.extSourceId) continue;

        // 清单筛选：订阅聚合 / 普通清单 / 文件夹子孙集合
        if (_isExtSrcFilter) {
            if (task.extSourceId !== _extSrcId) continue;
        } else if (hasListFilter) {
            if (listFilterSet) {
                if (!listFilterSet.has(task.listId)) continue;
            } else if (task.listId !== currentListId) continue;
        }

        // 标签筛选（并集）
        if (hasTagFilter) {
            const taskTags = task.tags || task.tagIds || [];
            let pass = false;
            for (let j = 0; j < taskTags.length; j++) {
                if (tagSet.has(taskTags[j])) { pass = true; break; }
            }
            if (!pass) continue;
        }

        // 人员快捷筛选（FR-05）
        if (hasPersonFilter && !(task.peopleIds || []).includes(currentPersonId)) continue;

        // 「我在等谁」快捷筛选（FR-08）
        if (hasWaitingFilter && (task.completed || !(task.waitingForIds || []).length)) continue;

        // 侧边栏特殊时间筛选（今天/明天/最近3天/最近7天）
        if (specialRange) {
            if (!task.startTime) continue;
            const t = new Date(task.startTime).getTime();
            if (t < specialRange[0] || t >= specialRange[1]) continue;
        }

        // 自定义过滤器
        if (cf) {
            if (cf.listSet && !cf.listSet.has(task.listId)) continue;
            if (cf.tagSet) {
                const taskTags = task.tags || [];
                let pass = false;
                for (let j = 0; j < taskTags.length; j++) {
                    if (cf.tagSet.has(taskTags[j])) { pass = true; break; }
                }
                if (!pass) continue;
            }
            if (cf.peopleSet) {
                const taskPeople = task.peopleIds || [];
                let pass = false;
                for (let j = 0; j < taskPeople.length; j++) {
                    if (cf.peopleSet.has(taskPeople[j])) { pass = true; break; }
                }
                if (!pass) continue;
            }
            if (cf.important === true && !task.important) continue;
            if (cf.important === false && task.important) continue;
            if (cf.urgent === true && !task.urgent) continue;
            if (cf.urgent === false && task.urgent) continue;
            if (cf.recurring !== undefined && isRecurringTask(task) !== cf.recurring) continue;
            if (cf.waitingOnly && (task.completed || !(task.waitingForIds || []).length)) continue;
            if (cf.timeCheck && !cf.timeCheck(task)) continue;
        }

        // 归档清单
        if (hasArchived && archivedSet.has(task.listId)) continue;

        // 完成态
        if (hideCompleted && task.completed) continue;

        filtered.push(task);
    }
    return filtered;
}

// 标签索引与徽章文字色工具（供下方 renderTagCapsules 及各处标签选择器复用）
// 使用 _getTagsByIdMap() 预构建索引，消除每任务 allTags.find 的 O(N×M) 线性查找
let _tagsByIdMapCache = null;
let _tagsByIdMapSig = null;
function _getTagsByIdMap() {
    const allTags = settings.tags || [];
    // 签名：长度 + 末尾标签ID，捕获 push/splice 等原地修改（引用不变但内容已变）
    const last = allTags.length > 0 ? allTags[allTags.length - 1].id : '';
    const sig = allTags.length + '|' + last;
    if (_tagsByIdMapCache && _tagsByIdMapSig === sig) return _tagsByIdMapCache;
    const m = new Map();
    for (let i = 0; i < allTags.length; i++) m.set(allTags[i].id, allTags[i]);
    _tagsByIdMapCache = m;
    _tagsByIdMapSig = sig;
    return m;
}

// ==================== 标签/清单徽章文字色 ====================
// 两个候选墨色来自 CSS 变量（可被自定义配色覆盖）：
//   --tag-ink-on-light：浅色主题文字色（深墨）
//   --tag-ink-on-dark ：深色主题文字色（浅墨）
// 选中 / hover / 只读实底：底色参与对比度调整。
//   浅色主题：原底深字 ≥6:1 时保留原底 + 深字；否则用浅字并把底加深到 ≥5:1。
//   深色主题：选中固定深字；原底深字 <5:1 时把底提亮到 ≥5:1。
let _tagInkTokens = null;
let _tagInkMap = new Map();

function _invalidateTagInk() {
    _tagInkTokens = null;
    _tagInkMap = new Map();
}

function _getTagInkTokens() {
    if (_tagInkTokens) return _tagInkTokens;
    const cs = getComputedStyle(document.documentElement);
    const read = function (name, fallback) {
        const v = cs.getPropertyValue(name).trim();
        return v || fallback;
    };
    _tagInkTokens = {
        light: read('--tag-ink-on-light', '#111827'),
        dark: read('--tag-ink-on-dark', '#f9fafb')
    };
    return _tagInkTokens;
}

function _tagFillContrast(fillHex, inkHex) {
    return _contrastRatio(_hexToRgb(fillHex), _hexToRgb(inkHex));
}

// 在当前色相下调整亮度，直到填充与目标墨色达到 target 对比度；direction=-1 加深，+1 提亮。
function _adjustTagFill(color, inkHex, target, direction) {
    let fill = color;
    try {
        const rgb = _hexToRgb(color);
        const hsl = _rgbToHsl(rgb[0], rgb[1], rgb[2]);
        let l = hsl[2];
        let attempts = 0;
        while (_tagFillContrast(fill, inkHex) < target && attempts < 60) {
            l = Math.max(0, Math.min(1, l + direction));
            fill = _rgbToHex.apply(null, _hslToRgb(hsl[0], hsl[1], l));
            attempts++;
        }
    } catch (e) { /* 非法颜色保持原值 */ }
    return fill;
}

function _getTagInkInfo(color) {
    const key = String(color || '').toLowerCase();
    if (_tagInkMap.has(key)) return _tagInkMap.get(key);
    const t = _getTagInkTokens();
    const V_DARK_INK = 'var(--tag-ink-on-light)';
    const V_LIGHT_INK = 'var(--tag-ink-on-dark)';
    let darkContrast = 0;
    try {
        darkContrast = _tagFillContrast(color, t.light);
    } catch (e) { /* 非法颜色走默认墨色 */ }
    const lightVariant = darkContrast >= 6.0
        ? { fill: color, ink: V_DARK_INK }
        : { fill: _adjustTagFill(color, t.dark, 5.0, -0.02), ink: V_LIGHT_INK };
    const darkVariant = darkContrast >= 5.0
        ? { fill: color, ink: V_DARK_INK }
        : { fill: _adjustTagFill(color, t.light, 5.0, 0.02), ink: V_DARK_INK };
    const info = { light: lightVariant, dark: darkVariant };
    _tagInkMap.set(key, info);
    return info;
}

// 选中 / hover / 只读实底：返回两套主题的填充与墨色变量，供 CSS 按 [data-theme] 取用
function getTagSolidStyle(color) {
    const info = _getTagInkInfo(color);
    return '--tag-solid-fill-light:' + info.light.fill + ';' +
        '--tag-solid-ink-light:' + info.light.ink + ';' +
        '--tag-solid-fill-dark:' + info.dark.fill + ';' +
        '--tag-solid-ink-dark:' + info.dark.ink + ';';
}

// ==================== 标签胶囊：自适应折叠 + 「+N」悬浮气泡 ====================
// maxDisplay:
//   number  → 固定阈值（月单天浮层 / 模板预览等窄容器）
//   'auto'  → 按容器实测可用宽度决定能放几个（主列表类视图 + 看板卡片）
// position：兼容旧调用点保留；标签在标题左侧还是右侧由调用点的模板结构决定，不参与渲染
// 结构约定：容器内恒渲染全部胶囊，多余者由 syncAutoTags 加 hidden 属性；
//   「+N」内嵌气泡，气泡内只列被折叠的标签（无标题文案），胶囊与行内完全同款
//   （同一套 class / 配色 / 字号），仅按 data-tag-index 一一对应；
//   气泡胶囊不带 detail-tag-pill，避免描边与尺寸不一致。
//   常态严格单行（胶囊 nowrap + flex-shrink:0，放不下自动收进 +N）；
//   仅用户主动点开的展开态允许换行（is-expanded）。
//   不再生成 .tag-capsules-full 双份 DOM，展开态只是把 hidden 全部撤销，故不会丢 gap。
const TAG_FIT_TITLE_MIN = 180;   // inline 模式下给标题保留的最小可读宽度（px）
const TAG_FIT_SAFETY = 8;        // 测量余量（px）
const TAG_FIT_MORE_WIDTH = 24;   // 「+N」触发点预留宽度（px）
const TAG_FIT_GAP = 4;           // 胶囊 gap-1（px）
const _tagCapsulesExpanded = new Set();   // taskId → 原位展开态（重渲染不复位）
const _tagCapsuleWidthCache = new Map();  // tagId → 胶囊实测宽度
let _autoTagsScheduled = false;
let _tagFitFontSig = '';                  // 字体签名：设置面板改字体后宽度缓存须整体失效

function _estimateTagWidth(text) {
    let units = 0;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) units += /[\u4e00-\u9fff]/.test(s[i]) ? 10 : 6;
    return 12 + units + 2;
}

function renderTagCapsules(task, maxDisplay = 2, position = 'left') {
    const taskTags = task.tags || [];
    if (taskTags.length === 0) return '';

    const tagMap = _getTagsByIdMap();
    const auto = (maxDisplay === 'auto');
    // auto 模式首帧全部可见，供 syncAutoTags 在同一次 rAF 内量到真实宽度后再回收
    const limit = auto ? taskTags.length : Math.max(0, Number(maxDisplay) || 0);
    const expanded = _tagCapsulesExpanded.has(task.id);
    const idAttr = escapeHtml(String(task.id == null ? '' : task.id));

    const capsules = [];
    const bubblePills = [];
    for (let idx = 0; idx < taskTags.length; idx++) {
        const tagId = taskTags[idx];
        const tag = tagMap.get(tagId);
        if (!tag) continue;
        const name = String(tag.name || '');
        const displayName = name.length > 8 ? name.substring(0, 8) + '…' : name;
        const safeName = escapeHtml(displayName);
        const color = escapeHtml(tag.color || '#6b7280');
        const hidden = (!expanded && idx >= limit) ? ' hidden' : '';
        // 行内胶囊与气泡内胶囊共用同一份 class / 内联配色，保证视觉完全一致
        const capsuleClass = 'tag-capsule inline-flex items-center px-1.5 py-0 rounded-full text-[10px] leading-tight';
        const capsuleStyle = 'background-color:' + color + '33;color:var(--text-primary)';
        capsules.push('<span class="' + capsuleClass + '" data-tag-id="' + escapeHtml(String(tagId)) + '" data-tag-index="' + capsules.length + '"' + hidden + ' style="' + capsuleStyle + '">' + safeName + '</span>');
        // 气泡只列被折叠的标签；初始按 limit 分配，syncAutoTags 会按实测结果校正
        bubblePills.push('<span class="' + capsuleClass + ' tag-more-pill" data-tag-index="' + bubblePills.length + '"' + (hidden ? '' : ' hidden') + ' style="' + capsuleStyle + '">' + safeName + '</span>');
    }
    if (!capsules.length) return '';

    const total = capsules.length;
    const hiddenCount = Math.max(0, total - limit);
    const moreHidden = (!expanded && hiddenCount === 0) ? ' hidden' : '';
    const moreLabel = expanded ? '−' : '+' + hiddenCount;
    // +N 已改为悬浮气泡展示被折叠标签，不再挂原生 title（避免与气泡叠出两层提示）。
    // 仅保留 aria-label 供读屏器说明按钮作用。
    const moreAria = expanded ? '收起标签' : '展开全部标签';

    const moreHtml = '<span class="tag-more" tabindex="0" role="button" aria-label="' + moreAria + '"' + moreHidden +
        ' onclick="event.stopPropagation(); toggleTagCapsules(this)"' +
        ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();event.stopPropagation();toggleTagCapsules(this)}">' +
        '<span class="tag-more-label">' + moreLabel + '</span>' +
        '<span class="tag-more-bubble" onclick="event.stopPropagation()">' +
        '<span class="tag-more-bubble-pills">' + bubblePills.join('') + '</span>' +
        // 注明点击行为：气泡 hover 展示与点击原位展开是两条路径，不写明会被理解为「点了就该看气泡」（M5）
        '<span class="tag-more-bubble-hint">点击展开到标题内</span>' +
        '</span></span>';

    return '<span class="tag-capsules-container inline-flex items-center gap-1 flex-shrink-0' + (auto ? ' tag-capsules-auto' : '') + '"' +
        ' data-task-id="' + idAttr + '" data-limit="' + limit + '" data-expanded="' + (expanded ? '1' : '0') + '">' +
        capsules.join('') + moreHtml + '</span>';
}

// 旧入口名保留为别名，避免历史模板里的 expandTagCapsules 失效
function expandTagCapsules(el) { toggleTagCapsules(el); }

function toggleTagCapsules(el) {
    const container = el && el.closest ? el.closest('.tag-capsules-container') : null;
    if (!container) return;
    const id = container.getAttribute('data-task-id');
    if (!id) return;
    if (_tagCapsulesExpanded.has(id)) _tagCapsulesExpanded.delete(id);
    else _tagCapsulesExpanded.add(id);
    scheduleAutoTagsSync();
}

// ---------- 容器实测：先批量读、再统一写，避免逐行读写触发 layout thrashing ----------
function _tagFitGapOf(el) {
    const s = getComputedStyle(el);
    return parseFloat(s.columnGap || s.gap || '0') || 0;
}

function _tagFitCount(widths, budget) {
    let used = 0, n = 0;
    for (let i = 0; i < widths.length; i++) {
        const w = widths[i] + TAG_FIT_GAP;
        if (used + w > budget) break;
        used += w; n++;
    }
    return n;
}

function syncAutoTags(root) {
    const scope = root || document;
    const containers = Array.prototype.slice.call(scope.querySelectorAll('.tag-capsules-container'));
    if (!containers.length) return;
    const bodyStyle = getComputedStyle(document.body);
    const fontSig = bodyStyle.fontFamily + '|' + bodyStyle.fontSize;
    if (fontSig !== _tagFitFontSig) {
        _tagCapsuleWidthCache.clear();
        _tagFitFontSig = fontSig;
    }
    const plans = [];

    // ---- 读阶段：只测量，不写 DOM ----
    for (let ci = 0; ci < containers.length; ci++) {
        const container = containers[ci];
        const capsules = Array.prototype.slice.call(container.querySelectorAll(':scope > .tag-capsule'));
        if (!capsules.length) continue;
        const more = container.querySelector(':scope > .tag-more');
        if (!more) continue;
        const bubblePills = Array.prototype.slice.call(container.querySelectorAll('.tag-more-pill'));
        const total = capsules.length;
        const expanded = _tagCapsulesExpanded.has(container.getAttribute('data-task-id'));
        const limit = parseInt(container.getAttribute('data-limit') || '2', 10) || 0;
        const isAuto = container.classList.contains('tag-capsules-auto');

        const widths = isAuto ? capsules.map(c => {
            const key = c.getAttribute('data-tag-id') || c.textContent || '';
            let w = _tagCapsuleWidthCache.get(key);
            if (w == null) {
                const r = c.getBoundingClientRect();
                w = r.width > 0 ? r.width : _estimateTagWidth(c.textContent);
                if (r.width > 0) _tagCapsuleWidthCache.set(key, w);
            }
            return w;
        }) : [];

        let count = limit;
        let available = 0;
        if (isAuto) {
            const metaRow = container.parentElement;
            const row = container.closest('.task-row') || metaRow;
            if (metaRow && row) {
                // meta 行是 task-row 的直接子元素 → 标题与标签同行，按「标题保底」口径；
                // 否则是卡片内独立 meta 行（标题在下一行），整行剩余都给标签。
                const inlineMode = (metaRow.parentElement === row);
                const metaGap = _tagFitGapOf(metaRow);
                let otherMetaWidth = 0, metaSiblings = 0;
                Array.prototype.forEach.call(metaRow.children, ch => {
                    if (ch === container) return;
                    const r = ch.getBoundingClientRect();
                    if (r.width > 0) { otherMetaWidth += r.width; metaSiblings++; }
                });
                otherMetaWidth += metaGap * metaSiblings;
                if (inlineMode) {
                    const rowGap = _tagFitGapOf(row);
                    let fixedWidth = 0, fixedSiblings = 0, titleSeen = false;
                    Array.prototype.forEach.call(row.children, ch => {
                        if (ch === metaRow) return;
                        if (!titleSeen && ch.classList && ch.classList.contains('flex-1')) { titleSeen = true; return; }
                        const r = ch.getBoundingClientRect();
                        if (r.width > 0) { fixedWidth += r.width; fixedSiblings++; }
                    });
                    available = row.getBoundingClientRect().width
                        - TAG_FIT_TITLE_MIN - fixedWidth - rowGap * (fixedSiblings + 1)
                        - otherMetaWidth - TAG_FIT_SAFETY;
                } else {
                    available = metaRow.getBoundingClientRect().width - otherMetaWidth - TAG_FIT_SAFETY;
                }
                available = Math.max(0, available);
                // 先按满预算试排；放不下才为「+N」预留位置再排一次
                count = _tagFitCount(widths, available);
                if (count < total) count = _tagFitCount(widths, Math.max(0, available - TAG_FIT_MORE_WIDTH));
                if (count === 0 && total > 0) count = 1;
            } else {
                count = total;
            }
        }
        plans.push({ container, capsules, bubblePills, more, total, count, available, expanded });
    }

    // ---- 写阶段 ----
    for (let pi = 0; pi < plans.length; pi++) {
        const p = plans[pi];
        const showCount = p.expanded ? p.total : p.count;
        const hiddenCount = Math.max(0, p.total - p.count);
        for (let i = 0; i < p.capsules.length; i++) p.capsules[i].hidden = (i >= showCount);
        for (let i = 0; i < p.bubblePills.length; i++) p.bubblePills[i].hidden = (i < showCount);
        const labelEl = p.container.querySelector('.tag-more-label');
        if (labelEl) labelEl.textContent = p.expanded ? '−' : '+' + hiddenCount;
        p.more.hidden = p.expanded ? false : (hiddenCount <= 0);
        // 与 renderTagCapsules 保持一致：+N 不挂原生 title 提示
        p.more.removeAttribute('title');
        p.more.setAttribute('aria-label', p.expanded ? '收起标签' : '展开全部标签');
        p.container.classList.toggle('is-expanded', p.expanded);
        p.container.setAttribute('data-expanded', p.expanded ? '1' : '0');
        p.container.style.maxWidth = (p.expanded && p.available > 0) ? Math.max(120, Math.round(p.available)) + 'px' : '';
    }
    _syncTagBubbleFlips();
}

// ---------- 气泡方向：默认向下展开，下方空间不足才向上翻转 ----------
// 找真正会裁剪气泡的滚动祖先；跳过行内 overflow-hidden 的小容器（高度 < 80px），
// 否则一个 12px 高的 meta 行会被当成边界，误判成「下方没有空间」。
function _tagBubbleClipRect(el) {
    let p = el.parentElement;
    while (p && p !== document.body) {
        const s = getComputedStyle(p);
        if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
            const r = p.getBoundingClientRect();
            if (r.height >= 80) return r;
        }
        p = p.parentElement;
    }
    return { top: 0, bottom: window.innerHeight || 800, left: 0, right: window.innerWidth || 1200 };
}

let _tagBubbleFlipScheduled = false;
function _syncTagBubbleFlips() {
    const bubbles = Array.prototype.slice.call(document.querySelectorAll('.tag-more-bubble'));
    if (!bubbles.length) return;
    const plans = [];
    // 读阶段：只测量，不写 class
    for (let i = 0; i < bubbles.length; i++) {
        const bubble = bubbles[i];
        const more = bubble.parentElement;
        if (!more || more.hidden || getComputedStyle(bubble).display === 'none') continue;
        const bh = bubble.getBoundingClientRect().height;
        if (!bh) continue;
        const mr = more.getBoundingClientRect();
        const clip = _tagBubbleClipRect(bubble);
        const gap = 8, pad = 6;
        const below = clip.bottom - mr.bottom - gap - pad;
        const above = mr.top - clip.top - gap - pad;
        // 下方放不下、且上方空间更大时才向上；上下都不够时留在空间较大的一侧
        plans.push({ bubble, flip: below < bh && above > below });
    }
    // 写阶段：仅状态变化时改 class，避免无谓的 DOM 写入
    for (let i = 0; i < plans.length; i++) {
        const p = plans[i];
        if (p.bubble.classList.contains('flip-up') !== p.flip) p.bubble.classList.toggle('flip-up', p.flip);
    }
}

function scheduleTagBubbleFlips() {
    if (_tagBubbleFlipScheduled) return;
    _tagBubbleFlipScheduled = true;
    requestAnimationFrame(() => {
        _tagBubbleFlipScheduled = false;
        try { _syncTagBubbleFlips(); } catch (e) { /* 测量失败不影响主流程 */ }
    });
}

function scheduleAutoTagsSync() {
    if (_autoTagsScheduled) return;
    _autoTagsScheduled = true;
    requestAnimationFrame(() => {
        _autoTagsScheduled = false;
        try { syncAutoTags(document); } catch (e) { /* 单次测量失败不影响主流程 */ }
    });
}

function _initAutoTags() {
    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => scheduleAutoTagsSync());
        ['main-content', 'view-container'].forEach(id => {
            const el = document.getElementById(id);
            if (el) ro.observe(el);
        });
    }
    if (typeof MutationObserver !== 'undefined') {
        // 懒加载追加行、命令面板分批结果、浮层插入都由这里兜底；
        // 只认 Element 新增，忽略 syncAutoTags 自己写入的文本节点，避免自触发循环。
        const mo = new MutationObserver(list => {
            for (let i = 0; i < list.length; i++) {
                const nodes = list[i].addedNodes;
                for (let j = 0; j < nodes.length; j++) {
                    const n = nodes[j];
                    if (!n || n.nodeType !== 1) continue;
                    if ((n.matches && n.matches('.tag-capsules-container')) ||
                        (n.querySelector && n.querySelector('.tag-capsules-container'))) {
                        scheduleAutoTagsSync();
                        return;
                    }
                }
            }
        });
        mo.observe(document.body, { childList: true, subtree: true });
    }
    window.addEventListener('resize', scheduleAutoTagsSync);
    // 滚动会改变「下方可用空间」，capture 覆盖看板列 / 主内容区等所有滚动容器；
    // 只重算气泡方向，不做全量 sync，避免滚动时反复测量全部标签容器。
    document.addEventListener('scroll', scheduleTagBubbleFlips, true);
    scheduleAutoTagsSync();
}

function sortTasksByCompletion(taskList) {
    const incomplete = taskList.filter(t => !t.completed);
    const completed = taskList.filter(t => t.completed);
    // 未完成：按日期升序（最早在前），无日期的放最后（ISO 字符串字典序比较，避免 new Date）
    incomplete.sort((a, b) => {
        if (!a.startTime && !b.startTime) return 0;
        if (!a.startTime) return 1;
        if (!b.startTime) return -1;
        if (a.startTime < b.startTime) return -1;
        if (a.startTime > b.startTime) return 1;
        return 0;
    });
    // 已完成：按完成时间降序（最近完成在前），无完成时间的按 createdAt 降序
    completed.sort((a, b) => {
        const aTime = a.completedAt || a.createdAt || '';
        const bTime = b.completedAt || b.createdAt || '';
        if (!aTime && !bTime) return 0;
        if (!aTime) return 1;
        if (!bTime) return -1;
        if (bTime < aTime) return -1;
        if (bTime > aTime) return 1;
        return 0;
    });
    return [...incomplete, ...completed];
}

function getTasksForDate(date, opts) {
    const includeCompleted = (opts && typeof opts.includeCompleted === 'boolean') ? opts.includeCompleted : (settings.showCompleted !== false);
    const dateTasks = filterTasks(tasks, { includeCompleted }).filter(t => {
        return isTaskVisibleOnDate(t, date);
    });
    const sorted = sortTasksByCompletion(dateTasks);
    if (opts && opts.includeRecurringGhosts && typeof getRecurringGhostsForDate === 'function') {
        const ghosts = getRecurringGhostsForDate(date, opts.recurringGhostView || 'month');
        if (ghosts.length) return sorted.concat(ghosts);
    }
    return sorted;
}

// ---------- 视图自定义（增删 / 排序 / 默认首页）----------
// 六个可自定义视图的元数据。id 与 switchView 的视图名一致；icon 用于移动端底部导航。
const VIEW_DEFS = {
    task:     { label: '任务',   icon: 'fas fa-list-check' },
    schedule: { label: '日程',   icon: 'fas fa-calendar-day' },
    week:     { label: '周',     icon: 'fas fa-calendar-week' },
    month:    { label: '月',     icon: 'fas fa-calendar' },
    quadrant: { label: '四象限', icon: 'fas fa-th-large' },
    kanban:   { label: '看板',   icon: 'fas fa-columns' }
};
const VIEW_ORDER_DEFAULT = ['task', 'schedule', 'week', 'month', 'quadrant', 'kanban'];

// 读取/规范化视图顺序数组（[{id, enabled}]）；保证六个视图齐全、顺序合法。
function getViewOrder() {
    if (!settings.viewOrder || !Array.isArray(settings.viewOrder) || settings.viewOrder.length === 0) {
        settings.viewOrder = VIEW_ORDER_DEFAULT.map(function (id) { return { id: id, enabled: true }; });
    }
    const existing = settings.viewOrder.map(function (v) { return v.id; });
    VIEW_ORDER_DEFAULT.forEach(function (id) {
        if (!existing.includes(id)) settings.viewOrder.push({ id: id, enabled: true });
    });
    // 去重：相同 id 仅保留首次出现，避免 viewOrder 出现重复项导致视图被重复渲染
    // （典型表现：禁用某视图后，「已启用」区仍多出一份同名视图）
    const _seen = {};
    settings.viewOrder = settings.viewOrder.filter(function (v) {
        if (!v || !v.id || _seen[v.id]) return false;
        _seen[v.id] = true;
        return true;
    });
    return settings.viewOrder;
}

// 已启用的视图 id（按设置顺序）
function getEnabledViews() {
    return getViewOrder().filter(function (v) { return v.enabled; }).map(function (v) { return v.id; });
}

// 默认首页视图：优先 settings.defaultHomeView（须为已启用项），否则回退到第一个启用项
function getHomeView() {
    const order = getViewOrder();
    if (settings.defaultHomeView && order.some(function (v) { return v.id === settings.defaultHomeView && v.enabled; })) {
        return settings.defaultHomeView;
    }
    const first = order.find(function (v) { return v.enabled; });
    return first ? first.id : VIEW_ORDER_DEFAULT[0];
}


// 视图右上角操作按钮：元数据与默认顺序（从左到右，不含「更多」）。
// 所有操作按钮固定启用，仅支持排序；「视图配置」聚合当前视图的 6 个配置按钮为 1 项。
// color 对应主视图按钮的语义色，设置面板中的图标按钮与「更多」面板共用同一套色值。
const VIEW_ACTION_COLOR_HEX = {
    blue: '#3b82f6',
    green: '#22c55e',
    orange: '#f97316',
    teal: '#14b8a6',
    cyan: '#06b6d4',
    indigo: '#6366f1',
    purple: '#a855f7',
    red: '#ef4444',
    amber: '#f59e0b',
    pink: '#ec4899',
    slate: '#64748b'
};
const VIEW_ACTION_DEFS = {
    sync:       { label: '外部日历同步', icon: 'fas fa-cloud-arrow-down', color: 'cyan' },
    today:      { label: '今天',         icon: 'fas fa-bullseye',         color: 'blue' },
    plan:       { label: '计划',         icon: 'fas fa-clipboard-list',   color: 'green' },
    postpone:   { label: '顺延任务',     icon: 'fas fa-forward',          color: 'orange' },
    toggleAll:  { label: '全部展开/收起', icon: 'fas fa-angles-down',      color: 'teal' },
    batch:      { label: '批量管理',     icon: 'fas fa-list',             color: 'cyan' },
    viewConfig: { label: '视图配置',     icon: 'fas fa-sliders-h',        color: 'indigo' },
    addTask:    { label: '添加任务',     icon: 'fas fa-plus',             color: 'purple' }
};
const VIEW_ACTION_DEFAULT_ORDER = ['sync', 'today', 'plan', 'postpone', 'toggleAll', 'batch', 'viewConfig', 'addTask'];

// 读取/规范化操作按钮顺序：仅保留已知 id、去重、补齐缺失项（缺失项追加到末尾）
function getViewActionOrder() {
    const def = VIEW_ACTION_DEFAULT_ORDER;
    if (!Array.isArray(settings.viewActionOrder) || settings.viewActionOrder.length === 0) {
        settings.viewActionOrder = def.slice();
        return settings.viewActionOrder;
    }
    const seen = {};
    const out = [];
    settings.viewActionOrder.forEach(function (id) {
        if (typeof id === 'string' && def.indexOf(id) !== -1 && !seen[id]) {
            seen[id] = true;
            out.push(id);
        }
    });
    def.forEach(function (id) {
        if (!seen[id]) out.push(id);
    });
    settings.viewActionOrder = out;
    return settings.viewActionOrder;
}

// ---------- per-list 视图偏好 ----------
// 清单级视图偏好：每个清单可独立记录「偏好视图」和「各视图内配置覆盖」。
// 存储于 list.viewPrefs = { view: 'kanban', task: {...}, kanban: {...}, ... }
// 读取链：list.viewPrefs[viewName] → settings.xxxConfig（全局默认）

// 获取当前选中清单的 per-list 视图配置覆盖（null = 无清单或无覆盖）
function _getCurrentListViewPrefs(viewName) {
    if (!currentListId || currentListId === '__archived__') return null;
    const list = getList(currentListId);
    if (!list || !list.viewPrefs || !list.viewPrefs[viewName]) return null;
    return list.viewPrefs[viewName];
}

// 确保 per-list 视图配置覆盖对象存在（用户主动修改配置时调用）
// 返回写入目标对象；null = 无当前清单（调用方应写全局 settings）
function _ensureListViewPrefs(viewName) {
    if (!currentListId || currentListId === '__archived__') return null;
    const list = getList(currentListId);
    if (!list) return null;
    if (!list.viewPrefs) list.viewPrefs = {};
    if (!list.viewPrefs[viewName]) list.viewPrefs[viewName] = {};
    return list.viewPrefs[viewName];
}

// 获取当前清单的偏好视图（null = 无偏好，沿用全局默认）
function _getCurrentListViewPrefView() {
    if (!currentListId || currentListId === '__archived__') return null;
    const list = getList(currentListId);
    if (!list || !list.viewPrefs || !list.viewPrefs.view) return null;
    const v = list.viewPrefs.view;
    return VIEW_ORDER_DEFAULT.indexOf(v) !== -1 ? v : null;
}

// 用户主动切换视图：记录当前上下文（清单/全部任务/最近7天）的偏好视图并切换
function userSwitchView(view) {
    if (VIEW_ORDER_DEFAULT.indexOf(view) !== -1) {
        if (currentListId && currentListId !== '__archived__') {
            const list = getList(currentListId);
            if (list) {
                if (!list.viewPrefs) list.viewPrefs = {};
                list.viewPrefs.view = view;
                saveData();
            }
        } else if (!currentListId && !currentFilterId && !(currentTagIds && currentTagIds.length)) {
            // 无清单/标签/过滤器：处于「全部任务」或侧边栏特殊时间筛选上下文，记录对应偏好视图
            _setSpecialViewPrefView(isSpecialTimeFilter() ? currentFilter : 'allTasks', view);
        }
    }
    switchView(view);
    _saveFilterState();
}

// ---------- 特殊侧边栏项（全部任务/最近7天）的视图偏好 ----------
// 仅记录「偏好视图类型」，视图内配置沿用全局设置。
// 存储于 settings.specialViewPrefs = { allTasks: 'kanban', recent7days: 'month' }

function _getSpecialViewPrefView(key) {
    const v = settings.specialViewPrefs && settings.specialViewPrefs[key];
    return (v && VIEW_ORDER_DEFAULT.indexOf(v) !== -1) ? v : null;
}

function _setSpecialViewPrefView(key, view) {
    if (VIEW_ORDER_DEFAULT.indexOf(view) === -1) return;
    if (!settings.specialViewPrefs) settings.specialViewPrefs = {};
    settings.specialViewPrefs[key] = view;
    saveData();
}

// 重置当前清单的 per-list 视图配置覆盖（删除覆盖，回退全局）
// 返回 true = 已删除 per-list 覆盖；false = 无 per-list 覆盖（调用方应重置全局）
function _resetCurrentListViewPrefs(viewName) {
    if (!currentListId || currentListId === '__archived__') return false;
    const list = getList(currentListId);
    if (!list || !list.viewPrefs || !list.viewPrefs[viewName]) return false;
    delete list.viewPrefs[viewName];
    // 清理空 viewPrefs（保留 view 字段：偏好视图不因重置视图内配置而丢失）
    const hasOther = Object.keys(list.viewPrefs).some(k => k !== 'view' && list.viewPrefs[k] !== undefined);
    if (!hasOther && !list.viewPrefs.view) delete list.viewPrefs;
    return true;
}

// ---------- 筛选状态持久化（刷新后恢复上次选中的清单/标签/过滤器）----------
// 注意：视图不随筛选状态恢复——每次启动（新标签）显示设置中的默认视图
const FILTER_STATE_KEY = 'tacklist_filter_state';
function _saveFilterState() {
    try {
        localStorage.setItem(FILTER_STATE_KEY, JSON.stringify({
            currentListId: currentListId,
            currentFilter: currentFilter,
            currentTagIds: currentTagIds,
            currentFilterId: currentFilterId,
            currentPersonId: currentPersonId,
            currentWaitingFilter: currentWaitingFilter
        }));
    } catch (e) { /* 忽略 quota 错误 */ }
}
function _loadFilterState() {
    try {
        const s = localStorage.getItem(FILTER_STATE_KEY);
        return s ? JSON.parse(s) : null;
    } catch (e) { return null; }
}

// ---------- 通用「视图配置」右侧滑出面板管理 ----------
// 六个视图（任务/看板/四象限/日程/周/月）+ 看板分组子面板复用同一套显隐与
// 「点击外部关闭」逻辑，避免分散实现。嵌套面板（看板分组配置覆盖于看板配置
// 面板之上）按打开顺序只关闭最上层，保持「子面板优先关闭」的交互。
function _showKanbanPanel(id) { const el = document.getElementById(id); if (el) { el.classList.remove('translate-x-full'); el.classList.add('shadow-2xl'); el.classList.remove('shadow-none'); } }
function _hideKanbanPanel(id) { const el = document.getElementById(id); if (el) { el.classList.add('translate-x-full'); el.classList.remove('shadow-2xl'); el.classList.add('shadow-none'); } }
const _viewConfigPanels = {};
let _viewConfigOpenSeq = 0;
function _registerViewConfig(key, panelId, btnId) {
    // key 字段供 onViewConfigPanelOutside 反查（closeViewConfigPanel(top.key)），缺失会导致点击外部无法关闭
    _viewConfigPanels[key] = { key: key, panelId: panelId, btnId: btnId || null, open: false, onClose: null, seq: 0 };
}

// ---------- 视图配置「恢复默认」类按钮的行内二次确认 ----------
// 交互参考清单删除：第一次点击→按钮变红「确认…？」；再次点击→执行 actionFn；3s 未确认自动还原。
// 按钮状态存在自身 dataset 上，各按钮互不影响；还原定时器以 WeakMap 按钮为键管理。
const _resetConfirmTimers = new WeakMap();
function resetViewConfigWithConfirm(btn, actionFn, confirmText) {
    if (typeof actionFn !== 'function') return;
    if (!btn) { actionFn(); return; } // 找不到按钮（异常场景）：直接执行，保证功能可用
    if (btn.dataset.confirming !== 'true') {
        btn.dataset.confirming = 'true';
        btn.dataset.origHtml = btn.innerHTML;
        btn.dataset.origClass = btn.className;
        btn.innerHTML = '<i class="fas fa-exclamation-triangle mr-1"></i>' + (confirmText || '确认恢复默认配置？');
        btn.className = 'w-full px-3 py-2 rounded-lg tone-solid-red transition text-sm';
        clearTimeout(_resetConfirmTimers.get(btn));
        _resetConfirmTimers.set(btn, setTimeout(() => _restoreResetConfirmBtn(btn), 3000));
        return;
    }
    _restoreResetConfirmBtn(btn);
    actionFn();
}
function _restoreResetConfirmBtn(btn) {
    if (!btn) return;
    clearTimeout(_resetConfirmTimers.get(btn));
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
    if (btn.dataset.origClass) btn.className = btn.dataset.origClass;
    delete btn.dataset.confirming;
    delete btn.dataset.origHtml;
    delete btn.dataset.origClass;
}
let _viewConfigOutsideBound = false;
function openViewConfigPanel(key, onClose) {
    const st = _viewConfigPanels[key];
    if (!st) return;
    if (st.open) { st.onClose = onClose || st.onClose; return; } // 已打开：仅更新回调（如恢复默认后重填控件）
    st.open = true;
    st.seq = ++_viewConfigOpenSeq;
    st.onClose = onClose || null;
    _showKanbanPanel(st.panelId);
    if (!_viewConfigOutsideBound) {
        // 同时监听 mousedown 与 click：看板卡片/列标题等 draggable 元素被按下拖动时，
        // 浏览器可能以拖拽取代点击（不派发 click），mousedown 先于拖拽触发可兜住该场景
        document.addEventListener('mousedown', onViewConfigPanelOutside, true);
        document.addEventListener('click', onViewConfigPanelOutside, true);
        _viewConfigOutsideBound = true;
    }
}
function closeViewConfigPanel(key, forSwitch) {
    const st = _viewConfigPanels[key];
    if (!st || !st.open) return;
    st.open = false;
    const cb = st.onClose;
    st.onClose = null;
    _hideKanbanPanel(st.panelId);
    let anyOpen = false;
    for (const k in _viewConfigPanels) { if (_viewConfigPanels[k].open) { anyOpen = true; break; } }
    if (!anyOpen && _viewConfigOutsideBound) {
        document.removeEventListener('mousedown', onViewConfigPanelOutside, true);
        document.removeEventListener('click', onViewConfigPanelOutside, true);
        _viewConfigOutsideBound = false;
    }
    // 回调入参 forSwitch：由切换视图（closeAllViewConfigPanels）触发时，回调内应
    // 保存但跳过 renderView，避免对旧视图冗余渲染（切换方随后会渲染新视图）
    if (cb) cb(forSwitch);
}
function onViewConfigPanelOutside(e) {
    // 只处理最上层（最近打开）的面板：看板分组子面板打开时，点击外部先关子面板
    let top = null;
    for (const k in _viewConfigPanels) {
        const st = _viewConfigPanels[k];
        if (st.open && (!top || st.seq > top.seq)) top = st;
    }
    if (!top) return;
    const panel = document.getElementById(top.panelId);
    if (panel && panel.contains(e.target)) return;
    // btnId 可为 id（无前缀，兼容既有注册）、id 选择器或 class 选择器（过滤器面板入口是一组按钮）
    if (top.btnId && e.target.closest) {
        const sel = /^[.#[]/.test(top.btnId) ? top.btnId : '#' + top.btnId;
        if (e.target.closest(sel)) return;
    }
    closeViewConfigPanel(top.key);
}

// 关闭所有已打开的视图配置面板（切换视图时调用）
function closeAllViewConfigPanels() {
    for (const k in _viewConfigPanels) {
        if (_viewConfigPanels[k].open) closeViewConfigPanel(k, true);
    }
}

// 各视图配置「恢复默认」：以 DEFAULT_SETTINGS 中该视图的默认配置为基础，
// 补齐原全局默认项（显示已完成/专注按钮/无日期位置/农历）的内置默认值后整体替换
function _resetViewConfigToDefault(configKey, extraDefaults) {
    const base = (DEFAULT_SETTINGS[configKey] && typeof DEFAULT_SETTINGS[configKey] === 'object')
        ? JSON.parse(JSON.stringify(DEFAULT_SETTINGS[configKey])) : {};
    Object.assign(base, extraDefaults || {});
    settings[configKey] = base;
}

function isSameDay(d1, d2) {
    return d1.getFullYear() === d2.getFullYear() &&
           d1.getMonth() === d2.getMonth() &&
           d1.getDate() === d2.getDate();
}

/**
 * 根据设置项 defaultTaskDate 的值，返回对应的默认任务日期（00:00:00）。
 * @param {string} mode - 'none' | 'today' | 'tomorrow' | 'nextmonday'
 * @returns {Date|null} 对应的日期，或 null（无日期）
 */
function getDefaultTaskDate(mode) {
    if (!mode || mode === 'none') return null;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (mode === 'today') return today;
    if (mode === 'tomorrow') {
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);
        return tomorrow;
    }
    if (mode === 'nextmonday') {
        const dayOfWeek = today.getDay(); // 0=周日, 1=周一, ..., 6=周六
        let daysUntilMonday = (8 - dayOfWeek) % 7;
        if (daysUntilMonday === 0) daysUntilMonday = 7;
        const nextMonday = new Date(today);
        nextMonday.setDate(nextMonday.getDate() + daysUntilMonday);
        return nextMonday;
    }
    return null;
}

function formatDate(date) {
    const d = new Date(date);
    return `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')}`;
}

function formatDateTime(date) {
    const d = new Date(date);
    return `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

// ---- 任务时间统一显示（与任务详情栏一致，非今年自动加年份） ----
// 年份前缀：任务时间所在年份 != 今年时返回 "YYYY年"，否则空串
function _mdYearPrefix(d) {
    const cur = new Date().getFullYear();
    return d.getFullYear() !== cur ? `${d.getFullYear()}年` : '';
}
// 单日标签："M月D日" 或 "YYYY年M月D日"（非今年带年份）
function fmtMD(date) {
    const d = new Date(date);
    return `${_mdYearPrefix(d)}${d.getMonth() + 1}月${d.getDate()}日`;
}
// 跨天日期范围串（跨年时两端都带年份，避免歧义）
function fmtMDRange(start, end) {
    const s = new Date(start), e = new Date(end);
    const cur = new Date().getFullYear();
    const crossYear = s.getFullYear() !== e.getFullYear();
    const sShow = crossYear || s.getFullYear() !== cur;
    const eShow = crossYear || e.getFullYear() !== cur;
    const sStr = sShow ? `${s.getFullYear()}年${s.getMonth() + 1}月${s.getDate()}日` : `${s.getMonth() + 1}月${s.getDate()}日`;
    const eStr = eShow ? `${e.getFullYear()}年${e.getMonth() + 1}月${e.getDate()}日` : `${e.getMonth() + 1}月${e.getDate()}日`;
    return `${sStr} - ${eStr}`;
}
// 相对"今天"的日期标签：今天/昨天/明天/后天，超出范围则用 fmtMD（非今年自动带年份）。
// 以"当前时间"为基准计算，供日程视图跨天任务以相对词表述结束/开始日。
function relativeDayLabelForNow(date) {
    const d = new Date(date);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diffDays = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - todayStart) / 86400000);
    if (diffDays === 0) return '今天';
    if (diffDays === -1) return '昨天';
    if (diffDays === 1) return '明天';
    if (diffDays === 2) return '后天';
    return fmtMD(d);
}
// 任务时间统一显示（与任务详情栏一致）：
// 全天(跨天) → "M月D日 - M月D日 (全天)"；全天(单天) → 相对词或 "M月D日 (全天)"；
// 带时间(跨天) → "M月D日 HH:MM - M月D日 HH:MM"；带时间(同天) → "M月D日 HH:MM - HH:MM"；单时间点 → "M月D日 HH:MM"。
// 日期非今年时自动加年份。
function formatTaskTimeLabel(task, withAllDayTag = true) {
    if (!task.startTime) return '';
    const start = new Date(task.startTime);
    if (task.isAllDay) {
        if (task.endTime && isMultiDayTask(task)) {
            return fmtMDRange(start, new Date(task.endTime)) + (withAllDayTag ? ' (全天)' : '');
        }
        return getAllDayLabel(task, withAllDayTag);
    }
    const sTime = formatTime(start);
    if (task.endTime) {
        const end = new Date(task.endTime);
        if (isMultiDayTask(task)) {
            // 跨天带时间 → "M月D日 HH:MM - M月D日 HH:MM"（与任务详情栏一致，非今年自动带年份）
            return `${fmtMD(start)} ${sTime} - ${fmtMD(end)} ${formatTime(end)}`;
        }
        return `${fmtMD(start)} ${sTime} - ${formatTime(end)}`;
    }
    return `${fmtMD(start)} ${sTime}`;
}

function formatTime(date) {
    const d = new Date(date);
    return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

// 格式化任务时间用于toast显示（如"2026年1月1日 13:00~15:00"），无startTime返回空串
function formatTaskTimeForToast(task) {
    if (!task.startTime) return '';
    const start = new Date(task.startTime);
    const dateStr = `${_mdYearPrefix(start)}${start.getMonth() + 1}月${start.getDate()}日`;
    if (task.isAllDay) return dateStr;
    const timeStr = `${start.getHours().toString().padStart(2, '0')}:${start.getMinutes().toString().padStart(2, '0')}`;
    if (task.endTime) {
        const end = new Date(task.endTime);
        const endTimeStr = `${end.getHours().toString().padStart(2, '0')}:${end.getMinutes().toString().padStart(2, '0')}`;
        return `${dateStr} ${timeStr}~${endTimeStr}`;
    }
    return `${dateStr} ${timeStr}`;
}

// 构造带任务时间的toast消息：有时间显示"标题（时间）"，无时间只显示标题
function buildTaskToastMessage(task) {
    const title = task.title || '新任务';
    const timeStr = formatTaskTimeForToast(task);
    return timeStr ? `${title}（${timeStr}）` : title;
}

// 判断任务是否跨天（有startTime和endTime，且不在同一天）
function isMultiDayTask(task) {
    if (!task.startTime || !task.endTime) return false;
    const start = new Date(task.startTime);
    const end = new Date(task.endTime);
    return !isSameDay(start, end);
}

// 判断任务在指定日期是否可见（跨天任务在每一天都可见）
function isTaskVisibleOnDate(task, date) {
    if (!task.startTime) {
        return isSameDay(new Date(task.createdAt), date);
    }
    const start = new Date(task.startTime);
    if (isMultiDayTask(task)) {
        // 跨天任务：在开始日期到结束日期之间的每一天都可见
        const end = new Date(task.endTime);
        const dateOnly = new Date(date.getFullYear(), date.getMonth(), date.getDate());
        const startOnly = new Date(start.getFullYear(), start.getMonth(), start.getDate());
        const endOnly = new Date(end.getFullYear(), end.getMonth(), end.getDate());
        return dateOnly >= startOnly && dateOnly <= endOnly;
    }
    return isSameDay(start, date);
}


// 第二象限（重要不紧急）逾期判定阈值
// 7 天：卡片开始显示「逾期 N 天」徽章；30 天：进视图时弹出提醒（避免新导入数据一进视图就弹）
const QUADRANT_STAGNATION_DAYS = 7;
const QUADRANT_STAGNATION_ALERT_DAYS = 30;

// 计算任务在第二象限（重要不紧急）的逾期天数
// 基准取 startTime 与 createdAt 中「较晚」的一个：若直接用 startTime，
// 日程日期早于创建时间的任务（如 8 月创建、排期在 1 月）会被算成已逾期数百天
function getQuadrantStagnationDays(task) {
    if (!task.important || task.urgent || task.completed) return 0;
    const startTs = task.startTime ? new Date(task.startTime).getTime() : null;
    const createdTs = task.createdAt ? new Date(task.createdAt).getTime() : null;
    let baseTs;
    if (startTs === null && createdTs === null) return 0;
    else if (startTs === null) baseTs = createdTs;
    else if (createdTs === null) baseTs = startTs;
    else baseTs = Math.max(startTs, createdTs);
    const diffMs = new Date().getTime() - baseTs;
    return Math.floor(diffMs / (1000 * 60 * 60 * 24));
}

// 逾期档位：0=未达阈值 1=7~30 天 2=30~90 天 3=超过 90 天
function getQuadrantStagnationLevel(task) {
    const days = getQuadrantStagnationDays(task);
    if (days <= QUADRANT_STAGNATION_DAYS) return 0;
    if (days <= 30) return 1;
    if (days <= 90) return 2;
    return 3;
}


function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

// ==================== 系统字体检测 ====================
// 常见系统字体列表（按平台分组），通过 canvas 渲染对比检测是否已安装
// 注意：浏览器无法枚举系统已安装字体，只能检测已知字体名是否存在。
// 用户自行安装的字体（如"汉仪有圆"）若不在列表中，需通过手动输入功能添加。
const SYSTEM_FONT_CANDIDATES = [
    // Windows 系统字体
    'Microsoft YaHei', 'Microsoft YaHei UI', 'SimSun', 'SimHei', 'KaiTi', 'FangSong',
    'Microsoft JhengHei', 'Microsoft JhengHei UI', 'DFKai-SB',
    // macOS 系统字体
    'PingFang SC', 'PingFang TC', 'PingFang HK', 'Hiragino Sans GB', 'STHeiti', 'STHeiti Light',
    'STKaiti', 'STSong', 'STFangsong', 'Songti SC', 'Kaiti SC', 'Heiti SC', 'Apple SD Gothic Neo',
    // Linux 常见
    'WenQuanYi Micro Hei', 'WenQuanYi Zen Hei', 'Source Han Sans SC', 'Source Han Sans CN',
    'Source Han Serif SC', 'Noto Sans CJK SC', 'Noto Sans CJK TC', 'Noto Serif CJK SC',
    'Droid Sans Fallback', 'AR PL UMing CN', 'AR PL UKai CN',
    // 通用西文/无衬线
    'Arial', 'Helvetica', 'Helvetica Neue', 'Times New Roman', 'Georgia', 'Tahoma',
    'Verdana', 'Trebuchet MS', 'Segoe UI', 'Roboto', 'Ubuntu', 'Cantarell',
    // 思源系列
    'Source Han Sans', 'Source Han Serif', 'Noto Sans', 'Noto Serif',
    // 汉仪系列（常见）
    'HYQiHei', 'HYRuiYuanW', 'HYYuanLong', 'HYZhuanKai', 'HYYouRounded', 'HYSongKeBen',
    'HYYouYu', 'HYYoYo', 'HYSenSen', 'HYShuSongEr', 'HYZongYi', 'HYLeiSu',
    // 方正系列（常见）
    'FZShuTi', 'FZKai-Z03', 'FZLiShu', 'FZXiHei', 'FZCuHei', 'FZDaHei-B02S', 'FZXiaoBiaoSong',
    'FZYaoTi', 'FZXiYuanSong', 'FZWeiBei', 'FZNewShuSong', 'FZHei-B01', 'FZSong-B01',
    // 华康系列（常见）
    'DFKai-SB', 'DFPingJu', 'DFGothic', 'DFSong', 'DFMing', 'DFYuan', 'DFKanYu',
    // 其他常见中文商用字体
    'YouYuan', 'HuaWenKaiTi', 'HuaWenSongTi', 'HuaWenHeiTi', 'STXihei', 'STZhongsong',
    'STKaiti', 'STSong', 'STFangsong', 'STXingkai', 'STHupo', 'STLiti', 'STXinwei',
    'LiSu', 'YouYuan', 'HuaWenCaiYun', 'HuaWenLiShu', 'HuaWenXingKai',
    // 系统英文装饰字体
    'Consolas', 'Courier New', 'Monaco', 'Menlo', 'Cascadia Code', 'JetBrains Mono',
    'Fira Code', 'Source Code Pro', 'Crimson Text', 'Playfair Display'
];

// 用 canvas 检测单个字体是否已安装
// 复用同一个 canvas：旧实现每个候选字体新建 canvas + 2 次 measureText，
// 110 个候选累计 ~400ms，是设置面板打开卡顿的来源之一
let _fontProbeCanvas = null;
function _isFontAvailable(fontName) {
    if (!fontName || typeof fontName !== 'string') return false;
    if (!_fontProbeCanvas) _fontProbeCanvas = document.createElement('canvas');
    const ctx = _fontProbeCanvas.getContext('2d');
    const testText = '测试字体mmmwWW1234中文';
    // 基准字体（普遍存在的 monospace）
    const baselineFont = 'monospace';
    ctx.font = '72px ' + baselineFont;
    const baselineWidth = ctx.measureText(testText).width;
    ctx.font = '72px "' + fontName + '", ' + baselineFont;
    const testWidth = ctx.measureText(testText).width;
    // 若宽度变化，说明字体已安装（fallback 不会被触发）
    return Math.abs(testWidth - baselineWidth) > 0.1;
}

// 返回系统已安装的字体列表（去重，按候选顺序）
// 若传入 extraFonts 参数，会额外检测这些字体名
function detectSystemFonts(extraFonts) {
    const available = [];
    const seen = new Set();
    const allCandidates = extraFonts && Array.isArray(extraFonts)
        ? [...extraFonts, ...SYSTEM_FONT_CANDIDATES]
        : SYSTEM_FONT_CANDIDATES;
    for (const font of allCandidates) {
        if (seen.has(font)) continue;
        if (_isFontAvailable(font)) {
            available.push(font);
            seen.add(font);
        }
    }
    return available;
}

// ==================== Google Fonts（仅在线版使用） ====================
// 精选中文友好的 Google Fonts 字体目录
const GOOGLE_FONTS_LIST = [
    { family: 'Noto Sans SC', label: '思源黑体（简）', weights: '400;500;700' },
    { family: 'Noto Serif SC', label: '思源宋体（简）', weights: '400;500;700' },
    { family: 'Noto Sans TC', label: '思源黑体（繁）', weights: '400;500;700' },
    { family: 'Noto Serif TC', label: '思源宋体（繁）', weights: '400;500;700' },
    { family: 'ZCOOL XiaoWei', label: '站酷小薇', weights: '400' },
    { family: 'ZCOOL KuaiLe', label: '站酷快乐体', weights: '400' },
    { family: 'ZCOOL QingKe HuangYou', label: '站酷庆科黄油', weights: '400' },
    { family: 'Ma Shan Zheng', label: '马善政楷书', weights: '400' },
    { family: 'Long Cang', label: '龙藏行书', weights: '400' },
    { family: 'Liu Jian Mao Cao', label: '柳建毛草', weights: '400' },
    { family: 'Zhi Mang Xing', label: '志莽行书', weights: '400' }
];

const _loadedGoogleFonts = new Set();

// 判断字体名是否属于 Google Fonts 目录
function isGoogleFont(fontFamily) {
    if (!fontFamily) return false;
    return GOOGLE_FONTS_LIST.some(f => f.family === fontFamily);
}

// 动态加载 Google Font 样式表，加载完成后回调
function loadGoogleFont(fontFamily, callback) {
    if (!fontFamily || !isGoogleFont(fontFamily)) {
        if (callback) callback();
        return;
    }
    if (_loadedGoogleFonts.has(fontFamily)) {
        if (callback) callback();
        return;
    }
    // 仅在线版加载；离线版无互联网，直接回调
    if (typeof window !== 'undefined' && window._WEB_VERSION !== 'online') {
        if (callback) callback();
        return;
    }
    const entry = GOOGLE_FONTS_LIST.find(f => f.family === fontFamily);
    const familyParam = fontFamily.replace(/ /g, '+');
    const weightSpec = entry && entry.weights ? ':wght@' + entry.weights : '';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=' + familyParam + weightSpec + '&display=swap';
    link.onload = function() {
        _loadedGoogleFonts.add(fontFamily);
        if (callback) callback();
    };
    link.onerror = function() {
        console.warn('Failed to load Google Font:', fontFamily);
        if (callback) callback();
    };
    document.head.appendChild(link);
}

// ==================== 主题配色系统 ====================
// 包含：内置配色（3套，适配深色/浅色）、自定义强调色生成、背景图提取（3套）
// 调色板结构：
//   - 内置/自定义/背景图提取：均采用 { light: {...}, dark: {...} } 双变体结构，
//     根据当前主题自动选择变体，确保文字与背景对比度始终达标
//   - 背景图提取的 3 套：vibrant（鲜艳）/ muted（柔和）/ steady（沉稳）

// 内置配色方案（每套含 light/dark 双变体）
const BUILTIN_PALETTES = {
    blue: {
        light: {
            accent: '#3b82f6', accentHover: '#2563eb',
            accentSecondary: '#60a5fa', accentBg: '#eff6ff', accentBgStrong: '#dbeafe',
            accentTextDark: '#2563eb', accentLight: '#60a5fa',
            bgPrimary: '#f9fafb', bgPrimaryRgb: '249,250,251',
            bgSecondary: '#ffffff', bgSecondaryRgb: '255,255,255',
            bgTertiary: '#f3f4f6', bgTertiaryRgb: '243,244,246',
            textPrimary: '#111827', textSecondary: '#6b7280', textMuted: '#78716c',
            border: '#e5e7eb'
        },
        dark: {
            accent: '#60a5fa', accentHover: '#3b82f6',
            accentSecondary: '#93c5fd', accentBg: 'rgba(59,130,246,0.15)', accentBgStrong: 'rgba(59,130,246,0.25)',
            accentTextDark: '#93c5fd', accentLight: '#93c5fd',
            bgPrimary: '#111827', bgPrimaryRgb: '17,24,39',
            bgSecondary: '#1f2937', bgSecondaryRgb: '31,41,55',
            bgTertiary: '#374151', bgTertiaryRgb: '55,65,81',
            textPrimary: '#f9fafb', textSecondary: '#d1d5db', textMuted: '#a8a29e',
            border: '#374151'
        }
    },
    // 春野 / 夕照：仅强调色组（accent 系）带各自色相；中性面全套（bgPrimary / bgSecondary /
    // bgTertiary / textPrimary / textSecondary / textMuted / border）与星夜一致，避免同一个
    // 组件（如详情栏「设置时间」底色）在不同配色下从灰底跳成绿/黄底。
    // ⚠️ 改中性面时须三套同步；bgTertiaryRgb / bgPrimaryRgb / bgSecondaryRgb 供背景图模式毛玻璃使用。
    green: {
        light: {
            accent: '#10B981', accentHover: '#059669',
            accentSecondary: '#34D399', accentBg: '#ecfdf5', accentBgStrong: '#d1fae5',
            accentTextDark: '#059669', accentLight: '#34D399',
            bgPrimary: '#f9fafb', bgPrimaryRgb: '249,250,251',
            bgSecondary: '#ffffff', bgSecondaryRgb: '255,255,255',
            bgTertiary: '#f3f4f6', bgTertiaryRgb: '243,244,246',
            textPrimary: '#111827', textSecondary: '#6b7280', textMuted: '#78716c',
            border: '#e5e7eb'
        },
        dark: {
            accent: '#10B981', accentHover: '#059669',
            accentSecondary: '#34D399', accentBg: 'rgba(16,185,129,0.15)', accentBgStrong: 'rgba(16,185,129,0.25)',
            accentTextDark: '#6ee7b7', accentLight: '#6ee7b7',
            bgPrimary: '#111827', bgPrimaryRgb: '17,24,39',
            bgSecondary: '#1f2937', bgSecondaryRgb: '31,41,55',
            bgTertiary: '#374151', bgTertiaryRgb: '55,65,81',
            textPrimary: '#f9fafb', textSecondary: '#d1d5db', textMuted: '#a8a29e',
            border: '#374151'
        }
    },
    amber: {
        light: {
            accent: '#F59E0B', accentHover: '#D97706',
            accentSecondary: '#FBBF24', accentBg: '#FEF3C7', accentBgStrong: '#FDE68A',
            accentTextDark: '#B45309', accentLight: '#FBBF24',
            bgPrimary: '#f9fafb', bgPrimaryRgb: '249,250,251',
            bgSecondary: '#ffffff', bgSecondaryRgb: '255,255,255',
            bgTertiary: '#f3f4f6', bgTertiaryRgb: '243,244,246',
            textPrimary: '#111827', textSecondary: '#6b7280', textMuted: '#78716c',
            border: '#e5e7eb'
        },
        dark: {
            accent: '#FBBF24', accentHover: '#FCD34D',
            accentSecondary: '#F59E0B', accentBg: 'rgba(245,158,11,0.15)', accentBgStrong: 'rgba(245,158,11,0.25)',
            accentTextDark: '#FCD34D', accentLight: '#FCD34D',
            bgPrimary: '#111827', bgPrimaryRgb: '17,24,39',
            bgSecondary: '#1f2937', bgSecondaryRgb: '31,41,55',
            bgTertiary: '#374151', bgTertiaryRgb: '55,65,81',
            textPrimary: '#f9fafb', textSecondary: '#d1d5db', textMuted: '#a8a29e',
            border: '#374151'
        }
    }
};

// hex 转 RGB
function _hexToRgb(hex) {
    hex = hex.replace('#', '');
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    return [parseInt(hex.substr(0, 2), 16), parseInt(hex.substr(2, 2), 16), parseInt(hex.substr(4, 2), 16)];
}

// 根据强调色 hex 生成完整调色板（含 light/dark 双变体，WCAG 对比度验证）
function generatePaletteFromAccent(hex) {
    try {
        const [r, g, b] = _hexToRgb(hex);
        const [h, s, l] = _rgbToHsl(r, g, b);

        // ---- Light 变体：浅色背景 + 强调色 ----
        const lBgPrimary = _hslToRgb(h, 0.15, 0.97);
        const lBgSecondary = _hslToRgb(h, 0.08, 1.0);
        const lBgTertiary = _hslToRgb(h, 0.18, 0.93);
        // 强调色：**原样保留传入的颜色**（旧行为会重写为 HSL(h, s+0.15, 0.5)，
        // 导致「输入色 ≠ 得到色」，例如 #8b5cf6 变成 #4e00ff）；
        // 仅当它与背景对比度不足（<3:1）时才做最小幅度的明度修正。
        const lAccent = _ensureContrast([h, s, l], lBgPrimary, 3.0);
        const lAccentHover = _ensureContrast([h, Math.min(1, s + 0.05), Math.max(0, l - 0.08)], lBgPrimary, 3.0);
        const lAccentSecondary = _ensureContrast([h, Math.min(1, s + 0.05), Math.min(1, l + 0.12)], lBgPrimary, 3.0);
        const lAccentBg = _hslToRgb(h, 0.3, 0.95);
        const lAccentBgStrong = _hslToRgb(h, 0.4, 0.9);
        const lAccentTextDark = _ensureContrast([h, Math.min(1, s + 0.05), Math.max(0, l - 0.15)], lBgPrimary, 4.5);
        const lAccentLight = _ensureContrast([h, Math.min(1, s + 0.05), Math.min(1, l + 0.12)], lBgPrimary, 3.0);
        const lTextPrimary = _ensureContrast([h, 0.2, 0.12], lBgPrimary, 4.5);
        const lTextSecondary = _ensureContrast([h, 0.1, 0.4], lBgPrimary, 3.0);
        const lTextMuted = _ensureContrast([h, 0.08, 0.5], lBgPrimary, 3.0);
        const lBorder = _hslToRgb(h, 0.15, 0.88);

        // ---- Dark 变体：深色背景 + 强调色 ----
        const dBgPrimary = _hslToRgb(h, 0.15, 0.1);
        const dBgSecondary = _hslToRgb(h, 0.18, 0.15);
        const dBgTertiary = _hslToRgb(h, 0.15, 0.22);
        // 同上：深色变体的强调色同样以传入颜色为准，仅在对比度不足时提亮
        const dAccent = _ensureContrast([h, s, l], dBgPrimary, 3.0);
        const dAccentHover = _ensureContrast([h, Math.min(1, s + 0.05), Math.min(1, l + 0.08)], dBgPrimary, 3.0);
        const dAccentSecondary = _ensureContrast([h, Math.min(1, s + 0.05), Math.min(1, l + 0.06)], dBgPrimary, 3.0);
        const dAccentBgRgb = _hslToRgb(h, Math.min(1, s + 0.1), 0.3);
        const dAccentBgStrongRgb = _hslToRgb(h, Math.min(1, s + 0.1), 0.35);
        const dAccentTextDark = _ensureContrast([h, Math.min(1, s + 0.05), Math.min(1, l + 0.2)], dBgPrimary, 4.5);
        const dAccentLight = _ensureContrast([h, Math.min(1, s + 0.05), Math.min(1, l + 0.15)], dBgPrimary, 3.0);
        const dTextPrimary = _ensureContrast([h, 0.1, 0.95], dBgPrimary, 4.5);
        const dTextSecondary = _ensureContrast([h, 0.08, 0.75], dBgPrimary, 3.0);
        const dTextMuted = _ensureContrast([h, 0.06, 0.6], dBgPrimary, 3.0);
        const dBorder = _hslToRgb(h, 0.12, 0.28);

        return {
            light: {
                accent: _rgbToHex(...lAccent), accentHover: _rgbToHex(...lAccentHover),
                accentSecondary: _rgbToHex(...lAccentSecondary),
                accentBg: _rgbToHex(...lAccentBg), accentBgStrong: _rgbToHex(...lAccentBgStrong),
                accentTextDark: _rgbToHex(...lAccentTextDark), accentLight: _rgbToHex(...lAccentLight),
                bgPrimary: _rgbToHex(...lBgPrimary), bgPrimaryRgb: _rgbToRgbStr(...lBgPrimary),
                bgSecondary: _rgbToHex(...lBgSecondary), bgSecondaryRgb: _rgbToRgbStr(...lBgSecondary),
                bgTertiary: _rgbToHex(...lBgTertiary), bgTertiaryRgb: _rgbToRgbStr(...lBgTertiary),
                textPrimary: _rgbToHex(...lTextPrimary), textSecondary: _rgbToHex(...lTextSecondary),
                textMuted: _rgbToHex(...lTextMuted), border: _rgbToHex(...lBorder)
            },
            dark: {
                accent: _rgbToHex(...dAccent), accentHover: _rgbToHex(...dAccentHover),
                accentSecondary: _rgbToHex(...dAccentSecondary),
                accentBg: 'rgba(' + _rgbToRgbStr(...dAccentBgRgb) + ',0.15)',
                accentBgStrong: 'rgba(' + _rgbToRgbStr(...dAccentBgStrongRgb) + ',0.25)',
                accentTextDark: _rgbToHex(...dAccentTextDark), accentLight: _rgbToHex(...dAccentLight),
                bgPrimary: _rgbToHex(...dBgPrimary), bgPrimaryRgb: _rgbToRgbStr(...dBgPrimary),
                bgSecondary: _rgbToHex(...dBgSecondary), bgSecondaryRgb: _rgbToRgbStr(...dBgSecondary),
                bgTertiary: _rgbToHex(...dBgTertiary), bgTertiaryRgb: _rgbToRgbStr(...dBgTertiary),
                textPrimary: _rgbToHex(...dTextPrimary), textSecondary: _rgbToHex(...dTextSecondary),
                textMuted: _rgbToHex(...dTextMuted), border: _rgbToHex(...dBorder)
            }
        };
    } catch (e) {
        console.error('generatePaletteFromAccent failed:', e);
        return null;
    }
}

// 根据调色板名解析出调色板对象（用于应用和预览）
// 支持的 key：none / builtin:blue / builtin:green / builtin:amber / custom:<hex> / vibrant / muted / steady
// 优先级：用户编辑后的 customPalettes > 内置 BUILTIN_PALETTES / themePaletteColors
// 返回的对象可能是 {light, dark} 双变体结构或扁平结构，由 applyPaletteToCssVars 统一处理
function resolvePaletteObject(name) {
    if (!name || name === 'none') return null;
    // 用户编辑后的调色板优先（含内置和背景图提取的）
    if (settings.customPalettes && settings.customPalettes[name]) {
        return settings.customPalettes[name];
    }
    if (name.startsWith('builtin:')) {
        const key = name.substring(8);
        return BUILTIN_PALETTES[key] || null;
    }
    if (name.startsWith('custom:')) {
        const hex = name.substring(7);
        return generatePaletteFromAccent(hex);
    }
    if (settings.themePaletteColors && settings.themePaletteColors[name]) {
        return settings.themePaletteColors[name];
    }
    return null;
}

// 根据当前配色（背景图取色方案）的强调色，查找色相最接近的内置配色方案
// 用于删除背景图时的自动回退：vibrant/muted/steady 失效后，
// 切换到与原强调色色相最接近的内置配色（星夜/春野/夕照），尽量保持视觉延续
function findClosestBuiltinPalette(paletteName) {
    const FALLBACK = 'builtin:blue';
    try {
        const palette = resolvePaletteObject(paletteName);
        if (!palette) return FALLBACK;
        const isDark = isDarkThemeActive();
        const variant = (palette.light && palette.dark)
            ? (isDark ? palette.dark : palette.light)
            : palette;
        if (!variant || !variant.accent) return FALLBACK;
        const [r, g, b] = _hexToRgb(variant.accent);
        const [hue, sat] = _rgbToHsl(r, g, b);
        // 近似无彩色（低饱和）时色相无参考意义，直接回退默认
        if (sat < 0.12) return FALLBACK;
        let best = FALLBACK, bestDist = Infinity;
        Object.keys(BUILTIN_PALETTES).forEach(function (key) {
            const builtin = BUILTIN_PALETTES[key];
            const bv = (builtin.light && builtin.dark)
                ? (isDark ? builtin.dark : builtin.light)
                : builtin;
            const [br, bg, bb] = _hexToRgb(bv.accent);
            const [bh] = _rgbToHsl(br, bg, bb);
            let dist = Math.abs(hue - bh);
            if (dist > 180) dist = 360 - dist;
            if (dist < bestDist) { bestDist = dist; best = 'builtin:' + key; }
        });
        return best;
    } catch (e) {
        console.error('findClosestBuiltinPalette failed:', e);
        return FALLBACK;
    }
}

// 修复旧版本遗留数据：内置配色被用户编辑后，深色变体(dark)的次级背景
// 可能被误存为白色(#fff)，导致深色模式下出现白色面板。此类纯白的次级背景
// 对深色变体而言必然是错误的，直接丢弃该内置配色的自定义记录，回退到修正后的内置值。
function repairStalePaletteCustoms() {
    if (!settings.customPalettes) return;
    const WHITE_VALUES = ['#ffffff', '#fff', 'rgb(255,255,255)', 'rgba(255,255,255,1)'];
    Object.keys(BUILTIN_PALETTES).forEach(function (key) {
        const name = 'builtin:' + key;
        const p = settings.customPalettes[name];
        if (p && p.dark && WHITE_VALUES.indexOf(String(p.dark.bgSecondary).toLowerCase()) !== -1) {
            delete settings.customPalettes[name];
        }
    });
    if (settings.customPalettes && Object.keys(settings.customPalettes).length === 0) {
        settings.customPalettes = null;
    }
}

// 背景图取色调色板数据迁移：
// 旧版本 vibrant/muted/dark 为扁平结构（无 light/dark 双变体），且 'dark' 键在新版本中
// 已重命名为 'steady'。本函数：
//   1. 检测 themePaletteColors 是否为旧扁平格式，若是则清空（用户需重新提取）
//   2. 同时清空 customPalettes 中遗留的 vibrant/muted/dark/steady 编辑记录
//   3. 若 themePalette 仍指向 'dark'，迁移为 'steady'（仅当 themePaletteColors 为新格式时才有效）
//   4. 若 themePalette 指向已被清空的 vibrant/muted/steady，重置为 'none'
function migrateBgImagePalettes() {
    var BG_PALETTE_KEYS = ['vibrant', 'muted', 'dark', 'steady'];
    var tp = settings.themePaletteColors;
    var hasOldFormat = false;
    if (tp) {
        // 旧扁平格式：vibrant/muted/dark 任一存在但不包含 light/dark 子键
        BG_PALETTE_KEYS.forEach(function (key) {
            if (tp[key] && !tp[key].light && !tp[key].dark) {
                hasOldFormat = true;
            }
        });
    }
    if (hasOldFormat) {
        // 旧格式无法直接迁移到双变体结构，清空让用户重新提取
        settings.themePaletteColors = null;
        // themePalette 若指向任意背景图调色板，重置为 none（避免悬空引用）
        if (BG_PALETTE_KEYS.indexOf(settings.themePalette) !== -1) {
            settings.themePalette = 'none';
        }
    } else if (tp) {
        // 新格式：将 'dark' 键重命名为 'steady'
        if (tp.dark && !tp.steady) {
            tp.steady = tp.dark;
            delete tp.dark;
        }
        if (settings.themePalette === 'dark') {
            settings.themePalette = 'steady';
        }
    } else {
        // 无 themePaletteColors：仅做 themePalette 命名迁移
        if (settings.themePalette === 'dark') {
            settings.themePalette = 'steady';
        }
    }
    // 丢弃 customPalettes 中遗留的背景图调色板编辑记录
    // （旧扁平结构与新双变体结构不兼容，按用户确认直接丢弃）
    if (settings.customPalettes) {
        BG_PALETTE_KEYS.forEach(function (key) {
            delete settings.customPalettes[key];
        });
        if (Object.keys(settings.customPalettes).length === 0) {
            settings.customPalettes = null;
        }
    }
}

// 「自定义主题色」入口下线后的数据迁移（2026-09-24）：
// 旧版本允许用户输入任意 hex 一键生成整套配色，key 为 'custom:<hex>'。
// 该入口已移除（能力下沉为内置配色卡上的「按强调色重新派生其他层次」），故：
//   1. 把当前选中的 custom:<hex> 迁移到**色相最接近的内置配色**，并把当时的配色对象
//      原样写入 customPalettes[builtin:xxx]，保证迁移前后视觉不跳变；
//   2. 清除 settings.customAccent 与所有 custom:<hex> 残留记录 —— 否则重新输入同一 hex
//      会静默沿用旧编辑（旧实现「改 hex 就重新派生」约定里的漏洞）。
function migrateCustomAccentToBuiltin() {
    var tp = settings.themePalette;
    if (tp && tp.indexOf('custom:') === 0) {
        var target = findClosestBuiltinPalette(tp);
        // 必须在清理前读取：resolvePaletteObject 会优先返回用户编辑过的 custom 调色板
        var pal = resolvePaletteObject(tp);
        if (target && pal) {
            if (!settings.customPalettes) settings.customPalettes = {};
            // 当前生效的是 custom:<hex>，故以内置配色为容器时以它为准（覆盖该内置配色的同名记录）
            settings.customPalettes[target] = pal;
        }
        settings.themePalette = target || 'none';
    }
    settings.customAccent = null;
    if (settings.customPalettes) {
        Object.keys(settings.customPalettes).forEach(function (key) {
            if (key.indexOf('custom:') === 0) delete settings.customPalettes[key];
        });
        if (Object.keys(settings.customPalettes).length === 0) settings.customPalettes = null;
    }
}

// ==================== 背景图主题色提取（从背景图生成 3 套调色板） ====================
// 三种风格：vibrant（鲜艳）/ muted（柔和）/ steady（沉稳）
// 每套含 light/dark 双变体，根据当前主题自动选择，确保文字与背景对比度始终达标。
// 每个变体包含：accent（强调色）、bgPrimary/bgSecondary/bgTertiary（背景）、textPrimary/textSecondary/textMuted（文字）、border（边框）

// RGB 转 HSL
function _rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h, s, l = (max + min) / 2;
    if (max === min) { h = s = 0; }
    else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r: h = (g - b) / d + (g < b ? 6 : 0); break;
            case g: h = (b - r) / d + 2; break;
            case b: h = (r - g) / d + 4; break;
        }
        h /= 6;
    }
    return [h * 360, s, l];
}

// HSL 转 RGB（返回 [r,g,b] 0-255）
function _hslToRgb(h, s, l) {
    h /= 360;
    let r, g, b;
    if (s === 0) { r = g = b = l; }
    else {
        const hue2rgb = (p, q, t) => {
            if (t < 0) t += 1;
            if (t > 1) t -= 1;
            if (t < 1/6) return p + (q - p) * 6 * t;
            if (t < 1/2) return q;
            if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
            return p;
        };
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = hue2rgb(p, q, h + 1/3);
        g = hue2rgb(p, q, h);
        b = hue2rgb(p, q, h - 1/3);
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

// RGB 转十六进制
function _rgbToHex(r, g, b) {
    return '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
}

// 将 [r,g,b] 转为 "r,g,b" 字符串（用于 CSS 变量 -xxx-rgb）
function _rgbToRgbStr(r, g, b) {
    return r + ',' + g + ',' + b;
}

// WCAG 相对亮度（输入 0-255 RGB，返回 0-1 亮度值）
function _relativeLuminance(r, g, b) {
    const toLinear = (c) => {
        c /= 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

// WCAG 对比度比（输入两组 [r,g,b]，返回 1-21）
function _contrastRatio(rgb1, rgb2) {
    const l1 = _relativeLuminance(rgb1[0], rgb1[1], rgb1[2]);
    const l2 = _relativeLuminance(rgb2[0], rgb2[1], rgb2[2]);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
}

// 在 HSL 空间中调整文字色亮度以满足 WCAG 对比度阈值
// textHsl: [h, s, l]；bgRgb: [r,g,b]；threshold: 4.5（正文）或 3.0（次要文字）
// 返回 [r, g, b]
function _ensureContrast(textHsl, bgRgb, threshold) {
    let [h, s, l] = textHsl;
    const bgLum = _relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]);
    const bgIsLight = bgLum > 0.5;
    let candidate = _hslToRgb(h, s, l);
    let attempts = 0;
    while (_contrastRatio(candidate, bgRgb) < threshold && attempts < 30) {
        if (bgIsLight) {
            // 背景亮 → 文字变深
            l = Math.max(0.02, l - 0.04);
        } else {
            // 背景暗 → 文字变浅
            l = Math.min(0.98, l + 0.04);
        }
        candidate = _hslToRgb(h, s, l);
        attempts++;
    }
    return candidate;
}

// 从图片像素数据提取主色调（简化版 K-Means 聚类，返回最多 5 种主色）
function _extractDominantColors(imageData, maxColors) {
    const data = imageData.data;
    // 采样：每隔 N 个像素取一个，避免数据量过大
    const step = Math.max(4, Math.floor(data.length / 4000) * 4);
    const samples = [];
    for (let i = 0; i < data.length; i += step) {
        const r = data[i], g = data[i+1], b = data[i+2], a = data[i+3];
        if (a < 128) continue; // 跳过透明像素
        // 量化以减少颜色种类（每通道压缩到 16 级）
        samples.push([Math.round(r/16)*16, Math.round(g/16)*16, Math.round(b/16)*16]);
    }
    // 频率统计，取 Top N
    const freq = new Map();
    for (const c of samples) {
        const key = c.join(',');
        freq.set(key, (freq.get(key) || 0) + 1);
    }
    const sorted = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxColors);
    return sorted.map(e => e[0].split(',').map(Number));
}

// 根据主色调生成 3 套调色板（每套含 light/dark 双变体）
// options.randomPerturb: 是否对色相/饱和度/亮度加随机扰动（用于"重新生成"按钮）
function generateThemePalettes(dominantColors, options) {
    if (!dominantColors || dominantColors.length === 0) return null;
    options = options || {};

    // 选最饱和的颜色作为主色参考
    let mainColor = dominantColors[0];
    let maxSat = -1;
    for (const c of dominantColors) {
        const [h, s, l] = _rgbToHsl(c[0], c[1], c[2]);
        if (s > maxSat && l > 0.15 && l < 0.85) {
            maxSat = s;
            mainColor = c;
        }
    }
    let [h, s, l] = _rgbToHsl(mainColor[0], mainColor[1], mainColor[2]);
    let hue = h;

    // 随机扰动（仅在"重新生成"时启用，幅度 ±5%）
    if (options.randomPerturb) {
        hue = (hue + (Math.random() - 0.5) * 18 + 360) % 360; // ±9°
        s = Math.max(0.1, Math.min(1, s + (Math.random() - 0.5) * 0.1));
        l = Math.max(0.15, Math.min(0.85, l + (Math.random() - 0.5) * 0.1));
    }

    const palettes = {};

    // ---- 1. Vibrant 鲜艳风格：高饱和强调色 ----
    palettes.vibrant = {
        light: _buildVibrantLight(hue, s),
        dark: _buildVibrantDark(hue, s)
    };

    // ---- 2. Muted 柔和风格：低饱和、温和色调 ----
    palettes.muted = {
        light: _buildMutedLight(hue, s),
        dark: _buildMutedDark(hue, s)
    };

    // ---- 3. Steady 沉稳风格：中性、低饱和、稳定 ----
    palettes.steady = {
        light: _buildSteadyLight(hue, s),
        dark: _buildSteadyDark(hue, s)
    };

    return palettes;
}

// ---- Vibrant 鲜艳：高饱和强调色 ----
// Light 变体：浅色背景 + 高饱和强调色 + 深色文字
function _buildVibrantLight(hue, s) {
    const accent = _hslToRgb(hue, Math.min(1, s + 0.2), 0.5);
    const accentHover = _hslToRgb(hue, Math.min(1, s + 0.2), 0.42);
    const bgPrimary = _hslToRgb(hue, 0.15, 0.97);
    const bgSecondary = _hslToRgb(hue, 0.1, 1.0);
    const bgTertiary = _hslToRgb(hue, 0.18, 0.94);
    const textPrimary = _ensureContrast([hue, 0.2, 0.12], bgPrimary, 4.5);
    const textSecondary = _ensureContrast([hue, 0.1, 0.4], bgPrimary, 3.0);
    const textMuted = _ensureContrast([hue, 0.08, 0.5], bgPrimary, 3.0);
    const border = _hslToRgb(hue, 0.15, 0.88);
    return _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
        textPrimary, textSecondary, textMuted, border);
}

// Dark 变体：深色背景 + 高饱和明亮强调色 + 浅色文字
function _buildVibrantDark(hue, s) {
    const accent = _hslToRgb(hue, Math.min(1, s + 0.2), 0.62);
    const accentHover = _hslToRgb(hue, Math.min(1, s + 0.2), 0.72);
    const bgPrimary = _hslToRgb(hue, 0.15, 0.1);
    const bgSecondary = _hslToRgb(hue, 0.18, 0.15);
    const bgTertiary = _hslToRgb(hue, 0.15, 0.22);
    const textPrimary = _ensureContrast([hue, 0.1, 0.95], bgPrimary, 4.5);
    const textSecondary = _ensureContrast([hue, 0.08, 0.75], bgPrimary, 3.0);
    const textMuted = _ensureContrast([hue, 0.06, 0.6], bgPrimary, 3.0);
    const border = _hslToRgb(hue, 0.12, 0.28);
    return _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
        textPrimary, textSecondary, textMuted, border);
}

// ---- Muted 柔和：低饱和、温和色调 ----
// Light 变体：柔和浅色背景 + 低饱和强调色
function _buildMutedLight(hue, s) {
    const accent = _hslToRgb(hue, Math.max(0.3, s * 0.7), 0.5);
    const accentHover = _hslToRgb(hue, Math.max(0.3, s * 0.7), 0.42);
    const bgPrimary = _hslToRgb(hue, 0.08, 0.96);
    const bgSecondary = _hslToRgb(hue, 0.05, 0.99);
    const bgTertiary = _hslToRgb(hue, 0.1, 0.93);
    const textPrimary = _ensureContrast([hue, 0.1, 0.18], bgPrimary, 4.5);
    const textSecondary = _ensureContrast([hue, 0.06, 0.42], bgPrimary, 3.0);
    const textMuted = _ensureContrast([hue, 0.05, 0.5], bgPrimary, 3.0);
    const border = _hslToRgb(hue, 0.08, 0.87);
    return _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
        textPrimary, textSecondary, textMuted, border);
}

// Dark 变体：柔和深色背景 + 低饱和强调色
function _buildMutedDark(hue, s) {
    const accent = _hslToRgb(hue, Math.max(0.3, s * 0.7), 0.6);
    const accentHover = _hslToRgb(hue, Math.max(0.3, s * 0.7), 0.7);
    const bgPrimary = _hslToRgb(hue, 0.1, 0.13);
    const bgSecondary = _hslToRgb(hue, 0.12, 0.18);
    const bgTertiary = _hslToRgb(hue, 0.1, 0.24);
    const textPrimary = _ensureContrast([hue, 0.08, 0.92], bgPrimary, 4.5);
    const textSecondary = _ensureContrast([hue, 0.06, 0.7], bgPrimary, 3.0);
    const textMuted = _ensureContrast([hue, 0.05, 0.55], bgPrimary, 3.0);
    const border = _hslToRgb(hue, 0.1, 0.3);
    return _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
        textPrimary, textSecondary, textMuted, border);
}

// ---- Steady 沉稳：中性、低饱和、稳定 ----
// Light 变体：中性浅色背景 + 中等饱和强调色
function _buildSteadyLight(hue, s) {
    const accent = _hslToRgb(hue, Math.max(0.25, s * 0.5), 0.45);
    const accentHover = _hslToRgb(hue, Math.max(0.25, s * 0.5), 0.38);
    const bgPrimary = _hslToRgb(hue, 0.05, 0.96);
    const bgSecondary = _hslToRgb(hue, 0.03, 0.99);
    const bgTertiary = _hslToRgb(hue, 0.06, 0.92);
    const textPrimary = _ensureContrast([hue, 0.05, 0.15], bgPrimary, 4.5);
    const textSecondary = _ensureContrast([hue, 0.04, 0.4], bgPrimary, 3.0);
    const textMuted = _ensureContrast([hue, 0.03, 0.5], bgPrimary, 3.0);
    const border = _hslToRgb(hue, 0.05, 0.86);
    return _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
        textPrimary, textSecondary, textMuted, border);
}

// Dark 变体：中性深色背景 + 中等饱和强调色
function _buildSteadyDark(hue, s) {
    const accent = _hslToRgb(hue, Math.max(0.25, s * 0.5), 0.58);
    const accentHover = _hslToRgb(hue, Math.max(0.25, s * 0.5), 0.68);
    const bgPrimary = _hslToRgb(hue, 0.08, 0.11);
    const bgSecondary = _hslToRgb(hue, 0.1, 0.16);
    const bgTertiary = _hslToRgb(hue, 0.08, 0.22);
    const textPrimary = _ensureContrast([hue, 0.05, 0.93], bgPrimary, 4.5);
    const textSecondary = _ensureContrast([hue, 0.04, 0.72], bgPrimary, 3.0);
    const textMuted = _ensureContrast([hue, 0.03, 0.58], bgPrimary, 3.0);
    const border = _hslToRgb(hue, 0.08, 0.27);
    return _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
        textPrimary, textSecondary, textMuted, border);
}

// 装配调色板对象（含 RGB 字符串字段）
function _assemblePalette(accent, accentHover, bgPrimary, bgSecondary, bgTertiary,
    textPrimary, textSecondary, textMuted, border) {
    return {
        accent: _rgbToHex(...accent),
        accentHover: _rgbToHex(...accentHover),
        bgPrimary: _rgbToHex(...bgPrimary),
        bgPrimaryRgb: _rgbToRgbStr(...bgPrimary),
        bgSecondary: _rgbToHex(...bgSecondary),
        bgSecondaryRgb: _rgbToRgbStr(...bgSecondary),
        bgTertiary: _rgbToHex(...bgTertiary),
        bgTertiaryRgb: _rgbToRgbStr(...bgTertiary),
        textPrimary: _rgbToHex(...textPrimary),
        textSecondary: _rgbToHex(...textSecondary),
        textMuted: _rgbToHex(...textMuted),
        border: _rgbToHex(...border)
    };
}

// 主入口：从背景图提取 3 套调色板
// 回调形式：extractThemePalettes(imageSrc, callback(palettes), options)
// palettes 为 null 表示提取失败
// options.randomPerturb: 是否对色相/饱和度/亮度加随机扰动（用于"重新生成"按钮）
function extractThemePalettes(imageSrc, callback, options) {
    if (!imageSrc) {
        callback(null);
        return;
    }
    const img = new Image();
    if (!imageSrc.startsWith('data:')) {
        img.crossOrigin = 'anonymous';
    }
    img.onload = function() {
        try {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const sampleSize = 100;
            canvas.width = sampleSize;
            canvas.height = sampleSize;
            ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
            const imageData = ctx.getImageData(0, 0, sampleSize, sampleSize);
            const dominant = _extractDominantColors(imageData, 5);
            const palettes = generateThemePalettes(dominant, options);
            // 同时计算图片整体亮度，供调用方据此自动切换深色/浅色主题
            // 使用与 analyzeBgImageBrightness 一致的感知亮度公式（Rec.601）
            if (palettes) {
                const data = imageData.data;
                let totalBrightness = 0;
                const pixelCount = data.length / 4;
                for (let i = 0; i < data.length; i += 4) {
                    totalBrightness += (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255;
                }
                palettes._brightness = totalBrightness / pixelCount;
            }
            callback(palettes);
        } catch (e) {
            console.error('Theme palette extraction failed:', e);
            callback(null);
        }
    };
    img.onerror = function() {
        callback(null);
    };
    img.src = imageSrc;
}

// 应用调色板到 CSS 变量（palette 为 null 时恢复默认）
function applyThemePalette(paletteName) {
    const root = document.documentElement;
    if (paletteName === 'none' || !paletteName) {
        clearThemePaletteVars();
        return;
    }
    const palette = resolvePaletteObject(paletteName);
    if (palette) {
        applyPaletteToCssVars(palette, paletteName);
    } else {
        clearThemePaletteVars();
    }
}

// 直接应用某套调色板对象到 CSS 变量（不依赖 settings，用于按住预览）
// 支持 {light, dark} 双变体（自动根据当前主题选择）和扁平结构
// 仅暴露 6 个核心可编辑字段：accent / bgPrimary / bgSecondary / textPrimary / textMuted / border
// 其余字段（accentHover, accentSecondary, accentBg, accentBgStrong, accentTextDark,
// accentLight, bgTertiary, textSecondary）若调色板未提供，则自动从核心字段派生
function applyPaletteToCssVars(palette, paletteName) {
    if (!palette) return;
    const paletteVariants = (palette.light && palette.dark) ? palette : null;
    // 内置/自定义调色板含 light/dark 双变体，根据当前主题选择
    if (paletteVariants) {
        palette = isDarkThemeActive() ? paletteVariants.dark : paletteVariants.light;
    }
    const root = document.documentElement;
    const isDark = isDarkThemeActive();

    // ---- 自动派生缺失字段 ----
    // accent 衍生色：从 accent 派生
    if (!palette.accentHover) palette.accentHover = _deriveColor(palette.accent, { dL: -0.08 });
    if (!palette.accentTextDark) palette.accentTextDark = palette.accentHover;
    if (!palette.accentLight) palette.accentLight = _deriveColor(palette.accent, { dL: 0.12 });
    if (!palette.accentSecondary) palette.accentSecondary = palette.accentLight;
    if (!palette.accentBg) {
        // 浅色态用浅色 hex，深色态用 rgba 透明度
        palette.accentBg = isDark
            ? _hexToRgba(palette.accent, 0.15)
            : _deriveColor(palette.accent, { dL: 0.42, dS: -0.45 });
    }
    if (!palette.accentBgStrong) {
        palette.accentBgStrong = isDark
            ? _hexToRgba(palette.accent, 0.25)
            : _deriveColor(palette.accent, { dL: 0.36, dS: -0.38 });
    }
    // bg 衍生：bgTertiary 从 bgSecondary 派生（亮度微调）
    if (!palette.bgTertiary) {
        palette.bgTertiary = _deriveColor(palette.bgSecondary, { dL: isDark ? 0.05 : -0.04, dS: 0.05 });
    }
    if (!palette.bgTertiaryRgb) palette.bgTertiaryRgb = _hexToRgbStr(palette.bgTertiary);
    // text 衍生：textSecondary 从 textPrimary 派生（亮度向中灰偏移）
    if (!palette.textSecondary) {
        palette.textSecondary = _deriveColor(palette.textPrimary, {
            targetL: isDark ? 0.75 : 0.4, dS: -0.1
        });
    }
    if (!palette.bgPrimaryRgb) palette.bgPrimaryRgb = _hexToRgbStr(palette.bgPrimary);
    if (!palette.bgSecondaryRgb) palette.bgSecondaryRgb = _hexToRgbStr(palette.bgSecondary);

    // ---- 写入 CSS 变量 ----
    root.style.setProperty('--accent-color', palette.accent);
    root.style.setProperty('--accent-hover', palette.accentHover);
    root.style.setProperty('--accent-secondary', palette.accentSecondary);
    root.style.setProperty('--accent-bg', palette.accentBg);
    root.style.setProperty('--accent-bg-strong', palette.accentBgStrong);
    root.style.setProperty('--accent-text-dark', palette.accentTextDark);
    root.style.setProperty('--accent-light', palette.accentLight);
    root.style.setProperty('--bg-primary', palette.bgPrimary);
    root.style.setProperty('--bg-primary-rgb', palette.bgPrimaryRgb);
    root.style.setProperty('--bg-secondary', palette.bgSecondary);
    root.style.setProperty('--bg-secondary-rgb', palette.bgSecondaryRgb);
    root.style.setProperty('--bg-tertiary', palette.bgTertiary);
    root.style.setProperty('--bg-tertiary-rgb', palette.bgTertiaryRgb);
    root.style.setProperty('--text-primary', palette.textPrimary);
    root.style.setProperty('--text-secondary', palette.textSecondary);
    root.style.setProperty('--text-muted', palette.textMuted);
    root.style.setProperty('--border-color', palette.border);

    // 标签/清单实底文字的两个候选墨色：取调色板的浅/深两套文字色
    const lightText = (paletteVariants && paletteVariants.light && paletteVariants.light.textPrimary) || '#111827';
    const darkText = (paletteVariants && paletteVariants.dark && paletteVariants.dark.textPrimary) || '#f9fafb';
    root.style.setProperty('--tag-ink-on-light', lightText);
    root.style.setProperty('--tag-ink-on-dark', darkText);
    _invalidateTagInk();

    // 中间视图区域背景跟随调色板，避免固定深蓝色与暖色主题不搭
    root.style.setProperty('--view-bg-default', palette.bgPrimary);
    // 番茄专注/休息状态色：保持很浅的色调，不喧宾夺主
    // - 星夜(builtin:blue)：保留原始蓝/绿方案（focus 偏蓝、break 偏绿）
    // - 其他配色：focus 向 accent 色相加强（饱和度略提），break 向 accent 色相减弱（饱和度降低）
    if (paletteName === 'builtin:blue') {
        // 星夜主题：不覆盖 focus/break，保留 CSS 默认的蓝/绿值
        root.style.removeProperty('--view-bg-focus');
        root.style.removeProperty('--view-bg-break');
    } else {
        root.style.setProperty('--view-bg-focus', _deriveViewBgFocus(palette.bgPrimary, palette.accent, isDark));
        root.style.setProperty('--view-bg-break', _deriveViewBgBreak(palette.bgPrimary, palette.accent, isDark));
    }
}

// 派生番茄专注状态背景：向 accent 色相加强（饱和度小幅提升，亮度微降，保持浅淡）
function _deriveViewBgFocus(bgHex, accentHex, isDark) {
    try {
        const [bgR, bgG, bgB] = _hexToRgb(bgHex);
        const [, bgS, bgL] = _rgbToHsl(bgR, bgG, bgB);
        const [aR, aG, aB] = _hexToRgb(accentHex);
        const [aH] = _rgbToHsl(aR, aG, aB);
        // 饱和度小幅提升——浅色态可稍高，深色态更克制避免显脏
        const targetS = isDark ? Math.min(0.15, bgS + 0.03) : Math.min(0.20, bgS + 0.06);
        // 亮度微降，保持整体浅淡不抢眼
        const targetL = Math.max(0, bgL - (isDark ? 0.015 : 0.008));
        return _rgbToHex(..._hslToRgb(aH, targetS, targetL));
    } catch (e) {
        return bgHex;
    }
}

// 派生番茄休息状态背景：向 accent 色相减弱（饱和度降低，趋于中性灰，亮度微升）
function _deriveViewBgBreak(bgHex, accentHex, isDark) {
    try {
        const [bgR, bgG, bgB] = _hexToRgb(bgHex);
        const [bgH, bgS, bgL] = _rgbToHsl(bgR, bgG, bgB);
        // 休息态：饱和度降低，趋于中性，视觉上"退后"
        const targetS = Math.max(0, bgS - (isDark ? 0.02 : 0.03));
        // 亮度微升，营造放松感
        const targetL = Math.min(1, bgL + (isDark ? 0.015 : 0.008));
        // 色相保持与 bgPrimary 一致（不引入新色相），仅通过饱和度/亮度区分
        return _rgbToHex(..._hslToRgb(bgH || 0, targetS, targetL));
    } catch (e) {
        return bgHex;
    }
}

// 辅助：hex 转 rgba 字符串
function _hexToRgba(hex, alpha) {
    const [r, g, b] = _hexToRgb(hex);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
}

// 辅助：hex 转 "r,g,b" 字符串
function _hexToRgbStr(hex) {
    const [r, g, b] = _hexToRgb(hex);
    return r + ',' + g + ',' + b;
}

// 辅助：从 hex 派生新颜色
// options: { dL: 亮度增量, dS: 饱和度增量, targetL: 目标亮度(0-1), targetS: 目标饱和度(0-1) }
function _deriveColor(hex, options) {
    options = options || {};
    try {
        const [r, g, b] = _hexToRgb(hex);
        let [h, s, l] = _rgbToHsl(r, g, b);
        if (options.targetL !== undefined) l = options.targetL;
        else if (options.dL !== undefined) l = Math.max(0, Math.min(1, l + options.dL));
        if (options.targetS !== undefined) s = options.targetS;
        else if (options.dS !== undefined) s = Math.max(0, Math.min(1, s + options.dS));
        const newRgb = _hslToRgb(h, s, l);
        return _rgbToHex(...newRgb);
    } catch (e) {
        return hex;
    }
}

// 清除动态主题色覆盖（恢复默认）
function clearThemePaletteVars() {
    const root = document.documentElement;
    const keys = ['--accent-color', '--accent-hover', '--accent-secondary',
        '--accent-bg', '--accent-bg-strong', '--accent-text-dark', '--accent-light',
        '--bg-primary', '--bg-primary-rgb',
        '--bg-secondary', '--bg-secondary-rgb', '--bg-tertiary', '--bg-tertiary-rgb',
        '--text-primary', '--text-secondary', '--text-muted', '--border-color',
        '--tag-ink-on-light', '--tag-ink-on-dark',
        '--view-bg-default', '--view-bg-focus', '--view-bg-break'];
    keys.forEach(k => root.style.removeProperty(k));
    _invalidateTagInk();
}

// ==================== 任务过期判断与专注按钮（从 views.js 拆分） ====================

// 过期红色样式类名
const OVERDUE_TEXT_CLASS = 'text-red-500';

// 判断任务是否在今天已过期（非全天任务，startTime在今天且早于当前时刻，未完成）
function isTaskOverdueToday(task) {
    if (!task.startTime || task.isAllDay || task.completed) return false;
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setDate(tomorrowStart.getDate() + 1);
    const taskDate = new Date(task.startTime);
    return taskDate >= todayStart && taskDate < tomorrowStart && taskDate < now;
}

// 判断任务是否已过期（未完成、startTime早于当前时刻，跨天任务进行中除外）
// 全天任务：日期早于今天即为过期
function isTaskOverdue(task) {
    if (!task.startTime || task.completed) return false;
    const now = new Date();
    const taskDate = new Date(task.startTime);
    if (task.isAllDay) {
        // 全天任务：按日期比较，日期早于今天即为过期
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const taskDayStart = new Date(taskDate.getFullYear(), taskDate.getMonth(), taskDate.getDate());
        // 跨天全天任务：当前在[startDate, endDate]范围内算"进行中"，不算过期
        if (task.endTime) {
            const taskEndDate = new Date(task.endTime);
            const taskEndDayStart = new Date(taskEndDate.getFullYear(), taskEndDate.getMonth(), taskEndDate.getDate());
            if (todayStart >= taskDayStart && todayStart <= taskEndDayStart) return false;
        }
        return taskDayStart < todayStart;
    }
    // 非全天任务：startTime 早于当前时刻，跨天任务进行中除外
    if (task.endTime) {
        const taskEndDate = new Date(task.endTime);
        if (now >= taskDate && now <= taskEndDate) return false;
    }
    return taskDate < now;
}

// 渲染"开始专注"按钮（受 showFocusButton 开关控制；视图级可传布尔覆盖，不传则回退全局 settings.showFocusButton）
// opts（可选，供周/月视图这类紧凑条目覆盖默认规格）：
//   box  —— 按钮外框尺寸类，默认 w-5 h-5（周/月视图传 w-4 h-4，与各自任务条的完成勾选框同尺寸）
//   icon —— 时钟图标字号类，默认 text-xs（周/月视图传 text-[10px]，同样对齐勾选框图标）
//   base —— 替换默认的显隐类（默认 flex-shrink-0 opacity-0 group-hover:opacity-100）。
//          周/月视图不能靠 group-hover 显隐：显示与否要先判断「标题是否被截断」，由视图级 CSS 控制，故传 flex-shrink-0
function renderFocusButton(taskId, showFocusButton, extraClasses = '', opts = null) {
    const visible = (typeof showFocusButton === 'boolean')
        ? showFocusButton
        : (settings.showFocusButton !== false);
    if (!visible) return '';
    const boxCls = (opts && opts.box) || 'w-5 h-5';
    const iconCls = (opts && opts.icon) || 'text-xs';
    const baseCls = (opts && typeof opts.base === 'string')
        ? opts.base
        : 'flex-shrink-0 opacity-0 group-hover:opacity-100';
    return `<button onclick="event.stopPropagation(); startPomodoroForTask('${taskId}')"
            class="pomodoro-focus-btn ${baseCls} text-green-600 ${boxCls} flex items-center justify-center transition duration-200 ${extraClasses}"
            title="开始专注">
        <i class="far fa-clock ${iconCls} pf-icon-outline"></i>
        <i class="fas fa-clock ${iconCls} pf-icon-solid"></i>
    </button>`;
}

// ==================== 正整数输入规范化（自定义重复间隔等） ====================
// 约定：只接受十进制正整数；负数、0、小数、科学计数法、非数字一律视为「未填」（返回 0）。
// 三个自定义间隔入口（任务详情面板 / 批量编辑 / 任务模板面板）共用同一口径，
// 交互上「输入即纠正、静默无提示」，不要在这里加 toast。
// 注意：不要用 parseInt —— 它会把 "2.5"、"3abc" 静默截断成 2 / 3。
/**
 * 纯函数：把任意值解析为正整数，非法返回 0。写入 task.repeat.interval 前必须经此函数。
 * @param {*} value
 * @returns {number} 正整数或 0
 */
function parsePositiveInt(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!/^\d+$/.test(raw)) return 0;
    const n = Number(raw);
    return (Number.isSafeInteger(n) && n >= 1) ? n : 0;
}

/**
 * 输入框就地规范：合法值去掉前导零写回，非法值清空（等价于「未填」）。
 * 建议只在 onchange（失焦）中调用，避免打断 "-"/"1." 之类的输入中间态。
 * @param {HTMLInputElement} el
 * @returns {number} 正整数或 0
 */
function normalizePositiveIntInput(el) {
    if (!el) return 0;
    const raw = String(el.value == null ? '' : el.value).trim();
    const n = parsePositiveInt(raw);
    if (n > 0) {
        if (String(n) !== raw) el.value = String(n);
        return n;
    }
    if (raw !== '') el.value = '';
    return 0;
}

// ==================== 人员功能（一期）：提及解析 / 拼音首字母 / 复制 / 索引 ====================
// 设计口径见《需求文档_人员功能.md》：正文即事实，task.peopleIds 是派生缓存。
// 解析、渲染（markdown.js mdInline）、改名/合并改写三处共用同一套定位规则。

// 人员快捷筛选（单选，与清单/标签/过滤器互斥）
let currentPersonId = null;
// 「我在等谁」快捷筛选（FR-08）：未完成且 waitingForIds 非空；与联系人快捷筛选互斥
let currentWaitingFilter = false;

function normalizePersonName(name) {
    return String(name == null ? '' : name).trim().replace(/\s+/g, '').toLowerCase();
}

// 人员索引缓存：签名覆盖 id/name/aliases/pinyinAlias/archived，改名/改别名/改全拼/归档即时失效
let _peopleMapSig = null;
let _peopleByIdCache = null;
let _peopleByNameCache = null;
function _getPeopleMaps() {
    const arr = (typeof settings !== 'undefined' && Array.isArray(settings.people)) ? settings.people : [];
    let sig = String(arr.length);
    for (let i = 0; i < arr.length; i++) {
        const p = arr[i];
        sig += '|' + p.id + ':' + p.name + ':' + (Array.isArray(p.aliases) ? p.aliases.join(',') : '') + ':' + (p.archived ? 1 : 0) + ':' + String(p.pinyinAlias || '');
    }
    if (sig !== _peopleMapSig) {
        _peopleMapSig = sig;
        _peopleByIdCache = new Map();
        _peopleByNameCache = new Map();
        arr.forEach(function (p) {
            _peopleByIdCache.set(p.id, p);
            _peopleByNameCache.set(normalizePersonName(p.name), p);
            // 系统托管全拼与正名/别名同口径登记：@全拼 命中后才能在 byName 回查到人
            const pk = normalizePersonName(p.pinyinAlias);
            if (pk && !_peopleByNameCache.has(pk)) _peopleByNameCache.set(pk, p);
            (Array.isArray(p.aliases) ? p.aliases : []).forEach(function (a) {
                const key = normalizePersonName(a);
                if (key && !_peopleByNameCache.has(key)) _peopleByNameCache.set(key, p);
            });
        });
    }
    return { byId: _peopleByIdCache, byName: _peopleByNameCache };
}
// 人员的全部可提及名（正名 + 别名 + 系统托管全拼，去空白、按归一化键去重）
// 全拼别名（person.pinyinAlias）默认可用，与正名/别名一样参与提及解析、改名/合并改写与搜索。
function getPersonAllNames(person) {
    if (!person) return [];
    const out = [];
    const seen = {};
    const push = function (n) {
        const v = String(n == null ? '' : n).trim();
        const k = normalizePersonName(v);
        if (v && !seen[k]) { seen[k] = true; out.push(v); }
    };
    push(person.name);
    (Array.isArray(person.aliases) ? person.aliases : []).forEach(push);
    push(person.pinyinAlias);
    return out;
}
function getPersonById(id) {
    return _getPeopleMaps().byId.get(id) || null;
}

function _escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 代码区遮罩：围栏代码块与行内代码内的 @ 不解析；用空格替换保留偏移与换行
function _maskMentionCodeRegions(text) {
    let s = String(text).replace(/```[\s\S]*?(?:```|$)/g, function (m) { return m.replace(/[^\n]/g, ' '); });
    s = s.replace(/`[^`\n]+`/g, function (m) { return m.replace(/[^\n]/g, ' '); });
    return s;
}

// 提及定位正则：@ 前为行首/空白/中文等非 ASCII 字符（支持「要和@张三对接」）；
// 紧贴 ASCII 词字符（字母/数字、邮箱常见符号、反斜杠转义）时不识别，排除邮箱误判；
// 名字最长匹配优先；后随字符不得是字母/数字/汉字（等价于「空白、中英文标点或行尾」）。
// 含归档成员与全部别名；忽略大小写。
// onlyName 可为字符串或字符串数组（改名时传入旧正名+旧别名）。
function buildPeopleMentionRegex(onlyName) {
    let names;
    if (onlyName != null) {
        names = (Array.isArray(onlyName) ? onlyName : [onlyName]).map(function (n) { return String(n).trim(); }).filter(Boolean);
    } else {
        const arr = (typeof settings !== 'undefined' && Array.isArray(settings.people)) ? settings.people : [];
        names = [];
        arr.forEach(function (p) { getPersonAllNames(p).forEach(function (n) { names.push(n); }); });
    }
    names = Array.from(new Set(names)).sort(function (a, b) { return b.length - a.length; });
    if (!names.length) return null;
    return new RegExp('(^|[^A-Za-z0-9_.+\\-\\\\])@(' + names.map(_escapeRegExp).join('|') + ')(?![\\w\\u4e00-\\u9fff])', 'gi');
}

// 解析正文提及 → [{ id, name, start, end }]（start/end 为含 @ 的原文偏移）
function parsePeopleMentions(text) {
    const src = String(text == null ? '' : text);
    const re = buildPeopleMentionRegex();
    if (!re || !src) return [];
    const masked = _maskMentionCodeRegions(src);
    const byName = _getPeopleMaps().byName;
    const out = [];
    let m;
    while ((m = re.exec(masked)) !== null) {
        const p = byName.get(normalizePersonName(m[2]));
        if (!p) continue;
        const start = m.index + m[1].length;
        out.push({ id: p.id, name: p.name, start: start, end: start + 1 + m[2].length });
    }
    return out;
}

// 任务的「正文」口径与详情面板一致：text 模式在 notes，subtasks 模式在 description
function getTaskMentionSource(task) {
    if (!task) return '';
    return task.mode === 'subtasks' ? (task.description || '') : (task.notes || '');
}

// 重算派生缓存；返回是否有变化（供调用方决定 touchTask）
// FR-08：waitingForIds 恒为 peopleIds 子集——所有重算入口（详情保存/改名/合并/迁移/建任务）
// 统一在此裁剪，提及被删除时等待标记同步失效，无需各调用方自行维护。
function recomputeTaskPeopleIds(task) {
    if (!task) return false;
    const ms = parsePeopleMentions(getTaskMentionSource(task));
    const ids = [];
    ms.forEach(function (m) { if (ids.indexOf(m.id) === -1) ids.push(m.id); });
    const prev = Array.isArray(task.peopleIds) ? task.peopleIds : [];
    let changed = prev.length !== ids.length || prev.some(function (id, i) { return id !== ids[i]; });
    task.peopleIds = ids;
    if (Array.isArray(task.waitingForIds) && task.waitingForIds.length) {
        const kept = task.waitingForIds.filter(function (id) { return ids.indexOf(id) !== -1; });
        if (kept.length !== task.waitingForIds.length) {
            task.waitingForIds = kept;
            changed = true;
        }
    }
    return changed;
}

// 改名/合并：把全部任务正文中的 @旧名（可为数组：旧正名+旧别名）改写为 @新名（跳过代码区），重算 peopleIds。
// 返回受影响任务数。低频操作，线性遍历全部任务。
function rewritePersonMentionsInTasks(oldName, newName) {
    const re = buildPeopleMentionRegex(oldName);
    if (!re || typeof tasks === 'undefined' || !Array.isArray(tasks)) return 0;
    let affected = 0;
    tasks.forEach(function (task) {
        const field = task.mode === 'subtasks' ? 'description' : 'notes';
        const src = String(task[field] || '');
        if (!src) return;
        const masked = _maskMentionCodeRegions(src);
        re.lastIndex = 0;
        if (!re.test(masked)) return;
        re.lastIndex = 0;
        // 遮罩区还原：仅替换非代码区命中，代码区内容保持原样
        let out = '';
        let cursor = 0;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(masked)) !== null) {
            const at = m.index + m[1].length;
            out += src.slice(cursor, at) + '@' + newName;
            cursor = at + 1 + m[2].length;
        }
        out += src.slice(cursor);
        if (out === src) return;
        task[field] = out;
        recomputeTaskPeopleIds(task);
        if (typeof touchTask === 'function') touchTask(task);
        affected++;
    });
    return affected;
}

// ---------- 拼音（全拼词典 + 姓氏特殊读音；首字母兜底用边界字比较法） ----------
// 全拼采用自带常用字词典（约 6000 字），在线/离线结果一致，不依赖浏览器 ICU collation。
// 词典按「音节:汉字」紧凑编码，加载时展开为 字→音节 映射；未收录的罕见字回退到首字母边界法。
const _PINYIN_DICT_RAW = 'a:阿啊腌 ai:哀挨癌矮艾碍爱隘暧霭 an:安氨庵俺暗岸按案黯 ang:肮昂盎 ao:凹熬傲奥澳懊袄翱敖 ba:八巴扒吧疤芭笆捌跋把靶坝霸罢爸鲅 bai:白百佰摆败拜稗柏 ban:班般搬斑扳颁板版办半伴扮瓣绊 bang:帮邦梆榜膀绑棒磅谤蚌 bao:包胞炮剥褒雹宝饱保堡报抱暴爆豹刨鲍 bei:杯卑悲碑贝狈备背倍辈被蓓焙悖碚鹎邶 ben:奔苯本笨坌贲 beng:崩绷甭泵迸蹦甏 bi:逼鼻比彼笔鄙币必毕闭毙碧蔽壁避臂匕璧婢敝蓖痹裨筚箅薜荸芘萆哔狴庳愎滗濞弼妣髀畀苾 bian:边编鞭扁便变遍辨辩辫匾贬卞弁苄汴蝙碥窆笾 biao:标彪膘表婊裱骠飙飚镖鳔 bie:别憋瘪鳖蹩 bin:宾滨彬斌缤濒殡摈膑髌鬓 bing:兵冰丙柄饼秉炳病并摒邴 bo:玻波播拨钵勃博搏脖膊舶薄跛簸礴铂箔帛渤亳鹁踣伯 bu:捕补卜布步部不簿哺怖埠卟逋瓿晡钚醭 ca:擦嚓礤 cai:猜才材财裁采彩菜蔡踩 can:餐参蚕残惭惨灿粲璨骖黪 cang:仓苍舱藏沧伧 cao:操曹槽糙草嘈漕螬艚 ce:册侧测策厕恻 cen:岑涔 ceng:层曾蹭噌 cha:插查茶察差岔叉茬碴搽杈楂槎檫钗诧姹衩汊 chai:拆柴豺侪 chan:搀掺蝉馋谗缠铲产阐颤忏潺蟾廛澶骣觇蒇谄冁 chang:昌猖长场尝常偿肠厂敞畅唱倡怅徜嫦氅菖鲳 chao:超抄吵潮巢朝嘲炒钞剿晁焯 che:车扯撤彻澈掣坼砗 chen:尘臣沉辰陈晨衬趁称忱郴宸谌碜嗔抻榇龀 cheng:撑城成承乘程惩澄诚骋逞铛丞枨柽蛏酲裎塍瞠铖 chi:吃痴迟持池驰尺齿耻斥赤翅匙炽敕啻嗤侈褫彳笞篪茌蚩螭魑饬 chong:充冲虫崇宠憧忡铳舂艟 chou:抽仇愁筹酬丑瞅臭惆畴踌稠绸俦帱雠 chu:初出除厨楚础储处触畜矗锄橱躇雏搐怵绌杵楮樗蜍黜 chuai:揣搋啜嘬膪 chuan:川穿传船喘串椽舛遄氚钏 chuang:创窗床闯幢怆 chui:吹垂锤炊捶陲棰槌 chun:春纯唇醇蠢椿鹑蝽莼淳 chuo:戳绰辍龊淖踔 ci:词此次刺赐慈瓷辞磁雌茨祠疵茈泚跐 cong:聪从丛葱匆淙琮璁枞苁骢 cou:凑楱辏腠 cu:粗促醋簇卒猝蹴徂殂酢蹙 cuan:窜蹿攒篡汆撺镩爨 cui:催崔摧脆翠萃粹淬悴瘁璀啐榱毳 cun:村存寸忖皴 cuo:错措搓挫撮磋嵯痤矬瘥鹾脞 da:搭达答打大瘩耷哒嗒怛妲疸褡笪靼鞑 dai:呆待代带戴袋贷逮歹傣岱甙黛迨绐玳殆 dan:丹单担胆旦但诞弹淡蛋氮惮郸殚箪瘅赕眈聃萏啖澹 dang:当挡党荡档裆宕砀菪谠 dao:刀导岛倒蹈盗道稻悼捣叨祷焘纛氘 de:德得锝 den:扽 deng:灯登等瞪凳邓蹬噔嶝戥磴镫簦 di:低提滴迪敌笛底地弟帝递缔堤涤嘀狄邸蒂谛碲睇镝籴诋坻柢棣砥菂觌骶 dia:嗲 dian:颠典点电店殿淀甸掂滇癫巅佃钿靛癜簟踮坫阽 diao:刁雕调掉吊钓叼凋碉貂鲷铫铞 die:爹跌叠蝶碟迭谍牒喋堞揲耋蹀鳎鲽瓞 ding:丁顶定订钉盯叮鼎锭啶腚碇疔仃酊玎耵 diu:丢铥 dong:东冬动洞懂冻董栋咚岽鸫硐胨胴氡 dou:都兜斗抖豆逗陡痘蚪窦蔸篼 du:读独毒度渡肚杜督睹赌堵镀笃牍蠹椟犊黩髑顿芏 duan:端短断段锻缎椴煅簖 dui:堆对队兑碓憝怼镦 dun:吨盾蹲敦墩钝遁沌炖盹趸礅 duo:多夺朵躲踱堕舵剁惰垛跺掇裰铎哚缍沲柁 e:蛾额俄恶饿鹅扼遏愕噩鄂娥峨轭锇腭苊莪萼谔垩婀屙颚鹗鳄 ei:诶 en:恩蒽摁 eng:鞥 er:儿而二耳尔饵洱贰珥铒鸸鲕佴迩 fa:发法罚乏伐阀筏砝珐垡 fan:翻反返犯饭泛凡烦繁贩范帆藩幡梵樊燔蘩钒蹯 fang:方放房防访纺仿芳妨坊肪舫鲂邡枋钫 fei:飞非肥费废肺匪沸菲诽啡扉斐翡霏妃蜚腓痱芾淝悱狒榧篚鲱 fen:分份粉奋芬愤粪纷酚汾玢棼偾焚忿鼢 feng:风封丰峰锋蜂逢缝冯奉凤讽枫烽俸葑沣砜唪酆 fo:佛 fou:否缶 fu:夫福父甫府腐辅抚斧釜脯腑俯赴副富赋傅缚咐凫芙扶氟伏俘浮符袱辐蝠匐涪苻茯郛莩菔桴赙蚨蜉蝮鳆敷肤孵弗拂怫艴绋绂祓黻黼罘稃馥虍岪孚郙鄜麩 ga:嘎噶伽尬轧钆尕尜旮 gai:该改盖概溉丐钙芥赅垓陔戤 gan:干甘赶感敢杆肝竿柑秆尴赣橄擀泔苷矸疳酐澉淦绀旰 gang:刚钢岗港纲缸杠冈肛罡戆筻 gao:高告稿搞糕膏皋篙睾槁藁缟槔郜锆杲 ge:哥歌格革隔阁葛割鸽搁戈胳疙铬骼蛤舸嗝膈镉袼颌仡圪纥搿鬲硌哿 gei:给 gen:根跟亘艮茛哏 geng:更耕庚梗耿颈羹埂哽赓绠鲠 gong:工公共功供宫弓巩贡恭龚躬拱汞珙肱蚣觥 gou:沟够购构狗勾钩苟垢篝枸诟岣遘媾觏彀缑笱 gu:姑古故顾固股鼓骨谷估孤咕箍辜沽雇菇轱鸪瓜呱鹘蛊鹄臌瞽罟钴蛄菰蓇汩崮梏牯牿胍痼觚酤馉毂 gua:刮挂寡卦褂剐诖鸹 guai:乖怪拐掴 guan:关观管官馆贯惯冠灌罐棺莞倌纶鳏盥鹳矜涫掼祼 guang:光广逛桄胱犷 gui:归贵规桂鬼柜跪龟瑰轨圭闺硅傀癸刽炔刿匦匮晷簋鳜妫桧炅皈鲑宄庋 gun:棍滚衮绲磙辊鲧 guo:锅国过果郭裹涡椁帼聒虢馘崞埚呙猓蜾蝈 ha:哈铪 hai:孩海还害嗨亥骇氦胲醢 han:含寒韩喊汉汗旱罕憾撼翰涵函捍悍焊酣憨晗焓颔蚶邯邗菡撖瀚阚犴鼾 hang:航杭行巷夯沆绗珩颃吭 hao:好号毫豪浩耗郝壕嚎蒿蚝皓颢灏昊貉薅嚆濠 he:喝和河何合荷核贺盒赫鹤褐壑禾涸阖诃劾曷盍菏蚵翮阂 hei:黑嘿 hen:痕很狠恨 heng:恒横衡亨哼桁蘅 hong:轰红洪宏虹鸿哄烘弘泓訇蕻薨闳荭黉 hou:侯候后厚猴吼喉逅糇骺堠瘊篌鲎 hu:呼胡湖户护虎互糊忽狐壶沪蝴瑚葫弧唬惚琥扈瓠煳鹕醐觳冱怙岵猢淴滹烀轷戽祜笏 hua:花化华话画划哗桦猾骅铧砉滑 huai:怀坏淮徊槐踝 huan:欢环换唤患幻焕缓宦涣痪鬟桓寰洹奂浣鲩圜缳擐獾漶逭豢锾郇萑 huang:荒黄皇慌晃煌惶簧恍凰幌徨潢璜癀蟥遑隍肓磺篁鳇 hui:灰回会汇挥辉惠慧毁悔绘徽讳贿晦秽诲诙卉蕙烩彗缋珲晖茴蛔喙虺蟪麾隳洄浍哕恚 hun:昏婚魂浑混荤馄溷阍诨 huo:活火或获货伙惑霍豁夥藿嚯镬蠖钬锪耠劐攉 ji:击机鸡积基极及级即急集几己计记技际季纪济继寄寂迹绩吉脊棘籍辑嫉汲畸稽冀祭剂悸妓蓟伎暨霁骥玑矶羁笄箕髻麂戟戢殛赍犄嵇稷瘠虮跽跻唧屐剞偈芨芰苙蒺蕺掎叽咭哜喈嗟嵴洎彐畿楫齑忌姬 jia:家加佳嘉甲贾假价架驾嫁稼枷珈笳袈跏葭镓岬胛钾瘕郏荚颊蛱铗颉浃痂 jian:尖间件建坚减简见剑健监鉴键渐践艰肩兼检碱剪拣俭柬茧捡荐贱舰涧僭谏谮戋戬搛湔缣蒹鹣鲣鞯笕翦趼踺睑锏 jiang:江将讲奖降姜疆浆僵匠蒋桨酱缰犟豇礓耩糨洚绛 jiao:交教叫觉校脚较角焦娇骄搅缴绞饺矫蕉礁椒胶郊跤窖酵侥佼狡皎蛟鲛鹪僬艽茭峤徼湫敫皦姣纟 jie:街结节解姐接界借届杰洁捷截戒介竭劫桔睫疥诫楷秸孑讦诘疖婕碣鲒羯蚧骱 jin:今金进近尽紧斤劲晋禁津筋锦仅谨巾靳瑾烬缙馑廑妗卺荩衿觐赆 jing:京经精惊景静境警净竞敬镜睛晶荆兢茎鲸靖痉泾阱刭儆菁獍憬婧肼胫腈旌箐粳井 jiong:炯窘迥扃 jiu:究九久酒旧救就纠舅韭臼玖灸咎赳鸠阄柩桕僦厩啾鬏 ju:居局举句具据巨距聚剧拒菊惧矩鞠驹锯踞俱疽拘狙琚趄椐犋裾雎榉龃倨讵苣莒菹遽屦掬榘窭醵 juan:捐卷倦眷绢鹃娟圈鄄狷涓桊蠲锩镌 jue:决绝爵掘倔诀厥抉攫嚼矍崛獗蕨橛噱桷觖劂爝镢蹶孓珏 jun:军均君俊菌峻钧竣骏郡浚捃皲筠隽麇 ka:喀卡咖咔咯佧胩 kai:开凯慨揩铠恺蒈锎剀垲忾 kan:刊看堪砍坎勘嵌侃瞰龛戡莰 kang:康抗扛慷炕亢糠伉钪闶 kao:考靠烤拷铐栲尻犒 ke:科可克客刻课棵颗渴壳咳柯坷苛磕蝌轲疴瞌溘骒缂珂钶锞稞窠颏髁 kei:剋 ken:肯恳垦啃龈裉 keng:坑铿 kong:空控孔恐倥崆箜 kou:口扣寇叩抠蔻芤眍筘 ku:苦哭库裤酷枯窟骷刳堀喾绔 kua:夸跨垮挎胯侉 kuai:快块筷侩脍蒉郐哙狯蒯 kuan:宽款髋 kuang:狂况矿框旷眶筐匡哐诓邝圹夼纩贶 kui:亏愧溃葵魁馈窥盔奎逵夔喹愦揆暌睽聩篑跬悝岿馗隗 kun:昆困捆坤悃阃琨锟醌鲲髡 kuo:阔扩括廓蛞栝 la:垃拉啦腊辣蜡喇剌旯瘌邋砬 lai:来赖莱睐癞籁徕涞赉铼崃濑 lan:兰蓝篮栏拦览懒烂滥岚澜阑褴婪揽缆榄斓漤罱谰镧 lang:狼浪郎朗廊琅螂榔莨蒗啷锒稂阆 lao:老劳牢捞佬姥酪涝烙唠崂栳铑痨醪潦獠 le:乐了勒肋仂叻泐鳓 lei:雷累泪类蕾磊垒擂儡镭羸耒诔嫘缧檑酹 leng:冷愣楞棱塄 li:李里理礼丽力立利例历厉励砾隶粒沥荔俐痢莉莅笠雳溧漓璃黎篱狸离骊鹂鲡鳢锂俪郦坜苈藜蓠呖唳喱猁澧逦娌嫠缡枥栎轹戾砺詈罹疠疬蛎蜊蠡篥粝醴跞黧 lia:俩 lian:连联练炼恋怜莲帘廉镰敛涟琏殓裢濂臁奁蠊鲢 liang:良两量亮凉梁粮谅粱晾墚魉椋踉靓 liao:聊料辽疗瞭廖僚撩燎镣蓼尥钌鹩撂缭 lie:列烈裂劣猎冽咧趔洌捩埒躐鬣 lin:林临邻琳淋麟霖鳞凛吝赁蔺遴檩膦粼躏嶙廪懔潾辚瞵 ling:玲领令另灵岭铃龄凌陵菱伶苓聆翎泠蛉绫柃棂瓴酃鲮 liu:留流刘六柳溜硫瘤榴馏琉浏旒骝绺镏鹨鎏 long:龙隆笼拢聋陇垄珑窿茏泷栊胧砻癃 lou:楼漏搂陋篓娄喽蝼髅嵝蒌耧瘘镂 lu:露卢路陆鲁录鹿炉芦庐颅泸掳虏卤赂麓戮璐橹潞辘漉逯渌簏胪鸬舻鲈栌轳氇镥禄 luan:乱卵峦挛孪滦鸾銮脔娈栾 lun:论轮伦沦仑抡囵 luo:罗落洛骆络螺锣箩裸骡摞泺漯珞椤脶镙瘰倮猡荦萝逻雒 lv:吕旅绿律虑率铝侣屡缕氯滤驴榈闾褛稆膂 lve:略掠锊 m:呣 ma:妈马吗麻码骂玛摩蚂蟆抹犸杩嬷 mai:买卖麦迈埋脉霾劢荬 man:蛮满慢漫曼瞒馒蔓幔谩鳗墁螨镘颟鞔 mang:忙盲芒茫氓莽蟒邙硭漭 mao:毛冒帽猫貌茅茂贸锚髦卯矛铆袤茆峁泖昴牦旄耄瑁瞀蟊蝥懋 me:么 mei:眉没美每妹梅媒煤霉枚玫酶昧寐媚袂嵋湄猸镅鹛楣莓浼镁 men:门们闷焖扪钔懑 meng:蒙梦猛盟孟萌锰檬懵朦甍礞虻蜢蠓艋艨瞢 mi:迷米密蜜秘弥觅眯谜靡糜醚猕汨宓幂祢脒敉糸縻蘼麋咪嘧 mian:面棉免勉眠绵缅冕娩腼湎眄沔渑勔 miao:苗秒妙庙描瞄喵渺淼藐缈邈鹋杪眇 mie:灭蔑篾蠛乜 min:民敏闽悯皿抿岷泯缗玟珉愍黾鳘闵 ming:明名命鸣铭冥瞑螟茗溟暝 miu:谬缪 mo:摸模磨末莫默墨漠魔膜陌寞蓦馍摹茉殁秣镆瘼貊貘麽嫫 mou:谋某牟眸侔蛑鍪 mu:母木目幕牧墓慕暮募穆姆牡亩拇睦沐苜仫钼毪坶 n:嗯 na:拿那哪纳娜呐捺钠镎衲肭 nai:耐奶乃奈鼐萘柰氖艿 nan:男南难楠喃囡赧腩蝻 nang:囊囔馕攮曩 nao:脑闹恼挠瑙孬垴硇蛲猱 ne:呢讷 nei:内馁 nen:嫩恁 neng:能 ni:泥你尼逆拟腻倪匿溺霓昵坭铌猊怩伲旎睨鲵薿嶷妮 nian:年念粘黏捻撵碾蔫拈鲶埝辇 niang:娘酿嬢 niao:鸟尿袅脲茑嬲 nie:捏聂孽涅镊镍啮嗫臬蹑颞蘖陧 nin:您 ning:宁凝拧柠泞佞咛聍甯 niu:牛纽扭妞钮拗忸狃 nong:农弄浓侬脓哝秾 nou:耨 nu:奴努怒弩胬孥驽 nuan:暖 nuo:挪诺懦糯傩搦喏锘 nv:女钕恧衄 nve:虐疟 o:哦噢 ou:欧偶呕鸥殴藕沤讴瓯耦怄 pa:趴怕爬帕琶葩耙杷钯筢 pai:拍排牌派徘湃俳蒎哌 pan:潘盘判盼叛攀畔磐蹒蟠襻爿泮拚畚袢 pang:旁庞胖乓螃耪逄彷滂 pao:抛跑泡袍咆庖狍匏脬疱 pei:陪培配赔佩裴沛胚辔帔旆锫醅霈 pen:喷盆湓 peng:朋碰棚蓬膨捧烹彭澎鹏篷抨硼嘭堋怦蟛 pi:批皮疲披匹劈僻屁脾琵霹痞癖媲枇毗纰丕邳圮吡蚍蜱貔罴鼙铍庀淠甓疋 pian:片偏篇骗翩犏谝蹁骈缏胼 piao:飘票漂瓢朴嫖瞟螵缥殍嘌剽 pie:撇瞥苤氕 pin:拼贫品频聘姘嫔榀牝颦 ping:平评凭瓶屏萍乒坪苹娉枰鲆俜冖 po:坡破迫泼婆泊魄粕珀叵钋陂鄱皤笸 pou:剖裒掊 pu:扑铺普谱葡蒲仆浦濮璞莆匍噗溥埔圃氆镨蹼曝瀑 qi:期七起气奇齐器企旗骑棋欺妻凄漆祈歧琪琦麒祁岐芪荠萁葺蕲嘁屺岂汔淇骐绮桤杞欹憩碛颀蛴蜞綦鳍亓俟圻耆脐旂埼萋 qia:恰洽掐髂袷葜 qian:千前钱签浅牵欠谦潜迁遣歉倩钳乾黔虔堑纤蒨芊芡茜荨掮岍悭骞搴褰缱椠肷愆钎钤犍箝 qiang:枪强墙抢腔羌呛锵跄蜣襁戕戗樯嫱羟镪 qiao:敲桥巧瞧乔侨悄翘俏窍锹撬憔荞鞘诮谯鞒橇缲硗跷愀 qie:切且怯窃妾茄锲挈惬箧 qin:亲琴勤侵秦钦禽擒芹沁芩嗪噙溱檎锓揿吣螓衾 qing:青清情请轻晴庆倾氢卿擎氰蜻鲭圊苘檠黥磬綮謦 qiong:穷琼穹茕邛蛩筇跫銎 qiu:秋求球邱丘裘囚酋泅虬蚯鳅遒楸赇犰逑俅巯鞧 qu:区去取曲趣驱屈渠躯娶蛆瞿岖祛衢癯蛐蠼麴阒觑劬朐鸲磲蕖蘧氍黢璩 quan:全权劝泉拳券痊诠荃铨醛辁畎绻犬颧蜷筌鬈 que:缺确却雀鹊阙榷阕悫 qun:群裙逡 ran:然染燃冉苒蚺髯 rang:让嚷壤攘瓤禳穰 rao:饶绕扰娆桡荛 re:热惹 ren:人认任仁忍韧刃纫妊轫衽葚稔荏 reng:仍扔 ri:日 rong:容荣融绒溶蓉榕戎茸嵘狨肜蝾 rou:柔肉揉蹂糅鞣 ru:如入乳儒辱汝褥茹孺蠕嚅濡缛铷薷蓐溽洳襦颥 rua:挼 ruan:软阮朊 rui:锐瑞蕊睿芮蚋枘蕤 run:润闰 ruo:弱若偌箬篛 sa:撒洒萨仨飒卅挲脎 sai:赛塞腮鳃噻 san:三散伞叁糁馓毵 sang:桑丧嗓搡磉颡 sao:扫嫂骚梢臊搔缫瘙埽鳋 se:色涩瑟啬铯穑 sen:森 seng:僧 sha:杀沙纱傻刹砂莎煞鲨霎裟歃铩痧 shai:筛晒酾 shan:山善闪衫扇陕珊擅膳删煽姗汕赡缮蟮鳝鄯禅掸骟杉苫钐疝舢芟潸嬗剡讪 shang:商上伤尚赏晌裳殇觞熵绱垧 shao:烧少绍召稍勺哨邵韶捎芍苕筲艄蛸劭潲 she:奢舍社设射涉摄舌蛇赦折慑畲麝佘猞赊厍滠歙 shei:谁 shen:深身神什审甚伸申沈慎肾渗绅呻婶娠砷蜃莘哂矧椹胂谂渖诜 sheng:升生声省胜圣盛剩牲绳笙甥眚嵊晟 shi:诗时十使事是市实室始试示士世识食史视式势适释饰逝誓氏狮施湿蚀拾驶矢屎柿拭恃侍嗜噬仕轼贳炻谥埘莳蓍弑铈螫舐筮豕鲥鲺鳀鸤石师 shou:收手受首售授守寿瘦兽狩绶艏 shu:书树数术属输述熟束叔舒疏署鼠蜀薯竖殊梳枢淑赎孰塾墅恕漱黍秫纾毹腧澍姝菽摅沭倏儵殳曙 shua:刷耍唰 shuai:衰帅摔甩蟀 shuan:拴栓涮闩 shuang:双霜爽孀 shui:水税睡 shun:顺舜瞬吮 shuo:说硕烁朔铄搠蒴槊妁 si:思四死似司丝私寺斯撕嘶肆嗣饲巳厮兕厶咝汜泗澌姒驷缌祀锶鸶耜蛳笥 song:松送宋颂诵耸讼嵩淞悚怂竦菘崧 sou:搜艘嗖嗽擞馊薮嗾叟溲飕螋锼瞍 su:苏素速诉宿俗肃塑酥粟溯夙谡蔌嗉愫涑觫稣簌僳傃 suan:酸算蒜狻 sui:虽随岁碎遂髓隋绥祟睢濉燧邃谇荽眭 sun:孙损笋荪狲飧榫隼 suo:所索缩锁梭琐嗦唆羧桫睃嗍唢蓑 ta:塌他她它塔踏蹋沓挞榻獭趿铊溻闼 tai:台太态泰抬胎苔汰钛酞薹骀炱跆鲐邰 tan:摊谈探叹坦贪滩坛谭痰毯瘫檀昙袒碳覃郯钽锬镡 tang:汤堂唐糖躺趟塘烫棠膛淌倘搪溏螗醣樘羰铴镗耥螳 tao:涛掏逃桃陶套讨淘滔韬饕洮绦啕鼗 te:特忑忒铽慝 teng:疼腾藤誊滕 ti:题体替梯踢啼蹄剃涕惕屉醍缇鹈倜悌逖裼锑 tian:天田甜填添舔恬腆畋阗殄忝掭 tiao:挑条跳迢眺笤佻祧窕蜩髫鲦龆 tie:贴铁帖餮萜 ting:听停庭挺厅亭艇廷蜓汀霆莛葶梃铤烃町婷 tong:通同痛统童桶筒铜桐佟彤瞳潼恸砼仝茼嗵酮 tou:偷头投透骰钭 tu:突图土途徒屠涂吐兔凸荼菟酴钍堍 tuan:团湍抟彖疃 tui:推退腿颓蜕褪煺 tun:吞屯豚臀饨暾氽 tuo:拖托脱妥拓陀驼椭砣鸵唾佗坨庹沱柝橐跎酡鼍箨萚 wa:挖瓦娃哇蛙洼袜佤娲腽 wai:外歪崴 wan:弯万完晚玩碗湾婉挽顽腕宛惋蜿纨绾畹豌脘菀琬丸烷芄 wang:汪王往望忘网亡旺妄枉惘罔辋魍 wei:危为位未味卫围微威伟维违尾委慰魏唯惟帷蔚渭尉畏猬喂巍薇娓圩苇萎痿煨玮桅逶隈葳嵬闱沩洧涠艉鲔韦 wen:温文问闻稳吻纹蚊瘟刎璺雯紊阌汶 weng:翁嗡瓮蕹 wo:窝我握卧沃斡蜗幄渥肟硪莴 wu:乌无五物武务误午屋吴吾悟伍污巫呜雾舞勿戊梧捂鹉侮诬芜妩兀仵阢邬圬芴杌牾焐痦婺骛蜈迕庑怃忤浯寤毋 xi:昔西希息吸喜系细习席戏洗惜稀溪夕牺膝袭熙嘻禧晰蟋犀曦羲熹嬉樨栖汐硒矽菥葸蓰奚唏徙饩阋浠淅屣觋欷醯鼷锡郤 xia:虾下夏吓峡侠狭霞暇辖瞎匣遐瑕黠狎柙硖罅 xian:先现线显鲜险限县献闲贤宪陷仙掀弦咸衔嫌涎娴舷痫蚬筅跹酰铣冼藓燹鹇岘猃暹祆 xiang:香想向相像象项乡响享箱详祥翔襄镶湘橡骧庠缃蟓鲞飨 xiao:消小笑晓肖效销削萧孝潇宵啸嚣淆逍硝霄哮枭骁箫筱魈哓枵绡 xie:些写谢协鞋斜泄泻械屑挟懈蟹邪歇蝎楔偕亵勰燮薤撷獬廨绁缬榭榍瀣躞卨 xin:新心信欣辛薪鑫锌馨忻芯昕歆衅囟 xing:星形性型醒兴姓幸杏刑邢腥惺猩硎荇擤悻陉荥 xiong:兄雄胸凶熊匈汹芎 xiu:休修秀袖羞绣嗅锈岫溴馐庥鸺貅髹 xu:需许续须序徐虚绪旭叙蓄婿恤絮酗墟栩煦蓿盱胥糈醑顼勖洫溆诩 xuan:宣选旋玄悬轩喧眩炫绚渲漩璇暄煊萱揎泫铉癣碹楦镟儇谖 xue:靴学雪血穴薛谑踅泶鳕 xun:勋寻巡训迅询循旬熏汛逊驯殉荀洵浔曛醺窨獯薰峋徇巽 ya:压牙呀雅亚芽鸭押崖哑鸦涯衙讶蚜垭砑睚娅琊桠氩痖迓 yan:烟眼言严演研盐颜燕延沿炎艳掩宴验雁咽阎焰堰砚彦谚蜒衍奄俨兖厣鄢菸崦恹闫阏洇湮滟焱琰檐赝魇餍鼹郾酽妍岩晏 yang:央样阳养洋扬杨氧仰痒漾殃鸯佯疡徉炀烊恙蛘鞅羊 yao:腰要摇药咬耀遥瑶姚窑谣邀尧肴夭爻吆幺徭杳窈舀鹞繇鳐珧轺曜 ye:耶业也夜叶野页液爷冶椰掖曳谒烨晔邺揶铘 yi:一以已意义易亿艺衣医依移宜议忆异益翼译役疫抑椅怡夷姨胰遗疑仪谊蚁倚乙邑绎奕弈贻羿轶翌屹沂诒圯荑薏猗漪旖熠殪翊呓咦咿噫峄怿悒揖迤驿缢懿肄痍瘗癔镒翳舣酏黟毅裔伊 yin:因音引印银阴饮隐殷姻吟寅淫瘾荫尹茵蚓胤鄞喑狺夤氤铟霪 ying:英应影营迎映硬盈赢鹰婴樱莹荧莺萤颖瑛璎鹦楹滢潆嬴蓥撄嘤媵瘿茔颍瀛郢 yo:哟唷 yong:拥用永勇涌泳咏庸佣雍踊蛹恿甬俑壅镛臃鳙墉喁 you:优有又由友游右油邮幼尤犹忧悠幽诱佑酉釉柚疣鱿莸猷祐蚰蝣麀黝鼬宥侑铕 yu:于与玉语鱼雨余遇育域欲预愈誉宇羽豫郁寓裕渔娱榆愚舆逾禹芋隅浴喻峪御愉瑜虞禺毓伛俣谀谕萸蓣揄圄圉嵛狳饫馀庾阈鬻妪妤纡竽俞聿钰鹆鹬瘐瘀窬窳蜮蝓煜 yuan:元原远院员圆园源愿怨缘援袁猿渊冤鸳垣苑媛掾橼沅瑗螈箢鼋芫 yue:月越约跃阅悦岳粤钥刖玥樾龠瀹 yun:云运允匀韵孕蕴酝芸陨殒晕郧恽愠氲狁昀韫 za:匝杂扎砸咂拶 zai:灾再在载栽宰崽哉甾 zan:赞暂咱簪糌瓒昝錾 zang:脏葬赃臧奘驵 zao:遭早造枣灶躁燥皂凿澡噪藻蚤唣 ze:则责择泽仄啧赜昃迮笮箦舴 zei:贼 zen:怎 zeng:增赠憎缯甑罾锃 zha:炸渣眨榨札乍诈栅铡喳砟揸吒哳蚱齄 zhai:摘宅窄债斋寨翟砦瘵 zhan:沾站战展占斩盏崭辗湛詹瞻栈毡绽蘸谵旃 zhang:张章掌涨帐仗杖障账胀彰漳樟蟑璋嶂幛獐鄣嫜仉 zhao:招找照赵着罩兆昭沼肇钊笊棹 zhe:遮这者哲浙蔗辙褶锗蛰蜇赭鹧谪柘辄磔 zhen:真阵镇振震珍针侦枕诊贞甄疹圳斟榛箴缜胗轸稹赈鸩 zheng:争正整政证征挣睁蒸郑症拯铮峥狰诤钲筝 zhi:之只知直制指志治至致质值支职植纸止址织智置殖执芝枝侄秩旨挚掷帜峙痔窒滞蜘脂汁芷枳栀桎轵贽胝祉祗黹酯跖踯豸彘骘鸷痣蛭絷 zhong:中种重众终钟忠肿仲衷盅螽舯锺冢 zhou:周州洲舟皱宙昼骤轴咒粥肘帚纣荮啁妯碡酎 zhu:朱主住注助著筑竹猪珠诸柱祝驻铸蛛瞩嘱煮拄伫侏邾茱洙潴槠橥炷铢疰瘃褚竺杼翥箸 zhua:抓爪挝 zhuai:拽 zhuan:专转砖赚撰篆馔啭颛 zhuang:庄装状壮撞桩妆 zhui:追坠缀锥赘惴骓缒隹 zhun:准谆肫窀 zhuo:捉桌卓拙浊灼茁酌啄琢镯斫擢浞涿倬禚诼 zi:资子自字紫仔姿滋兹籽孜梓淄渍眦秭笫粢觜訾赀锱鲻髭孳嵫辎龇 zong:宗总纵踪棕综鬃偬腙粽 zou:走奏邹揍驺诹陬鄹鲰 zu:租组足族祖阻诅俎镞 zuan:钻纂攥缵躜 zui:最罪嘴醉蕞 zun:尊遵樽鳟撙 zuo:作做坐座左昨佐柞阼唑怍胙祚';
const _PINYIN_CHAR_MAP = (function () {
    const m = new Map();
    _PINYIN_DICT_RAW.split(' ').forEach(function (g) {
        const i = g.indexOf(':');
        if (i < 1) return;
        const syl = g.slice(0, i);
        const chars = g.slice(i + 1);
        for (let j = 0; j < chars.length; j++) m.set(chars[j], syl);
    });
    return m;
})();
// 姓氏特殊读音（仅名字开头生效）：曾 zeng / 单 shan / 解 xie / 仇 qiu / 区 ou / 查 zha …
const _SURNAME_PINYIN = { '曾': 'zeng', '单': 'shan', '解': 'xie', '仇': 'qiu', '区': 'ou', '查': 'zha', '盖': 'ge', '乐': 'yue', '朴': 'piao', '覃': 'qin', '折': 'she', '翟': 'zhai', '能': 'nai', '繁': 'po', '乜': 'nie', '句': 'gou', '都': 'du', '缪': 'miao', '重': 'chong', '种': 'chong', '秘': 'bi', '贲': 'ben', '佴': 'nai', '莘': 'shen', '纪': 'ji', '任': 'ren', '燕': 'yan', '尉': 'wei', '车': 'che', '过': 'guo', '宁': 'ning', '干': 'gan', '於': 'yu', '黑': 'hei', '冼': 'xian', '邝': 'kuang', '雒': 'luo', '逯': 'lu', '郗': 'xi', '昝': 'zan', '睢': 'sui', '庹': 'tuo', '仉': 'zhang', '谌': 'chen', '亓': 'qi', '笪': 'da', '佘': 'she', '佟': 'tong', '郜': 'gao', '殳': 'shu', '厍': 'she', '蒯': 'kuai', '相': 'xiang', '后': 'hou', '游': 'you', '竺': 'zhu', '权': 'quan', '逄': 'pang', '桑': 'sang', '眭': 'sui', '华': 'hua' };
// 复姓（仅名字开头，整体匹配）：万俟 moqi / 尉迟 yuchi / 长孙 zhangsun / 澹台 tantai …
const _COMPOUND_SURNAME_PINYIN = { '万俟': 'moqi', '尉迟': 'yuchi', '长孙': 'zhangsun', '澹台': 'tantai', '单于': 'chanyu', '乐正': 'yuezheng', '令狐': 'linghu', '亓官': 'qiguan', '司寇': 'sikou', '子车': 'ziju', '颛孙': 'zhuansun', '端木': 'duanmu', '巫马': 'wuma', '公西': 'gongxi', '漆雕': 'qidiao', '壤驷': 'rangsi', '公良': 'gongliang', '拓跋': 'tuoba', '夹谷': 'jiagu', '宰父': 'zaifu', '谷梁': 'guliang', '段干': 'duangan', '百里': 'baili', '东郭': 'dongguo', '南门': 'nanmen', '呼延': 'huyan', '羊舌': 'yangshe', '微生': 'weisheng', '梁丘': 'liangqiu', '左丘': 'zuoqiu', '东门': 'dongmen', '西门': 'ximen', '南宫': 'nangong', '第五': 'diwu', '欧阳': 'ouyang', '司马': 'sima', '上官': 'shangguan', '诸葛': 'zhuge', '夏侯': 'xiahou', '皇甫': 'huangfu', '公孙': 'gongsun', '慕容': 'murong', '宇文': 'yuwen', '司徒': 'situ', '司空': 'sikong', '鲜于': 'xianyu', '闾丘': 'lvqiu', '轩辕': 'xuanyuan', '赫连': 'helian', '钟离': 'zhongli', '宗政': 'zongzheng', '濮阳': 'puyang', '淳于': 'chunyu', '太叔': 'taishu', '申屠': 'shentu', '公羊': 'gongyang', '公冶': 'gongye', '公仪': 'gongyi', '仲孙': 'zhongsun', '子书': 'zishu' };

// 首字母兜底（边界字比较法）：仅用于词典未收录的罕见字，保证拼音首字母搜索/分组仍有结果
const _PINYIN_INITIAL_BOUNDS = [
    ['z', '匝'], ['y', '压'], ['x', '昔'], ['w', '挖'], ['t', '塌'], ['s', '撒'],
    ['r', '然'], ['q', '期'], ['p', '啪'], ['o', '哦'], ['n', '拿'], ['m', '妈'],
    ['l', '垃'], ['k', '喀'], ['j', '击'], ['h', '哈'], ['g', '噶'], ['f', '发'],
    ['e', '蛾'], ['d', '搭'], ['c', '擦'], ['b', '芭'], ['a', '阿']
];
const _pinyinCharCache = new Map();
function _charPinyinInitial(ch) {
    if (/[a-zA-Z0-9]/.test(ch)) return ch.toLowerCase();
    const code = ch.charCodeAt(0);
    if (code < 0x4e00 || code > 0x9fff) return '';
    if (_pinyinCharCache.has(ch)) return _pinyinCharCache.get(ch);
    let initial = '';
    for (let i = 0; i < _PINYIN_INITIAL_BOUNDS.length; i++) {
        if (ch.localeCompare(_PINYIN_INITIAL_BOUNDS[i][1], 'zh-CN-u-co-pinyin') >= 0) {
            initial = _PINYIN_INITIAL_BOUNDS[i][0];
            break;
        }
    }
    _pinyinCharCache.set(ch, initial);
    return initial;
}

// 名字的音节序列：汉字→音节（姓氏特殊读音仅在开头生效），字母/数字→单字符小写，其它忽略。
// 复姓优先整体匹配；未收录汉字回退为首字母（全拼里只占一个字母，首字母搜索不受影响）。
function _namePinyinSyllables(name) {
    const s = String(name == null ? '' : name);
    const chars = Array.from(s);
    const out = [];
    let i = 0;
    const compKeys = Object.keys(_COMPOUND_SURNAME_PINYIN);
    for (let k = 0; k < compKeys.length; k++) {
        if (s.startsWith(compKeys[k])) {
            out.push(_COMPOUND_SURNAME_PINYIN[compKeys[k]]);
            i = Array.from(compKeys[k]).length;
            break;
        }
    }
    for (; i < chars.length; i++) {
        const ch = chars[i];
        if (/[a-zA-Z0-9]/.test(ch)) { out.push(ch.toLowerCase()); continue; }
        const code = ch.codePointAt(0);
        if (code < 0x4e00 || code > 0x9fff) continue;
        if (i === 0 && _SURNAME_PINYIN[ch]) { out.push(_SURNAME_PINYIN[ch]); continue; }
        const syl = _PINYIN_CHAR_MAP.get(ch);
        if (syl) out.push(syl);
        else { const ini = _charPinyinInitial(ch); if (ini) out.push(ini); }
    }
    return out;
}

const _personFullPinyinCache = new Map(); // name -> 全拼
function getPersonFullPinyin(name) {
    const key = String(name == null ? '' : name);
    if (_personFullPinyinCache.has(key)) return _personFullPinyinCache.get(key);
    const v = _namePinyinSyllables(key).join('');
    _personFullPinyinCache.set(key, v);
    return v;
}

const _personPinyinCache = new Map(); // name -> 首字母（姓氏感知）
function getPinyinInitialsForName(name) {
    const key = String(name == null ? '' : name);
    if (_personPinyinCache.has(key)) return _personPinyinCache.get(key);
    const initials = _namePinyinSyllables(key).map(function (s) { return s.charAt(0); }).join('');
    _personPinyinCache.set(key, initials);
    return initials;
}
function getPersonPinyinInitials(person) {
    return person ? getPinyinInitialsForName(person.name) : '';
}

// 联系人排序比较器：按全拼（姓氏感知）升序，同音回退中文 localeCompare。
// 用于管理页列表、@ 候选、合并目标选择，保证「曾」归 z 而非 c。
function comparePersonNamesByPinyin(a, b) {
    const pa = getPersonFullPinyin(a), pb = getPersonFullPinyin(b);
    if (pa !== pb) return pa < pb ? -1 : 1;
    return String(a).localeCompare(String(b), 'zh-CN');
}

// 生成系统托管的全拼别名：重名（与他人正名/别名/全拼冲突）追加数字后缀 zhangsan2/3…
// taken 为已占用名的 normalizePersonName 键集合；全拼与姓名本身相同（纯英文等）时返回 ''。
function generatePersonPinyinAlias(name, taken) {
    const base = getPersonFullPinyin(name);
    if (!base) return '';
    const selfKey = normalizePersonName(name);
    if (base === selfKey) return '';
    const used = taken || {};
    let candidate = base;
    let n = 1;
    while (used[candidate]) {
        n++;
        if (n > 999) return '';
        candidate = base + n;
    }
    return candidate;
}

// ---------- 剪贴板复制（离线版 file:// 回退 execCommand） ----------
async function copyTextToClipboard(text) {
    const value = String(text == null ? '' : text);
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(value);
            return true;
        }
    } catch (e) { /* 回退 */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (e) { return false; }
}

// 人员头像底色板：全部取 600/700 档深色，保证「底色上放文字」的对比度足够
// （新成员按「用得最少的颜色」分配；字色仍按亮度自动选，兼容旧数据里的浅色自定义色）
const PERSON_AVATAR_PALETTE = [
    '#2563eb', '#4f46e5', '#7c3aed', '#9333ea', '#db2777', '#dc2626',
    '#c2410c', '#b45309', '#15803d', '#0f766e', '#0e7490', '#475569'
];
const _PEOPLE_FALLBACK_COLORS = PERSON_AVATAR_PALETTE;
function getPersonColor(person) {
    if (!person) return PERSON_AVATAR_PALETTE[0];
    if (person.color) return person.color;
    let h = 0;
    const id = String(person.id || '');
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return PERSON_AVATAR_PALETTE[h % PERSON_AVATAR_PALETTE.length];
}

// 新成员取色：优先用当前使用次数最少的色（并列时随机），使同屏头像尽量不撞色
function pickPersonAvatarColor() {
    const list = (typeof settings !== 'undefined' && settings && Array.isArray(settings.people)) ? settings.people : [];
    const counts = PERSON_AVATAR_PALETTE.map(function () { return 0; });
    list.forEach(function (p) {
        if (!p || !p.color) return;
        const idx = PERSON_AVATAR_PALETTE.indexOf(String(p.color).toLowerCase());
        if (idx !== -1) counts[idx]++;
    });
    const min = Math.min.apply(null, counts);
    const pool = [];
    counts.forEach(function (c, i) { if (c === min) pool.push(i); });
    return PERSON_AVATAR_PALETTE[pool[Math.floor(Math.random() * pool.length)]] || PERSON_AVATAR_PALETTE[0];
}

// WCAG 相对亮度 → 自动选字色（白 / 深灰），保证任意底色下文字都可读
function _personRelLuminance(hex) {
    let h = String(hex == null ? '' : hex).trim().replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (!/^[0-9a-f]{6}$/i.test(h)) return 0;
    const ch = [0, 2, 4].map(function (i) {
        const c = parseInt(h.substr(i, 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
function getPersonAvatarTextColor(color) {
    const L = _personRelLuminance(color);
    const onWhite = 1.05 / (L + 0.05);
    const onDark = (L + 0.05) / (_personRelLuminance('#1f2937') + 0.05);
    return onWhite >= onDark ? '#ffffff' : '#1f2937';
}

// 无头像时的占位字：中文取姓名最后一个字（张三 → 三）；
// 西文取最后一个单词的首字母（Shawn Lee → L），单单词取名首字母
function getPersonAvatarText(person) {
    const name = String((person && person.name) || '').trim();
    if (!name) return '?';
    const cjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/;
    if (cjk.test(name)) {
        const chars = Array.from(name);
        for (let i = chars.length - 1; i >= 0; i--) {
            if (cjk.test(chars[i])) return chars[i];
        }
        return chars[chars.length - 1] || '?';
    }
    const words = name.split(/[\s._-]+/).filter(Boolean);
    const last = words.length ? words[words.length - 1] : name;
    return String(last.charAt(0)).toUpperCase();
}

// ============ 通用「搜索框清除按钮」 ============
// 用于各视图搜索输入框：有文字才显示，点 fa-xmark 一键清空并保留焦点。
// 包裹容器需 position:relative；按钮 onmousedown 阻止默认，避免点按钮先触发 input 的 blur。
function searchClearBtnHtml(inputId) {
    return '<button type="button" id="search-clear-' + inputId + '" class="search-clear-btn hidden" ' +
        'title="清除搜索内容" aria-label="清除搜索内容" ' +
        'onmousedown="event.preventDefault()" onclick="clearSearchInput(\'' + inputId + '\')">' +
        '<i class="fas fa-xmark text-xs"></i></button>';
}
function _syncSearchClearBtn(input) {
    if (!input) return;
    const btn = document.getElementById('search-clear-' + input.id);
    if (btn) btn.classList.toggle('hidden', !input.value);
}
function clearSearchInput(inputId) {
    const input = document.getElementById(inputId);
    if (!input) return;
    input.value = '';
    // 派发 input 事件触发各输入框既有的 oninput 回调，保证列表/状态同步刷新
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = document.getElementById('search-clear-' + inputId);
    if (btn) btn.classList.add('hidden');
    input.focus();
}

// 人员头像 HTML（统一入口）：头像文件走 <img> 覆盖层，加载失败自动回退到末字占位，
// 因此离线版（无服务端）或文件被清理时不会出现空白圆。
function personAvatarOf(person) {
    const v = person && person.avatar;
    if (typeof v !== 'string' || !v) return '';
    if (/^\/api\/people-avatar\//.test(v)) return v;
    if (/^data:image\//.test(v)) return v; // 兼容早期内联 base64
    return '';
}
function renderPersonAvatarHtml(person, boxClass, textClass) {
    const color = getPersonColor(person);
    const avatar = personAvatarOf(person);
    const cls = 'rounded-full flex items-center justify-center flex-shrink-0 overflow-hidden relative font-semibold '
        + (boxClass || 'w-9 h-9') + ' ' + (textClass || 'text-sm');
    const title = avatar ? ' title="' + escapeHtml(String((person && person.name) || '')) + '"' : '';
    return '<span class="' + cls + '" style="background:' + color + '"' + title + '>'
        + '<span style="color:' + getPersonAvatarTextColor(color) + '">' + escapeHtml(getPersonAvatarText(person)) + '</span>'
        + (avatar ? '<img class="person-avatar-img" src="' + escapeHtml(avatar) + '" alt="" onerror="this.remove()">' : '')
        + '</span>';
}
