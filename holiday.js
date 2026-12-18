// 节假日与调休管理页面逻辑

const STANDARD_FESTIVALS = ['元旦', '春节', '清明节', '劳动节', '端午节', '中秋节', '国庆节'];

// ===== 节日当天预置（兜底）=====
// 背景：holiday_data.json 只覆盖到已知年份。一旦当前年份假期全部结束、且下一年数据为空，
//       getNextHoliday() 会返回 null，侧边栏显示「暂无假期信息」。
// 方案：启动时预置「今年 / 明年 / 后年」7 个标准节日的「当天」记录作为兜底
//       （不预置调休——调休无法推算，官方安排出来后再导入/手动补全即可）。
// 原则：只补空缺，绝不覆盖已有数据（官方抓取 / 手动编辑 / 导入）。
// 触发：应用启动、loadHolidayData 之后调用一次（见 app.js init）。

// 计算某年 7 个标准节日的「当天」公历日期，返回 { 'MM-DD': '节日名' }
//   - 公历固定：元旦 01-01、劳动节 05-01、国庆节 10-01
//   - 节气：清明节 = 当年「清明」节气当天（LunarCalendar.getSolarTerms）
//   - 农历：春节 = 正月初一、端午节 = 五月初五、中秋节 = 八月十五（逐日反查）
function computeFestivalActualDates(year) {
    const result = {};
    result['01-01'] = '元旦';
    result['05-01'] = '劳动节';
    result['10-01'] = '国庆节';

    if (typeof LunarCalendar === 'undefined') return result;

    // 清明节：当年「清明」节气所在公历日
    const terms = LunarCalendar.getSolarTerms(year);
    for (const md in terms) {
        if (terms[md] === '清明') { result[md] = '清明节'; break; }
    }

    // 农历节日：遍历全年逐日反查（春节可能落在 1/2 月，中秋可能落在 9/10 月）
    const lunarTargets = { '1-1': '春节', '5-5': '端午节', '8-15': '中秋节' };
    const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInYear = isLeapYear ? 366 : 365;
    const cursor = new Date(year, 0, 1);
    for (let i = 0; i < daysInYear; i++) {
        const m = cursor.getMonth() + 1;
        const d = cursor.getDate();
        const lunar = LunarCalendar.solarToLunar(year, m, d);
        if (lunar && !lunar.isLeap) {
            const festival = lunarTargets[lunar.lMonth + '-' + lunar.lDay];
            const md = String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
            // 中秋与国庆同为 10-01 时保留国庆（公历固定优先，且 result 先写入）
            if (festival && !result[md]) result[md] = festival;
        }
        cursor.setDate(cursor.getDate() + 1);
    }
    return result;
}

// 为单年补全节日当天（仅补空缺）；有改动返回 true
function ensureFestivalSeedsForYear(year) {
    const yearStr = String(year);
    if (!holidayData[yearStr]) holidayData[yearStr] = { holidays: {}, workdays: {} };
    const yd = holidayData[yearStr];
    if (!yd.holidays) yd.holidays = {};
    if (!yd.workdays) yd.workdays = {};

    const actual = computeFestivalActualDates(year);
    let changed = false;
    for (const md in actual) {
        // 该日已有假期或调休记录 → 保留原值，不覆盖
        if (yd.holidays[md] || yd.workdays[md]) continue;
        yd.holidays[md] = actual[md];
        changed = true;
    }
    return changed;
}

// 检查点：确保「今年 / 明年 / 后年」的节日当天都已预置；有改动则落盘
function ensureFestivalSeeds() {
    const baseYear = new Date().getFullYear();
    let changed = false;
    for (let y = baseYear; y <= baseYear + 2; y++) {
        if (ensureFestivalSeedsForYear(y)) changed = true;
    }
    if (changed) saveHolidayData(holidayData);
    return changed;
}

let holidayCurrentYear = new Date().getFullYear();
// 编辑状态: { groupKey, festival, originalFestival, isAdd } 或 null
// 编辑单位 = 节日：一张卡同时编辑假期段与调休段
let holidayEditing = null;
// 删除确认状态: { groupKey, festival } 或 null
let holidayDeleteConfirming = null;
let holidayDeleteTimer = null;
// 编辑态退场动画 token：旧的收尾回调若未播完就被新编辑接管，必须放弃重建（同联系人 _peopleExitSeq）
let _holidayExitSeq = 0;

// 节假日视图返回来源与进入前视图（用于"返回"时回到正确入口）
let holidayReturnSource = 'settings';   // 'settings' | 'countdown' | 其它
let holidayPrevView = 'task';           // 进入 holiday 视图前的 currentView

// 切换到节假日管理视图（真正的视图方案：渲染进 #view-container，左侧侧边栏保持可见）
function switchToHolidayPage(source) {
    holidayReturnSource = source || 'settings';
    holidayPrevView = (typeof currentView !== 'undefined') ? currentView : 'task';
    closeSettingsModal();
    // 关闭任务详情栏（避免在节假日视图上显示）
    if (typeof closeTaskDetailPanel === 'function') closeTaskDetailPanel();
    holidayCurrentYear = new Date().getFullYear();
    holidayEditing = null;
    holidayDeleteConfirming = null;
    _holidayExitSeq++;   // 丢弃可能仍在播放的编辑退场回调
    if (holidayDeleteTimer) { clearTimeout(holidayDeleteTimer); holidayDeleteTimer = null; }
    switchView('holiday');
}

// 渲染整个节假日视图（渲染进 #view-container，与倒计时视图同机制）
function renderHolidayView(container) {
    container.innerHTML =
        '<div class="holiday-view-container">' +
            '<div class="h-full flex flex-col">' +
                '<div class="flex items-center justify-between p-4 pb-2 flex-shrink-0">' +
                    '<h1 class="text-2xl font-bold text-theme-primary">设置节假日与调休</h1>' +
                    '<div class="flex items-center gap-3">' +
                        '<label for="holiday-import-file" id="holiday-import-btn" class="w-10 h-10 rounded-full border-2 border-accent text-accent flex items-center justify-center hover:bg-accent hover:text-white active:bg-accent-hover active:scale-95 transition cursor-pointer" title="导入 JSON"><i class="fas fa-download"></i></label>' +
                        '<button onclick="exportHolidayJSON()" class="w-10 h-10 rounded-full border-2 border-green-500 text-green-500 flex items-center justify-center hover:bg-green-500 hover:text-white active:bg-green-600 active:scale-95 transition" title="导出 JSON"><i class="fas fa-upload"></i></button>' +
                        '<button onclick="closeHolidayView()" class="w-10 h-10 rounded-full border-2 border-slate-400 text-slate-500 flex items-center justify-center hover:bg-slate-400 hover:text-white active:bg-slate-500 active:scale-95 transition" title="返回"><i class="fas fa-arrow-left"></i></button>' +
                        '<input type="file" id="holiday-import-file" accept=".json" class="hidden" onchange="handleHolidayImport(this.files[0])">' +
                    '</div>' +
                '</div>' +
                '<div class="px-4 pb-6 flex flex-col min-h-0 flex-1">' +
                    '<div class="holiday-toolbar flex items-center justify-between mb-4 p-4 rounded-lg flex-shrink-0">' +
                        '<div class="flex items-center gap-3">' +
                            '<button onclick="navigateHolidayYear(-1)" class="p-2 hover:bg-theme-primary rounded-lg transition text-theme-secondary" title="上一年"><i class="fas fa-chevron-left"></i></button>' +
                            '<span id="holiday-year-label" onclick="toggleHolidayYearPicker()" class="text-lg font-semibold text-theme-primary min-w-[80px] text-center cursor-pointer hover:text-accent transition relative"></span>' +
                            '<button onclick="navigateHolidayYear(1)" class="p-2 hover:bg-theme-primary rounded-lg transition text-theme-secondary" title="下一年"><i class="fas fa-chevron-right"></i></button>' +
                        '</div>' +
                        '<div id="holiday-stats" class="text-sm text-theme-secondary">假期：0 天 | 调休：0 天</div>' +
                    '</div>' +
                    '<div class="holiday-list-wrap flex-1 min-h-0 overflow-y-auto">' +
                        '<div id="holiday-groups"></div>' +
                    '</div>' +
                    '<datalist id="holiday-festival-names">' +
                        '<option value="元旦"></option><option value="春节"></option><option value="清明节"></option>' +
                        '<option value="劳动节"></option><option value="端午节"></option><option value="中秋节"></option><option value="国庆节"></option>' +
                    '</datalist>' +
                '</div>' +
            '</div>' +
        '</div>';
    renderHolidayPage();
}

// 关闭/返回节假日视图（根据来源回到对应入口）
function closeHolidayView() {
    closeHolidayYearPicker();
    closeHolidayCalendarPopup();
    if (typeof updateHolidayCountdown === 'function') updateHolidayCountdown();
    if (holidayReturnSource === 'settings') {
        if (typeof switchView === 'function') switchView(holidayPrevView || 'task');
        if (typeof openSettingsModal === 'function') openSettingsModal();
    } else {
        if (typeof switchView === 'function') switchView(holidayPrevView || 'countdown');
    }
}

// 渲染整个页面
function renderHolidayPage() {
    updateHolidayYearDisplay();
    renderHolidayGroups();
}

// 更新年份显示
function updateHolidayYearDisplay() {
    const yearLabel = document.getElementById('holiday-year-label');
    if (yearLabel) yearLabel.textContent = holidayCurrentYear + ' 年';
}

// 年份导航
function navigateHolidayYear(direction) {
    const newYear = holidayCurrentYear + direction;
    if (newYear < 2020 || newYear > 2099) return;
    holidayCurrentYear = newYear;
    holidayEditing = null;
    holidayDeleteConfirming = null;
    _holidayExitSeq++;
    closeHolidayYearPicker();
    updateHolidayYearDisplay();
    renderHolidayGroups();
}

// 当前显示的十年面板起始年
let holidayDecadeStart = Math.floor(holidayCurrentYear / 10) * 10;

// 打开/关闭年份选择面板（10年为单位）
function toggleHolidayYearPicker() {
    const existing = document.getElementById('holiday-year-picker');
    if (existing) {
        closeHolidayYearPicker();
        return;
    }
    holidayDecadeStart = Math.floor(holidayCurrentYear / 10) * 10;
    renderHolidayYearPicker();
}

// 渲染年份选择面板
function renderHolidayYearPicker() {
    // 移除旧面板和监听器（避免重复绑定）
    document.removeEventListener('click', closeHolidayYearPickerOnOutside);
    const existing = document.getElementById('holiday-year-picker');
    if (existing) existing.remove();

    const thisYear = new Date().getFullYear();
    const picker = document.createElement('div');
    picker.id = 'holiday-year-picker';
    picker.className = 'absolute top-full left-0 mt-2 z-50 bg-theme-secondary border border-theme rounded-lg shadow-lg p-3 min-w-[220px]';

    // "今年"按钮
    const thisYearBtn = document.createElement('button');
    thisYearBtn.className = 'w-full mb-2 px-3 py-1.5 bg-accent text-white rounded-lg hover:bg-accent-hover transition text-sm font-medium';
    thisYearBtn.textContent = '今年（' + thisYear + '）';
    thisYearBtn.onclick = () => {
        holidayCurrentYear = thisYear;
        holidayEditing = null;
        holidayDeleteConfirming = null;
        _holidayExitSeq++;
        closeHolidayYearPicker();
        updateHolidayYearDisplay();
        renderHolidayGroups();
    };
    picker.appendChild(thisYearBtn);

    // 十年范围导航
    const decadeNav = document.createElement('div');
    decadeNav.className = 'flex items-center justify-between mb-2 px-1';
    const decadeEnd = holidayDecadeStart + 9;
    decadeNav.innerHTML = `
        <button class="p-1 hover:bg-theme-tertiary rounded transition text-theme-secondary" title="上一个十年">
            <i class="fas fa-chevron-left text-xs"></i>
        </button>
        <span class="text-sm font-medium text-theme-primary">${holidayDecadeStart} - ${decadeEnd}</span>
        <button class="p-1 hover:bg-theme-tertiary rounded transition text-theme-secondary" title="下一个十年">
            <i class="fas fa-chevron-right text-xs"></i>
        </button>
    `;
    // 绑定十年导航按钮事件（阻止冒泡，避免触发外部点击关闭逻辑）
    const navBtns = decadeNav.querySelectorAll('button');
    navBtns[0].addEventListener('click', (e) => {
        e.stopPropagation();
        navigateHolidayDecade(-1);
    });
    navBtns[1].addEventListener('click', (e) => {
        e.stopPropagation();
        navigateHolidayDecade(1);
    });
    picker.appendChild(decadeNav);

    // 年份网格（2行5列）
    const grid = document.createElement('div');
    grid.className = 'grid grid-cols-5 gap-1';
    for (let y = holidayDecadeStart; y <= decadeEnd; y++) {
        const yearBtn = document.createElement('button');
        const isCurrent = y === holidayCurrentYear;
        const isDisabled = y < 2020 || y > 2099;
        yearBtn.className = `px-1 py-1.5 rounded text-xs transition ${isCurrent ? 'bg-accent text-white font-medium' : isDisabled ? 'text-theme-muted cursor-not-allowed' : 'hover:bg-theme-tertiary text-theme-primary'}`;
        yearBtn.textContent = y;
        if (!isDisabled) {
            yearBtn.onclick = () => {
                holidayCurrentYear = y;
                holidayEditing = null;
                holidayDeleteConfirming = null;
                _holidayExitSeq++;
                closeHolidayYearPicker();
                updateHolidayYearDisplay();
                renderHolidayGroups();
            };
        }
        grid.appendChild(yearBtn);
    }
    picker.appendChild(grid);

    // 定位到年份标签下方
    const label = document.getElementById('holiday-year-label');
    if (label) {
        label.appendChild(picker);
    }

    // 点击外部关闭
    setTimeout(() => {
        document.addEventListener('click', closeHolidayYearPickerOnOutside);
    }, 0);
}

// 切换十年
function navigateHolidayDecade(direction) {
    holidayDecadeStart += direction * 10;
    renderHolidayYearPicker();
}

// 点击外部关闭面板
function closeHolidayYearPickerOnOutside(e) {
    const picker = document.getElementById('holiday-year-picker');
    const label = document.getElementById('holiday-year-label');
    if (picker && !picker.contains(e.target) && e.target !== label) {
        closeHolidayYearPicker();
    }
}

// 关闭年份选择面板
function closeHolidayYearPicker() {
    const picker = document.getElementById('holiday-year-picker');
    if (picker) picker.remove();
    document.removeEventListener('click', closeHolidayYearPickerOnOutside);
}

// 获取指定年份的分组数据
// 返回: [{ name, isOther, cards: [{ festival, holidayDates, workDates, holidayRanges, workRanges }] }]
// 一个节日 = 一张卡；逐节日分组标题保持不变（标准节日在前，"其他"收尾）
function getHolidayGroups(year) {
    const yearStr = String(year);
    const yearData = holidayData[yearStr] || { holidays: {}, workdays: {} };
    const holidays = yearData.holidays || {};
    const workdays = yearData.workdays || {};

    // sectionsMap: key = festivalName, value = { holiday: [MM-DD], work: [MM-DD] }
    const sectionsMap = {};
    for (const [md, name] of Object.entries(holidays)) {
        if (!name) continue;
        if (!sectionsMap[name]) sectionsMap[name] = { holiday: [], work: [] };
        sectionsMap[name].holiday.push(md);
    }
    for (const [md, name] of Object.entries(workdays)) {
        if (!name) continue;
        // 调休日名称去掉"调休"后缀得到节日名
        const festival = name.endsWith('调休') ? name.slice(0, -2) : name;
        if (!sectionsMap[festival]) sectionsMap[festival] = { holiday: [], work: [] };
        sectionsMap[festival].work.push(md);
    }

    function makeCard(festival, data) {
        const holidayDates = [...data.holiday].sort((a, b) => a.localeCompare(b));
        const workDates = [...data.work].sort((a, b) => a.localeCompare(b));
        return {
            festival,
            holidayDates,
            workDates,
            holidayRanges: mergeConsecutiveDates(holidayDates),
            workRanges: mergeConsecutiveDates(workDates)
        };
    }

    const standardGroups = [];
    for (const festival of STANDARD_FESTIVALS) {
        const data = sectionsMap[festival];
        if (!data) continue;
        standardGroups.push({ name: festival, isOther: false, cards: [makeCard(festival, data)] });
    }

    const otherCards = [];
    for (const [festival, data] of Object.entries(sectionsMap)) {
        if (STANDARD_FESTIVALS.includes(festival)) continue;
        otherCards.push(makeCard(festival, data));
    }
    otherCards.sort((a, b) => {
        const aKey = a.holidayDates[0] || a.workDates[0] || '';
        const bKey = b.holidayDates[0] || b.workDates[0] || '';
        return aKey.localeCompare(bKey);
    });

    const groups = [...standardGroups];
    if (otherCards.length > 0) {
        groups.push({ name: '其他', isOther: true, cards: otherCards });
    }
    // 分组标题不再渲染，但内部仍用 groupKey 标识编辑/删除目标（标准节日 = 自身，其余 = 其他）
    for (const group of groups) {
        for (const card of group.cards) card.groupKey = group.name;
    }
    return groups;
}

// 合并连续日期为范围段
// 输入: ['10-01', '10-02', '10-03', '10-05', '10-06', '10-07']
// 输出: [{start: '10-01', end: '10-03'}, {start: '10-05', end: '10-07'}]
function mergeConsecutiveDates(dates) {
    if (dates.length === 0) return [];
    const sorted = [...dates].sort((a, b) => a.localeCompare(b));
    const ranges = [];
    let start = sorted[0];
    let end = sorted[0];
    const year = holidayCurrentYear;

    for (let i = 1; i < sorted.length; i++) {
        const prevDate = new Date(year, parseInt(end.split('-')[0]) - 1, parseInt(end.split('-')[1]));
        const currDate = new Date(year, parseInt(sorted[i].split('-')[0]) - 1, parseInt(sorted[i].split('-')[1]));
        const diff = (currDate - prevDate) / (1000 * 60 * 60 * 24);

        if (diff === 1) {
            end = sorted[i];
        } else {
            ranges.push({ start, end });
            start = sorted[i];
            end = sorted[i];
        }
    }
    ranges.push({ start, end });
    return ranges;
}

// MM-DD → "M月D日"
function formatDateChinese(md) {
    const [m, d] = md.split('-');
    return parseInt(m) + '月' + parseInt(d) + '日';
}

// 范围数组 → 中文显示（HTML，等宽对齐）
// [{start:'10-01',end:'10-03'}, {start:'10-05',end:'10-05'}]
// → "<seg>10月1日</seg><sep>-</sep><seg>10月3日</seg><sep>,</sep><seg>10月5日</seg>"
function formatRangeChinese(ranges) {
    return ranges.map(r => {
        if (r.start === r.end) {
            return `<span class="hd-seg">${formatDateChinese(r.start)}</span>`;
        }
        return `<span class="hd-seg">${formatDateChinese(r.start)}</span><span class="hd-sep">-</span><span class="hd-seg">${formatDateChinese(r.end)}</span>`;
    }).join('<span class="hd-sep">,</span>');
}

// 渲染平铺卡片网格（不渲染逐节日分组标题；标准节日在前，"其他"按首日排序）
function renderHolidayGroups() {
    // 重新渲染前关闭日历弹窗（编辑表单会被重建，避免弹窗悬空）
    closeHolidayCalendarPopup();
    const groups = getHolidayGroups(holidayCurrentYear);
    const container = document.getElementById('holiday-groups');
    const statsEl = document.getElementById('holiday-stats');

    const yearStr = String(holidayCurrentYear);
    const yearData = holidayData[yearStr] || { holidays: {}, workdays: {} };
    const holidayCount = yearData.holidays ? Object.keys(yearData.holidays).length : 0;
    const workCount = yearData.workdays ? Object.keys(yearData.workdays).length : 0;
    statsEl.textContent = `假期：${holidayCount} 天 | 调休：${workCount} 天`;

    container.innerHTML = '<div class="holiday-cards" id="holiday-cards"></div>';
    const grid = document.getElementById('holiday-cards');

    let cardCount = 0;
    groups.forEach(group => {
        group.cards.forEach(card => {
            const isEditing = holidayEditing &&
                !holidayEditing.isAdd &&
                holidayEditing.groupKey === card.groupKey &&
                holidayEditing.festival === card.festival;
            grid.appendChild(isEditing ? renderEditForm(card, false) : renderCardView(card));
            cardCount++;
        });
    });

    const isGlobalAdding = holidayEditing && holidayEditing.isAdd && holidayEditing.groupKey === '__global__';
    if (isGlobalAdding) {
        grid.appendChild(renderEditForm(null, true));
    } else {
        if (cardCount === 0) {
            const empty = document.createElement('div');
            empty.className = 'holiday-empty text-center text-theme-muted py-8';
            empty.textContent = '暂无数据，点击下方"添加假日"开始设置';
            grid.appendChild(empty);
        }
        const addCard = document.createElement('div');
        addCard.className = 'holiday-add-card flex items-center justify-center cursor-pointer transition';
        addCard.innerHTML = '<i class="fas fa-plus"></i><span>添加假日</span>';
        addCard.onclick = () => addEntryInGroup('__global__', '');
        grid.appendChild(addCard);
    }
}

// 内联 onclick 参数转义：节日名可用户输入，避免引号/尖括号破坏属性与脚本
function _holidayJsArg(value) {
    return JSON.stringify(String(value == null ? '' : value))
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// 渲染查看态卡片：标题 + 假期时间段 + 调休时间段（编辑/删除按钮悬浮显现）
function renderCardView(card) {
    const div = document.createElement('div');
    div.className = 'holiday-card holiday-section';
    // 供退场后「归位卡片」精准定位（同联系人 data-pid）
    div.dataset.holidayFestival = card.festival;
    div.dataset.holidayGroupKey = card.groupKey;
    // 双击卡片空白进入编辑（与联系人卡片一致；按钮/输入控件上双击不拦截）
    div.ondblclick = (e) => _onHolidayCardDblClick(e, card.groupKey, card.festival);
    const festival = escapeHtml(card.festival);

    const holidayText = card.holidayRanges.length
        ? formatRangeChinese(card.holidayRanges)
        : '<span class="text-theme-muted">未设置</span>';
    const workText = card.workRanges.length
        ? formatRangeChinese(card.workRanges)
        : '<span class="text-theme-muted">未设置</span>';

    // 删除确认状态：整卡同时删除假期与调休，按 group + festival 判定
    const isDeleteConfirming = holidayDeleteConfirming &&
        holidayDeleteConfirming.groupKey === card.groupKey &&
        holidayDeleteConfirming.festival === card.festival;

    const actionBtnBase = 'flex items-center justify-center w-8 h-8 flex-shrink-0 transition ';
    const deleteBtnClass = actionBtnBase + (isDeleteConfirming
        ? 'text-red-500'
        : 'text-theme-muted hover:text-red-500');
    const deleteBtnTitle = isDeleteConfirming ? '确认删除假期与调休' : '删除整卡（假期与调休）';
    const editBtnClass = actionBtnBase + 'text-theme-muted hover:text-theme-primary';
    const deleteIcon = isDeleteConfirming ? 'fa-check' : 'fa-trash';

    div.innerHTML = `
        <div class="holiday-card-head flex items-center justify-between gap-2">
            <span class="holiday-card-title text-sm font-semibold text-theme-primary truncate" title="${festival}">${festival}</span>
            <div class="holiday-row-actions flex gap-1 flex-shrink-0">
                <button onclick="editCard(${_holidayJsArg(card.groupKey)}, ${_holidayJsArg(card.festival)})" class="${editBtnClass}" title="编辑">
                    <i class="fas fa-pen text-sm"></i>
                </button>
                <button onclick="deleteCard(${_holidayJsArg(card.groupKey)}, ${_holidayJsArg(card.festival)})" class="${deleteBtnClass}" title="${deleteBtnTitle}">
                    <i class="fas ${deleteIcon} text-sm"></i>
                </button>
            </div>
        </div>
        <div class="holiday-card-line flex items-center gap-2 mt-2">
            <span class="px-1.5 py-0.5 rounded text-xs font-medium tone-soft-green-strong flex-shrink-0">假期</span>
            <span class="text-sm text-theme-primary min-w-0">${holidayText}</span>
        </div>
        <div class="holiday-card-line flex items-center gap-2 mt-1.5">
            <span class="px-1.5 py-0.5 rounded text-xs font-medium tone-soft-orange-strong flex-shrink-0">调休</span>
            <span class="text-sm text-theme-primary min-w-0">${workText}</span>
        </div>
    `;
    return div;
}

// 渲染编辑/新增表单：同格替换查看卡；一个节日同时编辑假期段与调休段
function renderEditForm(card, isAdd) {
    const div = document.createElement('div');
    div.id = 'holiday-edit-form';
    div.className = 'holiday-edit-form holiday-card-edit p-3 bg-theme-tertiary rounded-lg border border-theme border-l-4 border-l-accent';

    const yearStr = String(holidayCurrentYear);

    // 日期范围预填（空段留空，允许不填调休）
    const holidayValue = card && card.holidayDates.length
        ? datesToRangeInput(card.holidayDates, yearStr)
        : '';
    const workValue = card && card.workDates.length
        ? datesToRangeInput(card.workDates, yearStr)
        : '';

    // 名称
    let nameValue = '';
    if (card) {
        nameValue = card.festival;
    } else if (holidayEditing && holidayEditing.festival) {
        nameValue = holidayEditing.festival;
    }

    const groupKey = card ? card.groupKey : '__global__';
    const festival = card ? card.festival : (holidayEditing ? holidayEditing.festival : '');

    div.innerHTML = `
        <div class="relative flex items-center gap-2 mb-2" id="holiday-name-combobox-wrapper">
            <input type="text" id="holiday-edit-name" value="${nameValue}"
                maxlength="20"
                placeholder="假日名称"
                autocomplete="off"
                class="w-full px-2 py-1.5 text-sm border border-theme rounded-lg bg-theme-primary text-theme-primary"
                aria-label="假日名称">
            <button type="button" onclick="toggleHolidayNameDropdown(event)"
                class="absolute right-1 top-1/2 -translate-y-1/2 text-theme-muted hover:text-theme-primary px-1" title="选择已有名称">
                <i class="fas fa-chevron-down text-xs"></i>
            </button>
            <div id="holiday-name-dropdown" class="hidden absolute left-0 right-0 mt-1 top-full max-h-48 overflow-y-auto border border-theme rounded-lg bg-theme-secondary shadow-lg z-50"></div>
        </div>
        <div class="holiday-edit-line flex items-center gap-2 mb-2">
            <span class="px-1.5 py-0.5 rounded text-xs font-medium tone-soft-green-strong flex-shrink-0">假期</span>
            <input type="text" id="holiday-edit-holiday-range" value="${holidayValue}"
                placeholder="如 1001-1007"
                title="多个日期用 , 分隔；连续范围用 - 连接，如 1001 - 1007 , 1010"
                class="flex-1 min-w-0 px-2 py-1.5 text-sm border border-theme rounded-lg bg-theme-primary text-theme-primary"
                aria-label="假期时间段">
            <button type="button" id="holiday-calendar-btn-holiday" onclick="openHolidayDatePicker(event, 'holiday')"
                class="flex items-center justify-center w-8 h-8 flex-shrink-0 text-theme-muted hover:text-theme-primary transition" title="选择假期日期">
                <i class="fas fa-calendar text-sm"></i>
            </button>
        </div>
        <div class="holiday-edit-line flex items-center gap-2 mb-2">
            <span class="px-1.5 py-0.5 rounded text-xs font-medium tone-soft-orange-strong flex-shrink-0">调休</span>
            <input type="text" id="holiday-edit-work-range" value="${workValue}"
                placeholder="可留空，如 0928"
                title="留空表示无调休；多个日期用 , 分隔，连续范围用 - 连接"
                class="flex-1 min-w-0 px-2 py-1.5 text-sm border border-theme rounded-lg bg-theme-primary text-theme-primary"
                aria-label="调休时间段">
            <button type="button" id="holiday-calendar-btn-work" onclick="openHolidayDatePicker(event, 'work')"
                class="flex items-center justify-center w-8 h-8 flex-shrink-0 text-theme-muted hover:text-theme-primary transition" title="选择调休日期">
                <i class="fas fa-calendar text-sm"></i>
            </button>
        </div>
        <div class="flex items-center gap-2 justify-end">
            <button type="button" onclick="saveCard(${_holidayJsArg(groupKey)}, ${_holidayJsArg(festival)}, ${isAdd})"
                class="flex items-center justify-center w-8 h-8 text-green-500 hover:text-green-600 transition" title="保存">
                <i class="fas fa-check text-sm"></i>
            </button>
            <button type="button" onclick="cancelHolidayEdit()"
                class="flex items-center justify-center w-8 h-8 text-theme-muted hover:text-theme-primary transition" title="取消">
                <i class="fas fa-times text-sm"></i>
            </button>
        </div>
    `;
    // 绑定名称输入框的下拉交互
    const nameInput = div.querySelector('#holiday-edit-name');
    if (nameInput) {
        nameInput.addEventListener('focus', () => _openHolidayNameDropdown());
        nameInput.addEventListener('input', () => {
            const dd = document.getElementById('holiday-name-dropdown');
            if (dd && !dd.classList.contains('hidden')) {
                _renderHolidayNameDropdown(dd, nameInput.value);
            }
        });
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                _closeHolidayNameDropdown();
            }
        });
    }
    return div;
}

// 收集当前数据中所有出现过的假日名称（含标准节日）
function _collectAllFestivalNames() {
    const names = new Set(STANDARD_FESTIVALS);
    for (const yearKey in holidayData) {
        const yearData = holidayData[yearKey];
        if (!yearData) continue;
        if (yearData.holidays) {
            for (const md in yearData.holidays) names.add(yearData.holidays[md]);
        }
        if (yearData.workdays) {
            for (const md in yearData.workdays) {
                const n = yearData.workdays[md];
                // 调休名去掉"调休"后缀得到节日名
                names.add(n.endsWith('调休') ? n.slice(0, -2) : n);
            }
        }
    }
    // 标准节日排在最前
    return [...STANDARD_FESTIVALS.filter(n => names.has(n)), ...[...names].filter(n => !STANDARD_FESTIVALS.includes(n)).sort()];
}

function _renderHolidayNameDropdown(listEl, filter) {
    const allNames = _collectAllFestivalNames();
    const filtered = filter
        ? allNames.filter(n => n.toLowerCase().includes(filter.toLowerCase()))
        : allNames;
    listEl.innerHTML = '';
    if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'px-3 py-2 text-sm text-theme-muted';
        empty.textContent = '无匹配名称，可直接输入';
        listEl.appendChild(empty);
        return;
    }
    for (const name of filtered) {
        const item = document.createElement('div');
        item.className = 'px-3 py-1.5 cursor-pointer hover:bg-theme-tertiary text-sm text-theme-primary';
        item.textContent = name;
        item.onmousedown = (e) => {
            e.preventDefault(); // 防止输入框失焦
            _selectHolidayName(name);
        };
        listEl.appendChild(item);
    }
}

function _openHolidayNameDropdown() {
    const listEl = document.getElementById('holiday-name-dropdown');
    if (!listEl) return;
    const inputEl = document.getElementById('holiday-edit-name');
    _renderHolidayNameDropdown(listEl, inputEl ? inputEl.value : '');
    listEl.classList.remove('hidden');
}

function _closeHolidayNameDropdown() {
    const listEl = document.getElementById('holiday-name-dropdown');
    if (listEl) listEl.classList.add('hidden');
}

// 点击外部关闭名称下拉
document.addEventListener('click', (e) => {
    const listEl = document.getElementById('holiday-name-dropdown');
    if (!listEl || listEl.classList.contains('hidden')) return;
    const wrapper = document.getElementById('holiday-name-combobox-wrapper');
    if (wrapper && !wrapper.contains(e.target)) {
        _closeHolidayNameDropdown();
    }
});

function _selectHolidayName(name) {
    const inputEl = document.getElementById('holiday-edit-name');
    if (inputEl) inputEl.value = name;
    _closeHolidayNameDropdown();
    if (inputEl) inputEl.focus();
}

function toggleHolidayNameDropdown(event) {
    if (event) event.stopPropagation();
    const listEl = document.getElementById('holiday-name-dropdown');
    if (!listEl) return;
    if (listEl.classList.contains('hidden')) {
        _openHolidayNameDropdown();
    } else {
        _closeHolidayNameDropdown();
    }
}

// ===== 日期范围解析工具 =====

// 日期数组 → 输入框文本
// ['10-01','10-02','10-03','10-05'] → "1001 - 1003 , 1005"
function datesToRangeInput(dates, yearStr) {
    const ranges = mergeConsecutiveDates(dates);
    return ranges.map(r => {
        const start = r.start.replace('-', '');
        if (r.start === r.end) return start;
        return start + ' - ' + r.end.replace('-', '');
    }).join(' , ');
}

// 输入框文本 → MM-DD 日期数组
// 默认 MMDD 格式，兼容 YYYYMMDD / YYYY-MM-DD
// 支持: "1001", "1001 - 1007", "10-01", "10-01 - 10-07"
// 兼容: "20261001", "20261001 - 20261007", "2026-10-01"
function parseDateRangeInput(text, year) {
    const parts = text.split(/[,，]/);
    const allDates = [];

    for (const part of parts) {
        // 提取所有数字段（用连字符或空格分隔）
        const tokens = part.trim().split(/[-\s]+/).filter(t => t.length > 0);
        if (tokens.length === 0) continue;

        // 将连续的2位数字两两组合为 MM-DD（如 10-01 → 一个4位）
        const combined = [];
        for (let i = 0; i < tokens.length; i++) {
            if (tokens[i].length === 2 && i + 1 < tokens.length && tokens[i + 1].length === 2) {
                combined.push(tokens[i] + tokens[i + 1]);
                i++; // 跳过下一个
            } else {
                combined.push(tokens[i]);
            }
        }

        // 判断每个 token 是 YYYYMMDD(8位) 还是 MMDD(4位)
        const parsed = combined.map(t => {
            const digits = t.replace(/\D/g, '');
            if (digits.length === 8) return { type: 'long', md: extractMD(digits) };
            if (digits.length === 4) return { type: 'short', md: extractMDShort(digits) };
            return null;
        }).filter(p => p !== null);

        if (parsed.length === 0) continue;

        if (parsed.length === 1) {
            if (parsed[0].md) allDates.push(parsed[0].md);
        } else {
            // 取前两个作为范围起止
            const startMD = parsed[0].md;
            const endMD = parsed[1].md;
            if (startMD && endMD) {
                const expanded = expandDateRange(startMD, endMD, year);
                allDates.push(...expanded);
            }
        }
    }
    return allDates;
}

// "20261001" 或 "2026-10-01" → "10-01"
function extractMD(dateStr) {
    const cleaned = dateStr.replace(/-/g, '');
    if (cleaned.length !== 8) return null;
    return cleaned.substring(4, 6) + '-' + cleaned.substring(6, 8);
}

// "1001" 或 "10-01" → "10-01"
function extractMDShort(dateStr) {
    const cleaned = dateStr.replace(/-/g, '');
    if (cleaned.length !== 4) return null;
    return cleaned.substring(0, 2) + '-' + cleaned.substring(2, 4);
}

// 展开日期范围: "10-01" to "10-07" → ['10-01','10-02',...,'10-07']
function expandDateRange(startMD, endMD, year) {
    const startDate = new Date(year, parseInt(startMD.split('-')[0]) - 1, parseInt(startMD.split('-')[1]));
    const endDate = new Date(year, parseInt(endMD.split('-')[0]) - 1, parseInt(endMD.split('-')[1]));
    if (endDate < startDate) return []; // 起止颠倒返回空
    const dates = [];
    const current = new Date(startDate);
    while (current <= endDate) {
        const mm = String(current.getMonth() + 1).padStart(2, '0');
        const dd = String(current.getDate()).padStart(2, '0');
        dates.push(mm + '-' + dd);
        current.setDate(current.getDate() + 1);
    }
    return dates;
}

// 自定义日历弹窗状态
let _holidayCalViewYear = null;
let _holidayCalViewMonth = null;
// 当前日历归属：'holiday' | 'work'（一张卡内有两个日期框）
let _holidayCalField = 'holiday';

// 打开日期选择器（自定义日历弹窗，定位到按钮水平右侧）
function openHolidayDatePicker(event, field) {
    if (event) event.stopPropagation();
    _holidayCalField = field === 'work' ? 'work' : 'holiday';
    const inputId = _holidayCalField === 'work'
        ? 'holiday-edit-work-range'
        : 'holiday-edit-holiday-range';
    const btn = document.getElementById('holiday-calendar-btn-' + _holidayCalField);
    if (!btn) return;

    // 移除已存在的弹窗
    closeHolidayCalendarPopup();

    // 初始化查看月份：优先用对应文本框中已有的日期，否则用今天
    if (_holidayCalViewYear === null) {
        const textInput = document.getElementById(inputId);
        const m = textInput && textInput.value.match(/(\d{2})(\d{2})/);
        if (m) {
            _holidayCalViewYear = holidayCurrentYear;
            _holidayCalViewMonth = parseInt(m[1], 10) - 1;
        } else {
            const today = new Date();
            _holidayCalViewYear = holidayCurrentYear;
            _holidayCalViewMonth = today.getMonth();
        }
    }

    const popup = document.createElement('div');
    popup.id = 'holiday-calendar-popup';
    popup.className = 'fixed z-50 bg-theme-secondary border border-theme rounded-lg shadow-xl p-3 w-64 text-sm';

    popup.innerHTML = `
        <div class="flex items-center justify-between mb-2">
            <button type="button" class="p-1 rounded hover:bg-theme-tertiary text-theme-secondary transition" data-nav="prev" title="上个月">
                <i class="fas fa-chevron-left text-xs"></i>
            </button>
            <span class="text-theme-primary font-medium" id="holiday-cal-title"></span>
            <button type="button" class="p-1 rounded hover:bg-theme-tertiary text-theme-secondary transition" data-nav="next" title="下个月">
                <i class="fas fa-chevron-right text-xs"></i>
            </button>
        </div>
        <div class="grid grid-cols-7 gap-0.5 text-center text-[11px] text-theme-muted mb-1">
            <span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span>
        </div>
        <div class="grid grid-cols-7 gap-0.5" id="holiday-cal-grid"></div>
        <div class="mt-2 pt-2 border-t border-theme flex items-center justify-between text-[11px] text-theme-muted">
            <span>点击日期追加</span>
            <button type="button" class="px-2 py-0.5 rounded hover:bg-theme-tertiary text-theme-secondary transition" data-action="today">今天</button>
        </div>
    `;
    document.body.appendChild(popup);

    // 绑定导航按钮
    popup.querySelector('[data-nav="prev"]').addEventListener('click', (e) => {
        e.stopPropagation();
        _holidayCalViewMonth--;
        if (_holidayCalViewMonth < 0) { _holidayCalViewMonth = 11; _holidayCalViewYear--; }
        renderHolidayCalendarGrid();
    });
    popup.querySelector('[data-nav="next"]').addEventListener('click', (e) => {
        e.stopPropagation();
        _holidayCalViewMonth++;
        if (_holidayCalViewMonth > 11) { _holidayCalViewMonth = 0; _holidayCalViewYear++; }
        renderHolidayCalendarGrid();
    });
    popup.querySelector('[data-action="today"]').addEventListener('click', (e) => {
        e.stopPropagation();
        const today = new Date();
        _holidayCalViewYear = today.getFullYear();
        _holidayCalViewMonth = today.getMonth();
        renderHolidayCalendarGrid();
    });

    // 定位到按钮水平右侧
    positionHolidayCalendarPopup(btn);
    renderHolidayCalendarGrid();

    // 点击外部关闭
    setTimeout(() => {
        document.addEventListener('click', closeHolidayCalendarOnOutside);
    }, 0);
}

// 定位弹窗到按钮水平右侧（右侧空间不足时回退到左侧）
function positionHolidayCalendarPopup(btn) {
    const popup = document.getElementById('holiday-calendar-popup');
    if (!popup) return;
    const rect = btn.getBoundingClientRect();
    const popupWidth = 256 + 24; // w-64 + padding
    const popupHeight = popup.offsetHeight || 280;
    const margin = 8;

    let left = rect.right + margin;
    if (left + popupWidth > window.innerWidth - 8) {
        left = rect.left - popupWidth - margin;
    }
    if (left < 8) left = Math.max(8, rect.right + margin);

    let top = rect.top;
    if (top + popupHeight > window.innerHeight - 8) {
        top = window.innerHeight - popupHeight - 8;
    }
    if (top < 8) top = 8;

    popup.style.left = left + 'px';
    popup.style.top = top + 'px';
}

// 渲染日历网格
function renderHolidayCalendarGrid() {
    const popup = document.getElementById('holiday-calendar-popup');
    if (!popup) return;
    const title = popup.querySelector('#holiday-cal-title');
    const grid = popup.querySelector('#holiday-cal-grid');
    if (!title || !grid) return;

    const y = _holidayCalViewYear;
    const m = _holidayCalViewMonth;
    title.textContent = `${y}年${m + 1}月`;

    const firstDay = new Date(y, m, 1).getDay(); // 0=周日
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const today = new Date();
    const isCurrentMonth = today.getFullYear() === y && today.getMonth() === m;

    grid.innerHTML = '';
    // 前置空白
    for (let i = 0; i < firstDay; i++) {
        const blank = document.createElement('span');
        grid.appendChild(blank);
    }
    // 日期格
    for (let d = 1; d <= daysInMonth; d++) {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.textContent = d;
        const isToday = isCurrentMonth && today.getDate() === d;
        cell.className = `py-1 rounded text-xs transition ${
            isToday
                ? 'bg-accent text-white font-semibold hover:bg-accent-hover'
                : 'text-theme-primary hover:bg-theme-tertiary'
        }`;
        cell.addEventListener('click', (e) => {
            e.stopPropagation();
            const mm = String(m + 1).padStart(2, '0');
            const dd = String(d).padStart(2, '0');
            applyHolidayDatePick(mm + dd);
            closeHolidayCalendarPopup();
        });
        grid.appendChild(cell);
    }
}

// 将选中的 MMDD 追加到当前归属的日期输入框（与弹窗提示「点击日期追加」一致）
function applyHolidayDatePick(mmdd) {
    const inputId = _holidayCalField === 'work'
        ? 'holiday-edit-work-range'
        : 'holiday-edit-holiday-range';
    const textInput = document.getElementById(inputId);
    if (!textInput) return;
    const currentText = textInput.value.trim();
    if (!currentText || currentText.endsWith('-') || currentText.endsWith(',') || currentText.endsWith('，') || currentText.endsWith(' ')) {
        textInput.value = currentText + mmdd;
    } else {
        textInput.value = currentText + ' , ' + mmdd;
    }
    textInput.focus();
}

// 点击外部关闭日历弹窗
function closeHolidayCalendarOnOutside(e) {
    const popup = document.getElementById('holiday-calendar-popup');
    const btn = document.getElementById('holiday-calendar-btn-' + (_holidayCalField === 'work' ? 'work' : 'holiday'));
    if (popup && !popup.contains(e.target) && e.target !== btn && (!btn || !btn.contains(e.target))) {
        closeHolidayCalendarPopup();
    }
}

// 关闭日历弹窗
function closeHolidayCalendarPopup() {
    const popup = document.getElementById('holiday-calendar-popup');
    if (popup) popup.remove();
    document.removeEventListener('click', closeHolidayCalendarOnOutside);
}

// ===== 操作函数 =====

// 双击卡片空白进入编辑；按钮等交互控件保留自身单击行为
function _onHolidayCardDblClick(event, groupKey, festival) {
    const t = event && event.target;
    if (t && t.closest && t.closest('button,a,input,textarea,select,[contenteditable]')) return;
    editCard(groupKey, festival);
}

// 开始编辑某张节日卡
function editCard(groupKey, festival) {
    _holidayExitSeq++;   // 使仍在播放的退场回调失效，避免覆盖新表单（同联系人）
    holidayEditing = { groupKey, festival, originalFestival: festival, isAdd: false };
    holidayDeleteConfirming = null;
    renderHolidayGroups();
}

// 开始添加假日（在指定分组内 / 末尾全局）
function addEntryInGroup(groupKey, defaultFestival) {
    _holidayExitSeq++;
    holidayEditing = { groupKey, festival: defaultFestival || '', originalFestival: '', isAdd: true };
    holidayDeleteConfirming = null;
    renderHolidayGroups();
    setTimeout(() => {
        const nameInput = document.getElementById('holiday-edit-name');
        if (nameInput) { nameInput.focus(); nameInput.select(); }
    }, 50);
}

// 取消编辑：先播退场，播完再重建 + 归位卡片显现
function cancelHolidayEdit() {
    const returning = holidayEditing && !holidayEditing.isAdd
        ? { groupKey: holidayEditing.groupKey, festival: holidayEditing.festival }
        : null;
    holidayEditing = null;
    holidayDeleteConfirming = null;
    _holidayFinishEdit(returning);
}

// 关闭编辑：编辑卡「从下到上擦除消失」，播完（或兜底）后才重建列表并让归位卡片显现。
// token 防止动画未播完时开启的新编辑被旧回调覆盖；reduced-motion / 无 form 时同步收尾。
function _holidayFinishEdit(returnKey) {
    const form = document.getElementById('holiday-edit-form');
    const seq = ++_holidayExitSeq;
    const finish = function () {
        if (seq !== _holidayExitSeq) return;
        renderHolidayGroups();
        _holidayPlayCardReturn(returnKey);
    };
    const reduce = (typeof matchMedia === 'function') && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!form || reduce) { finish(); return; }
    let done = false;
    const once = function (e) {
        if (e && e.target !== form) return;   // 忽略子元素动画冒泡
        if (done) return;
        done = true;
        form.removeEventListener('animationend', once);
        finish();
    };
    form.classList.add('holiday-form-exit');
    form.addEventListener('animationend', once);
    setTimeout(once, 320);   // 后台/无头环境 animationend 不触发时兜底
}

// 归位卡片「从下到上擦除显现」，与进场 holiday-form-reveal 对等
function _holidayPlayCardReturn(returnKey) {
    if (!returnKey) return;
    const cards = document.querySelectorAll('.holiday-card[data-holiday-festival]');
    for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        if (card.dataset.holidayFestival === returnKey.festival &&
            card.dataset.holidayGroupKey === returnKey.groupKey) {
            card.classList.add('holiday-card-return');
            setTimeout(function () { card.classList.remove('holiday-card-return'); }, 400);
            break;
        }
    }
}

// 保存节日卡（假期段 + 调休段一次写入）
function saveCard(groupKey, originalFestival, isAdd) {
    const nameInput = document.getElementById('holiday-edit-name');
    const holidayInput = document.getElementById('holiday-edit-holiday-range');
    const workInput = document.getElementById('holiday-edit-work-range');
    if (!nameInput || !holidayInput || !workInput) return;

    const name = nameInput.value.trim();
    if (!name) {
        showToast('请输入假日名称', 'warning');
        return;
    }

    const holidayText = holidayInput.value.trim();
    const workText = workInput.value.trim();
    if (!holidayText && !workText) {
        showToast('请至少填写假期或调休时间段', 'warning');
        return;
    }

    const newHolidayDates = holidayText ? parseDateRangeInput(holidayText, holidayCurrentYear) : [];
    const newWorkDates = workText ? parseDateRangeInput(workText, holidayCurrentYear) : [];
    if ((holidayText && newHolidayDates.length === 0) || (workText && newWorkDates.length === 0)) {
        showToast('日期格式应为 MMDD - MMDD，请重新输入', 'warning');
        return;
    }

    // 校验每个日期是否真实存在
    for (const md of [...newHolidayDates, ...newWorkDates]) {
        const [m, d] = md.split('-').map(Number);
        const testDate = new Date(holidayCurrentYear, m - 1, d);
        if (testDate.getMonth() + 1 !== m || testDate.getDate() !== d) {
            showToast(`请输入合法的日期（${md} 不存在）`, 'warning');
            return;
        }
    }

    // 同一天不能既是假期又是调休
    const both = newHolidayDates.filter(md => newWorkDates.includes(md));
    if (both.length > 0) {
        showToast(`日期冲突：${both[0]} 不能同时是假期和调休`, 'error');
        return;
    }

    // 名称归一：调休后缀只存在于 workdays 的存储名中
    const baseName = name.endsWith('调休') ? name.slice(0, -2) : name;
    if (!baseName) {
        showToast('请输入假日名称', 'warning');
        return;
    }
    const storedWorkName = baseName + '调休';

    const yearStr = String(holidayCurrentYear);
    if (!holidayData[yearStr]) holidayData[yearStr] = { holidays: {}, workdays: {} };
    if (!holidayData[yearStr].holidays) holidayData[yearStr].holidays = {};
    if (!holidayData[yearStr].workdays) holidayData[yearStr].workdays = {};
    const holidaysObj = holidayData[yearStr].holidays;
    const workdaysObj = holidayData[yearStr].workdays;

    // 编辑态：收集原名下的两类日期（改名时用于迁走旧记录）
    const originalHolidayDates = isAdd ? [] : getHolidayEntriesForFestival(yearStr, 'holiday', originalFestival);
    const originalWorkDates = isAdd ? [] : getHolidayEntriesForFestival(yearStr, 'work', originalFestival);
    const originalHolidaySet = new Set(originalHolidayDates);
    const originalWorkSet = new Set(originalWorkDates);

    // 冲突检测：跨类型 + 同类型不同节日；自身原有日期放行
    const conflicts = [];
    for (const md of newHolidayDates) {
        if (originalHolidaySet.has(md)) continue;
        if (workdaysObj[md] && !originalWorkSet.has(md)) {
            conflicts.push(`${md} 已设为调休`);
            continue;
        }
        const existing = holidaysObj[md];
        if (existing) {
            const existingFestival = existing.endsWith('调休') ? existing.slice(0, -2) : existing;
            if (existingFestival !== baseName) conflicts.push(`${md} 已设为${existing}`);
        }
    }
    for (const md of newWorkDates) {
        if (originalWorkSet.has(md)) continue;
        if (holidaysObj[md] && !originalHolidaySet.has(md)) {
            conflicts.push(`${md} 已设为假期`);
            continue;
        }
        const existing = workdaysObj[md];
        if (existing) {
            const existingFestival = existing.endsWith('调休') ? existing.slice(0, -2) : existing;
            if (existingFestival !== baseName) conflicts.push(`${md} 已设为${existing}`);
        }
    }
    if (conflicts.length > 0) {
        showToast('日期冲突：' + conflicts[0], 'error');
        return;
    }

    // 先移除原有两类日期（支持改名与清空某一段），再写入新日期
    for (const md of originalHolidayDates) delete holidaysObj[md];
    for (const md of originalWorkDates) delete workdaysObj[md];
    for (const md of newHolidayDates) holidaysObj[md] = baseName;
    for (const md of newWorkDates) workdaysObj[md] = storedWorkName;

    if (saveHolidayData(holidayData)) {
        const newGroupKey = STANDARD_FESTIVALS.includes(baseName) ? baseName : '其他';
        const returning = isAdd ? null : { groupKey: newGroupKey, festival: baseName };
        holidayEditing = null;
        holidayDeleteConfirming = null;
        _holidayFinishEdit(returning);
        showToast('已保存节假日', 'success');
    }
}

// 获取某节日+类型的所有日期
function getHolidayEntriesForFestival(yearStr, type, festival) {
    const sourceObj = type === 'holiday'
        ? (holidayData[yearStr]?.holidays || {})
        : (holidayData[yearStr]?.workdays || {});
    const dates = [];
    for (const [md, name] of Object.entries(sourceObj)) {
        const entryFestival = (type === 'work' && name.endsWith('调休')) ? name.slice(0, -2) : name;
        if (entryFestival === festival) {
            dates.push(md);
        }
    }
    return dates;
}

// 删除整卡（内联二次确认）：同时删除该节日的假期与调休日期
function deleteCard(groupKey, festival) {
    const confirmKey = { groupKey, festival };

    if (!holidayDeleteConfirming ||
        holidayDeleteConfirming.groupKey !== groupKey ||
        holidayDeleteConfirming.festival !== festival) {
        holidayDeleteConfirming = confirmKey;
        renderHolidayGroups();
        if (holidayDeleteTimer) clearTimeout(holidayDeleteTimer);
        holidayDeleteTimer = setTimeout(() => {
            holidayDeleteConfirming = null;
            renderHolidayGroups();
        }, 3000);
        return;
    }

    // 确认删除：假期 + 调休一起清掉
    const yearStr = String(holidayCurrentYear);
    if (!holidayData[yearStr]) return;
    const holidaysObj = holidayData[yearStr].holidays || {};
    const workdaysObj = holidayData[yearStr].workdays || {};
    const holidayDates = getHolidayEntriesForFestival(yearStr, 'holiday', festival);
    const workDates = getHolidayEntriesForFestival(yearStr, 'work', festival);
    if (holidayDates.length === 0 && workDates.length === 0) return;

    for (const md of holidayDates) delete holidaysObj[md];
    for (const md of workDates) delete workdaysObj[md];

    if (saveHolidayData(holidayData)) {
        holidayDeleteConfirming = null;
        if (holidayDeleteTimer) {
            clearTimeout(holidayDeleteTimer);
            holidayDeleteTimer = null;
        }
        renderHolidayGroups();
        showToast('已删除节假日', 'success');
    }
}

// 导出 JSON
function exportHolidayJSON() {
    const dataStr = JSON.stringify(holidayData, null, 4);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const now = new Date();
    const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = `holidays_data_${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('已导出节假日', 'success');
}


// 处理导入文件
function handleHolidayImport(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const data = JSON.parse(e.target.result);

            let valid = false;
            for (const key of Object.keys(data)) {
                if (data[key] && (data[key].holidays || data[key].workdays)) {
                    valid = true;
                    break;
                }
            }
            if (!valid) {
                showToast('文件格式不正确：需要包含年份、节假日与调休日', 'warning');
                return;
            }

            showConfirmToast(
                '导入方式：确认=合并所有年份，取消=覆盖所有数据',
                () => {
                    for (const [year, yearData] of Object.entries(data)) {
                        if (year.startsWith('_')) continue;
                        if (!holidayData[year]) {
                            holidayData[year] = { holidays: {}, workdays: {} };
                        }
                        if (yearData.holidays) {
                            if (!holidayData[year].holidays) holidayData[year].holidays = {};
                            Object.assign(holidayData[year].holidays, yearData.holidays);
                        }
                        if (yearData.workdays) {
                            if (!holidayData[year].workdays) holidayData[year].workdays = {};
                            Object.assign(holidayData[year].workdays, yearData.workdays);
                        }
                    }
                    saveHolidayData(holidayData);
                    renderHolidayGroups();
                    showToast('已导入节假日（合并）', 'success');
                },
                () => {
                    showConfirmToast(
                        '覆盖将删除所有现有数据，确定继续？',
                        () => {
                            const newData = {};
                            for (const [year, yearData] of Object.entries(data)) {
                                if (year.startsWith('_')) continue;
                                newData[year] = {
                                    holidays: yearData.holidays || {},
                                    workdays: yearData.workdays || {}
                                };
                            }
                            holidayData = newData;
                            saveHolidayData(holidayData);
                            renderHolidayGroups();
                            showToast('已导入节假日（覆盖）', 'success');
                        },
                        () => {
                            showToast('已取消导入', 'info');
                        }
                    );
                }
            );
        } catch (error) {
            showToast('文件格式不正确：需要包含年份、节假日与调休日', 'warning');
        }
    };
    reader.readAsText(file);
}

// ==================== 工作日模式（双休/单休/大小周/自定义周期） ====================
// 判定中枢在 data.js:isWorkday()（holidayData 恒优先 → 模式推导）；本节仅负责设置页 UI。
// 模式休息日不属于调休范围：不会出现在月视图「班/休」标记中，仅影响工作日计算与休息日底纹。

const WORKDAY_WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

// 模式切换的「编辑中」状态：选了自定义周期但参数不完整时不落盘，
// 仅保持下拉框与编辑区展示该模式；参数补全后才真正保存生效。
let _workdayPendingType = null;

function _workdayCustomComplete(c) {
    const cc = (c && typeof c === 'object') ? c : {};
    const n = parseInt(cc.n, 10);
    const mm = parseInt(cc.m, 10);
    return n >= 1 && n <= 31 && mm >= 1 && mm <= 31 &&
        !!(typeof cc.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cc.startDate));
}

function renderWorkdaySubSettings(resetPending) {
    if (resetPending) _workdayPendingType = null;
    const sel = document.getElementById('workday-mode-select');
    const wrap = document.getElementById('workday-sub-settings');
    if (!sel || !wrap) return;
    const m = (typeof getWorkdayMode === 'function') ? getWorkdayMode() : { type: 'double' };
    const savedType = (m && m.type) ? m.type : 'double';
    const type = _workdayPendingType || savedType;
    sel.value = ['double', 'single', 'alternating', 'custom'].indexOf(type) !== -1 ? type : 'double';
    // 同步分段控件选中态（隐藏 input 值被程序改写时，按钮高亮需跟随）
    const modeSeg = document.querySelector('.seg[data-seg-for="workday-mode-select"]');
    if (modeSeg) {
        modeSeg.querySelectorAll('button').forEach(function (b) {
            b.classList.toggle('seg-active', b.dataset.value === sel.value);
        });
    }
    if (type === 'double') {
        wrap.innerHTML = '';
        wrap.style.display = 'none';
        return;
    }
    wrap.style.display = '';
    // 星期胶囊排布跟随设置项「周开始于」（monday → 一二三四五六日；sunday → 日一二三四五六）
    const wsStart = (settings.weekStart === 'sunday') ? 0 : 1;
    const weekOrder = [];
    for (let i = 0; i < 7; i++) weekOrder.push((wsStart + i) % 7);
    const restDayPills = (current, titlePrefix) => weekOrder.map(i =>
        `<button class="workday-pill ${i === current ? 'workday-pill-on' : ''}" onclick="onWorkdayRestDayChange(${i})" title="${titlePrefix}每周${WORKDAY_WEEKDAY_LABELS[i]}休息">${WORKDAY_WEEKDAY_LABELS[i]}</button>`
    ).join('');
    if (type === 'single') {
        wrap.innerHTML =
            '<div class="workday-sub-row"><span class="workday-sub-label">休息日</span>' +
            '<div class="workday-pill-group">' + restDayPills(m.restDay || 0, '') + '</div></div>';
    } else if (type === 'alternating') {
        // 大小周高亮随当前日期实时推算（isBigWeek(new Date())），跨周后自动落到正确档位
        const big = (typeof isBigWeek === 'function') ? isBigWeek(new Date()) : null;
        const rd = (Number.isInteger(m.restDay) && m.restDay >= 0 && m.restDay <= 6) ? m.restDay : 0;
        const prevLab = WORKDAY_WEEKDAY_LABELS[(rd + 6) % 7];
        wrap.innerHTML =
            '<div class="workday-sub-row"><span class="workday-sub-label">本周</span>' +
            '<div class="workday-pill-group">' +
            `<button class="workday-pill ${big === true ? 'workday-pill-on' : ''}" onclick="onWorkdayBigSmallChange(true)" title="把本周记为大周（锚点周）">大周</button>` +
            `<button class="workday-pill ${big === false ? 'workday-pill-on' : ''}" onclick="onWorkdayBigSmallChange(false)" title="把本周记为小周（锚点周）">小周</button>` +
            '</div></div>' +
            '<div class="workday-sub-row"><span class="workday-sub-label">休息日</span>' +
            '<div class="workday-pill-group">' + restDayPills(rd, '小周') + '</div></div>' +
            `<div class="workday-sub-hint">小周休周${WORKDAY_WEEKDAY_LABELS[rd]}；大周休周${prevLab}、周${WORKDAY_WEEKDAY_LABELS[rd]}</div>`;
    } else if (type === 'custom') {
        const c = (m.custom && typeof m.custom === 'object') ? m.custom : { n: '', m: '', startDate: '' };
        wrap.innerHTML =
            '<div class="workday-sub-row"><span class="workday-sub-label">周期</span>' +
            '<span class="workday-sub-text">上</span>' +
            `<input type="number" min="1" max="31" class="workday-num-input" id="workday-custom-n" value="${parseInt(c.n, 10) || ''}" onchange="onWorkdayCustomChange()">` +
            '<span class="workday-sub-text">天 休</span>' +
            `<input type="number" min="1" max="31" class="workday-num-input" id="workday-custom-m" value="${parseInt(c.m, 10) || ''}" onchange="onWorkdayCustomChange()">` +
            '<span class="workday-sub-text">天</span>' +
            '<span class="workday-sub-label workday-sub-gap">周期开启日期</span>' +
            `<input type="date" class="workday-date-input" id="workday-custom-start" value="${c.startDate || ''}" onchange="onWorkdayCustomChange()">` +
            '</div>' +
            '<div class="workday-sub-hint" id="workday-custom-hint"></div>';
        updateWorkdayCustomHint(c);
    }
}

// 自定义周期提示行：随 N/M/开启日期实时变化（如「从2026年2月2日起上3天班、休息2天」）
function updateWorkdayCustomHint(c) {
    const hint = document.getElementById('workday-custom-hint');
    if (!hint) return;
    const cc = (c && typeof c === 'object') ? c : {};
    const n = parseInt(cc.n, 10);
    const mm = parseInt(cc.m, 10);
    const startOk = typeof cc.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cc.startDate);
    if (n >= 1 && mm >= 1 && startOk) {
        const d = new Date(cc.startDate + 'T00:00:00');
        hint.textContent = '从' + d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日起上' + n + '天班、休息' + mm + '天';
    } else if (n >= 1 && mm >= 1) {
        hint.textContent = '从开启日期起上' + n + '天班、休息' + mm + '天；请选择周期开启日期，未指定前该模式暂不生效';
    } else {
        hint.textContent = '从开启日期起上 N 天班、休息 M 天；未指定开启日期前该模式暂不生效';
    }
}

// 切换模式：保留既有参数；首次切到大小周时把当前周记为大周锚点（可在胶囊中改标）。
// 自定义周期参数不完整时不落盘（保持原生效模式），仅进入编辑态；
// 完整性校验与生效统一在「保存设置」（saveSettings）时进行，切换当下不弹错误提示。
function onWorkdayModeChange(val) {
    const m = (typeof getWorkdayMode === 'function') ? getWorkdayMode() : null;
    const prev = (m && typeof m === 'object') ? m : {};
    if (val === 'custom') {
        const c = (prev.custom && typeof prev.custom === 'object') ? prev.custom : { n: '', m: '', startDate: '' };
        if (!_workdayCustomComplete(c)) {
            // 参数不完整：不保存、不提示，仅展开编辑态（编辑区提示行会引导填写）
            _workdayPendingType = 'custom';
            renderWorkdaySubSettings();
            return;
        }
    }
    _workdayPendingType = null;
    const next = {
        type: ['double', 'single', 'alternating', 'custom'].indexOf(val) !== -1 ? val : 'double',
        restDay: (Number.isInteger(prev.restDay) && prev.restDay >= 0 && prev.restDay <= 6) ? prev.restDay : 0,
        anchorDate: prev.anchorDate || '',
        custom: (prev.custom && typeof prev.custom === 'object')
            ? { n: prev.custom.n, m: prev.custom.m, startDate: prev.custom.startDate || '' }
            : { n: '', m: '', startDate: '' }
    };
    if (next.type === 'alternating' && !next.anchorDate) {
        const wsMonday = settings.weekStart === 'monday';
        next.anchorDate = formatDate(getWeekStartDate(new Date(), wsMonday));
    }
    saveWorkdayMode(next);
    renderWorkdaySubSettings();
}

function onWorkdayRestDayChange(day) {
    const m = (typeof getWorkdayMode === 'function') ? getWorkdayMode() : { type: 'double' };
    saveWorkdayMode(Object.assign({}, m, { restDay: day }));
    renderWorkdaySubSettings();
}

// 大小周锚点：锚点周恒记为「大周」。点「本周是大周」→ 锚点=本周；点「本周是小周」→ 锚点=下周
// （下周为大周 ⇔ 本周为小周）。奇偶关系稳定，不会随时间漂移；面板高亮每次打开按当天重新推算。
function onWorkdayBigSmallChange(isBig) {
    const m = (typeof getWorkdayMode === 'function') ? getWorkdayMode() : { type: 'alternating' };
    const wsMonday = settings.weekStart === 'monday';
    const thisWeek = getWeekStartDate(new Date(), wsMonday);
    if (!isBig) thisWeek.setDate(thisWeek.getDate() + 7);
    saveWorkdayMode(Object.assign({}, m, { anchorDate: formatDate(thisWeek) }));
    renderWorkdaySubSettings();
}

// 自定义周期：N/M 校验（1–31 整数，非法回退原值并提示）。
// 此处仅暂存参数（生效模式不变）；完整性与生效统一在「保存设置」时校验处理。
function onWorkdayCustomChange() {
    const m = (typeof getWorkdayMode === 'function') ? getWorkdayMode() : { type: 'double' };
    const prevC = (m.custom && typeof m.custom === 'object') ? m.custom : { n: '', m: '', startDate: '' };
    const nEl = document.getElementById('workday-custom-n');
    const mEl = document.getElementById('workday-custom-m');
    const sEl = document.getElementById('workday-custom-start');
    if (!nEl || !mEl || !sEl) return;
    const readNum = (el, prev) => {
        const v = parseInt(el.value, 10);
        if (v >= 1 && v <= 31) return v;
        if (el.value !== '') showToast('天数需为 1–31 的整数', 'warning');
        const fallback = (prev >= 1 && prev <= 31) ? prev : '';
        el.value = fallback;
        return fallback;
    };
    const n = readNum(nEl, parseInt(prevC.n, 10));
    const mm = readNum(mEl, parseInt(prevC.m, 10));
    const startDate = (sEl.value && /^\d{4}-\d{2}-\d{2}$/.test(sEl.value)) ? sEl.value : '';
    const custom = { n: n || '', m: mm || '', startDate };
    saveWorkdayMode(Object.assign({}, m, { custom }));
    updateWorkdayCustomHint(custom);
}
