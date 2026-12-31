let _dataRefreshPending = false;
let _dataRefreshTimerId = null;
let _dataVersion = -1; // 数据版本号，-1表示未初始化
let _initialLoadDone = false; // 是否已完成首次加载
let _saveDataTimerId = null; // 节流保存定时器
let _saveInFlight = false; // 保存请求是否正在发送中（含节流等待期和网络传输期）
let _savePutInFlight = false; // 是否有一个 /api/data PUT 请求在途
let _savePutQueued = false; // PUT 在途期间又有新保存请求，待其完成后重发
let _savePutQueuedWaiters = []; // 等待排队重发完成的回调（saveDataImmediate 依赖完成时机）
let _forceNextRefreshRender = false; // 冲突合并后强制下次刷新重渲染，绕过版本号检测
let _recurringFutureMigrationDirty = false; // 升级迁移删掉了旧配置字段，需写盘落定
let _peopleMigrationDirty = false; // 人员功能：加载时重算 peopleIds 有变化，需写盘落定

// ==================== IndexedDB 冗余缓存 ====================
const IDB_NAME = 'tacklistBackup';
const IDB_VERSION = 1;
const IDB_STORE = 'snapshots';
let _idb = null; // 缓存已打开的数据库实例

function _openIDB() {
    if (_idb) return Promise.resolve(_idb);
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('IndexedDB not available')); return; }
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
                db.createObjectStore(IDB_STORE, { keyPath: 'key' });
            }
        };
        req.onsuccess = (e) => { _idb = e.target.result; resolve(_idb); };
        req.onerror = (e) => { reject(e.target.error); };
    });
}

// 将数据快照写入 IndexedDB
async function cacheToIndexedDB(data) {
    try {
        const db = await _openIDB();
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        store.put({
            key: 'latest',
            data: data,
            cachedAt: new Date().toISOString()
        });
        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e.target.error);
        });
    } catch (err) {
        console.warn('IndexedDB cache write failed:', err);
    }
}

// 从 IndexedDB 读取最近快照
async function loadFromIndexedDB() {
    try {
        const db = await _openIDB();
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get('latest');
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = (e) => reject(e.target.error);
        });
    } catch (err) {
        console.warn('IndexedDB cache read failed:', err);
        return null;
    }
}

// 数据变更的 BroadcastChannel，通知其他标签页
const _dataChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('data_sync') : null;
if (_dataChannel) {
    _dataChannel.onmessage = function(event) {
        if (event.data && event.data.action === 'DATA_UPDATED') {
            refreshDataFromServer();
        }
    };
}
function notifyDataChange() {
    if (_dataChannel) {
        try { _dataChannel.postMessage({ action: 'DATA_UPDATED' }); } catch(e) {}
    }
}

async function refreshDataFromServer() {
    // 跨天兜底通道：即使服务端 _version 未变（锁屏过夜数据无变化）也要推进日期上下文。
    // checkDayRollover() 自带去重，只有日期真的变化才会触发一次静默重绘。
    if (typeof checkDayRollover === 'function') checkDayRollover();
    // 当任务详情面板打开或有保存正在进行时，延迟刷新，避免覆盖本地未保存的数据
    if (currentDetailTaskId || _saveInFlight) {
        _dataRefreshPending = true;
        return;
    }
    // 首次使用引导进行中：演示清单/清单集/标签只存在于内存（引导结束即删除，刻意不写盘），
    // 全量刷新会用服务端 taskLists 覆盖本地 lists，导致「清单与清单集」步骤失去高亮锚点
    // （表现为侧栏没有预设清单、该组卡片退化为居中）。引导通常只持续一两分钟，
    // 期间跳过刷新即可；结束后由下一轮定时器或保存后的 pending 刷新恢复同步。
    if (typeof _onboardingActive !== 'undefined' && _onboardingActive) {
        _dataRefreshPending = true;
        return;
    }
    // 视图感知：标签页隐藏时不做后台全量渲染（主线程开销大且用户看不见），
    // 标签页重新可见时由 visibilitychange 监听器触发刷新。
    if (document.hidden) {
        _dataRefreshPending = true;
        return;
    }
    _dataRefreshPending = false;
    try {
        const response = await fetch('/api/data');
        if (!response.ok) return;
        const data = await response.json();

        // fetch 在途期间若本地又发起保存（节流等待或 PUT 在途），本响应即为过期快照，
        // 直接应用会用旧 settings 覆盖本地新修改（如刚切换的主题/背景图取色方案）。
        // 放弃本次刷新，保存完成后会经由 _dataRefreshPending 机制再补一次
        if (_saveInFlight) {
            _dataRefreshPending = true;
            return;
        }

        // 变更检测：服务端版本号未变则跳过全量渲染（消除后台每 30s 一次的卡顿）
        // _forceNextRefreshRender 用于冲突合并后强制刷新
        const serverVersion = data._version;
        if (!_forceNextRefreshRender && serverVersion !== undefined && serverVersion === _dataVersion) {
            return; // 数据未变，无需重建 DOM
        }
        _forceNextRefreshRender = false;

        // 更新版本号
        if (serverVersion !== undefined) {
            _dataVersion = serverVersion;
            delete data._version;
        }
        lists = data.taskLists || lists;
        tasks = data.tasks || tasks;
        // FR-01-4：服务端刷新覆盖了本地 tasks（多标签页同步），撤销上下文失效
        if (typeof clearUndoStack === 'function') clearUndoStack();
        applySettings(data.settings);
        quadrantOrder = data.quadrantOrder || quadrantOrder;
        pomodoroHistory = deduplicatePomodoroHistory(data.pomodoroHistory || pomodoroHistory);
        // FR-09：任务模板（顶层键白名单，PUT 体缺此键会导致刷新即丢）
        if (Array.isArray(data.taskTemplates)) taskTemplates = data.taskTemplates;
        // 数据实际变化后才重建派生缓存
        if (typeof rebuildFocusMinutesCache === 'function') rebuildFocusMinutesCache();
        if (typeof rebuildSearchIndex === 'function') rebuildSearchIndex();
        if (typeof invalidateScheduleFilterCache === 'function') invalidateScheduleFilterCache();
        if (typeof invalidateTaskListGroupsCache === 'function') invalidateTaskListGroupsCache();
        // 周视图数据层缓存（按周聚合 + 相邻周预热）随任务数据变更一并失效
        if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
        // 多标签页同步过来的新 tasks 会让番茄任务推荐列表缓存失效，必须清空。
        // 否则面板打开时仍展示旧数据，违反“多标签页任务同步”的一致性预期。
        if (typeof invalidatePomodoroTaskCache === 'function') invalidatePomodoroTaskCache();
        renderLists();
        renderView();
        updateViewButtons();
        if (planPanelOpen) renderPlanPanel();
        // 修复盲区：原实现同步完成后未刷新“已打开的专注任务面板”，
        // 导致面板中显示的推荐任务列表与其他标签页的最新数据不一致。
        // 这里在缓存已失效的前提下，若面板正开着则用面板当前上下文（回调/选中任务/搜索词）重新渲染。
        if (typeof refreshPomodoroTaskPanelIfOpen === 'function') refreshPomodoroTaskPanelIfOpen();
    } catch (err) {
        console.error('Refresh data error:', err);
    }
}

function startDataRefreshTimer() {
    if (_dataRefreshTimerId) clearInterval(_dataRefreshTimerId);
    const interval = (settings.refreshInterval || 30) * 1000;
    _dataRefreshTimerId = setInterval(refreshDataFromServer, interval);
}

async function loadHolidayData() {
    // 优先从 localStorage 读取（用户编辑后的数据）
    try {
        const stored = localStorage.getItem('holidayData');
        if (stored) {
            holidayData = JSON.parse(stored);
            console.log('Holiday data loaded from localStorage:', Object.keys(holidayData).join(', '));
            return;
        }
    } catch (e) {
        console.error('Read holiday data from localStorage error:', e);
    }
    // 回退：从服务端获取并缓存到 localStorage
    try {
        const response = await fetch('/api/holiday-data');
        if (!response.ok) {
            console.error('Load holiday data: HTTP', response.status);
            return;
        }
        holidayData = await response.json();
        console.log('Holiday data loaded from server:', Object.keys(holidayData).join(', '));
        try {
            localStorage.setItem('holidayData', JSON.stringify(holidayData));
        } catch (e) {
            console.error('Cache holiday data to localStorage error:', e);
        }
    } catch (err) {
        console.error('Load holiday data error:', err);
    }
}

// 保存节假日数据到 localStorage 并同步到服务端
function saveHolidayData(data) {
    holidayData = data;
    // 周视图「工作周」的日期集合由 isWorkday() 推导，调休/放假一改，窗口列就可能变；
    // 立即失效周视图聚合缓存，避免用户改完设置后当前周仍显示旧列。
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
    try {
        localStorage.setItem('holidayData', JSON.stringify(data));
    } catch (e) {
        console.error('Save holiday data to localStorage error:', e);
        showToast('无法保存数据：请检查存储空间', 'error');
        return false;
    }
    // 同步到服务端文件（离线模式下静默失败）
    fetch('/api/holiday-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    }).catch(err => console.error('Sync holiday data to server error:', err));
    return true;
}

function getHolidayInfo(dateStr) {
    const parts = dateStr.split('-');
    const year = parts[0];
    const md = parts[1] + '-' + parts[2];
    const yearData = holidayData[year];
    if (!yearData) return null;
    if (yearData.workdays && yearData.workdays[md]) {
        return { type: 'work', name: yearData.workdays[md], isActualDay: false };
    }
    if (yearData.holidays && yearData.holidays[md]) {
        const holidayName = yearData.holidays[md];
        let isActualDay = false;
        const solarActualDays = { '01-01': '元旦', '05-01': '劳动节', '10-01': '国庆节' };
        if (solarActualDays[md] === holidayName) {
            isActualDay = true;
        }
        if (!isActualDay && typeof LunarCalendar !== 'undefined') {
            const lunar = LunarCalendar.solarToLunar(parseInt(year), parseInt(parts[1]), parseInt(parts[2]));
            if (lunar) {
                const lunarFestival = LunarCalendar.getLunarFestival(lunar.lMonth, lunar.lDay, lunar.isLeap, lunar.lYear);
                if (lunarFestival === holidayName) {
                    isActualDay = true;
                }
            }
        }
        if (!isActualDay && holidayName === '清明节' && typeof LunarCalendar !== 'undefined') {
            const solarTerms = LunarCalendar.getSolarTerms(parseInt(year));
            if (solarTerms[md] === '清明') {
                isActualDay = true;
            }
        }
        return { type: 'holiday', name: holidayName, isActualDay: isActualDay };
    }
    return null;
}

// ==================== 工作日模式（双休/单休/大小周/自定义周期） ====================
// 判定总口径：holidayData（节假日/调休）恒优先 → 未覆盖日期按 settings.workdayMode 推导。
// 全系统禁止再用 getDay() 直接判周末，一律走 isWorkday()。

function getWorkdayMode() {
    const m = (typeof settings !== 'undefined' && settings.workdayMode) ? settings.workdayMode : null;
    return (m && typeof m === 'object') ? m : { type: 'double', restDay: 0, anchorDate: '', custom: { n: '', m: '', startDate: '' } };
}

// 模式参数是否完整可用（不完整 = 该模式暂不生效，回退双休判定）
function isValidWorkdayMode(m) {
    if (!m || typeof m !== 'object') return false;
    if (m.type === 'double') return true;
    if (m.type === 'single') return Number.isInteger(m.restDay) && m.restDay >= 0 && m.restDay <= 6;
    if (m.type === 'alternating') {
        if (!(Number.isInteger(m.restDay) && m.restDay >= 0 && m.restDay <= 6)) return false;
        return !!(m.anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(m.anchorDate));
    }
    if (m.type === 'custom') {
        const c = m.custom || {};
        const n = parseInt(c.n, 10), mm = parseInt(c.m, 10);
        return n >= 1 && n <= 31 && mm >= 1 && mm <= 31 && !!(c.startDate && /^\d{4}-\d{2}-\d{2}$/.test(c.startDate));
    }
    return false;
}

// 大小周：date 所在周是否为「大周」（锚点周记为大周，按周差奇偶推算）
function isBigWeek(date) {
    const m = getWorkdayMode();
    if (m.type !== 'alternating' || !isValidWorkdayMode(m)) return null;
    const wsMonday = (typeof settings !== 'undefined' && settings.weekStart === 'monday');
    const anchorWeek = getWeekStartDate(new Date(m.anchorDate + 'T00:00:00'), wsMonday);
    const targetWeek = getWeekStartDate(date, wsMonday);
    const diff = Math.round((targetWeek.getTime() - anchorWeek.getTime()) / (7 * 86400000));
    return ((diff % 2) + 2) % 2 === 0;   // 偶数周差 = 与锚点同类 = 大周
}

// 仅按模式推导（不含 holidayData）；模式无效时按双休
function isWorkdayInMode(date) {
    const m = getWorkdayMode();
    if (!isValidWorkdayMode(m)) {
        const day = date.getDay();
        return day !== 0 && day !== 6;
    }
    const day = date.getDay();
    if (m.type === 'single') {
        return day !== m.restDay;
    }
    if (m.type === 'alternating') {
        // 小周仅休所选日一天；大周休所选日的前一天 + 所选日（连休两天）。
        // 例：所选休息日为周日 → 小周休周日，大周休周六日。
        if (day === m.restDay) return false;
        if (day === (m.restDay + 6) % 7) return !isBigWeek(date);   // 仅大周休所选日的前一天
        return true;
    }
    if (m.type === 'custom') {
        // 上N休M：周期自 startDate 起双向无限延伸（开启日期之前的日期按周期回推）
        const c = m.custom;
        const n = parseInt(c.n, 10);
        const total = n + parseInt(c.m, 10);
        const base = new Date(c.startDate + 'T00:00:00');
        base.setHours(0, 0, 0, 0);
        const cur = new Date(date);
        cur.setHours(0, 0, 0, 0);
        let diff = Math.floor((cur.getTime() - base.getTime()) / 86400000);
        diff = ((diff % total) + total) % total;
        return diff < n;
    }
    const d = date.getDay();
    return d !== 0 && d !== 6;
}

// 保存工作日模式：写 settings 并失效周视图缓存（工作周列集合由 isWorkday 推导，必须联动）
function saveWorkdayMode(mode) {
    settings.workdayMode = mode;
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
    if (typeof saveData === 'function') saveData();
}

function isWorkday(date) {
    const dateStr = formatDate(date);
    const info = getHolidayInfo(dateStr);
    if (info) {
        return info.type === 'work';
    }
    return isWorkdayInMode(date);
}

function findFirstWorkdayOfWeek(weekStart) {
    const start = new Date(weekStart);
    start.setHours(0, 0, 0, 0);
    for (let i = 0; i < 7; i++) {
        const checkDate = new Date(start);
        checkDate.setDate(start.getDate() + i);
        if (isWorkday(checkDate)) {
            return checkDate;
        }
    }
    return null;
}

/**
 * 判断某天是否为「工作周期的最后一个工作日」。
 *
 * 定义（2026-09-20 与用户确认，取代早期有歧义的「第一个假期组前一天」语义）：
 *   **当天是工作日，且次日是休息日** → 当天即为工作周期的最后一个工作日。
 *
 * 该定义无歧义、可逐日判定，天然与节假日/调休数据同步
 * （工作日/休息日一律经 isWorkday 判定，禁止用 getDay() 判断周末）。
 *
 * 例：周一~周五上班、周六休、周日调休上班 →
 *     周五满足（周五上班、周六休）；周日上班但周一也是上班，不满足。
 *
 * @param {Date} date - 待判定的日期
 * @returns {boolean} 是否为工作周期的最后一个工作日
 */
function isLastWorkdayOfCycle(date) {
    const today = new Date(date);
    today.setHours(0, 0, 0, 0);
    if (!isWorkday(today)) return false;
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    return !isWorkday(tomorrow);
}

/**
 * 周期搜索默认上限：自定义周期模式下按 N+M 动态放大（再留 7 天余量），
 * 避免上1休10这类长休息周期在 14 天窗口内找不到「周期末日」。
 */
function getWorkdayCycleSearchLimit() {
    const m = getWorkdayMode();
    if (m.type === 'custom' && isValidWorkdayMode(m)) {
        const total = parseInt(m.custom.n, 10) + parseInt(m.custom.m, 10);
        return Math.max(14, total + 7);
    }
    return 14;
}

/**
 * 从 `fromDate` 之后找到第一个「工作周期的最后一个工作日」。
 *
 * @param {Date} fromDate - 起始日期（不含当天）
 * @param {number} [maxDays] - 向后搜索天数上限；缺省按工作日模式动态取值（自定义周期放大到 N+M+7）
 * @returns {Date} 命中的日期（00:00）；未找到时回退为 fromDate + 1 天
 */
function findNextLastWorkdayOfCycle(fromDate, maxDays) {
    const limit = typeof maxDays === 'number' ? maxDays : getWorkdayCycleSearchLimit();
    const cursor = new Date(fromDate);
    cursor.setHours(0, 0, 0, 0);
    for (let i = 0; i < limit; i++) {
        cursor.setDate(cursor.getDate() + 1);
        if (isLastWorkdayOfCycle(cursor)) {
            return new Date(cursor);
        }
    }
    // 数据异常（如窗口内完全没有休息日）时的兜底：推进一天，避免死循环
    const fallback = new Date(fromDate);
    fallback.setDate(fallback.getDate() + 1);
    return fallback;
}

/**
 * 从 `fromDate` 起（含当天）找到第一个「周期末日」。
 * 今天本身是周期末 → 返回今天；否则向后找下一个。
 * 供倒计时 weeklyLastWorkday 与任务快捷项共用。
 */
function findNextCycleEndIncl(fromDate) {
    const base = new Date(fromDate);
    base.setHours(0, 0, 0, 0);
    if (isLastWorkdayOfCycle(base)) return new Date(base);
    return findNextLastWorkdayOfCycle(base);
}

/**
 * `ref` 当天（含）之前最近一个「已完结工作段」的最后一个工作日。
 * ref 在工作段中段 → 返回上一段末日；ref 即周期末 → 返回 ref 本身；ref 在休息段 → 上一段末日。
 */
function findCycleEndOnOrBefore(ref) {
    const limit = getWorkdayCycleSearchLimit();
    const d = new Date(ref);
    d.setHours(0, 0, 0, 0);
    for (let i = 0; i < limit; i++) {
        if (isLastWorkdayOfCycle(d)) return new Date(d);
        d.setDate(d.getDate() - 1);
    }
    return null;
}

/**
 * 「当前所处工作周期的最后一个工作日」：
 *   今天是工作日 → 本工作段的末日（含今天）；今天是休息日 → 下一个工作段的末日。
 */
function getNextCycleEnd(now) {
    const base = new Date(now);
    base.setHours(0, 0, 0, 0);
    if (isWorkday(base)) {
        const from = new Date(base);
        from.setDate(from.getDate() - 1);   // 含今天向后找
        return findNextLastWorkdayOfCycle(from);
    }
    return findNextLastWorkdayOfCycle(base);
}

/**
 * 「上一个已完结周期的最后一个工作日」：
 * 今天本身是周期末时取再上一段，否则取最近一段已完结周期的末日。
 */
function getPrevCycleEnd(now) {
    const base = new Date(now);
    base.setHours(0, 0, 0, 0);
    const from = new Date(base);
    if (isLastWorkdayOfCycle(base)) from.setDate(from.getDate() - 1);
    return findCycleEndOnOrBefore(from);
}

/**
 * 计算「本周最后一个工作日」——按新的「工作周期」定义：
 * 本周内所有满足「当天上班且次日休息」的日子中，**最后一个**即为本周的答案。
 *
 * @param {Date} weekStart - 本周起始日（由 getWeekStartDate 按设置算出）
 * @returns {Date|null} 本周最后一个工作日的 00:00；找不到返回 null
 */
function findLastWorkdayOfWeek(weekStart) {
    const start = new Date(weekStart);
    start.setHours(0, 0, 0, 0);
    let last = null;
    for (let i = 0; i < 7; i++) {
        const checkDate = new Date(start);
        checkDate.setDate(start.getDate() + i);
        if (isLastWorkdayOfCycle(checkDate)) {
            last = new Date(checkDate);
        }
    }
    return last;
}

/**
 * 找到 `fromDate` 之后的第一个「节假日首日」（即某段连续假期的第一天）。
 *
 * 数据源为 holidayData[year].holidays（同 isWorkday 的口径），
 * 因此会跟随用户导入/编辑的调休表变化，不再硬编码 1/1、5/1、10/1。
 *
 * @param {Date} fromDate - 起始日期（不含当天；通常为重复任务当前周期）
 * @param {number} [maxDays=400] - 向后搜索的天数上限（覆盖跨年场景）
 * @returns {Date|null} 节假日首日的 00:00；未找到返回 null
 */
function findNextHolidayStart(fromDate, maxDays) {
    const limit = typeof maxDays === 'number' ? maxDays : 400;
    const base = new Date(fromDate);
    base.setHours(0, 0, 0, 0);
    const cursor = new Date(base);
    cursor.setDate(cursor.getDate() + 1);
    let prevWasHoliday = false;
    // 起始日若本身是假期，视为处于假期中：只找「假期之后」的下一个首日
    prevWasHoliday = !!getHolidayInfo(formatDate(base));
    for (let i = 0; i < limit; i++) {
        const info = getHolidayInfo(formatDate(cursor));
        const isHoliday = !!(info && info.type === 'holiday');
        if (isHoliday && !prevWasHoliday) {
            return new Date(cursor);
        }
        prevWasHoliday = isHoliday;
        cursor.setDate(cursor.getDate() + 1);
    }
    return null;
}

function findFirstWorkdayOfMonth(year, month) {
    for (let day = 1; day <= 31; day++) {
        const d = new Date(year, month, day);
        if (d.getMonth() !== month) break;
        if (isWorkday(d)) return d;
    }
    return null;
}

function findLastWorkdayOfMonth(year, month) {
    let lastWorkday = null;
    for (let day = 1; day <= 31; day++) {
        const d = new Date(year, month, day);
        if (d.getMonth() !== month) break;
        if (isWorkday(d)) lastWorkday = new Date(d);
    }
    return lastWorkday;
}

function getWeekStartDate(date, weekStartsOnMonday) {
    const d = new Date(date);
    const day = d.getDay();
    const offset = weekStartsOnMonday ? (day === 0 ? 6 : day - 1) : day;
    d.setDate(d.getDate() - offset);
    d.setHours(0, 0, 0, 0);
    return d;
}

function getWeekNumber(date, weekStartsOnMonday) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    if (weekStartsOnMonday) {
        d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    } else {
        d.setUTCDate(d.getUTCDate() + 4 - (dayNum === 7 ? 0 : dayNum));
    }
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

function checkHolidayDataUpdate() {
    const currentYear = new Date().getFullYear().toString();
    const yearData = holidayData[currentYear];
    console.log('Check holiday data for year', currentYear, ':', yearData ? 'found' : 'not found');
    if (!yearData || !yearData.holidays || Object.keys(yearData.holidays).length === 0) {
        showToast('缺少 ' + currentYear + ' 年调休数据，请补充 holiday_data.json', 'warning', 'long');
    }
}

function updateHolidayCountdown() {
    // 展示职责已迁移至 countdown.js 的 renderSidebarCountdown（支持固定多个倒计时）；
    // 此处保留同名函数以便 holiday.js / 节假日抓取逻辑继续调用。
    if (typeof renderSidebarCountdown === 'function') {
        renderSidebarCountdown();
    }
}

// 自动保存间隔（毫秒）：停止输入后按此间隔防抖落盘。
// 书写态与收起态都没有「保存」按钮，落盘完全依赖它；该值不再开放设置，
// 统一采用推荐值 500ms（即时落盘会造成高频写盘冲突，过长则丢内容风险上升）。
var AUTO_SAVE_DELAY_MS = 500;

function getAutoSaveDelay() {
    return AUTO_SAVE_DELAY_MS;
}

function saveData() {
    // 结构性变更（增删/改期/设置等）经此保存，令日程视图流水线缓存失效
    if (typeof invalidateScheduleFilterCache === 'function') invalidateScheduleFilterCache();
    if (typeof invalidateTaskListGroupsCache === 'function') invalidateTaskListGroupsCache();
    // 周视图数据层缓存（按周聚合 + 相邻周预热）随任务数据变更一并失效
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
    // 本地 tasks 已变更，番茄任务推荐列表缓存同样需要失效，下次打开面板时重新排序
    if (typeof invalidatePomodoroTaskCache === 'function') invalidatePomodoroTaskCache();
    // FR-08（C8-1/C8-4）：命令面板搜索索引统一在此置脏（撤销/还原/增删改均经 saveData），
    // 面板打开或搜索时「脏则重建」，撤销删除后任务恢复可被搜到（V8-7）
    if (typeof markSearchIndexDirty === 'function') markSearchIndexDirty();
    // 节流：getAutoSaveDelay() 毫秒内只发送一次，避免高频写入冲突
    _saveInFlight = true; // 标记保存正在进行（含节流等待期），防止 refreshDataFromServer 覆盖本地数据
    if (_saveDataTimerId) {
        clearTimeout(_saveDataTimerId);
    }
    _saveDataTimerId = setTimeout(_doSaveData, getAutoSaveDelay());
}

function _doSaveData() {
    _saveDataTimerId = null;
    if (_savePutInFlight) {
        // 前一次 PUT 尚未返回（背景图为数 MB base64 时，请求耗时可观且服务端
        // 还需二次读盘做通知比对）。若此时携带尚未更新的 _dataVersion 直接发新
        // PUT，服务端必然判定版本冲突，冲突合并会以服务端旧 settings 覆盖本地，
        // 导致刚切换的主题/背景图取色方案被静默回退并持久化。因此排队等待，
        // 待前一次 PUT 完成后用最新数据与最新版本号重发。
        _savePutQueued = true;
        return new Promise(function (resolve) { _savePutQueuedWaiters.push(resolve); });
    }
    _savePutInFlight = true;
    const data = {
        taskLists: lists,
        tasks: tasks,
        settings: settings,
        quadrantOrder: quadrantOrder,
        pomodoroHistory: pomodoroHistory,
        taskTemplates: taskTemplates,
        _version: _dataVersion
    };
    return fetch('/api/data', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    }).then(r => r.json()).then(result => {
        if (result.status === 'conflict') {
            // 版本冲突：服务器返回了最新数据，合并后重试
            console.warn('Data version conflict, merging and retrying...');
            const serverData = result.currentData || {};
            if (serverData._version !== undefined) {
                _dataVersion = serverData._version;
                delete serverData._version;
            }
            // 智能合并：以服务器数据为基础，将本地修改过的任务覆盖上去
            _mergeServerData(serverData);
            // 合并后本地数据已变化，下次刷新需强制重渲染（绕过版本号变更检测）
            _forceNextRefreshRender = true;
            // 排队重试（由下方 finally 统一触发，避免在 in-flight 标记下递归）
            _savePutQueued = true;
            return;
        } else if (result.version !== undefined) {
            _dataVersion = result.version;
        }
        // 服务端保存成功，同步写入 IndexedDB 冗余缓存
        cacheToIndexedDB(data);
        // 通知其他标签页数据已变更
        notifyDataChange();
    }).catch(err => {
        console.error('Save data error:', err);
        // 服务端保存失败，仍写入 IndexedDB 作为本地备份
        cacheToIndexedDB(data);
    }).finally(() => {
        _savePutInFlight = false;
        if (_savePutQueued) {
            // 重发排队中的保存：序列化的是本地最新数据，携带最新版本号。
            // _saveInFlight 保持 true，由最后一轮 PUT 的 finally 负责
            _savePutQueued = false;
            const rePut = _doSaveData();
            _savePutQueuedWaiters.forEach(function (fn) { rePut.then(fn, fn); });
            _savePutQueuedWaiters = [];
            return;
        }
        _saveInFlight = false;
        // 任务编辑采用自动保存：若跨天刷新因保存中/输入中被延后，保存落盘后即可补上。
        // 这里只挂回调，不新增任何保存逻辑。
        if (typeof flushPendingDayRollover === 'function') flushPendingDayRollover();
        // 保存完成后，如有被延迟的刷新，立即执行
        if (_dataRefreshPending) {
            _dataRefreshPending = false;
            refreshDataFromServer();
        }
    });
}

// 立即保存（不走节流），用于导入等一次性操作
function saveDataImmediate() {
    if (typeof invalidateScheduleFilterCache === 'function') invalidateScheduleFilterCache();
    if (typeof invalidateTaskListGroupsCache === 'function') invalidateTaskListGroupsCache();
    // 周视图数据层缓存（按周聚合 + 相邻周预热）随任务数据变更一并失效
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
    // 本地 tasks 已变更，番茄任务推荐列表缓存同样需要失效
    if (typeof invalidatePomodoroTaskCache === 'function') invalidatePomodoroTaskCache();
    _saveInFlight = true; // 标记保存正在进行，防止 refreshDataFromServer 覆盖本地数据
    if (_saveDataTimerId) {
        clearTimeout(_saveDataTimerId);
        _saveDataTimerId = null;
    }
    return _doSaveData();
}

// 增量保存单个任务：仅发送该任务对象，避免序列化/传输全量数据（5510 任务）。
// 适用于勾选完成、编辑单个任务等高频操作。失败时回退到全量 saveData。
function saveTaskPatch(taskId) {
    const task = tasks.find(t => t.id === taskId);
    if (!task) return Promise.resolve();
    // 单任务变更（如完成/取消完成）同样会影响各视图派生缓存，需同步失效。
    // 风险防范：任何写入 tasks 的操作都必须清空视图层缓存，否则会出现：
    //   - 内存泄漏：缓存持有已删除任务的引用，GC 无法回收
    //   - 数据不同步：缓存返回旧分组/过滤结果，界面不更新
    if (typeof invalidatePomodoroTaskCache === 'function') invalidatePomodoroTaskCache();
    if (typeof invalidateScheduleFilterCache === 'function') invalidateScheduleFilterCache();
    if (typeof invalidateTaskListGroupsCache === 'function') invalidateTaskListGroupsCache();
    // 周视图数据层缓存（按周聚合 + 相邻周预热）随任务数据变更一并失效
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
    _saveInFlight = true; // 防止刷新覆盖本地未持久化的变更
    return fetch('/api/tasks/' + encodeURIComponent(taskId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(task)
    }).then(r => r.json()).then(result => {
        if (result.version !== undefined) {
            _dataVersion = result.version;
        }
        notifyDataChange();
        _saveInFlight = false;
        // 增量保存（勾选完成、单任务编辑）落盘后同样补一次被延后的跨天刷新
        if (typeof flushPendingDayRollover === 'function') flushPendingDayRollover();
        if (_dataRefreshPending) {
            _dataRefreshPending = false;
            refreshDataFromServer();
        }
    }).catch(err => {
        console.error('Task patch failed, falling back to full save:', err);
        // 离线模式或网络失败：回退到全量保存（saveData 自行管理 _saveInFlight 生命周期）
        saveData();
    });
}

function _mergeServerData(serverData) {
    // 以服务器数据为基础，将本地当前打开的详情面板任务合并进去
    const serverTasks = serverData.tasks || [];
    const serverLists = serverData.taskLists || [];
    
    // 如果有正在编辑的详情面板，保留该任务的本地版本
    if (currentDetailTaskId) {
        const localTask = tasks.find(t => t.id === currentDetailTaskId);
        if (localTask) {
            const serverIdx = serverTasks.findIndex(t => t.id === currentDetailTaskId);
            if (serverIdx >= 0) {
                serverTasks[serverIdx] = localTask;
            } else {
                serverTasks.push(localTask);
            }
        }
    }
    
    tasks = serverTasks;
    lists = serverLists.length > 0 ? serverLists : lists;
    // settings 保留本地版本，不能用服务端数据覆盖：
    // 版本冲突返回的服务端快照通常早于本地最近的用户操作（如背景图上传后
    // 自动切换的深色主题、新提取的取色方案）。若以服务端 settings 整体覆盖，
    // 这些修改会被静默回退，并在冲突重试保存时被持久化到服务端。
    // settings 属用户偏好，本地优先；任务/清单/专注记录仍按服务端数据合并。
    quadrantOrder = serverData.quadrantOrder || quadrantOrder;
    // 合并 pomodoroHistory：以服务器数据为基础，但保留本地新增的记录
    // （如手动新增的专注记录，可能尚未被服务器保存，版本冲突时不能丢失）
    const serverHistory = serverData.pomodoroHistory || [];
    const serverHistoryKeys = new Set(
        serverHistory.map(h => (h.startedAt || '') + '|' + (h.taskId || ''))
    );
    const localOnlyRecords = pomodoroHistory.filter(
        h => !serverHistoryKeys.has((h.startedAt || '') + '|' + (h.taskId || ''))
    );
    pomodoroHistory = deduplicatePomodoroHistory([...serverHistory, ...localOnlyRecords]);
    // FR-09：模板按 id 做并集，避免另一个标签新建的模板在冲突合并时整体丢失；
    // 同 id 以 updatedAt 较新者为准（本地改动通常更新更晚，保持本地优先）
    if (Array.isArray(serverData.taskTemplates)) {
        const merged = Array.isArray(taskTemplates) ? taskTemplates.slice() : [];
        const indexById = new Map();
        merged.forEach(function (tpl, i) { if (tpl && tpl.id) indexById.set(tpl.id, i); });
        serverData.taskTemplates.forEach(function (st) {
            if (!st || !st.id) return;
            const localIndex = indexById.get(st.id);
            if (localIndex === undefined) {
                indexById.set(st.id, merged.length);
                merged.push(st);
                return;
            }
            const localTime = Date.parse(merged[localIndex].updatedAt || '') || 0;
            const serverTime = Date.parse(st.updatedAt || '') || 0;
            if (serverTime > localTime) merged[localIndex] = st;
        });
        taskTemplates = merged;
    }
    if (typeof rebuildFocusMinutesCache === 'function') rebuildFocusMinutesCache();
    if (typeof invalidateScheduleFilterCache === 'function') invalidateScheduleFilterCache();
    if (typeof invalidateTaskListGroupsCache === 'function') invalidateTaskListGroupsCache();
    // 周视图数据层缓存（按周聚合 + 相邻周预热）随任务数据变更一并失效
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
}

// ==================== 导入 / 导出 ====================
// 导出为 zip：data.json（结构化数据）+ attachments/（任务附件二进制）。
// 旧版纯 JSON 导入仍然支持，但包内没有附件文件。
// 导入是破坏性全量覆盖，流程固定为：选文件 → 二次确认 → 服务端自动备份 → 覆盖。

function exportData() {
    const a = document.createElement('a');
    a.href = '/api/export?format=zip';
    a.download = 'schedule-backup-' + new Date().toISOString().split('T')[0] + '.zip';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast('已导出数据（含附件）', 'success');
}

function importData(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (e) {
        const buf = e.target.result;
        const bytes = new Uint8Array(buf);
        // 按魔数判定而非扩展名：PK\x03\x04（常规）/ PK\x05\x06（空包）/ PK\x07\x08（跨卷）
        const isZip = bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4B &&
            (bytes[2] === 3 || bytes[2] === 5 || bytes[2] === 7);
        const name = file.name || (isZip ? '备份.zip' : '备份.json');
        const msg = isZip
            ? '「' + name + '」将覆盖当前全部任务、清单与附件。导入前会自动备份一份，确定继续？'
            : '「' + name + '」是旧版 JSON 备份，不含附件文件，导入后原有附件将无法打开。该操作会覆盖当前全部数据，导入前会自动备份一份，确定继续？';
        showConfirmToast(msg, function () { _runImport(buf, isZip); });
    };
    reader.onerror = function () { showToast('无法读取文件', 'error'); };
    reader.readAsArrayBuffer(file);
}

async function _runImport(buf, isZip) {
    // 前置快照：导入会整体覆盖数据与附件，先留一份可回退的备份
    try {
        await fetch('/api/backup', { method: 'POST' });
    } catch (err) {
        console.warn('Import pre-backup failed:', err);
    }
    if (isZip) await _importZipBuffer(buf);
    else await _importJsonBuffer(buf);
}

// 导入成功后的统一收尾：节假日以服务端文件为准重新拉取（zip 包内的
// holidayData 已由服务端还原到 holiday_data.json），再整体重新初始化。
async function _afterImport(message) {
    try { localStorage.removeItem('holidayData'); } catch (e) { /* 隐私模式忽略 */ }
    if (typeof loadHolidayData === 'function') {
        try { await loadHolidayData(); } catch (e) { console.error('Reload holiday data error:', e); }
    }
    await init();
    if (typeof closeSettingsModal === 'function') closeSettingsModal();
    showToast(message, 'success');
}

async function _importZipBuffer(buf) {
    try {
        const res = await fetch('/api/import/zip', {
            method: 'POST',
            headers: { 'Content-Type': 'application/zip' },
            body: buf
        });
        if (!res.ok) {
            const r = await res.json().catch(function () { return {}; });
            throw new Error(r.error || ('HTTP ' + res.status));
        }
        await _afterImport('已导入数据（含附件）');
    } catch (err) {
        console.error('Import zip error:', err);
        showToast('导入失败：' + (err.message || '未知错误'), 'error');
    }
}

async function _importJsonBuffer(buf) {
    let data;
    try {
        data = JSON.parse(new TextDecoder('utf-8').decode(buf));
    } catch (err) {
        showToast('无法解析数据', 'error');
        return;
    }
    // 空任务集 / 空清单同样是合法备份 —— 必须用 Array.isArray 判断，
    // 用数组真值判断会把「清空任务后导出的备份」判成无效格式
    const hasLists = Array.isArray(data.taskLists) || Array.isArray(data.lists);
    const hasTasks = Array.isArray(data.tasks);
    if (!data.version || !(hasLists || hasTasks)) {
        showToast('数据格式无效', 'error');
        return;
    }

    // 网络配置属设备级：导入包里的 port / bindAddress 不覆盖本机值
    const localPort = settings.port;
    const localBind = settings.bindAddress;

    const importedLists = (Array.isArray(data.taskLists) && data.taskLists.length) ? data.taskLists
        : (Array.isArray(data.lists) && data.lists.length ? data.lists : null);
    lists = importedLists || [{ id: 'default', name: '默认', color: '#6366f1' }];
    tasks = Array.isArray(data.tasks) ? data.tasks : [];
    // FR-01-4：数据导入后撤销栈整体失效
    if (typeof clearUndoStack === 'function') clearUndoStack();
    settings = Object.assign({}, DEFAULT_SETTINGS, data.settings || {});
    settings.port = localPort;
    settings.bindAddress = localBind;
    // 「距上次备份 N 天」按本机时间算：带入源机器的 _lastBackupDate 会让换机后
    // 长期不再自动备份；删掉最多多备份一次。_backupEnabledDate 保留原值。
    delete settings._lastBackupDate;

    quadrantOrder = data.quadrantOrder || quadrantOrder;
    // 旧版备份把超出保留上限的专注记录存于 pomodoroArchive 扩展字段（按月），
    // 导入时并入主列表，保证历史记录/专注概况可见；离线回退路径同样生效
    const archiveMonths = (data.pomodoroArchive && typeof data.pomodoroArchive === 'object') ? data.pomodoroArchive : {};
    const archiveRecords = [].concat(...Object.values(archiveMonths).filter(Array.isArray));
    pomodoroHistory = deduplicatePomodoroHistory([...(data.pomodoroHistory || []), ...archiveRecords]);
    // FR-09：模板随导入恢复；旧备份无此键时清空为 []（不残留上一个数据集的模板）
    taskTemplates = Array.isArray(data.taskTemplates) ? data.taskTemplates : [];

    applySettings(settings);
    // 先确保数据写入服务端，再重新初始化（避免 init 的 loadData 读到旧数据）
    // /api/import 会把主体写入 data.json，并还原扩展字段：
    // pomodoroArchive（归档专注历史，按 startedAt+taskId 去重合并进主列表）
    // holidayData（节假日数据，写入 holiday_data.json）
    try {
        const importPayload = Object.assign({}, data, { taskLists: lists, tasks: tasks, settings: settings });
        const res = await fetch('/api/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(importPayload)
        });
        if (!res.ok) {
            const r = await res.json().catch(function () { return {}; });
            throw new Error(r.error || ('HTTP ' + res.status));
        }
    } catch (err) {
        console.error('Import extended data to server error:', err);
        // 回退：仍走全量保存，保证主数据不丢（归档/节假日扩展字段在离线模式下无法还原）
        await saveDataImmediate();
    }
    await _afterImport('已导入数据');
}


// 自动备份功能
function performAutoBackup() {
    if (!settings.backupEnabled) return;
    
    const now = new Date();
    const lastBackup = settings._lastBackupDate;
    
    const backupEnabledDate = settings._backupEnabledDate;
    if (backupEnabledDate) {
        const enabledDate = new Date(backupEnabledDate);
        const today = new Date();
        enabledDate.setHours(0, 0, 0, 0);
        today.setHours(0, 0, 0, 0);
        if (enabledDate.getTime() === today.getTime()) {
            return;
        }
    }
    
    if (lastBackup) {
        const lastDate = new Date(lastBackup);
        const daysSinceLast = Math.floor((now - lastDate) / (1000 * 60 * 60 * 24));
        if (daysSinceLast < settings.backupInterval) {
            return;
        }
    }
    
    // 自动备份：直接保存到服务器，无需弹窗
    serverBackup();
}


function toggleAutoBackup() {
    const enabled = document.getElementById('backup-enabled').checked;
    settings.backupEnabled = enabled;
    if (enabled) settings._backupEnabledDate = new Date().toISOString();
    saveData();
}

function updateBackupSettings() {
    const ivEl = document.getElementById('backup-interval');
    const rtEl = document.getElementById('retention-period');
    // ⚠️ 不能用 `parseInt(v) || 30`：0 是「永久保留」的合法值，会被 falsy 吞掉
    let iv = parseInt(ivEl.value, 10);
    let rt = parseInt(rtEl.value, 10);
    if (isNaN(iv) || iv < 1) iv = 7;
    if (isNaN(rt) || rt < 0) rt = 30;
    ivEl.value = iv;
    rtEl.value = rt;

    settings.backupInterval = iv;
    settings.retentionPeriod = rt;
    saveData();
}

// FR-02：回收站保留天数（独立设置项，与备份保留期语义解耦，见 C2-4）
function updateTrashRetentionSettings() {
    const el = document.getElementById('trash-retention-days');
    if (!el) return;
    let v = parseInt(el.value, 10);
    if (isNaN(v) || v < 0) v = 30;
    el.value = v;
    settings.trashRetentionDays = v;
    saveData();
}

function cleanupOldBackups() {
    if (settings.retentionPeriod <= 0) return;
    
    fetch('/api/backups/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retentionDays: settings.retentionPeriod })
    }).then(r => r.json()).then(result => {
        if (result.deleted > 0) {
            console.log('已清理 %d 个过期备份', result.deleted);
        }
    }).catch(err => {
        console.error('清理备份失败:', err);
    });
}

function serverBackup() {
    fetch('/api/backup', { method: 'POST' })
        .then(r => {
            if (!r.ok) return r.json().catch(() => ({ success: false, error: 'HTTP ' + r.status }));
            return r.json();
        })
        .then(result => {
            if (result.success) {
                settings._lastBackupDate = new Date().toISOString();
                saveData();
                cleanupOldBackups();
                showToast('已完成自动备份', 'success');
            } else {
                showToast('无法备份：' + (result.error || '未知错误'), 'error');
            }
        })
        .catch(err => {
            console.error('备份失败:', err);
            showToast('无法备份：' + (err.message || '网络错误'), 'error');
        });
}

const DEFAULT_SETTINGS = {
    defaultListId: 'default',
    defaultImportant: false,
    defaultUrgent: false,
    defaultView: 'task',
    // 外部日历订阅(ICS)：详见《外部日历订阅同步需求说明书.md》4.1
    calendarSubscriptions: [],
    // 离线版「显示外部日历」开关：关闭时隐藏侧边栏外部日历分组，并过滤各视图中的外部任务；在线版始终显示（开关仅在线版设置面板提供）
    showExternalCalendars: false,
    // 视图自定义：六视图的顺序与显隐；顺序即显示顺序，enabled=false 表示隐藏该视图
    viewOrder: [
        { id: 'task', enabled: true },
        { id: 'schedule', enabled: true },
        { id: 'week', enabled: true },
        { id: 'month', enabled: true },
        { id: 'quadrant', enabled: true },
        { id: 'kanban', enabled: true }
    ],
    // 默认首页视图（须为 viewOrder 中已启用的项；summary 不可设为首页）
    defaultHomeView: 'task',
    // 视图右上角操作按钮顺序（从左到右，不含「更多」）；所有按钮固定启用，仅支持排序
    viewActionOrder: VIEW_ACTION_DEFAULT_ORDER.slice(),
    weekStart: 'monday',
    // 工作日模式：double=双休（默认）| single=单休 | alternating=大小周 | custom=自定义周期（上N休M）
    // 判定优先级：holidayData（法定节假日/调休）恒优先，未覆盖的日期才按本模式推导；
    // 大小周语义：小周仅休所选日一天，大周休前一天与所选日连休两天（restDay = 小周休息日）；
    // 模式参数不完整（如自定义周期未指定开启日期）时该模式暂不生效，回退双休判定。
    workdayMode: { type: 'double', restDay: 0, anchorDate: '', custom: { n: '', m: '', startDate: '' } },
    showCompleted: true,
    showLunar: true,
    noDateTaskPosition: 'last',
    // 重复任务后续只读投影：全局开关（设置面板「视图与外观」统一控制，默认关闭）与投影窗口
    showRecurringFuture: false,
    recurringFutureRange: '1m',
    // FR-10：任务内容 Markdown 渲染总开关；关闭后详情面板/书写态按纯文本编辑
    notesMarkdown: true,
    focusDuration: 25,
    shortBreakDuration: 5,
    longBreakDuration: 15,
    longBreakInterval: 4,
    autoBreak: false,
    autoFocus: false,
    toastPace: 'normal',
    snoozeDelay: 15,
    refreshInterval: 30,
    cmdRemoveTimeText: true,
    // 命令面板添加任务成功后，若当前处于任务相关主视图，自动呼出右栏任务详情（默认开启）
    cmdOpenDetailAfterCreate: true,
    defaultTaskDate: 'today',
    // 命令面板模糊时间偏好：输入「上午/中午/下午/晚上」等模糊时段词时的偏好时间（分钟数），
    // 以及「稍后/等等/一会儿」等相对词的默认时长（分钟）。时段词带可调区间（硬约束截断）。
    // 已过则同日区间内取下一个 30 分钟槽点，区间全过则次日；再按 30 分钟步长检测任务冲突，
    // 到区间上限仍冲突则回偏好起点允许冲突（预览标注「时间冲突」）。
    commandTimePrefs: {
        morning: 540,      // 上午  9:00   区间 360–720  (6:00–12:00)
        noon: 720,         // 中午 12:00   区间 690–810  (11:30–13:30)
        afternoon: 900,    // 下午 15:00   区间 720–1080 (12:00–18:00)
        evening: 1140,     // 晚上 19:00   区间 1080–1440(18:00–24:00)
        laterMinutes: 15,   // 稍后/等等/一会儿  区间 5–120 步长 5
        // 模糊时间任务智能计划时间：开启后模糊时段词结合当前时间与已有任务自动排程
        // （已过顺延至最近有效时段 / 冲突按粒度顺延 / 全满时选任务量最少的时段）；
        // 关闭后仅按偏好时间排程（当天已过则顺延至次日），不检测任务冲突。
        smartSchedule: true,
        // 任务时间粒度（分钟）：自动顺延时划分时间块的粒度，1–120，默认 30。仅 smartSchedule 开启时生效
        timeGranularity: 30
    },
    easterEggEnabled: true,
    // 首次使用引导：0=未看过（首次启动且无任务时自动弹出），>0=已看过/已跳过的引导版本号
    onboardingVersion: 0,
    showHolidayCountdown: true,
    priorityTaskBg: true,
    priorityDisplayMode: 'checkbox',
    // 视图操作按钮显示数量：右上角最多显示的按钮数（含「更多」按钮；「添加任务」与「从模板添加」算 1 个）。
    // 超出时从最左侧开始收进「更多」，1–10。窄屏（≤768px）不生效，固定只显示「更多」。
    viewActionLimit: 8,
    showSidebarExtras: true,
    showFocusButton: true,
    // 侧边栏清单配置：控制侧边栏固定项与分组的显隐
    // 取值：show = 显示 | auto = 有内容时显示 | hide = 隐藏
    // 说明：「所有任务」「摘要」「过滤器」不支持 auto（下拉框仅提供 show/hide），
    //       若历史数据出现 auto，按「有内容时显示」处理（所有任务/摘要恒视为有内容）。
    sidebarItems: {
        allTasks: 'show',      // 所有任务
        today: 'hide',         // 今天
        tomorrow: 'hide',      // 明天
        recent3days: 'hide',   // 最近3天
        recent7days: 'show',   // 最近7天
        summary: 'show',       // 摘要
        tags: 'show',          // 标签分组
        filters: 'show',       // 过滤器分组
        trash: 'show'          // 回收站（FR-02）
    },
    // 回收站保留天数（FR-02，C2-4：与备份保留期 retentionPeriod 语义解耦）：0 = 永久保留
    trashRetentionDays: 30,
    bgFlowEffect: false,
    advancedParticleAnimation: true,
    // 平滑过渡动画：开启后任务加载、详情呼出、标记完成等交互播放过渡动画（性能消耗较大）
    smoothAnimations: false,
    // 场景过渡动效：番茄专注/正念小事/答案之书/设置弹窗的进入与返回播放主题化过渡（景深推近骨架）
    featureAnimations: false,
    theme: 'light',
    // 轮播背景图「图片级手动主题」登记：{ '<目录>/<文件名>': 'light' | 'dark' }
    // 用户手动切换主题时登记到当前图片；自动检测（换图/重开）命中该键时不再覆盖。
    // 未登记的图片一律走明暗自动判定，彼此互不影响。
    bgThemeOverrides: {},
    bgImage: '',
    bgOpacity: 100,
    bgBlur: 10,
    // 背景图填充方式：cover 填充裁剪 | contain 完整适应 | tile 平铺（单张/轮播模式共用）
    bgFillMode: 'cover',
    backupEnabled: false,
    backupInterval: 7,
    retentionPeriod: 30,
    bindAddress: '127.0.0.1',
    port: 14438,
    webMode: 'offline',
    fontFamily: '',
    uploadedFont: null,
    themePalette: 'none',
    themePaletteColors: null,
    customAccent: '',
    customPalettes: null, // 用户编辑后的自定义调色板 { builtin:blue: {light:{...}, dark:{...}}, ... }
    holidayApiUrl: '',
    tags: [],
    filters: [],
    people: [],
    // 任务模板分组定义（[{id,name}]，数组顺序即显示顺序；groupId 存于 tpl 顶层）
    templateGroups: [],
    // 联系人分组定义（[{id,name}]，数组顺序即显示顺序；groupId 存于 person 顶层）
    peopleGroups: [],
    // 联系人分组依据：custom | initial | created | lastUsed（默认 custom，旧数据零变化）
    peopleGroupMode: 'custom',
    // 自动分组段的折叠状态：{ 'initial:A': true, 'created:2026-11': true, ... }
    peopleGroupCollapsed: {},
    // 联系人字段模板：新建联系人时按此顺序预置项目行（[{id,label,builtin?}]，builtin = email | phone | title | company）
    peopleFieldTemplate: [],
    // 联系人页底「使用说明」提示条是否隐藏（true = 已点「不再显示」；重开入口在联系人配置面板底部）
    peopleHelpHidden: false,
    countdowns: [],
    pinnedCountdowns: [],
    // 看板视图配置：分组依据 / 排序依据 / 排序方式 / 是否展开详情 / 标签二级分组
    // showCompleted/showFocusButton/noDateTaskPosition 不设默认值（undefined=未显式设置），
    // 由 applySettings 的迁移逻辑继承旧全局值（设置面板已移除「全局默认」区块）
    kanbanConfig: {
        groupBy: 'custom',      // custom | time | createdTime | tag | priority | none
        sortBy: 'time',         // time | createdTime | modifiedTime | title | tag | priority
        sortDir: 'asc',         // asc | desc
        showDetails: false,     // 显示任务详情（备注/子任务）
        tagSubGroup: 'list',    // list | time | createdTime | priority（仅 groupBy=tag 时生效）
        countOnlyUncompleted: true, // 列头计数仅显示未完成数（默认 true，与原行为一致）；false 显示总数
        // noDateTaskPosition: first|last（无日期列位置，迁移自全局设置后由看板配置面板独立管理）
    },
    // 任务视图配置：分组依据 / 排序依据 / 排序方式 + 迁移自全局的可分离项
    // 默认值与任务视图原有行为一致：按时间状态桶分组（已过期/今天/明天/后天/最近7天/更远/无日期），组内按时间升序。
    taskViewConfig: {
        groupBy: 'time',        // time | createdTime | tag | priority | list | custom | none
        sortBy: 'time',         // time | createdTime | modifiedTime | title | tag | priority
        sortDir: 'asc',         // asc | desc
        showDetails: false,     // 显示任务详情（备注/子任务）
        separateCompleted: true, // 已完成任务独立分组（true=独立成组置底；false=留在原分组内置底、每组已完成只显示前 5 条）
        groupCollapseStrategy: 'only-completed-collapsed' // all-expanded | only-completed-collapsed | all-collapsed
    },
    // 日程视图配置（迁移自全局的可分离项，不设默认值=未显式设置）
    scheduleConfig: {},
    // 周视图配置：showCompleted/showLunar 迁移自全局的可分离项（不设默认值=未显式设置）；
    // displayDays = 显示天数，'1' | '3' | '5' | 'workweek' | '7'（默认 7 天，等价于原行为）
    //   'workweek' = 当周全部工作日（按「周开始于」定周、经 isWorkday 逐日判定，联动节假日与调休），
    //   天数与是否连续均不固定，整周放假时为 0 天（周视图走居中空态）
    weekConfig: {
        displayDays: '7',
        // 任务块默认时长（分钟）：周视图中未设置结束时间的任务按此高度显示
        blockMinutes: 30
    },
    // 月视图配置（showCompleted/showLunar 迁移自全局的可分离项，不设默认值=未显式设置）
    monthConfig: {
        showSwapInfo: true      // 显示调休信息（日期数字左侧的「班/休」标记，新增配置项，默认显示）
    },
    // 四象限视图配置（迁移自全局的可分离项，不设默认值=未显式设置）
    quadrantConfig: {
        showDetails: true      // 显示任务详情（备注/子任务，原始终显示，现可开关）
    },
    // 摘要视图配置：排布 / 排序 / 显示字段 / 复制与导出偏好。
    // 默认值与升级前行为一致（按清单排布、序号+日期+标题、按日期倒序、纯文本复制）。
    summaryConfig: {
        layout: 'list',            // time | list | report
        sortBy: 'date',            // date | status | progress | completedAt | createdAt | modifiedAt | title | priority | tag | list | time
        sortDir: 'desc',           // asc | desc
        dateField: 'auto',         // auto | completed | start | created
        tagLimit: 3,
        fields: {
            sequence: true,
            date: true,
            status: false,
            priority: false,
            progress: true,        // 进度百分比 + 迷你进度条（未完成且 progress > 0 时显示）
            focusStats: false,     // 专注统计：标题后追加 (番茄×2 1h)
            tags: false,
            listName: false,
            time: false,
            // 任务详情描述：文本模式取备注正文；子任务模式取描述文本 + 子任务列表
            notes: false,
            notesMode: 'text',     // text | markdown
            notesLines: 2,
            waiting: false
        },
        // 周报排布：已完成 / 进行中（有进度）/ 下阶段计划（含未完成）
        showNextPlan: true,        // 周报第四段「下阶段计划」
        // 按清单排布：清单内再按完成状态分组
        listStatusGroup: false,
        // 按时间排布：按完成状态分组 | 按天分组
        timeGroupBy: 'status',     // status | day
        copyFormat: 'text',        // text | markdown
        exportPrefs: {
            includeStats: true
        }
    }
};

function applySettings(parsed) {
    // 深复制 DEFAULT_SETTINGS，避免子对象引用共享污染默认值
    settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    // 合并用户数据：标量/数组直接覆盖；子对象做字段级合并（保证旧数据缺少新字段时回退默认值）
    if (parsed && typeof parsed === 'object') {
        Object.keys(parsed).forEach(function (key) {
            var pv = parsed[key];
            var dv = settings[key];
            if (pv && typeof pv === 'object' && !Array.isArray(pv) &&
                dv && typeof dv === 'object' && !Array.isArray(dv)) {
                Object.assign(dv, pv);
            } else {
                settings[key] = pv;
            }
        });
    }
    // 修复旧版本遗留：内置配色深色变体次级背景被误存为白色（详见 utils.js repairStalePaletteCustoms）
    if (typeof repairStalePaletteCustoms === 'function') repairStalePaletteCustoms();
    // 迁移背景图取色调色板：旧扁平格式 → 新 light/dark 双变体；'dark' → 'steady'
    if (typeof migrateBgImagePalettes === 'function') migrateBgImagePalettes();
    // 迁移已下线的「自定义主题色」选择：custom:<hex> → 色相最接近的内置配色，并清理残留记录
    if (typeof migrateCustomAccentToBuiltin === 'function') migrateCustomAccentToBuiltin();
    // 迁移：cmdDefaultDate → defaultTaskDate（设置项从「命令面板」移至「新建任务默认值」并更名）
    if (settings.cmdDefaultDate !== undefined && settings.defaultTaskDate === undefined) {
        settings.defaultTaskDate = settings.cmdDefaultDate;
        delete settings.cmdDefaultDate;
    }
    // 迁移：「接受后自动创建任务」设置项已移除，接受任务固定自动创建，清理残留配置
    if (settings.autoCreateTask !== undefined) {
        delete settings.autoCreateTask;
    }
    // 迁移：全局「新建任务的默认时长」→ 周视图配置「任务块默认时长」
    if (settings.defaultDuration !== undefined) {
        const parsedWeek = (parsed && parsed.weekConfig && typeof parsed.weekConfig === 'object') ? parsed.weekConfig : null;
        if (!parsedWeek || parsedWeek.blockMinutes === undefined) {
            settings.weekConfig.blockMinutes = settings.defaultDuration;
        }
        delete settings.defaultDuration;
    }
    // 迁移：toastDuration（1–30 秒数字）→ toastPace（快/标准/慢）
    // 旧值只对未传时长的调用生效，因此按区间粗映射；映射后删除旧字段
    if (settings.toastDuration !== undefined) {
        var _td = Number(settings.toastDuration) || 5;
        settings.toastPace = _td <= 4 ? 'fast' : (_td >= 9 ? 'slow' : 'normal');
        delete settings.toastDuration;
    }
    if (['fast', 'normal', 'slow'].indexOf(settings.toastPace) < 0) settings.toastPace = 'normal';
    // 视图操作按钮显示数量：1–10 的整数，非法值回退默认 8
    (function sanitizeViewActionLimit() {
        var n = parseInt(settings.viewActionLimit, 10);
        settings.viewActionLimit = isNaN(n) ? 8 : Math.max(1, Math.min(10, n));
    })();
    // 迁移：默认任务日期仅保留「无日期/今天」，历史遗留值（明天/下周一）归一为今天
    if (settings.defaultTaskDate !== undefined && !['none', 'today'].includes(settings.defaultTaskDate)) {
        settings.defaultTaskDate = 'today';
    }
    // 迁移：侧边栏清单配置 sidebarItems（旧数据无此字段时补齐默认值；非法值回退默认）
    (function migrateSidebarItems() {
        const def = (typeof SIDEBAR_ITEM_DEFAULTS === 'object' && SIDEBAR_ITEM_DEFAULTS)
            ? SIDEBAR_ITEM_DEFAULTS
            : { allTasks: 'show', today: 'hide', tomorrow: 'hide', recent3days: 'hide', recent7days: 'show', summary: 'show', tags: 'show', filters: 'show', trash: 'show' };
        const src = (settings.sidebarItems && typeof settings.sidebarItems === 'object') ? settings.sidebarItems : {};
        const out = {};
        Object.keys(def).forEach(function (k) {
            const v = src[k];
            out[k] = (v === 'show' || v === 'auto' || v === 'hide') ? v : def[k];
        });
        settings.sidebarItems = out;
    })();
    // 人员功能（一期）：settings.people 字段补齐与脏数据归一（去重 id / 归一化重名）
    (function migratePeople() {
        if (!Array.isArray(settings.people)) settings.people = [];
        const seenIds = {};
        const seenNames = {};
        const now = Date.now();
        settings.people = settings.people.filter(function (p) {
            if (!p || typeof p !== 'object' || !p.id || !String(p.name || '').trim()) return false;
            if (seenIds[p.id]) return false;
            const key = normalizePersonName(p.name);
            if (seenNames[key]) return false;
            seenIds[p.id] = true;
            seenNames[key] = true;
            return true;
        }).map(function (p) {
            p.name = String(p.name).trim();
            if (typeof p.email !== 'string') p.email = '';
            if (typeof p.deviceAccount !== 'string') p.deviceAccount = '';
            if (typeof p.note !== 'string') p.note = '';
            if (typeof p.jobTitle !== 'string') p.jobTitle = '';
            if (typeof p.company !== 'string') p.company = '';
            // 电话号码可多条：去空、去重、限量
            const rawPhones = Array.isArray(p.phones) ? p.phones : [];
            const cleanPhones = [];
            rawPhones.forEach(function (v) {
                const phone = String(v == null ? '' : v).trim().slice(0, 60);
                if (phone && cleanPhones.indexOf(phone) === -1) cleanPhones.push(phone);
            });
            p.phones = cleanPhones.slice(0, 10);
            // 头像：优先认服务端文件 URL（/api/people-avatar/<id>?v=时间戳）；
            // 兼容早期把压缩图内联进 data.json 的 base64 值（渲染可用，下次编辑保存时改存文件）
            const _av = typeof p.avatar === 'string' ? p.avatar : '';
            const _avFile = /^\/api\/people-avatar\/[A-Za-z0-9_-]+(\?[^"']*)?$/.test(_av);
            const _avData = /^data:image\/(jpeg|png|webp);base64,/.test(_av) && _av.length <= 300000;
            p.avatar = (_avFile || _avData) ? _av : '';
            // 自定义信息项（项目名称 + 内容）：字符串化、去空行、限制条数，label 与 value 均需非空
            const rawCustom = Array.isArray(p.customFields) ? p.customFields : [];
            p.customFields = rawCustom.map(function (f) {
                if (!f || typeof f !== 'object') return null;
                const label = String(f.label == null ? '' : f.label).trim().slice(0, 24);
                const value = String(f.value == null ? '' : f.value).trim().slice(0, 500);
                if (!label || !value) return null;
                return { label: label, value: value };
            }).filter(Boolean).slice(0, 20);
            // 别名归一：字符串数组、去空白/去重；与他人正名或别名（含本人正名）冲突的丢弃
            const rawAliases = Array.isArray(p.aliases) ? p.aliases : [];
            const cleanAliases = [];
            rawAliases.forEach(function (a) {
                const v = String(a == null ? '' : a).trim();
                if (!v) return;
                const key = normalizePersonName(v);
                if (!key || key === normalizePersonName(p.name) || seenNames[key]) return;
                seenNames[key] = true;
                cleanAliases.push(v);
            });
            p.aliases = cleanAliases;
            // 内置项目升级：历史以自定义项记录的「职位 / 公司 / 电话」收敛到内置字段，避免出现重复行
            (function mergeCustomIntoBuiltin() {
                const remains = [];
                p.customFields.forEach(function (f) {
                    if (f.label === '职位' && !p.jobTitle) { p.jobTitle = f.value; return; }
                    if ((f.label === '所属公司' || f.label === '公司') && !p.company) { p.company = f.value; return; }
                    const phoneLike = ['电话', '手机', '手机号', '电话号码', '座机'].indexOf(f.label) !== -1;
                    if (phoneLike && p.phones.length < 10 && p.phones.indexOf(f.value) === -1) { p.phones.push(f.value); return; }
                    remains.push(f);
                });
                p.customFields = remains;
            })();
            // 「设备账号」已下线：存量值转为自定义信息项，保留可见与可编辑
            const legacyAccount = String(p.deviceAccount || '').trim();
            if (legacyAccount) {
                const dup = p.customFields.some(function (f) {
                    return f.label === '设备账号' && f.value === legacyAccount;
                });
                if (!dup && p.customFields.length < 20) {
                    p.customFields.push({ label: '设备账号', value: legacyAccount.slice(0, 500) });
                }
                p.deviceAccount = '';
            }
            // FR-11 生日与倒计时联动：生日仅接受 YYYY-MM-DD / MM-DD（公历）；失效倒计时引用统一过滤
            const rawBirthday = typeof p.birthday === 'string' ? p.birthday.trim() : '';
            p.birthday = (rawBirthday && typeof normalizePersonBirthday === 'function')
                ? (normalizePersonBirthday(rawBirthday) || '') : '';
            if (typeof p.countdownId !== 'string') p.countdownId = '';
            if (p.countdownId && !(settings.countdowns || []).some(function (c) { return c && c.id === p.countdownId; })) {
                p.countdownId = '';
            }
            p.archived = p.archived === true;
            if (typeof p.lastUsedAt !== 'number') p.lastUsedAt = 0;
            if (typeof p.createdAt !== 'number') p.createdAt = now;
            if (typeof p.updatedAt !== 'number') p.updatedAt = p.createdAt;
            if (typeof p.pinyinAlias !== 'string') p.pinyinAlias = '';
            return p;
        });
    })();
    // 系统托管全拼别名：为存量联系人按创建顺序补齐（幂等；已有全拼保留以稳定编号）。
    // 全拼与正名/别名一样默认可提及；重名追加数字后缀。补齐后清理与「他人全拼」冲突的手动别名。
    (function backfillPeoplePinyin() {
        if (typeof getPersonFullPinyin !== 'function' || typeof generatePersonPinyinAlias !== 'function') return;
        const people = settings.people || [];
        if (!people.length) return;
        let dirty = false;
        const assigned = {}; // 本轮已生成的全拼键（含存量），供后续去重
        people.forEach(function (p) { if (p.pinyinAlias) assigned[normalizePersonName(p.pinyinAlias)] = true; });
        const ordered = people.slice().sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
        ordered.forEach(function (p) {
            if (p.pinyinAlias) return; // 存量全拼保留，编号稳定
            // 占用名 = 其余联系人的全部可提及名 + 已生成全拼（排除自身，自己的别名不应逼迫全拼加后缀）
            const taken = {};
            people.forEach(function (q) {
                if (q === p) return;
                getPersonAllNames(q).forEach(function (n) { taken[normalizePersonName(n)] = true; });
            });
            Object.keys(assigned).forEach(function (k) { taken[k] = true; });
            const alias = generatePersonPinyinAlias(p.name, taken);
            if (!alias) return;
            p.pinyinAlias = alias;
            assigned[normalizePersonName(alias)] = true;
            // 与本人全拼重复的手动别名收敛掉（全拼系统托管，避免重复存储）
            const before = p.aliases.length;
            p.aliases = p.aliases.filter(function (a) { return normalizePersonName(a) !== normalizePersonName(alias); });
            if (p.aliases.length !== before) dirty = true;
            dirty = true;
        });
        // 手动别名若与他人系统全拼冲突则丢弃（全拼系统托管优先）
        people.forEach(function (p) {
            const before = p.aliases.length;
            p.aliases = p.aliases.filter(function (a) {
                const k = normalizePersonName(a);
                return !people.some(function (q) { return q !== p && q.pinyinAlias && normalizePersonName(q.pinyinAlias) === k; });
            });
            if (p.aliases.length !== before) dirty = true;
        });
        if (dirty) _peopleMigrationDirty = true;
    })();
    // 联系人字段模板：新建联系人时按顺序预置的项目行（含内置 邮箱/设备账号），去空/去重/限量
    (function migratePeopleFieldTemplate() {
        const BUILTIN_LABELS = { email: '邮箱', phone: '电话号码', title: '职位', company: '所属公司', staffNo: '工号', birthday: '生日' };
        const raw = Array.isArray(settings.peopleFieldTemplate) ? settings.peopleFieldTemplate : [];
        const seen = {};
        const seenBuiltin = {};
        const out = [];
        raw.forEach(function (f) {
            const obj = (f && typeof f === 'object') ? f : null;
            const rawBuiltin = (obj && typeof obj.builtin === 'string') ? obj.builtin : '';
            // 未知的内置项（如已下线的 account）直接丢弃，不降级成同名自定义项
            if (rawBuiltin && !Object.prototype.hasOwnProperty.call(BUILTIN_LABELS, rawBuiltin)) return;
            const builtin = rawBuiltin;
            let label = String(obj ? (obj.label == null ? '' : obj.label) : (f == null ? '' : f)).trim().slice(0, 24);
            if (builtin) {
                if (seenBuiltin[builtin]) return; // 同一内置项只保留一条
                seenBuiltin[builtin] = true;
                label = BUILTIN_LABELS[builtin];  // 内置项名称固定，忽略历史脏值
            }
            if (!label) return;
            const key = label.toLowerCase();
            if (seen[key]) return;
            seen[key] = true;
            const id = (obj && typeof obj.id === 'string' && obj.id) ? obj.id : ('pf_' + out.length + '_' + Date.now().toString(36));
            const item = { id: id, label: label };
            if (builtin) item.builtin = builtin;
            out.push(item);
        });
        settings.peopleFieldTemplate = out.slice(0, 20);
    })();
    // 分组定义（任务模板 / 联系人）：id 去重、组名去空去重（大小写不敏感去空格）、限量；
    // 悬空的 groupId 在读取时由 groups.js:normalizeGroupId 回落默认，这里顺带清理联系人（模板在 seed 阶段清理）。
    (function migrateGroups() {
        const clean = function (raw) {
            if (!Array.isArray(raw)) return [];
            const seenId = {};
            const seenName = {};
            const now = Date.now();
            return raw.map(function (g, i) {
                if (!g || typeof g !== 'object' || !g.id) return null;
                const id = String(g.id).trim();
                const key = String(g.name == null ? '' : g.name).replace(/\s+/g, '').toLowerCase();
                if (!key || key === '默认' || seenId[id] || seenName[key]) return null;
                seenId[id] = true;
                seenName[key] = true;
                const item = { id: id, name: String(g.name).trim().slice(0, 20) };
                if (g.collapsed === true) item.collapsed = true;
                return item;
            }).filter(Boolean).slice(0, 50);
        };
        settings.templateGroups = clean(settings.templateGroups);
        settings.peopleGroups = clean(settings.peopleGroups);
        const validPeople = {};
        settings.peopleGroups.forEach(function (g) { validPeople[g.id] = true; });
        (settings.people || []).forEach(function (p) {
            if (p && p.groupId && !validPeople[p.groupId]) delete p.groupId;
        });
    })();
    // 联系人分组依据：固定枚举，非法值回落 custom；自动段折叠状态按「模式:桶键」白名单保留
    (function migratePeopleGroupMode() {
        const MODES = ['custom', 'initial', 'created', 'lastUsed'];
        if (MODES.indexOf(settings.peopleGroupMode) === -1) settings.peopleGroupMode = 'custom';
        const raw = settings.peopleGroupCollapsed;
        const clean = {};
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            Object.keys(raw).forEach(function (k) {
                if (/^(initial|created|lastUsed):/.test(k) && raw[k] === true) clean[k] = true;
            });
        }
        settings.peopleGroupCollapsed = clean;
    })();
    // peopleIds 为派生缓存（正文即事实）：加载时按正文重算，修复缺失/陈旧值（幂等）。
    // tasks 在 loadData 各分支中先于 applySettings 赋值；设置导入路径同样适用。
    if (typeof tasks !== 'undefined' && Array.isArray(tasks) && typeof recomputeTaskPeopleIds === 'function') {
        tasks.forEach(function (t) {
            // FR-08 waitingForIds：补齐 + 去重；子集裁剪由 recomputeTaskPeopleIds 统一完成
            const rawW = Array.isArray(t.waitingForIds) ? t.waitingForIds : [];
            const cleanW = [];
            rawW.forEach(function (id) { if (typeof id === 'string' && cleanW.indexOf(id) === -1) cleanW.push(id); });
            if (!Array.isArray(t.waitingForIds) || cleanW.length !== rawW.length) {
                t.waitingForIds = cleanW;
                _peopleMigrationDirty = true;
            }
            if (recomputeTaskPeopleIds(t)) _peopleMigrationDirty = true;
        });
    }
    // 迁移：视图自定义 viewOrder / defaultHomeView
    if (!Array.isArray(settings.viewOrder) || settings.viewOrder.length === 0) {
        settings.viewOrder = [
            { id: 'task', enabled: true },
            { id: 'schedule', enabled: true },
            { id: 'week', enabled: true },
            { id: 'month', enabled: true },
            { id: 'quadrant', enabled: true },
            { id: 'kanban', enabled: true }
        ];
    } else {
        // 保证六个视图齐全（旧数据可能缺少新视图）
        VIEW_ORDER_DEFAULT.forEach(function (id) {
            if (!settings.viewOrder.some(function (v) { return v.id === id; })) {
                settings.viewOrder.push({ id: id, enabled: true });
            }
        });
        // 去重：相同 id 仅保留首次出现，避免重复项导致视图被重复渲染
        const _seen = {};
        settings.viewOrder = settings.viewOrder.filter(function (v) {
            if (!v || !v.id || _seen[v.id]) return false;
            _seen[v.id] = true;
            return true;
        });
    }
    // 默认首页须为已启用项；否则沿用旧 defaultView 或回退首个启用项
    var _firstEnabled = settings.viewOrder.find(function (v) { return v.enabled; });
    var _homeValid = settings.defaultHomeView && settings.viewOrder.some(function (v) { return v.id === settings.defaultHomeView && v.enabled; });
    if (!_homeValid) {
        settings.defaultHomeView = (settings.defaultView && settings.viewOrder.some(function (v) { return v.id === settings.defaultView && v.enabled; }))
            ? settings.defaultView
            : (_firstEnabled ? _firstEnabled.id : 'task');
    }
    if (settings.defaultView !== settings.defaultHomeView) {
        settings.defaultView = settings.defaultHomeView; // 兼容旧读取方（如彩蛋刷新）
    }
    // 视图右上角操作按钮顺序：去重/补齐（所有按钮固定启用，仅排序）
    if (typeof getViewActionOrder === 'function') getViewActionOrder();
    // 迁移：旧全局视图偏好 → 各视图配置（设置面板已移除「全局默认」，导入/加载旧数据无感升级）
    // 幂等：仅当视图配置字段未显式设置（undefined）时写入旧全局值，不覆盖用户已改过的视图级配置
    (function migrateLegacyViewPrefs() {
        var legacy = {
            showCompleted: settings.showCompleted !== false,
            showLunar: settings.showLunar !== false,
            showFocusButton: settings.showFocusButton !== false,
            noDateTaskPosition: settings.noDateTaskPosition || 'last'
        };
        var targets = [
            [settings.taskViewConfig, ['showCompleted', 'showFocusButton']],
            [settings.scheduleConfig, ['showCompleted', 'showLunar', 'showFocusButton']],
            [settings.weekConfig, ['showCompleted', 'showLunar', 'showFocusButton']],
            [settings.monthConfig, ['showCompleted', 'showLunar', 'showFocusButton']],
            [settings.quadrantConfig, ['showCompleted', 'showFocusButton']],
            [settings.kanbanConfig, ['showCompleted', 'showFocusButton']]
        ];
        targets.forEach(function (t) {
            var cfg = t[0];
            if (!cfg || typeof cfg !== 'object') return;
            t[1].forEach(function (k) {
                if (cfg[k] === undefined) cfg[k] = legacy[k];
            });
        });
        // 无日期任务位置：日程视图支持 first|last|none，原样继承；
        // 任务/看板视图仅支持 first|last（无日期任务是普通分组/列，无「不显示」语义），'none' 归一为 'last'
        if (settings.scheduleConfig && typeof settings.scheduleConfig === 'object' &&
            settings.scheduleConfig.noDateTaskPosition === undefined) {
            settings.scheduleConfig.noDateTaskPosition = legacy.noDateTaskPosition;
        }
        if (settings.taskViewConfig && typeof settings.taskViewConfig === 'object' &&
            settings.taskViewConfig.noDateTaskPosition === undefined) {
            settings.taskViewConfig.noDateTaskPosition = legacy.noDateTaskPosition === 'first' ? 'first' : 'last';
        }
        if (settings.kanbanConfig && typeof settings.kanbanConfig === 'object' &&
            settings.kanbanConfig.noDateTaskPosition === undefined) {
            settings.kanbanConfig.noDateTaskPosition = legacy.noDateTaskPosition === 'first' ? 'first' : 'last';
        }
    })();
    // 升级迁移：旧版把「显示未来重复任务」分散在各视图配置 / 清单级 viewPrefs 里，
    // 新版本统一由设置面板「视图与外观」控制，且默认关闭。
    // 删除旧字段是幂等的，每次加载都跑；全局开关只在首次迁移时回落为关闭，
    // 用运行时标记 recurringFutureConfigMigrated 保证用户之后手动开启不会被反复重置。
    // 依赖后续任意一次 saveData 落盘（与 applySettings 内其它 delete 型迁移口径一致）。
    (function migrateRecurringFutureConfig() {
        let removed = false;
        const viewKeys = ['taskViewConfig', 'scheduleConfig', 'weekConfig', 'monthConfig', 'quadrantConfig', 'kanbanConfig'];
        viewKeys.forEach(function (key) {
            const cfg = settings[key];
            if (cfg && typeof cfg === 'object' && 'showRecurringFuture' in cfg) {
                delete cfg.showRecurringFuture;
                removed = true;
            }
        });
        if (typeof lists !== 'undefined' && Array.isArray(lists)) {
            lists.forEach(function (list) {
                const vp = list && list.viewPrefs;
                if (!vp || typeof vp !== 'object') return;
                Object.keys(vp).forEach(function (view) {
                    const cfg = vp[view];
                    if (cfg && typeof cfg === 'object' && 'showRecurringFuture' in cfg) {
                        delete cfg.showRecurringFuture;
                        removed = true;
                    }
                });
            });
        }
        if (settings.recurringFutureConfigMigrated !== true) {
            settings.showRecurringFuture = false;
            settings.recurringFutureConfigMigrated = true;
            removed = true;
        }
        if (removed) _recurringFutureMigrationDirty = true;
    })();
    pomodoroState.focusDuration = settings.focusDuration;
    pomodoroState.shortBreakDuration = settings.shortBreakDuration || 5;
    pomodoroState.longBreakDuration = settings.longBreakDuration || 15;
    pomodoroState.longBreakInterval = settings.longBreakInterval || 4;
    // 正在运行/暂停时不同步 breakDuration，避免覆盖长休息的实际时长导致圆环显示异常
    if (pomodoroState.state !== 'focusing' && pomodoroState.state !== 'resting' && pomodoroState.state !== 'pause') {
        pomodoroState.breakDuration = pomodoroState.phase === 'longBreak'
            ? pomodoroState.longBreakDuration : pomodoroState.shortBreakDuration;
    }
    pomodoroState.autoBreak = settings.autoBreak || false;
    pomodoroState.autoFocus = settings.autoFocus || false;
    if (pomodoroState.state === 'idle' || !pomodoroState.state) {
        pomodoroState.timeLeft = settings.focusDuration * 60;
    }
    if (typeof applyDisplaySettings === 'function') {
        applyDisplaySettings();
    }
}

async function migrateFromLocalStorage() {
    const savedLists = localStorage.getItem('taskLists');
    const savedTasks = localStorage.getItem('tasks');
    if (!savedLists && !savedTasks) return false;
    
    const data = {
        taskLists: savedLists ? JSON.parse(savedLists) : [{ id: 'default', name: '默认', color: '#3b82f6' }],
        tasks: savedTasks ? JSON.parse(savedTasks) : [],
        settings: localStorage.getItem('settings') ? JSON.parse(localStorage.getItem('settings')) : Object.assign({}, DEFAULT_SETTINGS),
        quadrantOrder: localStorage.getItem('quadrantOrder') ? JSON.parse(localStorage.getItem('quadrantOrder')) : ['urgent-important', 'important-not-urgent', 'urgent-not-important', 'not-urgent-not-important'],
        pomodoroHistory: localStorage.getItem('pomodoroHistory') ? JSON.parse(localStorage.getItem('pomodoroHistory')) : []
    };
    
    try {
        await fetch('/api/migrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        localStorage.removeItem('taskLists');
        localStorage.removeItem('tasks');
        localStorage.removeItem('settings');
        localStorage.removeItem('quadrantOrder');
        localStorage.removeItem('pomodoroHistory');
        localStorage.removeItem('lastBackupDate');
        localStorage.removeItem('lastBackupVersion');
        localStorage.removeItem('backupEnabledDate');
        localStorage.removeItem('backupHistory');
        return true;
    } catch (err) {
        console.error('Migration error:', err);
        return false;
    }
}

function deduplicatePomodoroHistory(history) {
    if (!history || history.length <= 1) return history;
    const seen = new Map();
    const result = [];
    // 优先保留有 taskId 的记录
    const sorted = [...history].sort((a, b) => {
        const aHasTask = a.taskId ? 1 : 0;
        const bHasTask = b.taskId ? 1 : 0;
        return bHasTask - aHasTask;
    });
    for (const entry of sorted) {
        const key = entry.startedAt || entry.date;
        if (!seen.has(key)) {
            seen.set(key, true);
            result.push(entry);
        }
    }
    // 恢复原始顺序
    result.sort((a, b) => new Date(a.date) - new Date(b.date));
    return result;
}

async function loadData() {
    try {
        const response = await fetch('/api/data');
        if (!response.ok) throw new Error('API error');
        const data = await response.json();
        
        // 记录服务器版本号
        if (data._version !== undefined) {
            _dataVersion = data._version;
            delete data._version;
        }
        
        lists = data.taskLists && data.taskLists.length > 0 ? data.taskLists : [{ id: 'default', name: '默认', color: '#3b82f6' }];
        tasks = data.tasks || [];
        applySettings(data.settings);
        quadrantOrder = data.quadrantOrder || ['urgent-important', 'important-not-urgent', 'urgent-not-important', 'not-urgent-not-important'];
        pomodoroHistory = deduplicatePomodoroHistory(data.pomodoroHistory || []);

        // FR-09：任务模板（顶层键读回；缺失时保留内存现值，避免多标签页刷新被清空）
        if (Array.isArray(data.taskTemplates)) taskTemplates = data.taskTemplates;

        // 服务端加载成功，同步缓存到 IndexedDB
        cacheToIndexedDB(data);
    } catch (err) {
        console.error('Load data error:', err);

        // 优先从 IndexedDB 恢复
        const idbSnapshot = await loadFromIndexedDB();
        if (idbSnapshot && idbSnapshot.data) {
            console.warn('Restored from IndexedDB cache (cached at ' + idbSnapshot.cachedAt + ')');
            const data = idbSnapshot.data;
            if (data._version !== undefined) {
                _dataVersion = data._version;
                delete data._version;
            }
            lists = data.taskLists && data.taskLists.length > 0 ? data.taskLists : [{ id: 'default', name: '默认', color: '#3b82f6' }];
            tasks = data.tasks || [];
            applySettings(data.settings);
            quadrantOrder = data.quadrantOrder || ['urgent-important', 'important-not-urgent', 'urgent-not-important', 'not-urgent-not-important'];
            pomodoroHistory = deduplicatePomodoroHistory(data.pomodoroHistory || []);
            if (Array.isArray(data.taskTemplates)) taskTemplates = data.taskTemplates;
            showToast('服务端不可用，已从本地缓存恢复数据', 'warning');
        } else {
            // 降级：尝试从 LocalStorage 迁移
            const migrated = await migrateFromLocalStorage();
            if (migrated) {
                try {
                    const response = await fetch('/api/data');
                    if (!response.ok) throw new Error('API error');
                    const data = await response.json();
                    lists = data.taskLists && data.taskLists.length > 0 ? data.taskLists : [{ id: 'default', name: '默认', color: '#3b82f6' }];
                    tasks = data.tasks || [];
                    applySettings(data.settings);
                    quadrantOrder = data.quadrantOrder || ['urgent-important', 'important-not-urgent', 'urgent-not-important', 'not-urgent-not-important'];
                    pomodoroHistory = deduplicatePomodoroHistory(data.pomodoroHistory || []);
                    if (Array.isArray(data.taskTemplates)) taskTemplates = data.taskTemplates;
                } catch (err2) {
                    applySettings(null);
                }
            } else {
                applySettings(null);
            }
        }
    }
    
    // 升级迁移删掉了旧配置字段：写盘落定，避免 data.json 里残留已废弃配置。
    // 放在所有加载分支的汇合处；saveData 自带节流，与下方空任务清理的保存会合并成一次。
    if (_recurringFutureMigrationDirty) {
        _recurringFutureMigrationDirty = false;
        saveData();
    }
    if (_peopleMigrationDirty) {
        _peopleMigrationDirty = false;
        saveData();
    }

    if (!_initialLoadDone) {
        // 首次加载：清理上次会话残留的空任务（不关详情面板直接刷新/关页面会留下空白卡片）。
        // 只在此处调用，不能在 refreshDataFromServer / 后续 loadData 调用里做，
        // 否则会删掉用户正在编辑的空任务。
        if (typeof pruneLeftoverEmptyTasks === 'function' && pruneLeftoverEmptyTasks() > 0) {
            saveData();
        }
        // 每次启动（新标签）显示设置中的默认视图；清单/特殊项的偏好视图仅会话内切换时生效
        currentView = getHomeView();
        // 恢复上次筛选状态（刷新后回到上次查看的清单/标签/过滤器）
        const fs = _loadFilterState();
        if (fs) {
            // 验证清单是否仍存在（已删除则回退到"所有任务"）
            if (fs.currentListId && fs.currentListId !== '__archived__' && !getList(fs.currentListId)) {
                currentListId = null;
            } else {
                currentListId = fs.currentListId || null;
            }
            currentFilter = fs.currentFilter || null;
            currentTagIds = fs.currentTagIds || [];
            currentFilterId = fs.currentFilterId || null;
            // 人员快捷筛选：与清单/标签/过滤器互斥；成员已删除则丢弃
            currentPersonId = (fs.currentPersonId && getPersonById(fs.currentPersonId)) ? fs.currentPersonId : null;
            if (currentPersonId) {
                currentListId = null;
                currentFilter = null;
                currentTagIds = [];
                currentFilterId = null;
            }
            // 「我在等谁」快捷筛选（FR-08）：与联系人快捷筛选互斥
            currentWaitingFilter = fs.currentWaitingFilter === true;
            if (currentWaitingFilter) {
                currentPersonId = null;
                currentListId = null;
                currentFilter = null;
                currentTagIds = [];
                currentFilterId = null;
            }
            // 互斥归一化兜底：清单 / 标签 / 自定义过滤器 是单选关系，但旧版本 selectList()
            // 未清标签，可能已把「清单+标签」的非法组合持久化下来。恢复时若选中了清单，
            // 则丢弃标签与过滤器；否则 filterTasks 会按 AND 求交集 → 右侧空白且高亮错位。
            if (currentListId) {
                currentTagIds = [];
                currentFilterId = null;
            }
        }
    }
    _initialLoadDone = true;
    // 数据加载完成后重建专注时长缓存与搜索索引（覆盖上方所有恢复分支）
    if (typeof rebuildFocusMinutesCache === 'function') rebuildFocusMinutesCache();
    if (typeof invalidateScheduleFilterCache === 'function') invalidateScheduleFilterCache();
    if (typeof invalidateTaskListGroupsCache === 'function') invalidateTaskListGroupsCache();
    // 周视图数据层缓存（按周聚合 + 相邻周预热）随任务数据变更一并失效
    if (typeof invalidateWeekViewCache === 'function') invalidateWeekViewCache();
}

// 主题系统
// 手动入口（设置面板「浅色/深色」按钮）：写入 settings.theme 并持久化；
// 轮播模式下同时把该选择登记为「当前图片的手动主题」，后续自动检测不再覆盖它。
function setTheme(theme) {
    theme = _registerManualThemeForCurrentImage(theme);
    settings.theme = theme;
    applyTheme();
    updateThemeButtons();
    saveData();
}

// 自动检测专用入口（轮播换图/启动、上传背景图、切回单张模式）：
// 仅按图片明暗结果应用主题，不产生手动登记，避免污染其他图片的自动判定。
function _applyAutoTheme(theme) {
    if (settings.theme === theme) return;
    settings.theme = theme;
    applyTheme();
    updateThemeButtons();
    saveData();
}

// 当前轮播图片的稳定身份（目录 + 文件名 / API 缓存 + 文件名）；非轮播 / 无当前图时返回空串。
// 换图后 key 随之变化，使手动覆盖天然只作用于「那一张图」。
function _currentBgImageKey() {
    if (!bgCarouselState || !bgCarouselState.enabled) return '';
    const file = bgCarouselState.currentFile;
    if (!file) return '';
    if (_bgIsApiUrl(bgCarouselState.directory)) return 'api/' + file;
    const dir = String(bgCarouselState.directory || '').replace(/[\\/]+$/, '');
    return dir ? (dir + '/' + file) : file;
}

// 轮播输入是本地目录还是在线 API：仅按 http(s):// 前缀识别（与 server.py 口径一致）
function _bgIsApiUrl(value) {
    const v = String(value || '').trim().toLowerCase();
    return v.indexOf('http://') === 0 || v.indexOf('https://') === 0;
}

// 轮播错误码 → 用户可读文案（设置面板空态提示与 Toast 共用）
function _bgCarouselErrorText(code) {
    switch (code) {
        case 'empty_directory':
            return '目录下没有有效图片（支持 JPG / PNG / GIF / WebP）';
        case 'no_directory':
            return '请输入图片目录或在线 API 地址';
        case 'api_url_invalid':
            return '在线 API 地址无效，请检查';
        case 'api_fetch_failed':
            return '在线图片获取失败，将自动重试';
        case 'api_invalid_image':
            return '在线 API 返回的内容不是有效图片';
        case 'api_too_large':
            return '在线图片超过 20MB 大小限制';
        case 'api_json_invalid':
            return '在线 API 返回的 JSON 无法解析';
        case 'api_json_not_found':
            return '未能从 JSON 中解析出图片地址';
        default:
            return '目录为空或目录中没有有效图片（支持 JPG / PNG / GIF / WebP）';
    }
}

// 手动切换主题时登记到当前图片（幂等）：
// 同一张图点同一主题 → 保持登记不变（绝不静默清除，否则误触会毁掉用户刚设好的覆盖）。
// 非轮播模式（单张背景图）不登记，维持原有全局主题行为。
function _registerManualThemeForCurrentImage(theme) {
    const key = _currentBgImageKey();
    if (!key) return theme;
    const map = (settings.bgThemeOverrides && typeof settings.bgThemeOverrides === 'object')
        ? settings.bgThemeOverrides
        : (settings.bgThemeOverrides = {});
    if (map[key] !== theme) {
        map[key] = theme;
    }
    return theme;
}


function applyTheme() {
    if (settings.theme === 'dark') {
        document.documentElement.setAttribute('data-theme', 'dark');
    } else {
        document.documentElement.removeAttribute('data-theme');
    }
    updateBgTextAdaptation();
    // 内置/自定义调色板含 light/dark 双变体，切换主题时需重新应用以选择正确变体
    if (settings.themePalette && settings.themePalette !== 'none') {
        applyThemePalette(settings.themePalette);
    }
    if (typeof _invalidateTagInk === 'function') _invalidateTagInk();
    // 切换主题时刷新番茄统计页面（热力图等缓存了主题色）
    const statsPage = document.getElementById('pomodoro-stats-page');
    if (statsPage && !statsPage.classList.contains('hidden') && typeof renderPomodoroStats === 'function') {
        renderPomodoroStats();
    }
}

function updateThemeButtons() {
    const lightBtn = document.getElementById('theme-light-btn');
    const darkBtn = document.getElementById('theme-dark-btn');
    
    if (settings.theme === 'dark') {
        lightBtn.classList.remove('border-accent', 'bg-accent-soft');
        lightBtn.classList.add('text-theme-primary');
        lightBtn.classList.remove('text-accent-dark');
        darkBtn.classList.add('border-accent', 'bg-accent-soft');
        darkBtn.classList.remove('text-theme-primary');
        darkBtn.classList.add('text-accent-dark');
    } else {
        lightBtn.classList.add('border-accent', 'bg-accent-soft');
        lightBtn.classList.remove('text-theme-primary');
        lightBtn.classList.add('text-accent-dark');
        darkBtn.classList.remove('border-accent', 'bg-accent-soft');
        darkBtn.classList.add('text-theme-primary');
        darkBtn.classList.remove('text-accent-dark');
    }
}

// 背景图片系统
function updateBgOpacity() {
    const opacity = document.getElementById('settings-bg-opacity').value;
    document.getElementById('bg-opacity-value').textContent = opacity;
    // 实时同步到 settings：轮播换图时 applyBackgroundImage 会重读该值，
    // 避免未点「保存设置」时换图把透明度弹回旧值（PRD 视觉延续性）
    settings.bgOpacity = parseInt(opacity) || 100;
    const bgImage = document.getElementById('background-image');
    bgImage.style.opacity = opacity / 100;
}

function updateBgBlur() {
    const blur = document.getElementById('settings-bg-blur').value;
    document.getElementById('bg-blur-value').textContent = blur;
    // 同上：实时同步，换图不重置毛玻璃强度
    settings.bgBlur = parseInt(blur);
    document.documentElement.style.setProperty('--bg-blur', blur + 'px');
    // 方案A：blur=0 时彻底关闭 backdrop-filter 并提升底色不透明度。
    // backdrop-filter: blur(0px) 在多数浏览器仍会创建合成层并触发 backdrop 采样，
    // 既不省性能，又因半透明底色导致文字与背景图重叠不可读。
    if (parseInt(blur) === 0) {
        document.documentElement.setAttribute('data-blur', 'off');
    } else {
        document.documentElement.removeAttribute('data-blur');
    }
}

// 背景图填充方式（PRD 4.2）：cover 填充裁剪 / contain 完整适应 / tile 平铺
function applyBgFillMode() {
    const bgImage = document.getElementById('background-image');
    if (!bgImage) return;
    const mode = settings.bgFillMode || 'cover';
    if (mode === 'contain') {
        bgImage.style.backgroundSize = 'contain';
        bgImage.style.backgroundPosition = 'center';
        bgImage.style.backgroundRepeat = 'no-repeat';
    } else if (mode === 'tile') {
        bgImage.style.backgroundSize = 'auto';
        bgImage.style.backgroundPosition = 'center top';
        bgImage.style.backgroundRepeat = 'repeat';
    } else {
        bgImage.style.backgroundSize = 'cover';
        bgImage.style.backgroundPosition = 'center';
        bgImage.style.backgroundRepeat = 'no-repeat';
    }
}

// 设置面板「背景图填充方式」切换按钮：即时应用，随「保存设置」持久化
function setBgFillMode(mode) {
    if (['cover', 'contain', 'tile'].indexOf(mode) === -1) mode = 'cover';
    settings.bgFillMode = mode;
    applyBgFillMode();
    updateBgFillModeButtons();
}

// 同步填充方式切换按钮高亮（active=accent，与背景图模式 Tab 同风格）
function updateBgFillModeButtons() {
    const mode = settings.bgFillMode || 'cover';
    ['cover', 'contain', 'tile'].forEach(function (m) {
        const btn = document.getElementById('bg-fill-' + m);
        if (!btn) return;
        if (m === mode) {
            btn.classList.add('border-accent', 'bg-accent-soft', 'text-accent-dark');
            btn.classList.remove('border-theme', 'text-theme-secondary', 'hover:bg-theme-secondary');
        } else {
            btn.classList.remove('border-accent', 'bg-accent-soft', 'text-accent-dark');
            btn.classList.add('border-theme', 'text-theme-secondary', 'hover:bg-theme-secondary');
        }
    });
}

function applyBackgroundImage() {
    const bgImage = document.getElementById('background-image');
    if (!bgImage) return;

    // 生效背景：轮播模式取服务端轮播图，否则取单张图片设置
    const src = _getEffectiveBgImageSrc();
    if (src) {
        bgImage.style.backgroundImage = `url(${src})`;
        bgImage.style.opacity = (settings.bgOpacity || 100) / 100;
        applyBgFillMode();
        bgImage.classList.remove('hidden');
        document.body.classList.add('has-bg-image');
        const blurVal = settings.bgBlur ?? 10;
        document.documentElement.style.setProperty('--bg-blur', blurVal + 'px');
        // 方案A：同步 data-blur 标记，blur=0 时触发 CSS 关闭 backdrop-filter 并提升底色
        if (parseInt(blurVal) === 0) {
            document.documentElement.setAttribute('data-blur', 'off');
        } else {
            document.documentElement.removeAttribute('data-blur');
        }
        analyzeBgImageBrightness();
    } else {
        bgImage.style.backgroundImage = 'none';
        bgImage.style.opacity = 1;
        bgImage.classList.add('hidden');
        document.body.classList.remove('has-bg-image');
        document.documentElement.style.removeProperty('--bg-blur');
        document.documentElement.removeAttribute('data-blur');
        bgImageBrightness = 0.5;
        updateBgTextAdaptation();
    }
}

function updateBgTextAdaptation() {
    // 毛玻璃效果已为文本提供足够对比度，不再需要文本颜色自适应
    const root = document.documentElement;
    root.style.removeProperty('--text-primary');
    root.style.removeProperty('--text-secondary');
    root.style.removeProperty('--text-muted');
    // 若已启用主题配色，需重新应用以恢复调色板定义的文字颜色
    // （避免被上面的 removeProperty 误清除，例如异步背景图亮度分析回调触发本函数时）
    if (settings.themePalette && settings.themePalette !== 'none') {
        applyThemePalette(settings.themePalette);
    }
    if (typeof _invalidateTagInk === 'function') _invalidateTagInk();
}

// 处理背景图片上传
function handleBgImageUpload(event) {
    const file = event.target.files[0];
    if (file) {
        const reader = new FileReader();
        reader.onload = function(e) {
            const imageDataUrl = e.target.result;
            settings.bgImage = imageDataUrl;
            // 上传单张图即为「单张图片」模式：确保轮播已关闭（正常流程 Tab 切换已关闭，此处兜底）
            if (bgCarouselState && bgCarouselState.enabled) {
                bgCarouselUpdateConfig({ enabled: false });
            }
            applyBackgroundImage();
            saveData();

            // 更新预览
            const previewContainer = document.getElementById('bg-image-preview');
            const previewImg = document.getElementById('bg-preview-img');
            previewImg.src = imageDataUrl;
            previewContainer.classList.remove('hidden');

            showToast('已设置背景图', 'success');

            // 自动触发调色板提取（仅在设置面板已渲染该 UI 时执行）
            // 传入 true：根据背景图明暗自动切换深色/浅色模式
            if (typeof generatePalettePreview === 'function') {
                setTimeout(function() { generatePalettePreview(true); }, 400);
            }
        };
        reader.readAsDataURL(file);
    }
}

// 清除背景图片（二次确认 + 保留当前深浅模式 + 恢复内置配色"星夜"）
let _bgImageDeleteConfirming = false;
let _bgImageDeleteTimer = null;
function clearBgImage() {
    const btn = document.getElementById('bg-image-delete-btn');

    if (_bgImageDeleteConfirming) {
        // 第二次点击：确认删除
        _bgImageDeleteConfirming = false;
        if (_bgImageDeleteTimer) { clearTimeout(_bgImageDeleteTimer); _bgImageDeleteTimer = null; }
        _resetBgDeleteBtn(btn);
        _doClearBgImage();
        return;
    }

    // 第一次点击：进入确认状态
    _bgImageDeleteConfirming = true;
    if (btn) {
        btn.classList.add('text-red-500');
        btn.classList.remove('text-theme-muted', 'hover:text-red-500');
        btn.title = '再次点击确认删除';
    }
    if (_bgImageDeleteTimer) clearTimeout(_bgImageDeleteTimer);
    _bgImageDeleteTimer = setTimeout(() => {
        _bgImageDeleteConfirming = false;
        _resetBgDeleteBtn(btn);
    }, 3000);
}

// 单张背景图 / 轮播背景图两个「删除」按钮的二次确认复位（样式完全相同，故共用一份）
function _resetBgDeleteBtn(btn) {
    if (!btn) return;
    btn.classList.remove('text-red-500');
    btn.classList.add('text-theme-muted', 'hover:text-red-500');
    btn.title = '删除背景图片';
}

// 清空单张背景设置并进入「无背景图片」状态（单张/轮换删除按钮共用）：
// 保留当前深浅模式 + 恢复最接近的内置配色 + 清空取色数据 + 隐藏预览
function _doClearBgImage() {
    // 保留当前深色/浅色模式（按用户要求：删除背景图时不切换主题）
    // 背景图取色方案（vibrant/muted/steady，含旧版遗留 'dark' 键）失效后，
    // 自动切换到与原强调色色相最接近的内置配色（星夜/春野/夕照）；
    // 内置配色与自定义强调色（custom:xxx）与背景图无关，保持不变
    const BG_PALETTE_KEYS = ['vibrant', 'muted', 'steady', 'dark'];
    const palette = settings.themePalette;
    if (palette && BG_PALETTE_KEYS.indexOf(palette) !== -1) {
        selectThemePalette(findClosestBuiltinPalette(palette));
    }

    // 清除背景图取色数据及其编辑记录（customPalettes），
    // 避免残留旧图颜色污染下一次设置背景图时的取色与预览
    settings.themePaletteColors = null;
    if (settings.customPalettes) {
        BG_PALETTE_KEYS.forEach(function (k) { delete settings.customPalettes[k]; });
        if (Object.keys(settings.customPalettes).length === 0) {
            settings.customPalettes = null;
        }
    }

    settings.bgImage = '';
    applyBackgroundImage();
    saveData();

    // 隐藏预览
    const previewContainer = document.getElementById('bg-image-preview');
    if (previewContainer) previewContainer.classList.add('hidden');

    // 重置文件输入
    const fileInput = document.getElementById('bg-image-upload');
    if (fileInput) fileInput.value = '';

    // 隐藏取色预览区域
    const paletteContainer = document.getElementById('palette-preview-container');
    const paletteHint = document.getElementById('palette-hint-text');
    if (paletteContainer) paletteContainer.classList.add('hidden');
    if (paletteHint) paletteHint.classList.add('hidden');

    showToast('已清除背景图', 'success');
}

// 清除轮播目录并停留「轮换图片」模式（二次确认，交互与单张图片「删除背景图片」一致）
let _bgCarouselDeleteConfirming = false;
let _bgCarouselDeleteTimer = null;
function clearBgCarousel() {
    const btn = document.getElementById('bg-carousel-delete-btn');

    if (_bgCarouselDeleteConfirming) {
        // 第二次点击：确认清除。仅清空目录并停留在「轮换图片」模式（方便重新输入目录路径，
        // 而非切换到单张模式）；服务端进入 no_directory 空目录提示态、回退默认背景
        _bgCarouselDeleteConfirming = false;
        if (_bgCarouselDeleteTimer) { clearTimeout(_bgCarouselDeleteTimer); _bgCarouselDeleteTimer = null; }
        _resetBgDeleteBtn(btn);
        bgCarouselUpdateConfig({ directory: '' }).then(state => {
            if (state && state.success !== false) {
                showToast('背景图目录已清除', 'success');
            }
        });
        return;
    }

    // 第一次点击：进入确认状态
    _bgCarouselDeleteConfirming = true;
    if (btn) {
        btn.classList.add('text-red-500');
        btn.classList.remove('text-theme-muted', 'hover:text-red-500');
        btn.title = '再次点击确认删除';
    }
    if (_bgCarouselDeleteTimer) clearTimeout(_bgCarouselDeleteTimer);
    _bgCarouselDeleteTimer = setTimeout(() => {
        _bgCarouselDeleteConfirming = false;
        _resetBgDeleteBtn(btn);
    }, 3000);
}

// ==================== 背景图目录自动轮播（客户端被动接收） ====================
// 文档：《背景图目录自动轮播功能 PRD 需求说明书.md》5.2
// 零预加载：仅加载当前展示的图片（先经 Image 对象预载、成功后无缝替换 DOM）。
// 换图不重置透明度/毛玻璃/主题配色；深浅模式与背景图取色按新图重新计算。
let bgCarouselState = null;           // 服务端轮播状态缓存（poll /api/bg-carousel）
let _bgCarouselAppliedKey = null;     // 已应用到 DOM 的状态指纹 'enabled:switchId'
let _bgCarouselToastedErrorId = 0;     // 已 Toast 提示过的 errorId（跨轮询去重）
let _bgCarouselLoadFailures = 0;      // 当前图连续加载失败次数（换下一张重试的上限）

// 当前生效的背景图地址：轮播模式 → 轮播图 URL（错误态为空=回退系统默认背景）；
// 单张模式 → settings.bgImage
function _getEffectiveBgImageSrc() {
    if (bgCarouselState && bgCarouselState.enabled) {
        return _bgCarouselImageUrl() || '';
    }
    return settings.bgImage || '';
}

// 轮播当前图片 URL（携带 v=switchId：换图后地址变化，天然绕过浏览器缓存）
function _bgCarouselImageUrl() {
    if (!bgCarouselState || !bgCarouselState.enabled || !bgCarouselState.currentFile) return null;
    return '/api/bg-carousel/image?v=' + bgCarouselState.switchId;
}

// 启动时拉取一次轮播状态（2.5s 超时；失败静默降级为单张图片模式）
async function initBgCarousel() {
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        const resp = await fetch('/api/bg-carousel', { signal: ctrl.signal });
        clearTimeout(timer);
        if (!resp.ok) return;
        const state = await resp.json();
        if (!state || typeof state !== 'object') return;
        bgCarouselState = state;
        _bgCarouselAppliedKey = (state.enabled ? '1' : '0') + ':' + state.switchId;
        _bgCarouselToastedErrorId = state.errorId || 0;
        // 启动即按当前轮播图同步深浅模式与取色（页面关闭期间可能已换过图）
        if (state.enabled && state.currentFile) {
            _onBgCarouselImageApplied();
        }
    } catch (e) {
        // 服务端不可用：保持单张图片模式
    }
}

// 轮询入口（与通知轮询同拍，5s 一次）：switchId/enabled 变化时应用新图
function checkBgCarouselUpdate() {
    fetch('/api/bg-carousel').then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }).then(state => {
        _applyBgCarouselState(state);
    }).catch(() => {
        // 网络断开 / 服务端宕机：保持当前背景不变，静默重试
    });
}

// 应用服务端轮播状态（含设置面板触发的 config/next 响应）
function _applyBgCarouselState(state) {
    if (!state || typeof state !== 'object') return;
    const key = (state.enabled ? '1' : '0') + ':' + state.switchId;
    const changed = key !== _bgCarouselAppliedKey;
    bgCarouselState = state;
    // 错误提示与图片切换解耦：在线 API 拉取失败时 switchId 不变，但 errorId 会递增
    if ((state.errorId || 0) > _bgCarouselToastedErrorId) {
        _bgCarouselToastedErrorId = state.errorId;
        // 错误提示去重（PRD 6）：仅「目录已配置但无有效图片」(empty_directory) 与在线 API
        // 拉取错误 Toast；no_directory（尚未配置目录）属配置中状态，由设置面板空态提示引导
        if (state.error === 'empty_directory') {
            showToast('无法自动轮播：目录下没有有效图片', 'error', 'long');
        } else if (state.error && state.error.indexOf('api_') === 0) {
            showToast('无法获取在线图片：' + _bgCarouselErrorText(state.error), 'error', 'long');
        }
    }
    if (changed) {
        _bgCarouselAppliedKey = key;
        if (state.enabled && state.currentFile) {
            _bgCarouselSwapImage();
        } else {
            // 错误态回退默认背景 / 切回单张图片模式
            applyBackgroundImage();
        }
    }
    if (typeof updateBgCarouselStatusUI === 'function') updateBgCarouselStatusUI();
}

// 零预加载换图：仅创建当前图 Image 对象，加载完成后替换 DOM 背景（无缝直换）
function _bgCarouselSwapImage() {
    const src = _bgCarouselImageUrl();
    const el = document.getElementById('background-image');
    if (!el || !src) { applyBackgroundImage(); return; }
    const img = new Image();
    img.onload = function () {
        _bgCarouselLoadFailures = 0;
        // 预载期间状态又变（快速连续切换）：丢弃过期结果
        if (_bgCarouselImageUrl() === src) {
            applyBackgroundImage();
            _onBgCarouselImageApplied();
        }
    };
    img.onerror = function () {
        _handleBgCarouselImageError();
    };
    img.src = src;
}

// 图片加载失败（PRD 6）：请求服务端换下一张；连续失败达上限则保持当前背景并提示
function _handleBgCarouselImageError() {
    _bgCarouselLoadFailures++;
    if (_bgCarouselLoadFailures >= 3) {
        showToast('无法加载背景图，已暂停自动轮播', 'error', 'long');
        return;
    }
    fetch('/api/bg-carousel/next', { method: 'POST' }).then(r => r.json()).then(state => {
        if (state && state.success) _applyBgCarouselState(state);
    }).catch(() => {});
}

// 新背景图应用后的联动（PRD 5.3）：
// 1. 按亮度均值自动切换深色/浅色模式（与上传背景图流程同口径）
// 2. 透明度/毛玻璃/主题配色保持不动；若当前配色为背景图取色方案（vibrant/muted/steady），
//    按新图重新取色后沿用同一风格
function _onBgCarouselImageApplied() {
    const src = _bgCarouselImageUrl();
    if (!src) return;
    // 取色是异步的：发起前就锁定图片身份。否则回调里再取 key 可能已是「下一张」，
    // 造成用旧图亮度去查新图覆盖、并把旧图取色写到新图上（手动连点「下一张」/定时换图时必现）。
    const imgKey = _currentBgImageKey();
    extractThemePalettes(src, function (palettes) {
        if (!palettes) return;
        // 回调期间已换图：本轮结果属于旧图，直接丢弃，由新图那一轮重算
        if (_currentBgImageKey() !== imgKey) return;
        settings.themePaletteColors = palettes;
        const brightness = (typeof palettes._brightness === 'number') ? palettes._brightness : bgImageBrightness;
        const detectedTheme = brightness < 0.45 ? 'dark' : 'light';
        // 图片级手动覆盖优先：命中则沿用用户为该图选定的主题。
        // 换到其他图片后 key 变化、自动检测照常生效，各图互不影响。
        const overrideTheme = (imgKey && settings.bgThemeOverrides) ? settings.bgThemeOverrides[imgKey] : null;
        _applyAutoTheme(overrideTheme || detectedTheme);
        const paletteKey = settings.themePalette;
        // 与单张上传一致：取色后展示取色方案供用户选择（设置面板已渲染该 UI 时）
        //（周期性换图不弹 Toast，避免打扰；设置面板内可见方案列表刷新即足够）
        const container = document.getElementById('palette-preview-container');
        const hint = document.getElementById('palette-hint-text');
        if (container) container.classList.remove('hidden');
        if (hint) hint.classList.remove('hidden');
        if (typeof _renderPalettePreviews === 'function') _renderPalettePreviews(palettes);
        // 已选背景图取色方案：沿用同一风格按新图重应用（PRD 5.3）
        if (paletteKey === 'vibrant' || paletteKey === 'muted' || paletteKey === 'steady') {
            applyThemePalette(paletteKey);
        }
        // 持久化新调色板（保证刷新/多标签页一致；节流保存）
        saveData();
    });
}

// 设置面板「下一张」手动调试：通知服务器立即切换
function bgCarouselNext() {
    fetch('/api/bg-carousel/next', { method: 'POST' }).then(r => r.json()).then(state => {
        if (state && state.success) {
            _applyBgCarouselState(state);
            if (state.source === 'api' && state.apiFetching) {
                showToast('正在获取在线图片…', 'info', 'short');
            }
        } else if (state && state.reason === 'not_enabled') {
            showToast('请先切换到「轮换图片」模式', 'warning');
        }
    }).catch(() => {
        showToast('无法切换背景图：服务端不可用', 'error');
    });
}

// 设置面板更新轮播配置（立即生效，POST 到服务端）
function bgCarouselUpdateConfig(config, onError) {
    return fetch('/api/bg-carousel/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config)
    }).then(r => r.json()).then(state => {
        if (!state || state.success === false) {
            if (state && state.reason === 'directory_not_found') {
                showToast('目录不存在，请检查路径', 'error');
            }
            if (state && state.reason === 'api_url_invalid') {
                showToast('在线 API 地址无效，请检查', 'error');
            }
            if (typeof onError === 'function') onError(state);
            if (state) _applyBgCarouselState(state);
            return state;
        }
        _applyBgCarouselState(state);
        return state;
    }).catch(() => {
        showToast('无法保存轮播设置：服务端不可用', 'error');
        return null;
    });
}

// 设置面板弹出系统目录选择对话框（在服务器所在机器上）
// 返回 { success, path } 或 { success:false, reason: 'cancelled' | 'unavailable' | 'error' }
function bgCarouselPickDirectory() {
    return fetch('/api/bg-carousel/pick-directory', { method: 'POST' }).then(r => r.json());
}

// 内置目录浏览器：列出服务端某目录下的子目录（系统对话框不可用时兜底）
function bgCarouselBrowseDirectory(path) {
    const q = path ? ('?path=' + encodeURIComponent(path)) : '';
    return fetch('/api/bg-carousel/browse-directory' + q).then(r => r.json());
}
