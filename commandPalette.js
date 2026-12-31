// ==================== 命令面板 & NLP 快速添加 (FR-27 / FR-28) ====================

let _commandPaletteOpen = false;
let _commandPaletteDebounceTimer = null;

// —— 候选面板状态（仿输入法候选词：~ 触发清单候选、# 触发标签候选）——
let _cpCandidates = null; // { type:'list'|'tag', prefix:'~'|'#', start, end, query, items:[{name,color,selected,isCurrent}], activeIndex, virtual }
let _cpDelToken = null;   // 已武装的识别块（双退格整删用）：{ start, text }
let _cpDismissed = null;  // 候选粘性静默记忆（双段 Esc 第一段写入）：{ start, queryLength }；
                          // 同一触发符位置继续输入（query 未缩短）不再弹出，退格缩短/移动光标即失效
let _cpEscDown = false;   // 本次 Esc 按键已被候选消费（keyup 前持续生效）：防止同一次按键的
                          // 自动重复或重复 keydown 把「摆脱候选」放大成「关闭整个面板」
let _cpDraft = null;      // 未完成草稿：误触遮罩空白关闭面板时保留（文本+光标），下次呼出恢复；
                          // Esc 关闭 / Enter 创建成功后清空（主动放弃 / 已消费）
let _cpPresetMention = null; // FR-10「给 TA 新建任务」预置提及：{ personId, text }；
                             // 仅建任务入口透传，创建时并入 notes，关闭面板即丢弃（不影响 NLP 解析）

// ==================== 模糊时间偏好配置 ====================
// 时段词：word=触发词, key=settings.commandTimePrefs 字段名, min/max=可调区间(分钟,硬约束),
//         defaultMin=旧数据缺失该字段时的兜底默认值。
// 已过处理：当天该偏好时间已过 → 同日区间内取当前时刻之后下一个 30 分钟槽点；区间全过 → 次日偏好值。
// 冲突检测：按 30 分钟步长检测同日同时分任务，区间上限仍冲突 → 回偏好起点允许冲突(标记 conflict)。
// ⚠️ max=1440 表示「24:00」——它是区间右端点的文案边界，不是可放置时刻：
//    时刻 1440 会回绕到次日 00:00，故实际可放置/可选的最大分钟数取 min(max, 1439)（见 resolveFuzzyTimeConflict / openFuzzyTimePicker）。
const FUZZY_TIME_WORDS = [
    // aliases：同一时段的其它常见说法，共用该时段的偏好时间（不新增设置项）
    { word: '上午', aliases: ['早上', '早晨', '清晨'], key: 'morning',   min: 360,  max: 720,  defaultMin: 540  },  // 6:00–12:00
    { word: '中午', key: 'noon',      min: 690,  max: 810,  defaultMin: 720  },  // 11:30–13:30
    { word: '下午', key: 'afternoon', min: 720,  max: 1080, defaultMin: 900  }, // 12:00–18:00
    { word: '晚上', aliases: ['傍晚', '夜里'], key: 'evening',   min: 1080, max: 1440, defaultMin: 1140 }  // 18:00–24:00
];
// 相对时间词：now + settings.commandTimePrefs.laterMinutes（仅当未识别到任何日期/时间时生效）
const FUZZY_RELATIVE_WORDS = ['稍后', '等等', '一会儿'];
// 顺延/冲突步长（分钟）
const FUZZY_TIME_STEP = 30;

// ==================== 命令面板 UI ====================

function openCommandPalette() {
    if (_commandPaletteOpen) return;
    _commandPaletteOpen = true;

    // 移除已有面板
    const existing = document.getElementById('command-palette-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'command-palette-overlay';
    // 顶部预留候选面板的悬浮空间（max 保证小屏也有足够留白），候选面板出现时不推动输入框
    overlay.className = 'fixed inset-0 z-50 flex items-start justify-center pt-[max(15vh,168px)]';
    overlay.style.background = 'rgba(0,0,0,0.45)';
    overlay.style.backdropFilter = 'blur(4px)';
    overlay.onclick = function(e) {
        if (e.target !== overlay) return;
        // 候选面板打开：点击遮罩仅摆脱候选（粘性静默），面板保持可继续编辑；
        // 再次点击遮罩才关闭整个面板，与双段 Esc 口径一致
        if (_cpCandidates) {
            dismissCommandPaletteCandidates();
            const inp = document.getElementById('command-palette-input');
            if (inp) inp.focus(); // 遮罩点击会让输入框失焦，重新聚焦保证摆脱后无缝继续输入
            return;
        }
        // 误触遮罩空白：关闭但保留草稿（下次呼出恢复输入到一半的文本）
        closeCommandPalette(true);
    };

    const palette = document.createElement('div');
    palette.id = 'command-palette';
    // relative 作为候选浮层的定位容器；子元素均为透明背景，无需 overflow-hidden 裁圆角
    palette.className = 'w-full max-w-xl bg-theme-secondary rounded-2xl shadow-2xl border border-theme relative';
    palette.style.animation = 'fadeIn 0.15s ease-out';
    palette.innerHTML = `
        <div id="command-palette-candidates" class="hidden absolute bottom-full inset-x-0 mb-2 bg-theme-secondary rounded-xl border border-theme"></div>
        <div class="flex items-center gap-3 px-5 py-4 border-b border-theme">
            <i class="fas fa-terminal text-theme-secondary"></i>
            <input id="command-palette-input" type="text"
                   class="flex-1 bg-transparent outline-none text-theme-primary text-base"
                   placeholder="准备做什么？"
                   autocomplete="off" spellcheck="false">
        </div>
        <div id="command-palette-results" class="max-h-72 overflow-y-auto"></div>
        <div id="command-palette-hint" class="px-5 py-3 text-xs text-theme-secondary border-t border-theme flex items-center gap-4">
            <div class="flex items-start gap-4 flex-shrink-0">
                <span class="flex flex-col items-center gap-1">
                    <kbd class="px-1 py-0.5 bg-theme-tertiary text-theme-muted rounded text-[10px]">Enter</kbd>
                    <span id="cmd-hint-enter">新建任务</span>
                </span>
                <span class="flex flex-col items-center gap-1">
                    <kbd class="px-1 py-0.5 bg-theme-tertiary text-theme-muted rounded text-[10px]">Esc</kbd>
                    <span>关闭面板</span>
                </span>
            </div>
            <div class="ml-auto min-w-0 flex flex-col items-end gap-1 text-right">
                <span id="cmd-hint-default"><span class="flex flex-col items-end gap-1">
                    <span>~清单 · #标签 · @联系人 · !优先级 · |详情</span>
                    <span>${_cmdHintChip('select', '/select 批量管理')} · ${_cmdHintChip('s', '/s 搜索')} · ${_cmdHintChip('*', '* 从任务模板添加任务')}</span>
                </span></span>
                <span id="cmd-hint-search" class="hidden"><span class="flex flex-col items-end gap-1">
                    <span>搜索筛选：~清单 · #标签 · is:已完成/未完成/今天/逾期/无日期/有附件</span>
                    <span>${_cmdHintChip('select', '/select 批量管理')} · Ctrl/⌘+点击结果 = 关面板并进入编辑</span>
                </span></span>
            </div>
        </div>
    `;

    overlay.appendChild(palette);
    document.body.appendChild(overlay);

    // 每次打开都是全新 DOM，候选/双退格/静默状态一并复位
    _cpCandidates = null;
    _cpDelToken = null;
    _cpDismissed = null;
    _cpEscDown = false;

    const input = document.getElementById('command-palette-input');
    input.focus();

    // 脏则重建（C8-1）：数据变更经 saveData 统一置脏，不脏直接复用，避免每次打开全量重建
    if (typeof ensureSearchIndex === 'function') ensureSearchIndex();

    input.addEventListener('keydown', handleCommandPaletteKeydown);
    input.addEventListener('input', handleCommandPaletteInput);
    input.addEventListener('blur', function () { _cpEscDown = false; });
    // 纯光标移动（方向键/鼠标点击）不触发 input 事件，需单独同步候选状态
    input.addEventListener('keyup', handleCommandPaletteKeyup);
    input.addEventListener('mouseup', handleCommandPaletteMouseUp);
    // IME 组字结束兜底刷新（Chrome 最后一次 input 在 compositionend 之前，组字期间
    // 光标位置可能尚未稳定，结束时以最终光标位置再同步一次；操作幂等无副作用）
    input.addEventListener('compositionend', handleCommandPaletteCompositionEnd);

    // 恢复上次未完成的草稿（误触遮罩空白关闭时保留）：文本 + 光标位置一并还原，
    // 并走一遍 input 流程刷新候选面板 / 搜索结果 / 创建预览（/s 草稿同样可恢复）
    if (_cpDraft) {
        input.value = _cpDraft.text;
        const s = Math.min(_cpDraft.start, _cpDraft.text.length);
        const end = Math.min(_cpDraft.end, _cpDraft.text.length);
        input.setSelectionRange(s, end);
        handleCommandPaletteInput({});
    } else {
        // 空面板打开即展示首页（搜索历史），不必等一次输入事件
        handleCommandPaletteInput({});
    }
}

function closeCommandPalette(keepDraft) {
    _commandPaletteOpen = false;
    _cpPresetMention = null; // 预置提及随面板关闭丢弃（取消创建不产生任务）
    // keepDraft=true（误触遮罩空白）：保留当前输入为草稿；否则（Esc / 创建成功 / 移动端返回）清空
    const draftInput = document.getElementById('command-palette-input');
    _cpDraft = (keepDraft && draftInput && draftInput.value)
        ? { text: draftInput.value, start: draftInput.selectionStart, end: draftInput.selectionEnd }
        : null;
    _cpCandidates = null;
    _cpDelToken = null;
    _cpDismissed = null;
    _cpEscDown = false;
    if (_commandPaletteDebounceTimer) {
        clearTimeout(_commandPaletteDebounceTimer);
        _commandPaletteDebounceTimer = null;
    }
    // 关闭命令面板时，同步关闭模态浮层模式的任务详情
    if (typeof _taskDetailModalMode !== 'undefined' && _taskDetailModalMode) {
        closeTaskDetailPanel();
    }
    const overlay = document.getElementById('command-palette-overlay');
    if (overlay) {
        overlay.style.animation = 'fadeOut 0.1s ease-in';
        setTimeout(() => {
            overlay.remove();
            if (typeof _setupTaskTemplateDetailFit === 'function') _setupTaskTemplateDetailFit();
        }, 100);
    }
}

// 关闭命令面板但保留任务详情：仅用于「搜索打开详情」的浮层模式。
// 与 closeCommandPalette 的区别是**不走 closeTaskDetailPanel** —— 只把详情从 fixed 浮层
// 还原成常规右栏（不触发保存/关闭动画/移动端返回层），用户可继续在普通界面编辑。
function closeCommandPaletteKeepDetail() {
    _commandPaletteOpen = false;
    _cpPresetMention = null;
    _cpDraft = null; // 主动关闭，不保留草稿
    _cpCandidates = null;
    _cpDelToken = null;
    _cpDismissed = null;
    _cpEscDown = false;
    if (_commandPaletteDebounceTimer) {
        clearTimeout(_commandPaletteDebounceTimer);
        _commandPaletteDebounceTimer = null;
    }
    if (typeof exitTaskDetailModalKeepOpen === 'function') exitTaskDetailModalKeepOpen();
    const overlay = document.getElementById('command-palette-overlay');
    if (overlay) {
        overlay.style.animation = 'fadeOut 0.1s ease-in';
        setTimeout(() => {
            overlay.remove();
            if (typeof _setupTaskTemplateDetailFit === 'function') _setupTaskTemplateDetailFit();
        }, 100);
    }
}

function handleCommandPaletteKeydown(e) {
    // IME 组字中的按键不进入面板逻辑（Enter=上屏候选、Esc=取消组字），
    // 避免拼音选字时把半截拼音直接建成任务
    if (e.isComposing) return;

    const input = document.getElementById('command-palette-input');

    // 非 Esc 按键：复位 Esc 消费标记（防止 keyup 丢失时永久吞 Esc）
    if (e.key !== 'Escape' && _cpEscDown) _cpEscDown = false;

    if (e.key === 'Escape') {
        e.preventDefault();
        // 双段 Esc：候选面板打开时第一次仅摆脱候选（粘性静默，输入保留），
        // 第二次 Esc 才关闭整个命令面板（与 /s 搜索模式的两段式 Esc 口径一致）
        if (_cpCandidates) {
            e.stopPropagation();
            dismissCommandPaletteCandidates();
            _cpEscDown = true; // 本次 Esc 按键已消费，重复 keydown 继续吞掉
            return;
        }
        // Esc 连击/按键重复保护：同一次 Esc 按键（含自动重复）在候选关闭后继续吞掉，
        // 不关闭整个面板
        if (e.repeat || _cpEscDown) { e.stopPropagation(); return; }
        // 搜索结果已在右侧浮层模式打开详情：一次 Esc 关闭命令面板并保留详情，
        // 直接落回普通编辑界面（不再走「先清空查询词」那一段）
        if (typeof _taskDetailModalMode !== 'undefined' && _taskDetailModalMode) {
            closeCommandPaletteKeepDetail();
            return;
        }
        // FR-08-3：/s 搜索模式已有查询词时，第一次 Esc 仅清空查询词回到 /s 提示态
        // （注意必须匹配 '/s ' 前缀而非 startsWith('/s')，否则 /settings 之类输入会被误判）
        const v = input.value;
        if (v.startsWith('/s ') && v.slice(3).trim() !== '') {
            input.value = '/s ';
            input.focus();
            _resetSearchLazyState();
            handleCommandPaletteInput({});
            return;
        }
        closeCommandPalette();
        return;
    }

    // 候选面板激活：↑↓ 在候选间移动；Tab 确认当前高亮候选
    if (_cpCandidates) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (_cpCandidates.items.length > 0) {
                e.preventDefault();
                const n = _cpCandidates.items.length;
                _cpCandidates.activeIndex = (_cpCandidates.activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
                renderCommandPaletteCandidates();
            }
            return;
        }
        // Ctrl/⌘+Enter 确认联系人候选（与详情栏统一；Enter 仍为创建任务）
        if (_cpCandidates.type === 'person' && e.key === 'Enter'
            && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            if (_cpCandidates.items.length > 0) applyCommandPaletteCandidate(_cpCandidates.activeIndex);
            return;
        }
        // Tab 确认候选：Tab 不经过输入法（IME）处理，preventDefault 可 100% 拦截默认行为，
        // 天然无「确认字符被上屏」问题（此前 · 键由 IME 产出，keydown 拦不住、码点随输入法而异）
        if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
            e.preventDefault(); // 阻止焦点移出输入框（含 Shift+Tab 逆向导航）
            if (e.shiftKey) {
                // Shift+Tab：高亮上移（与 ↑ 等价的逆向导航，仿终端 Tab 补全习惯）
                if (_cpCandidates.items.length > 0) {
                    const n = _cpCandidates.items.length;
                    _cpCandidates.activeIndex = (_cpCandidates.activeIndex - 1 + n) % n;
                    renderCommandPaletteCandidates();
                }
            } else if (_cpCandidates.items.length > 0) {
                applyCommandPaletteCandidate(_cpCandidates.activeIndex);
            }
            return;
        }
    }

    // FR-08-3 键盘全导航：/s 搜索模式下 ↑↓ 在结果间移动高亮（候选面板激活时上方分支已 return）
    const _vRaw = input.value;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && (_vRaw.startsWith('/s ') || _vRaw.trim() === '/s')) {
        if (_lastSearchResults.length > 0) {
            e.preventDefault();
            const n = _lastSearchResults.length;
            if (_searchActiveIndex === -1) _searchActiveIndex = e.key === 'ArrowDown' ? 0 : n - 1;
            else _searchActiveIndex = (_searchActiveIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
            _updateSearchActiveHighlight();
        }
        return;
    }

    // 双退格整删：针对已识别信息（!优先级 / ~清单 / #标签 / 日期时间文字）。
    // 第一次退格删掉块尾空格（默认行为，同时武装该块），第二次退格整块删除；
    // 删完自动武装前一个识别块，可连续逐个撤销
    if (e.key === 'Backspace') {
        const v = input.value;
        const pos = input.selectionStart;
        if (input.selectionStart !== input.selectionEnd) {
            _cpDelToken = null; // 有选区：普通删除
        } else {
            const t = _cpDelToken;
            // ① 光标停在已武装块尾（尾随空格已被上一次退格删除）→ 整删该块
            //    只删块本身、保留块前分隔空格：链式删除时每个识别块固定消耗两次退格
            //    （第一次删尾随空格、第二次整删），与前一块的删除互不干扰
            if (t && pos === t.start + t.text.length && v.startsWith(t.text, t.start) && v.charAt(pos) !== ' ') {
                e.preventDefault();
                input.value = v.slice(0, t.start) + v.slice(t.start + t.text.length);
                input.setSelectionRange(t.start, t.start);
                _cpDelToken = null;
                armPreviousCommandPaletteToken();
                updateCommandPaletteCandidates();
                renderCommandPalettePreview();
                return;
            }
            // ② 光标前是空格：放行默认删空格，同时武装空格前的识别块（下一次退格整删）
            if (pos > 0 && v.charAt(pos - 1) === ' ') {
                const chunk = findCommandPaletteChunkEndingAt(v, pos - 1);
                _cpDelToken = chunk ? { start: chunk.start, text: v.slice(chunk.start, pos - 1) } : null;
            } else {
                // ③ 其他位置：普通逐字删除
                _cpDelToken = null;
            }
        }
    }

    if (e.key === 'Enter') {
        e.preventDefault();
        executeCommandPalette();
    }
}

function handleCommandPaletteInput(e) {
    // 注意：这里不能按 isComposing 提前返回——Chrome 中 IME 提交文本的最后一次
    // input 事件发生在 compositionend 之前且 isComposing=true，提前返回会完全错过
    // IME 提交（表现为：输入法打出的 ~ / # / 中文不触发候选与预览，而退格等
    // 非组字操作一切正常）。组字过程中的 input 事件照常处理：候选随组字文本
    // 实时过滤（与输入法候选行为一致），提交后的最后一次 input 即为最终结果。
    const input = document.getElementById('command-palette-input');

    const value = input.value.trim();

    // 右下角语法提示两态切换（默认创建语法 ↔ 搜索筛选语法）
    _updateCommandPaletteHint(value);

    // 候选面板实时刷新（不走防抖，保证导航与输入的即时反馈）
    updateCommandPaletteCandidates();

    // 清除上一次防抖定时器
    if (_commandPaletteDebounceTimer) {
        clearTimeout(_commandPaletteDebounceTimer);
    }

    const resultsContainer = document.getElementById('command-palette-results');

    if (!value) {
        // FR-08-6：空输入展示搜索历史（无历史维持空白）
        _resetSearchLazyState();
        resultsContainer.innerHTML = renderCommandPaletteHome();
        return;
    }

    // /s 搜索模式：防抖 150ms，避免连续按键全量扫描
    if (value.startsWith('/s ') || value === '/s') {
        const query = value.slice(3).trim();
        _searchActiveIndex = -1; // 输入变更即复位键盘高亮，Enter 不会取到过期下标
        if (!query) {
            _resetSearchLazyState();
            resultsContainer.innerHTML = renderSearchHint();
            return;
        }
        _commandPaletteDebounceTimer = setTimeout(() => {
            const curInput = document.getElementById('command-palette-input');
            // 防抖期间用户可能已清空或切换输入，校验当前值仍为搜索模式
            if (!curInput || !curInput.value.trim().startsWith('/s')) return;
            const r = searchTasks(query);
            _setSearchLazyState(query, r);
            resultsContainer.innerHTML = renderSearchResults(r.results, query, r.total);
        }, 150);
        return;
    }

    // FR-03 /select 多选模式：搜索结果批量选中（与 /s 共用 searchTasks 索引与渲染）
    if (value.startsWith('/select ') || value === '/select') {
        const query = value.slice(8).trim();
        _searchActiveIndex = -1;
        if (!query) {
            _resetSearchLazyState();
            resultsContainer.innerHTML = '<div class="px-5 py-6 text-center text-theme-muted text-sm">' +
                '<i class="fas fa-list mr-2"></i>输入关键词，按 Enter 将匹配任务全部选中并进入批量管理' +
                '</div>';
            return;
        }
        _commandPaletteDebounceTimer = setTimeout(() => {
            const curInput = document.getElementById('command-palette-input');
            if (!curInput || !curInput.value.trim().startsWith('/select')) return;
            const r = searchTasks(query);
            _setSearchLazyState(query, r);
            resultsContainer.innerHTML = renderSearchResults(r.results, query, r.total);
        }, 150);
        return;
    }

    // FR-01/FR-02 斜杠指令（/undo /撤销 /trash /回收站）：仅显示指令提示，不做 NLP 预览
    if (_isSlashDirectiveInput(value)) {
        resultsContainer.innerHTML = renderSlashDirectiveHint(_matchSlashDirective(value));
        return;
    }

    // 快速创建模式 - 实时预览 NLP 解析结果（也轻微防抖，避免高频解析）
    _commandPaletteDebounceTimer = setTimeout(() => {
        const curInput = document.getElementById('command-palette-input');
        if (!curInput || curInput.value.trim().startsWith('/s')) return;
        if (_isSlashDirectiveInput(curInput.value)) return; // FR-01/FR-02 斜杠指令：提示已渲染，跳过 NLP 预览
        renderCommandPalettePreview();
    }, 120);
}

// FR-01/FR-02 斜杠指令工具：完整输入命中返回指令名，否则 null
function _matchSlashDirective(value) {
    const v = (value || '').trim().toLowerCase();
    if (v === '/undo' || v === '/撤销') return 'undo';
    if (v === '/trash' || v === '/回收站') return 'trash';
    return null;
}

// 输入过程是否命中斜杠指令前缀（用于拦截 NLP 预览与候选面板）
function _isSlashDirectiveInput(value) {
    const v = (value || '').trim().toLowerCase();
    return v.startsWith('/undo') || v.startsWith('/撤销')
        || v.startsWith('/trash') || v.startsWith('/回收站');
}

function renderSlashDirectiveHint(directive) {
    if (directive === 'undo') {
        return `<div class="px-5 py-6 text-center text-theme-secondary text-sm">
            <i class="fas fa-rotate-left mr-2"></i>按 Enter 撤销最近一次操作（也可用 Ctrl+Z）
        </div>`;
    }
    if (directive === 'trash') {
        return `<div class="px-5 py-6 text-center text-theme-secondary text-sm">
            <i class="fas fa-trash mr-2"></i>按 Enter 打开回收站
        </div>`;
    }
    return renderSearchHint();
}

function executeCommandPalette() {
    const input = document.getElementById('command-palette-input');
    const value = input.value.trim();
    if (!value) return;

    // /s 搜索模式 - 打开当前高亮项（无高亮开第一条；不关闭命令面板，方便快速切换查看多个任务）
    if (value.startsWith('/s ')) {
        const query = value.slice(3).trim();
        if (query) {
            _addSearchHistory(query); // FR-08-6：Enter 提交即记录搜索历史
            const r = searchTasks(query);
            // 取值池优先用「已展开的结果集」：点过「+N 更多」后键盘高亮可能落在首屏 50 条之外，
            // 直接用重新搜索的 results（固定 50 条）会取到 undefined
            const pool = (_lastSearchQuery === query && _lastSearchResults.length > r.results.length)
                ? _lastSearchResults : r.results;
            if (pool.length > 0) {
                const idx = (_searchActiveIndex >= 0 && _searchActiveIndex < pool.length) ? _searchActiveIndex : 0;
                openTaskDetailModal(pool[idx].id);
                return;
            }
        }
        showToast('没有匹配的任务', 'info');
        return;
    }

    // FR-03 /select 多选模式 - 匹配任务全部选中并进入多选态（上限 50，含余量提示）
    if (value.startsWith('/select ')) {
        const query = value.slice(8).trim();
        const r = query ? searchTasks(query) : { results: [], total: 0 };
        closeCommandPalette();
        if (r.results.length === 0) { showToast('没有匹配的任务', 'info'); return; }
        enterBatchSelectMode(r.results.map(function (t) { return t.id; }));
        if (r.total > r.results.length) {
            // 双行：第1行「已选中 N 项 · SUCCESS」，第2行余量说明（有截断时才启用组合第 1 行）
            showToast('共 ' + r.total + ' 条匹配，仅选中前 ' + r.results.length + ' 条', 'success', null,
                { line1: '已选中 ' + r.results.length + ' 项' });
        } else {
            showToast('已选中 ' + r.results.length + ' 项', 'success');
        }
        return;
    }

    // FR-01/FR-02 斜杠指令：/undo /撤销 /trash /回收站
    const directive = _matchSlashDirective(value);
    if (directive === 'undo') {
        closeCommandPalette();
        if (typeof performUndo === 'function') {
            // 撤销类通知统一走简洁通知条（单行、青边、short 档）
            if (!performUndo()) showCompactToast('没有可撤销的操作', { tone: 'info' });
        }
        return;
    }
    if (directive === 'trash') {
        closeCommandPalette();
        if (typeof openTrashView === 'function') openTrashView();
        return;
    }

    // FR-09：`*` 模板直建（C9-1：不经 parseNLPInput，否则模板名会被当成任务标题）
    if (value.charAt(0) === '*') {
        const q = value.slice(1).trim();
        const list = getCommandPaletteTemplateList(q);
        if (list.length === 0) { showToast('没有匹配的任务模板', 'info'); return; }
        closeCommandPalette();
        _openCommandCreatedTaskDetail(createTaskFromTemplate(list[0]));
        return;
    }

    // 快速创建模式
    const parsed = parseNLPInput(value);
    const newTask = createTaskFromNLP(parsed);
    closeCommandPalette();
    _openCommandCreatedTaskDetail(newTask);
}

// 命令面板添加任务成功后，按「添加任务后打开任务详情」开关与当前界面决定是否呼出右栏详情。
// 仅任务相关主视图（VIEW_ORDER_DEFAULT 六视图）生效；番茄专注页、摘要/倒计时/节假日、
// 回收站、日历同步、模板/联系人管理与设置弹窗等非任务主界面一律不打断。
function _openCommandCreatedTaskDetail(task) {
    const taskId = task && task.id;
    if (!taskId) return;
    if (typeof settings !== 'undefined' && settings.cmdOpenDetailAfterCreate === false) return;
    if (typeof currentView === 'undefined' || typeof VIEW_ORDER_DEFAULT === 'undefined'
        || VIEW_ORDER_DEFAULT.indexOf(currentView) === -1) return;
    const hiddenOverlays = ['pomodoro-page', 'pomodoro-stats-page', 'settings-modal'];
    for (const id of hiddenOverlays) {
        const el = document.getElementById(id);
        if (el && !el.classList.contains('hidden')) return;
    }
    const mainContent = document.getElementById('main-content');
    if (mainContent && mainContent.classList.contains('hidden')) return;
    if (typeof closePlanPanel === 'function') closePlanPanel();
    if (typeof openTaskDetailPanel === 'function') openTaskDetailPanel(taskId, false, false);
}

// ==================== 候选面板（仿输入法候选词：~清单 / #标签）====================

// `*` 只在输入开头（允许前导空白）作为模板触发符；普通标题里的 * 不弹模板候选
function _isTemplateTokenAtStart(value, start) {
    return start === 0 || value.slice(0, start).trim() === '';
}

// @ 联系人 token：反向扫描 + 查询字符集口径（与详情栏一致）。
// 仅字母/数字/姓名中点可继续构成查询；空白、标点、符号、|、@ 均终止当前提及。
function _findCommandPalettePersonToken(value, cursor) {
    if (typeof _isMentionQueryChar !== 'function') return null;
    let start = -1;
    for (let i = cursor - 1; i >= 0 && cursor - i <= 31; i--) {
        const ch = value[i];
        if (ch === '@') { start = i; break; }
        if (!_isMentionQueryChar(ch)) return null;
    }
    if (start === -1) return null;
    // @ 前仅排除英文/数字（邮箱 a@b.com、URL 等）；中文正文或标点后紧跟 @ 也允许弹候选，
    // 选中后由 applyCommandPaletteCandidate 保持「文本 @」的既有写法（自动补前导空格）
    if (start > 0 && /[A-Za-z0-9._%+-]/.test(value[start - 1])) return null;
    let end = cursor;
    while (end < value.length && _isMentionQueryChar(value[end])) end++;
    return { type: 'person', prefix: '@', start: start, end: end, query: value.slice(start + 1, cursor) };
}

// 光标所在的 ~/#/* token 视为「组字中」：光标位于触发符之后、token 内部或紧随 token 末尾
// ⚠️ FR-09-3：触发符硬编码在这个字符类里，新增触发符必须先改这里，仅加分支不生效
function findCommandPaletteCandidateToken(value, cursor) {
    const personToken = _findCommandPalettePersonToken(value, cursor);
    if (personToken) return personToken;
    const re = /([~#*])([^\s|]*)/g;
    let m;
    while ((m = re.exec(value)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (m[1] === '*' && !_isTemplateTokenAtStart(value, start)) continue;
        if (cursor > start && cursor <= end) {
            const type = m[1] === '~' ? 'list'
                : (m[1] === '#' ? 'tag' : 'template');
            return { type: type, prefix: m[1], start, end, query: m[2] };
        }
    }
    return null;
}

// 模板入口的统一顺序：无查询时「最近使用」在前，其余按模板顺序；有查询时沿用匹配排序。
// 候选胶囊、卡片列表与 Enter 必须共用这一顺序，否则「看到的第一个」和「Enter 创建的」会不一致。
function getCommandPaletteTemplateList(query) {
    if (typeof getTaskTemplates !== 'function') return [];
    const q = (query || '').trim();
    if (q) return (typeof findTemplatesByQuery === 'function') ? findTemplatesByQuery(q) : [];
    const all = getTaskTemplates();
    const recents = (typeof getRecentTaskTemplates === 'function') ? getRecentTaskTemplates(4) : [];
    const ids = recents.map(function (t) { return t.id; });
    return recents.concat(all.filter(function (t) { return ids.indexOf(t.id) === -1; }));
}

// 构建候选面板的候选项：过滤（前缀匹配优先于包含匹配）+ 标记已在输入中生效的完整 token（实心）
function buildCommandPaletteItems(type, query, value) {
    // 联系人候选：匹配口径与详情面板 @ 候选一致（正名/别名包含匹配 + 拼音首字母匹配），
    // 最近使用优先，最多 8 条；前缀无精确匹配时末尾追加「创建联系人」条目。
    if (type === 'person') {
        const q = normalizePersonName(query);
        const ql = String(query || '').trim().toLowerCase();
        const matched = (settings.people || []).filter(function (p) {
            if (p.archived) return false;
            if (!q) return true;
            return getPersonAllNames(p).some(function (n) {
                return normalizePersonName(n).indexOf(q) !== -1
                    || getPinyinInitialsForName(n).indexOf(ql) !== -1;
            });
        });
        matched.sort(function (a, b) {
            return (b.lastUsedAt || 0) - (a.lastUsedAt || 0)
                || comparePersonNamesByPinyin(a.name, b.name);
        });
        const items = matched.slice(0, 8).map(function (p) {
            return { name: p.name, color: getPersonColor(p), personId: p.id, person: p };
        });
        // 输入已是任何联系人（含归档）的正名/别名/全拼时不再提供「创建」，避免拆出新成员
        const exact = q && (settings.people || []).some(function (p) {
            return getPersonAllNames(p).some(function (n) { return normalizePersonName(n) === q; });
        });
        if (String(query || '').trim() && !exact) {
            items.push({ name: String(query).trim(), color: '#6b7280', create: true });
        }
        // 「已生效」标记：输入正文中已存在指向该联系人的 @提及（含别名/全拼写法）
        const mentions = (value.indexOf('@') !== -1 && typeof parsePeopleMentions === 'function')
            ? parsePeopleMentions(value) : [];
        items.forEach(function (it) {
            if (it.create) { it.selected = false; it.isCurrent = false; return; }
            it.selected = mentions.some(function (m) { return m.id === it.personId; });
            it.isCurrent = normalizePersonName(query) === normalizePersonName(it.name);
        });
        return items;
    }

    let items;
    if (type === 'template') {
        // FR-09：`*` 模板候选（无查询时最近使用优先）
        items = getCommandPaletteTemplateList(query)
            .map(function (t) { return { name: t.name, color: '#8b5cf6', tplId: t.id }; });
    } else {
        items = type === 'list'
            // 「默认」清单不出现在候选中：不填 ~token 时任务本就归属默认清单，
            // 想改回默认直接双退格删掉 ~token 即可
            ? lists.filter(l => !l.archived && !l.isFolder && l.id !== 'default' && !shouldHideExternalList(l)).map(l => ({ name: l.name, color: l.color || '#6b7280' }))
            : (settings.tags || []).map(t => ({ name: t.name, color: t.color || '#6b7280' }));
    }

    const q = (query || '').toLowerCase();
    if (q && type !== 'template') {
        const prefixHits = [];
        const containsHits = [];
        items.forEach(it => {
            const n = it.name.toLowerCase();
            if (n.startsWith(q)) prefixHits.push(it);
            else if (n.indexOf(q) !== -1) containsHits.push(it);
        });
        items = prefixHits.concat(containsHits);
    }

    if (type === 'template') return items; // 模板候选无需「已生效」标记

    const prefix = type === 'list' ? '~' : '#';
    const present = new Set();
    const re = /([~#])([^\s|]+)/g;
    let m;
    while ((m = re.exec(value)) !== null) present.add(m[0]);
    items.forEach(it => {
        it.selected = present.has(prefix + it.name);
        it.isCurrent = query === it.name;
    });
    return items;
}

function updateCommandPaletteCandidates() {
    const input = document.getElementById('command-palette-input');
    const box = document.getElementById('command-palette-candidates');
    if (!input || !box) { _cpCandidates = null; return; }

    const hidePanel = () => { _cpCandidates = null; box.classList.add('hidden'); box.innerHTML = ''; };
    const value = input.value;
    if (value.trim().startsWith('/s')) { hidePanel(); return; } // /s 搜索模式不出候选
    if (_isSlashDirectiveInput(value)) { hidePanel(); return; } // FR-01/FR-02 斜杠指令不出候选

    // 标签多选「虚拟面板」仍锚定在光标处（光标未动、无选区）：保持展开，不重建
    if (_cpCandidates && _cpCandidates.virtual
        && input.selectionStart === _cpCandidates.start && input.selectionEnd === input.selectionStart) {
        return;
    }

    // 双退格整删已「武装」且光标正停在待删块的相关位置：用户处于连续删除流程中，
    // 此时不弹候选（否则整删流程中面板会在每次删除间隙闪烁）；
    // 移动光标或继续输入即脱离武装位置，恢复正常候选逻辑
    if (_cpDelToken) {
        const t = _cpDelToken;
        const pos = input.selectionStart;
        const atEndWithSpace = pos === t.start + t.text.length + 1 && value.startsWith(t.text + ' ', t.start);
        const atEndNoSpace = pos === t.start + t.text.length && value.startsWith(t.text, t.start) && value.charAt(pos) !== ' ';
        if (atEndWithSpace || atEndNoSpace) { hidePanel(); return; }
    }

    const token = findCommandPaletteCandidateToken(value, input.selectionStart);
    if (!token) {
        // 输入终止标点/符号（中点除外）结束当前 @ 提及：记入粘性静默后再收起面板，
        // 继续输入不再重弹；退格缩短 query / 删 @ 后恢复
        const cur = input.selectionStart;
        const prev = _cpCandidates;
        if (prev && !prev.virtual && prev.type === 'person' && prev.start >= 0
            && cur > prev.start && value.charAt(prev.start) === '@'
            && value.slice(prev.start + 1, cur).split('').some(function (ch) { return !_isMentionQueryChar(ch); })) {
            _cpDismissed = { start: prev.start, queryLength: prev.query.length };
        }
        hidePanel(); return;
    }

    // 粘性静默：Esc 摆脱候选后，同一触发符位置继续输入（query 未缩短）不再弹出；
    // 记忆长度取 max(1)：触发符后未输入内容就 Esc 的，随后补打字符同样静默，退格删回空触发符仍可重新浏览。
    // 静默检查放在候选构建之前，命中时面板保持隐藏
    if (_cpDismissed && token.start === _cpDismissed.start
        && token.query.length >= Math.max(_cpDismissed.queryLength, 1)) { hidePanel(); return; }

    const items = buildCommandPaletteItems(token.type, token.query, value);
    // 无匹配即隐藏（~清单/#标签/*模板）：未匹配 query 的创建意图由 NLP 预览区承担反馈
    // （# 待创建标签灰色胶囊），token 的解析功能与面板显示解耦；退格/改写到有匹配时自然重开
    if (!items.length) { hidePanel(); return; }

    _cpDismissed = null;
    _cpCandidates = Object.assign(token, { items: items, activeIndex: 0 });
    renderCommandPaletteCandidates();
}

// 双段 Esc 第一段：摆脱候选面板并记入粘性静默（输入保留，继续输入不重弹）。
// 仅真实 token 面板写记忆：标签/联系人多选的虚拟面板不锚定 token，本身随任意输入消失，无需静默
function dismissCommandPaletteCandidates() {
    if (_cpCandidates && !_cpCandidates.virtual && _cpCandidates.start >= 0) {
        _cpDismissed = { start: _cpCandidates.start, queryLength: _cpCandidates.query.length };
    }
    _cpCandidates = null;
    const box = document.getElementById('command-palette-candidates');
    if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}

// 候选胶囊区高度自适应：浮层悬浮在命令面板上方，按面板顶部实际可用空间决定最多显示几行。
// 固定 max-h-24（约 3 行）在大屏上浪费空间，在小屏上又只能靠内部滚动；改为按可用高度取值。
// 移动端候选面板改贴屏幕顶端（高度由 CSS 接管），此处不插手。
function _syncCommandPaletteCandidatesHeight() {
    const box = document.getElementById('command-palette-candidates');
    const palette = document.getElementById('command-palette');
    const header = document.getElementById('command-palette-candidate-header');
    const pills = document.getElementById('command-palette-candidate-pills');
    if (!box || !palette || !pills || box.classList.contains('hidden')) return;
    if (window.matchMedia && window.matchMedia('(max-width: 768px)').matches) {
        pills.style.maxHeight = ''; // 移动端交给 #command-palette-candidates 的 CSS 高度
        return;
    }
    const headerH = header ? header.offsetHeight : 30;
    // mb-2（8px）+ 顶部安全边距（8px）；下限保持原 3 行，上限约 5 行
    const avail = palette.getBoundingClientRect().top - 8 - headerH - 8;
    const maxH = Math.max(96, Math.min(168, avail));
    pills.style.maxHeight = maxH + 'px';
}

window.addEventListener('resize', function () {
    if (_cpCandidates) _syncCommandPaletteCandidatesHeight();
});

function renderCommandPaletteCandidates() {
    const box = document.getElementById('command-palette-candidates');
    const c = _cpCandidates;
    if (!box || !c) return;

    const kbd = 'px-1 py-0.5 bg-theme-tertiary text-theme-muted rounded text-[10px] border border-theme';
    const label = c.type === 'list' ? '清单'
        : (c.type === 'template' ? '模板' : (c.type === 'person' ? '联系人' : '标签'));
    const icon = c.type === 'list' ? 'fa-list-ul'
        : (c.type === 'template' ? 'fa-layer-group' : (c.type === 'person' ? 'fa-user-group' : 'fa-tags'));
    const activeItem = c.items[c.activeIndex];
    const confirmText = c.type === 'template'
        ? '按模板创建任务'
        : (c.type === 'person'
            ? (activeItem && activeItem.create ? '创建联系人' : '设置联系人')
            : '设置任务' + label);
    const confirmKeys = c.type === 'person'
        ? `<kbd class="${kbd}">Tab</kbd>/<kbd class="${kbd}">Ctrl+Enter</kbd>`
        : `<kbd class="${kbd}">Tab</kbd>`;
    const hint = `<span class="ml-auto flex items-center gap-3 whitespace-nowrap">
            <span class="flex items-center gap-1"><kbd class="${kbd}">↑↓</kbd>切换</span>
            <span class="flex items-center gap-1">${confirmKeys}${confirmText}</span>
        </span>`;

    if (c.items.length === 0) {
        box.innerHTML = `<div class="px-4 py-2 text-xs text-theme-secondary flex items-center gap-1.5">
            <i class="fas ${icon}"></i>${label}
            <span class="ml-1.5">没有匹配${c.query ? '「' + escapeHtml(c.query) + '」' : ''}的${label}</span>
            ${hint}
        </div>`;
        box.classList.remove('hidden');
        return;
    }

    // 复用任务详情栏清单/标签选择器的胶囊样式（detail-tag-pill / detail-tag-pill-selected）；
    // 键盘高亮挂 cmd-pal-candidate-active 类（半透明标签色底 + 内描边，均在胶囊边界内，无 outline 外扩裁剪）
    const pills = c.items.map((it, i) => {
        const cls = it.selected ? 'detail-tag-pill-selected' : 'detail-tag-pill';
        const active = i === c.activeIndex ? ' cmd-pal-candidate-active' : '';
        const color = it.color || '#6b7280';
        const style = `--tag-color:${color};${getTagSolidStyle(color)}`;
        // 联系人胶囊：头像 + 姓名；「创建」条目用加号图标，占位色为中性灰
        if (c.type === 'person') {
            if (it.create) {
                return `<button type="button" class="${cls}${active} cmd-pal-candidate" data-idx="${i}"
                        style="${style};gap:4px" title="${escapeHtml(it.name)}"><i class="fas fa-plus text-[9px]"></i>创建「${escapeHtml(it.name)}」</button>`;
            }
            const avatar = (typeof renderPersonAvatarHtml === 'function' && it.person)
                ? renderPersonAvatarHtml(it.person, 'w-4 h-4', 'text-[9px]')
                : '';
            return `<button type="button" class="${cls}${active} cmd-pal-candidate" data-idx="${i}"
                    style="${style};gap:4px" title="@${escapeHtml(it.name)}">${avatar}${escapeHtml(it.name)}</button>`;
        }
        return `<button type="button" class="${cls}${active} cmd-pal-candidate" data-idx="${i}"
                style="${style}" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</button>`;
    }).join('');

    box.innerHTML = `
        <div id="command-palette-candidate-header" class="px-4 pt-2 pb-1.5 text-[11px] text-theme-secondary flex items-center gap-2">
            <i class="fas ${icon}"></i>${label}
            ${hint}
        </div>
        <div id="command-palette-candidate-pills" class="px-4 pb-2.5 flex flex-wrap gap-2 max-h-24 overflow-y-auto scrollbar-visible">${pills}</div>`;
    box.classList.remove('hidden');
    _syncCommandPaletteCandidatesHeight();

    box.querySelectorAll('.cmd-pal-candidate').forEach(btn => {
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault(); // 防止输入框失焦
            applyCommandPaletteCandidate(parseInt(btn.dataset.idx, 10));
        });
    });
    const active = box.querySelector(`.cmd-pal-candidate[data-idx="${c.activeIndex}"]`);
    if (active) active.scrollIntoView({ block: 'nearest' });
}

function applyCommandPaletteCandidate(idx) {
    const input = document.getElementById('command-palette-input');
    const c = _cpCandidates;
    if (!input || !c || !c.items[idx]) return;
    const it = c.items[idx];
    // FR-09-3：模板候选确认后「直接创建并关闭面板」，不经 NLP 解析（C9-1）
    if (c.type === 'template') {
        const tpl = (typeof getTaskTemplates === 'function' ? getTaskTemplates() : [])
            .find(function (t) { return t.id === it.tplId || t.name === it.name; });
        if (tpl && typeof createTaskFromTemplate === 'function') {
            closeCommandPalette();
            _openCommandCreatedTaskDetail(createTaskFromTemplate(tpl));
        }
        return;
    }
    // 联系人候选：插入 `@姓名 `；已生效的胶囊再点一次 = 移除该提及。
    // 确认后保持候选面板展开，可继续连选多个联系人（同标签多选）。
    if (c.type === 'person') {
        let person = it.person || null;
        if (it.create) {
            person = (typeof createPersonRecord === 'function') ? createPersonRecord(it.name) : null;
            if (!person) {
                showToast('已存在同名联系人：' + it.name, 'warning');
                return;
            }
            showToast(person.name, 'success', null, { line1: '已创建联系人' });
        }
        if (!person) return;
        const pv = input.value;
        if (!it.create && it.selected && !it.isCurrent && typeof parsePeopleMentions === 'function') {
            // 已生效的提及：按解析口径定位（含别名/全拼写法），连同尾随空格一并移除
            const m = parsePeopleMentions(pv).find(function (x) { return x.id === person.id; });
            if (m) {
                const removeEnd = m.end + (pv.charAt(m.end) === ' ' ? 1 : 0);
                input.value = pv.slice(0, m.start) + pv.slice(removeEnd);
                const pos = Math.min(m.start, input.value.length);
                input.setSelectionRange(pos, pos);
            }
            _cpDelToken = null;
        } else {
            person.lastUsedAt = Date.now();
            // 「文本@」这类紧贴写法下选中联系人时仍自动补一个前导空格，
            // 保持与既有「文本 @」写法一致（全局提及语法本身已支持文本紧贴 @）
            const lead = (c.start > 0 && !/\s/.test(pv.charAt(c.start - 1))) ? ' ' : '';
            const insert = '@' + person.name + ' ';
            input.value = pv.slice(0, c.start) + lead + insert + pv.slice(c.end);
            const pos = c.start + lead.length + insert.length;
            input.setSelectionRange(pos, pos);
        }
        input.focus();
        if (typeof saveData === 'function') saveData();
        keepCandidatePanelOpen('person', person.name);
        renderCommandPalettePreview();
        return;
    }

    const v = input.value;

    if (it.selected && !it.isCurrent) {
        // 已生效的完整 token：再点一次 = 从输入中移除（取消选择，连同尾随空格，避免留下双空格）
        const re = /([~#])([^\s|]+)/g;
        let m;
        while ((m = re.exec(v)) !== null) {
            if (m[0] === c.prefix + it.name) {
                const tokenEnd = m.index + m[0].length;
                const removeEnd = tokenEnd + (v.charAt(tokenEnd) === ' ' ? 1 : 0);
                input.value = v.slice(0, m.index) + v.slice(removeEnd);
                const pos = Math.min(m.index, input.value.length);
                input.setSelectionRange(pos, pos);
                break;
            }
        }
        _cpDelToken = null;
    } else {
        // 确认候选：仿输入法上屏，用 `~名称 ` / `#名称 ` 替换光标所在 token，尾随空格保证断词
        const insert = c.prefix + it.name + ' ';
        // 清单为单选语义：前后文中已生效的其他 ~清单 token 一并移除（新清单替换旧清单），
        // 否则旧 ~token 残留会落入标题文字，解析出错误的任务名
        if (c.type === 'list') {
            const stripLists = s => s.replace(/~[^\s|!]+\s?/g, '');
            const before = stripLists(v.slice(0, c.start));
            input.value = before + insert + stripLists(v.slice(c.end));
            const cursor = before.length + insert.length;
            input.setSelectionRange(cursor, cursor);
        } else {
            input.value = v.slice(0, c.start) + insert + v.slice(c.end);
            const cursor = c.start + insert.length;
            input.setSelectionRange(cursor, cursor);
        }
        // 整删不在此时武装：退格时由 Backspace 处理器按识别块动态武装
    }
    input.focus();
    // 标签/联系人多选：确认/移除后候选面板保持展开（虚拟空 token），可继续 ↑↓ Tab 连选，
    // 高亮停留在刚操作项上（接续连选）；清单为单选，走常规刷新收起
    if (c.type === 'tag' || c.type === 'person') keepCandidatePanelOpen(c.type, it.name);
    else updateCommandPaletteCandidates();
    renderCommandPalettePreview();
}

// 标签/联系人多选连选：以光标为锚点保持一个「虚拟空 token」候选面板，不向输入框写入任何字符，
// 可继续用 ↑↓ Tab 选择其它项（再按 Tab 于已选项 = 移除）；输入任意字符或移动光标即退出。
// focusName：刚确认/移除项的名称，高亮停留在其上（接续连选，避免每次都从第一个重新开始）
function keepCandidatePanelOpen(type, focusName) {
    const input = document.getElementById('command-palette-input');
    if (!input) return;
    const cursor = input.selectionStart;
    // 光标仍落在真实 ~/#/@ token 内（确认后紧邻下一个组字 token 等）：走常规刷新
    if (findCommandPaletteCandidateToken(input.value, cursor)) {
        updateCommandPaletteCandidates();
        return;
    }
    const items = buildCommandPaletteItems(type, '', input.value);
    const focusIdx = focusName ? items.findIndex(x => x.name === focusName) : -1;
    _cpCandidates = {
        type: type, prefix: type === 'tag' ? '#' : '@', start: cursor, end: cursor, query: '',
        items,
        activeIndex: focusIdx >= 0 ? focusIdx : 0,
        virtual: true
    };
    renderCommandPaletteCandidates();
}

// ==================== 识别块扫描（双退格整删用）====================

// 将输入中「已识别信息」定位为区间：!优先级 / ~清单 / #标签 / @联系人 / 日期时间与重复文字。
// 与 parseNLPInput 的识别口径一致：先提取 ! 与 ~/#/@ token，再对剩余文本跑 NLP 日期解析。
// 掩码副本与原串等长（已识别的字符置 \u0000，不被 \s 与任何日期模式匹配），保证区间位置与原始输入一一对应
function findCommandPaletteChunks(value) {
    const intervals = [];
    const mask = value.split('');
    const take = (start, end, time) => {
        intervals.push({ start, end, time: !!time });
        for (let i = start; i < end; i++) mask[i] = '\u0000';
    };

    let m = /!!!|!!|!/.exec(value); // ! 优先级（提取顺序与 parseNLPInput 一致）
    if (m) take(m.index, m.index + m[0].length);

    const tokenRe = /([~#*])([^\s|!]+)/g; // ~清单 / #标签 / *模板（! 已被优先级提取，不并入 token 名）
    while ((m = tokenRe.exec(value)) !== null) {
        if (m[1] === '*' && !_isTemplateTokenAtStart(value, m.index)) continue;
        // `~` 夹在两个日期之间时是区间分隔符，不是清单前缀
        if (m[1] === '~' && nlpIsDateRangeTilde(value, m.index)) continue;
        take(m.index, m.index + m[0].length);
    }
    // @ 联系人：按查询字符集扫描，遇标点/空白/@ 截止（与候选边界一致）；
    // @ 前紧贴 ASCII 词字符（邮箱等）时不当作可整删的提及块
    for (let i = 0; i < value.length; i++) {
        if (value[i] !== '@') continue;
        if (mask[i] === '\u0000') continue; // 已被 ~/#/* token 覆盖
        if (i > 0 && /[A-Za-z0-9_.+\-\\]/.test(value[i - 1])) continue;
        let j = i + 1;
        while (j < value.length && _isMentionQueryChar(value[j])) j++;
        if (j > i + 1) take(i, j);
        i = j - 1;
    }

    const masked = mask.join('');
    const dateResult = parseNLPDate(masked);
    if (dateResult) {
        // 顺序定位：模拟解析器「首个匹配即消费」的行为，避免同名匹配串定位到未消费的出现处
        const work = masked.split('');
        dateResult.matches.forEach(s => {
            const idx = work.join('').indexOf(s);
            if (idx !== -1) {
                take(idx, idx + s.length, true);
                for (let i = idx; i < idx + s.length; i++) work[i] = '\u0000';
            }
        });
    }

    // 同一时间表达式的相邻日期/时刻部分合并为一个块（可跨空格，如「明天」+「上午八点」、
    // 「每天 8点」）；! / ~ / # 等独立 token 不参与合并
    intervals.sort((a, b) => a.start - b.start || a.end - b.end);
    const chunks = [];
    intervals.forEach(iv => {
        const last = chunks[chunks.length - 1];
        if (last && last.time && iv.time && iv.start >= last.end
            && !/\S/.test(value.slice(last.end, iv.start))) {
            last.end = Math.max(last.end, iv.end);
        } else {
            chunks.push({ start: iv.start, end: iv.end, time: iv.time });
        }
    });
    return chunks;
}

// 找到恰好结束于 end 位置的识别块（供退格武装：光标前的空格若是识别块的尾随空格，该块可整删）
function findCommandPaletteChunkEndingAt(value, end) {
    return findCommandPaletteChunks(value).find(c => c.end === end) || null;
}

// 整删一个识别块后，若光标前紧贴另一个识别块（其尾随空格已被整删吞掉），直接武装它，
// 使继续按退格可逐个撤销此前的识别信息；带尾随空格的形态由 Backspace ② 分支动态武装
function armPreviousCommandPaletteToken() {
    const input = document.getElementById('command-palette-input');
    if (!input) return;
    const chunk = findCommandPaletteChunkEndingAt(input.value, input.selectionStart);
    if (chunk) _cpDelToken = { start: chunk.start, text: input.value.slice(chunk.start, chunk.end) };
}

// FR-09 `*` 模板列表：直接复用「从模板创建」的卡片（备注 + 子任务 + 信息行）
function _cmdTemplateRowHTML(tpl) {
    if (typeof _templatePickerRowHTML !== 'function') return '';
    const onclick = "closeCommandPalette(); _openCommandCreatedTaskDetail(createTaskFromTemplateById('" + _jsStr(tpl.id) + "'))";
    return _templatePickerRowHTML(tpl, { rowClass: 'cmd-tpl-row', onclick: onclick });
}

function _cmdTemplateSection(title, templates, withTopGap) {
    if (!templates.length) return '';
    return '<div class="px-1 pb-1' + (withTopGap ? ' pt-3' : '') + ' text-[11px] font-semibold uppercase tracking-wide text-theme-muted">' + title + '</div>' +
        '<div class="space-y-1.5">' + templates.map(_cmdTemplateRowHTML).join('') + '</div>';
}

function renderTemplateCandidates(query) {
    const all = (typeof getTaskTemplates === 'function') ? getTaskTemplates() : [];
    if (!all.length) {
        return '<div class="px-5 py-6 text-center text-theme-muted text-sm">' +
            '<i class="fas fa-layer-group mr-2"></i>还没有任务模板' +
            '</div>';
    }
    if (query) {
        const list = getCommandPaletteTemplateList(query);
        if (!list.length) {
            return '<div class="px-5 py-6 text-center text-theme-muted text-sm">' +
                '<i class="fas fa-layer-group mr-2"></i>没有匹配的任务模板' +
                '</div>';
        }
        return '<div class="p-3">' + _cmdTemplateSection('搜索结果', list) + '</div>';
    }
    const recents = (typeof getRecentTaskTemplates === 'function') ? getRecentTaskTemplates(4) : [];
    if (!recents.length) {
        return '<div class="p-3">' + _cmdTemplateSection('全部模板', all) + '</div>';
    }
    const recentIds = recents.map(function (t) { return t.id; });
    const rest = all.filter(function (t) { return recentIds.indexOf(t.id) === -1; });
    return '<div class="p-3">' +
        _cmdTemplateSection('最近使用', recents) +
        _cmdTemplateSection('其他模板', rest, true) +
        '</div>';
}

// 立即重渲染 NLP 预览（绕过防抖，供候选确认/整删/组字结束后即时刷新）
function renderCommandPalettePreview() {
    const curInput = document.getElementById('command-palette-input');
    const resultsContainer = document.getElementById('command-palette-results');
    if (!curInput || !resultsContainer) return;
    const v = curInput.value.trim();
    // 空输入与 handleCommandPaletteInput 的空分支保持一致：展示搜索历史（FR-08-6），
    // 避免退格清空文本后历史视图被这里意外抹掉
    if (!v) { resultsContainer.innerHTML = renderCommandPaletteHome(); return; }
    // /s 搜索模式的结果由其自身防抖分支负责渲染，此处不得用 NLP 预览覆盖；
    // FR-01/FR-02 斜杠指令同理（提示由输入分支渲染）
    if (v.startsWith('/s')) return;
    if (_isSlashDirectiveInput(v)) return;
    // FR-09：`*` 走模板卡片列表（不走 NLP，避免模板名进入标题解析）
    if (v.charAt(0) === '*') {
        resultsContainer.innerHTML = renderTemplateCandidates(v.slice(1).trim());
        if (typeof _setupTaskTemplateDetailFit === 'function') _setupTaskTemplateDetailFit();
        return;
    }
    const parsed = parseNLPInput(v);
    resultsContainer.innerHTML = renderNLPPreview(parsed);
}

function handleCommandPaletteKeyup(e) {
    if (e.key === 'Escape') { _cpEscDown = false; return; }
    if (e.isComposing) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
        updateCommandPaletteCandidates();
    }
}

function handleCommandPaletteMouseUp() {
    updateCommandPaletteCandidates();
}

function handleCommandPaletteCompositionEnd() {
    updateCommandPaletteCandidates();
    renderCommandPalettePreview();
}

// ==================== 任务搜索（FR-08 增强） ====================

// 预计算的小写搜索索引，避免每次按键对 5510 条任务做 toLowerCase() + includes()。
// 脏标记（C8-1）：数据变更经 saveData() 统一置脏（data.js 钩子），面板打开 / 搜索时
// 「脏则重建、不脏直接复用」，避免每次打开面板都付一次全量重建的卡顿成本。
let _searchIndex = [];
let _searchIndexReady = false;
let _searchIndexDirty = false;

function markSearchIndexDirty() {
    _searchIndexDirty = true;
}

// 确保索引就绪且未脏（面板打开 / 搜索入口调用）
function ensureSearchIndex() {
    if (!_searchIndexReady || _searchIndexDirty) rebuildSearchIndex();
}

function rebuildSearchIndex() {
    _searchIndex = [];
    // 标签 / 清单建 Map 查找，避免每条任务线性扫描（C8-1）
    const listMap = new Map();
    (lists || []).forEach(l => listMap.set(l.id, (l.name || '').toLowerCase()));
    const tagMap = new Map();
    ((settings && settings.tags) || []).forEach(t => tagMap.set(t.id, (t.name || '').toLowerCase()));
    if (!tasks || tasks.length === 0) { _searchIndexReady = true; _searchIndexDirty = false; return; }
    for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        // FR-02（V2-6 / C8-3）：回收站任务不进入命令面板搜索索引
        if (t.deletedAt) continue;
        _searchIndex.push({
            task: t,
            title: (t.title || '').toLowerCase(),
            notes: ((t.notes || '') + ' ' + (t.description || '')).toLowerCase(),
            // FR-08-1 索引扩容：子任务标题 / 标签名 / 清单名
            // 标签字段兼容 tagIds（与 filterTasks 的 task.tags || task.tagIds 口径一致）
            subtasks: (t.subtasks || []).map(s => (s.text || '')).join(' ').toLowerCase(),
            tags: ((t.tags || t.tagIds) || []).map(id => tagMap.get(id) || '').join(' ').toLowerCase(),
            listName: listMap.get(t.listId) || ''
        });
    }
    _searchIndexReady = true;
    _searchIndexDirty = false;
}

// ---- 筛选语法解析（FR-08-5，R2 修订：清单筛选语法改为 ~清单名）----
// 关键词后可追加条件 token（空格分隔，多条件 AND）：
//   ~清单名（包含匹配，主语法，与快速创建的 ~清单 语法对齐）、#标签名（包含匹配）、
//   is:已完成/未完成/今天/逾期/无日期
// 兼容旧写法「清单:名称」；全角符号 ～ ＃ ： 自动归一化（中文输入法直出的字符不失效）。
// 注：is:有附件 依赖 FR-06 附件功能（第 6 批已落地）
const SEARCH_IS_FILTERS = ['已完成', '未完成', '今天', '逾期', '无日期', '有附件'];

// 全角符号归一化：～＃： → ~ # :（仅影响筛选 token 识别；关键词主体含全角标点的场景极少，可接受）
function _normalizeSearchToken(tok) {
    return tok.replace(/～/g, '~').replace(/＃/g, '#').replace(/：/g, ':');
}

// 右下角语法提示两态：默认（快速创建语法）↔ 搜索态（搜索筛选语法）。
// startsWith('/s') 同时覆盖 '/s ' 与 '/select'（二者同属搜索模式）。
// 顺手切换左侧 Enter 提示：搜索态下 Enter 是「打开选中项」而非「新建任务」。
function _updateCommandPaletteHint(value) {
    const d = document.getElementById('cmd-hint-default');
    const s = document.getElementById('cmd-hint-search');
    const en = document.getElementById('cmd-hint-enter');
    if (!d || !s) return;
    const searchMode = typeof value === 'string' && value.trim().startsWith('/s');
    d.classList.toggle('hidden', searchMode);
    s.classList.toggle('hidden', !searchMode);
    if (en) en.textContent = searchMode ? '打开选中项' : '新建任务';
}

// 提示条里的可点击命令 chip：点击把命令前缀补进输入框（默认提示的 /select、/s、*，
// 以及 /s 搜索态第 2 行的 /select）
function _cmdHintChip(cmd, text) {
    return '<span class="cursor-pointer accent-ink-strong hover:underline transition whitespace-nowrap"'
        + ' onclick="event.stopPropagation(); _insertCommandPrefix(\'' + cmd + '\')">' + text + '</span>';
}

// 点击提示补全命令前缀（cmd: 's' | 'select' | '*'）：
// ① 已有该前缀 → 只聚焦，不重复插入；
// ② /s 态下点 /select → 前缀升级为 /select，保留已输入的查询词；
// ③ 其余情况 → 前缀插到已有文本之前（保留草稿，不清空输入）。
function _insertCommandPrefix(cmd) {
    const input = document.getElementById('command-palette-input');
    if (!input) return;
    const prefix = cmd === '*' ? '*' : '/' + cmd;
    const v = input.value;
    const t = v.trim();
    const low = t.toLowerCase();
    const isS = low === '/s' || low.indexOf('/s ') === 0;
    const isSelect = low === '/select' || low.indexOf('/select ') === 0;

    let next = null;
    if (cmd === '*') {
        if (t.charAt(0) === '*') next = null;                        // 已在模板模式：仅聚焦
        else next = prefix + t;                                      // 已有文本作为模板名查询
    } else if (cmd === 'select') {
        if (isSelect) next = null;                                   // 已在该模式：仅聚焦
        else if (isS) next = '/select ' + t.slice(2).replace(/^\s+/, ''); // /s → /select，保留查询词
        else next = prefix + ' ' + v.replace(/^\s+/, '');
    } else {
        if (isS) next = null;                                        // 已在搜索态：仅聚焦
        else next = prefix + ' ' + v.replace(/^\s+/, '');
    }

    if (next !== null) input.value = next;
    input.focus();
    // `*` 的光标紧跟触发符（其后文本即模板名查询），其余命令光标落末尾
    const pos = (cmd === '*' && next !== null) ? 1 : input.value.length;
    input.setSelectionRange(pos, pos);
    if (next !== null) handleCommandPaletteInput({});
}

function _parseSearchQuery(query) {
    const tokens = (query || '').split(/\s+/).filter(Boolean);
    const parsed = { keywords: [], listFilter: null, tagFilter: null, isFilters: [] };
    for (const raw of tokens) {
        const tok = _normalizeSearchToken(raw);
        const lt = tok.toLowerCase();
        if (tok.charAt(0) === '~') {
            const v = tok.slice(1).trim().toLowerCase();
            if (v) parsed.listFilter = v; // 同类多 token 后者覆盖
        } else if (lt.startsWith('清单:')) {
            const v = tok.slice(3).trim().toLowerCase();
            if (v) parsed.listFilter = v; // 旧语法「清单:名称」兼容
        } else if (tok.charAt(0) === '#') {
            const v = tok.slice(1).trim().toLowerCase();
            if (v) parsed.tagFilter = v;
        } else if (lt.startsWith('is:')) {
            const v = tok.slice(3);
            if (SEARCH_IS_FILTERS.indexOf(v) !== -1 && parsed.isFilters.indexOf(v) === -1) parsed.isFilters.push(v);
        } else {
            parsed.keywords.push(lt);
        }
    }
    return parsed;
}

// is:xxx 条件过滤（完成态 / 时间态），全部条件 AND
function _searchTaskPassIsFilters(task, isFilters) {
    for (let i = 0; i < isFilters.length; i++) {
        const f = isFilters[i];
        if (f === '已完成' && !task.completed) return false;
        if (f === '未完成' && task.completed) return false;
        if (f === '今天') {
            if (!task.startTime) return false;
            const d = new Date(task.startTime);
            const now = new Date();
            if (d.getFullYear() !== now.getFullYear() || d.getMonth() !== now.getMonth() || d.getDate() !== now.getDate()) return false;
        }
        if (f === '逾期') {
            if (typeof isTaskOverdue === 'function' ? !isTaskOverdue(task) : !task.startTime) return false;
        }
        if (f === '无日期' && task.startTime) return false;
        // FR-06：is:有附件
        if (f === '有附件' && !((task.attachments || []).length)) return false;
    }
    return true;
}

// 单词命中权重（FR-08-2 相关度）：标题 3 > 子任务/标签 2 > notes/清单名 1；0 = 未命中
function _searchHitScore(entry, kw) {
    if (entry.title.indexOf(kw) !== -1) return 3;
    if (entry.subtasks.indexOf(kw) !== -1 || entry.tags.indexOf(kw) !== -1) return 2;
    if (entry.notes.indexOf(kw) !== -1 || entry.listName.indexOf(kw) !== -1) return 1;
    return 0;
}

const SEARCH_MAX_RESULTS = 50; // FR-08-2：上限 8 → 50，超出由渲染层给余量提示
const SEARCH_PAGE_SIZE = 50;   // 「+N 更多」每次追加条数（与首屏等量，懒加载分批渲染）
const SEARCH_SORT_MODES = [
    { key: 'relevance', label: '相关度' },
    { key: 'time', label: '时间' },
    { key: 'created', label: '创建时间' }
];
let _searchSortMode = 'relevance';
let _searchActiveIndex = -1;  // 键盘导航高亮（FR-08-3）
let _lastSearchResults = [];  // 当前渲染的结果集（Enter 取高亮项用）
let _lastSearchTotal = 0;
let _searchMatchedAll = [];   // 当前查询的完整匹配任务（「+N 更多」懒加载展开的数据源）
let _searchLoadedCount = 0;   // 已渲染条数（首屏 SEARCH_MAX_RESULTS，展开按 SEARCH_PAGE_SIZE 递增）
let _lastSearchQuery = '';    // 当前查询词（展开时复用，不必重新解析输入）

// 搜索态状态复位（切模式 / 清空输入时用）
function _resetSearchLazyState() {
    _searchActiveIndex = -1;
    _lastSearchResults = [];
    _lastSearchTotal = 0;
    _searchMatchedAll = [];
    _searchLoadedCount = 0;
    _lastSearchQuery = '';
}

// 搜索态状态写入（searchTasks 结果落库，供懒加载展开复用）
function _setSearchLazyState(query, r) {
    _searchActiveIndex = -1;
    _lastSearchResults = r.results;
    _lastSearchTotal = r.total;
    _searchMatchedAll = r.matched || r.results;
    _searchLoadedCount = r.results.length;
    _lastSearchQuery = query;
}

function setSearchSortMode(mode) {
    _searchSortMode = mode;
    // 排序切换后重算并重渲染当前查询（保持查询词与高亮复位）
    const input = document.getElementById('command-palette-input');
    const resultsContainer = document.getElementById('command-palette-results');
    if (!input || !resultsContainer) return;
    const value = input.value.trim();
    if (!value.startsWith('/s ')) return;
    const query = value.slice(3).trim();
    if (!query) return;
    const r = searchTasks(query);
    _setSearchLazyState(query, r);
    resultsContainer.innerHTML = renderSearchResults(r.results, query, r.total);
}

// 搜索主入口：解析筛选 token → 过滤 → 多关键词 AND 匹配 → 排序 → 截断 50
// 返回 { results: <task[]>, total: <number> }
function searchTasks(query) {
    if (!_searchIndexReady || _searchIndexDirty) rebuildSearchIndex();
    const parsed = _parseSearchQuery(query);
    const matched = [];
    for (let i = 0; i < _searchIndex.length; i++) {
        const s = _searchIndex[i];
        if (parsed.listFilter && s.listName.indexOf(parsed.listFilter) === -1) continue;
        if (parsed.tagFilter && s.tags.indexOf(parsed.tagFilter) === -1) continue;
        if (parsed.isFilters.length && !_searchTaskPassIsFilters(s.task, parsed.isFilters)) continue;
        if (parsed.keywords.length) {
            let score = 0, allHit = true;
            for (let j = 0; j < parsed.keywords.length; j++) {
                const sc = _searchHitScore(s, parsed.keywords[j]);
                if (!sc) { allHit = false; break; }
                score += sc;
            }
            if (!allHit) continue;
            s._score = score; // 瞬态评分，随下次搜索重算
        } else {
            s._score = 0;
        }
        matched.push(s);
    }
    const startTimeOf = t => t.startTime ? new Date(t.startTime).getTime() : Infinity;
    if (_searchSortMode === 'time') {
        matched.sort((a, b) => startTimeOf(a.task) - startTimeOf(b.task)); // startTime 近 → 远，无日期排尾
    } else if (_searchSortMode === 'created') {
        matched.sort((a, b) => new Date(b.task.createdAt || 0).getTime() - new Date(a.task.createdAt || 0).getTime()); // 新 → 旧
    } else {
        // 相关度（默认）：权重降序 → 同权重 startTime 近者优先（无日期排尾）
        matched.sort((a, b) => (b._score - a._score) || (startTimeOf(a.task) - startTimeOf(b.task)));
    }
    const total = matched.length;
    return {
        results: matched.slice(0, SEARCH_MAX_RESULTS).map(s => s.task), // 首屏
        total,
        matched: matched.map(s => s.task)                               // 完整匹配（「+N 更多」展开用）
    };
}

// ---- 命中高亮（FR-08-4 / C8-2）----
// 安全序：在原始文本上定位命中区间 → 切片 → escapeHtml 各段 → 拼 <mark>；禁止反向操作
function _highlightText(text, keywords) {
    const raw = text || '';
    if (!raw || !keywords || !keywords.length) return escapeHtml(raw);
    const lower = raw.toLowerCase();
    let hit = -1, kwLen = 0;
    for (const kw of keywords) {
        const i = lower.indexOf(kw);
        if (i !== -1) { hit = i; kwLen = kw.length; break; }
    }
    if (hit === -1) return escapeHtml(raw);
    const MARK_CLS = 'accent-chip rounded px-0.5';
    return escapeHtml(raw.slice(0, hit))
        + '<mark class="' + MARK_CLS + '">' + escapeHtml(raw.slice(hit, hit + kwLen)) + '</mark>'
        + escapeHtml(raw.slice(hit + kwLen));
}

// notes 命中片段：命中位置前后约 40 字符的 snippet，片段内高亮；未命中返回 ''
function _notesSnippet(text, keywords) {
    const raw = (text || '').trim();
    if (!raw || !keywords || !keywords.length) return '';
    const lower = raw.toLowerCase();
    let hit = -1;
    for (const kw of keywords) {
        const i = lower.indexOf(kw);
        if (i !== -1) { hit = i; break; }
    }
    if (hit === -1) return '';
    const start = Math.max(0, hit - 40);
    const end = Math.min(raw.length, hit + 40);
    return (start > 0 ? '…' : '') + _highlightText(raw.slice(start, end), keywords) + (end < raw.length ? '…' : '');
}

// ---- 搜索历史（FR-08-6）：localStorage 最近 10 条，不进 settings（避免入全量 PUT 载荷）----
const SEARCH_HISTORY_KEY = 'tacklist_search_history';
const SEARCH_HISTORY_MAX = 10;

function _loadSearchHistory() {
    try {
        const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr.filter(x => typeof x === 'string') : [];
    } catch (e) { return []; }
}

function _saveSearchHistory(arr) {
    try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(arr)); } catch (e) { /* 配额满等场景静默放弃 */ }
}

function _addSearchHistory(query) {
    const q = (query || '').trim();
    if (!q) return;
    let arr = _loadSearchHistory().filter(x => x !== q);
    arr.unshift(q);
    if (arr.length > SEARCH_HISTORY_MAX) arr = arr.slice(0, SEARCH_HISTORY_MAX);
    _saveSearchHistory(arr);
}

// 内联 onclick 的 JS 字符串字面量安全化（' 与 \ 转义）
function _jsStr(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }

function removeSearchHistoryItem(query) {
    _saveSearchHistory(_loadSearchHistory().filter(x => x !== query));
    // 删除后即时刷新（仅当当前处于空输入历史视图）
    const input = document.getElementById('command-palette-input');
    const resultsContainer = document.getElementById('command-palette-results');
    if (input && resultsContainer && !input.value.trim()) {
        resultsContainer.innerHTML = renderCommandPaletteHome();
    }
}

// 点击历史词：填入 /s 词 并走一遍 input 流程（搜索立即执行）
function _useSearchHistory(query) {
    const input = document.getElementById('command-palette-input');
    if (!input) return;
    input.value = '/s ' + query;
    input.focus();
    handleCommandPaletteInput({});
}

// 空输入首页：只保留搜索历史；最近模板仅在输入 `*` 后展示
function renderCommandPaletteHome() {
    return renderSearchHistory();
}

// 空输入时展示搜索历史（V8-8）；无历史返回 ''（维持空白）
function renderSearchHistory() {
    const arr = _loadSearchHistory();
    if (!arr.length) return '';
    return `<div class="px-5 py-2 text-xs text-theme-muted flex items-center gap-2 border-b border-theme sticky top-0 bg-theme-secondary">
            <i class="fas fa-clock-rotate-left"></i>最近搜索
        </div>` + arr.map(q => `
        <div class="px-3 py-1">
            <div class="task-row flex items-center gap-3 py-2 px-3 rounded-lg hover:bg-theme-tertiary transition cursor-pointer group"
                 onclick="_useSearchHistory('${_jsStr(q)}')">
                <i class="fas fa-magnifying-glass text-xs text-theme-muted flex-shrink-0"></i>
                <span class="flex-1 text-sm text-theme-primary truncate min-w-0">${escapeHtml(q)}</span>
                <button class="opacity-0 group-hover:opacity-100 text-theme-muted hover:text-red-400 transition px-1 flex-shrink-0" title="删除该记录"
                        onclick="event.stopPropagation(); removeSearchHistoryItem('${_jsStr(q)}')">
                    <i class="fas fa-times text-xs"></i>
                </button>
            </div>
        </div>`).join('');
}

function renderSearchHint() {
    return `<div class="px-5 py-6 text-center text-theme-secondary text-sm">
        <i class="fas fa-search mr-2"></i>输入关键词搜索任务
    </div>`;
}

// 排序切换（紧凑三态，仅 /s 有结果时渲染于结果区顶部）
function _renderSearchSortToggle() {
    return `<div class="flex items-center gap-2 px-5 py-2 border-b border-theme text-xs text-theme-secondary sticky top-0 bg-theme-secondary z-[1]">
        <i class="fas fa-sort-amount-down text-theme-muted"></i><span>排序</span>
        <div class="flex gap-1">
        ${SEARCH_SORT_MODES.map(m => `<button type="button" class="px-2 py-0.5 rounded transition ${_searchSortMode === m.key ? 'accent-chip font-bold' : 'hover:bg-theme-tertiary text-theme-secondary'}" onclick="setSearchSortMode('${m.key}')">${m.label}</button>`).join('')}
        </div>
    </div>`;
}

// 键盘导航高亮同步：不整块重渲染，仅在 DOM 上切换高亮类并滚动到可见（FR-08-3）
function _updateSearchActiveHighlight() {
    const container = document.getElementById('command-palette-results');
    if (!container) return;
    container.querySelectorAll('[data-search-index]').forEach(row => {
        const idx = parseInt(row.getAttribute('data-search-index'), 10);
        const inner = row.firstElementChild;
        if (inner) inner.classList.toggle('bg-theme-tertiary', idx === _searchActiveIndex);
    });
    const active = container.querySelector(`[data-search-index="${_searchActiveIndex}"]`);
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
}

function renderSearchResults(results, query, total) {
    if (results.length === 0) {
        return `<div class="px-5 py-6 text-center text-theme-secondary text-sm">
            <i class="fas fa-search mr-2"></i>未找到匹配「${escapeHtml(query)}」的任务
        </div>`;
    }
    const keywords = _parseSearchQuery(query).keywords;
    const header = _renderSearchSortToggle();
    const body = results.map((task, idx) => _renderSearchRow(task, idx, keywords)).join('');
    // 超出首屏的部分给「+N 更多」懒加载入口（点击按 SEARCH_PAGE_SIZE 追加，不一次性全渲染）
    return header + body + _renderSearchMoreFooter(total - results.length);
}

// 单条搜索结果行（首屏渲染与「+N 更多」追加共用同一份模板）
// 注：搜索结果行是「查看」而非「操作」——不带完成勾选框、不带开始专注按钮，
//     避免搜索时顺手改完成态或直接进入专注；这两项请在点开的任务详情面板里操作。
function _renderSearchRow(task, idx, keywords) {
    const list = lists.find(l => l.id === task.listId);
    const listColor = list ? list.color : '#9ca3af';
    const listName = list ? list.name : '';
    const focusMinutes = getTaskFocusMinutes(task.id);
    // 与任务视图共用统一口径：近端相对词、更早日期带绝对日期（非今年带年份）
    const timeDisplay = formatTaskListTime(task);
    const progress = task.progress || 0;
    const quadColors = getQuadrantColorClass(task);
    const isOverdue = isTaskOverdue(task);
    const timeTextClass = isOverdue ? OVERDUE_TEXT_CLASS : 'text-theme-primary';
    const tagCapsules = renderTagCapsules(task, 'auto', 'right');
    const snippet = _notesSnippet((task.notes || '') + ' ' + (task.description || ''), keywords);

    return `<div class="px-3 py-1" data-search-index="${idx}">
            <div class="task-list-item cmd-search-item task-row relative flex items-center gap-3 py-2.5 px-3 rounded-r-lg ${quadColors.bg} hover:opacity-85 transition cursor-pointer group ${task.completed ? 'opacity-55' : ''} ${idx === _searchActiveIndex ? 'bg-theme-tertiary' : ''}"
                 data-list-id="${task.listId || 'default'}"
                 title="点击查看详情（面板保持打开）；Ctrl+点击 关闭面板并直接编辑"
                 onclick="event.stopPropagation(); openSearchResultDetail(event, '${task.id}')">
                <div class="task-list-color-bar" style="background-color: ${_extTaskBarColor(task, getTaskBarColor(task, listColor))};"></div>
                ${_extTaskIconHtml(task)}<div class="flex-1 min-w-0"><span class="flex items-center block text-sm ${task.completed ? 'text-theme-secondary' : 'text-theme-primary'} truncate min-w-0">${_highlightText(task.title || '新任务', keywords)}</span>${snippet ? `<span class="block text-xs text-theme-muted truncate mt-0.5">${snippet}</span>` : ''}</div>
                <div class="flex items-center gap-2 flex-shrink-0 text-xs text-theme-primary whitespace-nowrap">
                    ${tagCapsules}
                    ${renderTaskProgressBadge(progress, { iconClass: 'text-accent-light' })}
                    ${focusMinutes > 0 ? `<span class="flex items-center gap-1"><i class="fas fa-stopwatch text-red-400"></i>${formatFocusMinutes(focusMinutes)}</span>` : ''}
                    ${listName ? `<span class="flex items-center gap-1"><span class="w-1.5 h-1.5 rounded-full" style="background-color: ${listColor}"></span><span class="hidden sm:inline">${listName}</span></span>` : ''}
                </div>
                ${timeDisplay ? `<span class="flex-shrink-0 text-xs ${timeTextClass} whitespace-nowrap" style="text-align: right;">${timeDisplay}</span>` : ''}
            </div>
        </div>`;
}

// 搜索结果行点击：
//  • 普通点击 → 浮层模式的详情面板（命令面板保持打开，便于连续切换查看多个任务）
//  • Ctrl/⌘ + 点击 → 常规右栏详情 + 关闭命令面板，直接落回普通编辑界面
function openSearchResultDetail(e, taskId) {
    if (e && (e.ctrlKey || e.metaKey)) {
        // 已处于浮层模式（先普通点击打开过一个任务）时先落回常规右栏，
        // 否则 closeCommandPalette 会把浮层模式的详情一并关掉
        if (typeof exitTaskDetailModalKeepOpen === 'function') exitTaskDetailModalKeepOpen();
        openTaskDetailPanel(taskId);
        closeCommandPalette();
        return;
    }
    openTaskDetailModal(taskId);
}

// 结果区底部「+N 更多」：点击按 SEARCH_PAGE_SIZE 追加下一批（懒加载，参考任务视图的分批渲染思路，
// 不一次性把上千条塞进 DOM）。无剩余时返回空串。
function _renderSearchMoreFooter(remain) {
    if (typeof remain !== 'number' || remain <= 0) return '';
    return `<div id="cmd-search-more" class="px-5 py-2.5 text-center text-xs border-t border-theme">
            <button type="button" class="accent-ink-strong hover:underline transition"
                    onclick="expandSearchResults()">+${remain} 更多</button>
        </div>`;
}

// 「+N 更多」：增量插入下一批结果行（不整块重渲染，滚动位置与键盘高亮均不丢）
function expandSearchResults() {
    const container = document.getElementById('command-palette-results');
    if (!container) return;
    const footer = document.getElementById('cmd-search-more');
    const startIdx = _searchLoadedCount;
    const next = _searchMatchedAll.slice(startIdx, startIdx + SEARCH_PAGE_SIZE);
    if (!next.length) { if (footer) footer.remove(); return; }

    const keywords = _parseSearchQuery(_lastSearchQuery).keywords;
    const html = next.map((task, i) => _renderSearchRow(task, startIdx + i, keywords)).join('');
    if (footer) footer.insertAdjacentHTML('beforebegin', html);
    else container.insertAdjacentHTML('beforeend', html);

    _searchLoadedCount = startIdx + next.length;
    _lastSearchResults = _searchMatchedAll.slice(0, _searchLoadedCount);

    const remain = _searchMatchedAll.length - _searchLoadedCount;
    if (remain <= 0) { if (footer) footer.remove(); }
    else if (footer) footer.outerHTML = _renderSearchMoreFooter(remain);
}

// ==================== NLP 解析 (FR-28) ====================

function parseNLPInput(input) {
    let text = input;
    let startTime = null;
    let isAllDay = true;
    let endTime = null;
    let repeat = null;
    let listId = null;
    let important = false;
    let urgent = false;
    let removedParts = [];
    let notes = '';
    let titleText = '';
    let fuzzyConflict = false; // 模糊时段词命中后由冲突检测回绕产生
    let dayOffset = 0;         // 相对日期的跨天偏移天数（明天=1 / 后天=2 / 大后天=3 / N天后=N）
    let lateNightWarning = false; // 凌晨时段(00:00-06:00) + 跨天相对日期 的提醒标记
    let rangeTimeIgnored = false; // 跨天区间混写具体时刻：时刻已剥离忽略，供预览弱提示（M2）
    let dateLikeUnparsed = false; // 输入疑似含日期写法但解析失败（如「2月30日」），供预览弱提示（L3）
    let fuzzyWord = '';           // 冲突/顺延后命中的时段词原文，供提示文案（M4）
    let fuzzyMoved = false;       // 智能排程后落点偏离偏好时间（已过顺延/冲突回绕），供预览提示（M4）

    // 0. 用 | 分割：|之前为标题，|之后为详情
    const pipeIndex = text.indexOf('|');
    if (pipeIndex !== -1) {
        titleText = text.substring(0, pipeIndex).trim();
        notes = text.substring(pipeIndex + 1).trim();
    } else {
        titleText = text;
    }

    // 1. 从标题中解析优先级：!!! > !! > !
    const priorityMatch = titleText.match(/!!!|!!|!/);
    if (priorityMatch) {
        const p = priorityMatch[0];
        if (p === '!!!') { important = true; urgent = true; }
        else if (p === '!!') { important = true; urgent = false; }
        else if (p === '!') { important = false; urgent = true; }
        titleText = titleText.replace(p, ' ');
        removedParts.push(p);
    }

    // 2. 从标题中解析清单：~清单名
    //    `~` 同时是区间分隔符（11/16~11/18），紧贴日期时按区间处理，不能当清单名剥走
    let listMatch = null;
    {
        const _listRe = /~(\S+)/g;
        let _lm;
        while ((_lm = _listRe.exec(titleText)) !== null) {
            if (nlpIsDateRangeTilde(titleText, _lm.index)) continue;
            listMatch = _lm;
            break;
        }
    }
    if (listMatch) {
        const listName = listMatch[1];
        const foundList = lists.find(l => l.name === listName && !l.isFolder);
        if (foundList) {
            listId = foundList.id;
        }
        titleText = titleText.replace(listMatch[0], ' ');
        removedParts.push(listMatch[0]);
    }

    // 2.5 从标题中解析标签：#标签名（支持多个#标签，不存在则标记待创建）。
    // 必须单遍 replace 完成「提取 + 剥离」：此前在 exec 循环里边遍历边缩短字符串，
    // 全局正则的 lastIndex 仍指向旧串位置，会跳过紧邻的下一个 #标签
    // （多选标签后面板输入形如「#a #b 标题」，#b 会原样泄漏进任务标题）
    const tagIds = [];
    const tagNamesToCreate = [];
    titleText = titleText.replace(/#(\S+)/g, (full, name) => {
        let foundTag = (settings.tags || []).find(t => t.name === name);
        if (foundTag) {
            tagIds.push(foundTag.id);
        } else {
            // 标签不存在，标记待创建（不在输入时创建，避免中间状态）
            tagNamesToCreate.push(name);
        }
        removedParts.push(full);
        return ' ';
    });

    // 3. 解析日期和时间（先从标题解析，再从详情解析）
    // 设置项 cmdRemoveTimeText：是否从标题中移除已解析的日期/时间文字
    const removeTimeText = settings.cmdRemoveTimeText !== false;
    if (!startTime) {
        const titleDateResult = parseNLPDate(titleText);
        if (titleDateResult) {
            dayOffset = titleDateResult.dayOffset || 0;
            rangeTimeIgnored = !!titleDateResult.rangeTimeIgnored;
            if (titleDateResult._fuzzyResolve) {
                // 模糊时段词：交由 resolveFuzzyTimeConflict 做顺延 + 冲突检测
                const resolved = resolveFuzzyTimeConflict(titleDateResult.date, titleDateResult._fuzzyResolve);
                startTime = resolved.startTime;
                isAllDay = false;
                endTime = null;
                // 模糊时段词与重复规则可以共存（「每天早上 跑步」），重复信息不能被抹掉
                repeat = titleDateResult.repeat || null;
                fuzzyConflict = resolved.conflict;
                // M4：提示素材。徽章只在真冲突时有意义；「已过顺延/冲突回绕」等静默偏移
                // 统一以「落点 ≠ 偏好时间」判定，给整行弱提示说明最终落点
                if (resolved.conflict) {
                    fuzzyWord = titleDateResult._fuzzyResolve.text || '';
                }
                if (resolved.prefTime && resolved.startTime
                    && resolved.startTime.getTime() !== resolved.prefTime.getTime()) {
                    fuzzyMoved = true;
                    fuzzyWord = fuzzyWord || titleDateResult._fuzzyResolve.text || '';
                }
            } else {
                startTime = titleDateResult.date;
                isAllDay = titleDateResult.isAllDay;
                endTime = titleDateResult.endTime || null;
                repeat = titleDateResult.repeat || null;
            }
            if (removeTimeText) {
                titleDateResult.matches.forEach(m => {
                    titleText = titleText.replace(m, ' ');
                });
            }
            removedParts.push(...titleDateResult.matches);
        } else {
            // L3：标题里疑似有日期写法但整体解析失败（如「2月30日」这类不存在的日期），
            // 用户会以为日期已记下，创建后才发现没有——预览区给弱提示。
            // 口径从严：只认「N月N日 / N日号 / 星期X（含本周日等前缀）」强日期写法（「周末」本就不参与解析，不算）
            if (/\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\d{1,2}\s*[日号]|(?:下下|下|本|这)?个?(?:周|星期)[一二三四五六日天]/.test(titleText)) {
                dateLikeUnparsed = true;
            }
        }
    }

    // 3.5 相对时间词（稍后/等等/一会儿）：仅当未识别到任何日期/时间时生效
    if (!startTime) {
        const _relPrefs = settings.commandTimePrefs || {};
        let _laterMins = (typeof _relPrefs.laterMinutes === 'number') ? _relPrefs.laterMinutes : 15;
        _laterMins = Math.max(5, Math.min(120, _laterMins));
        for (let ri = 0; ri < FUZZY_RELATIVE_WORDS.length; ri++) {
            const rw = FUZZY_RELATIVE_WORDS[ri];
            if (titleText.indexOf(rw) !== -1) {
                const dt = new Date();
                dt.setMinutes(dt.getMinutes() + _laterMins, 0, 0);
                startTime = dt;
                isAllDay = false;
                removedParts.push(rw);
                if (removeTimeText) titleText = titleText.replace(rw, ' ');
                break;
            }
        }
    }
    if (!startTime && notes) {
        const notesDateResult = parseNLPDate(notes);
        if (notesDateResult) {
            dayOffset = notesDateResult.dayOffset || 0;
            rangeTimeIgnored = rangeTimeIgnored || !!notesDateResult.rangeTimeIgnored;
            if (notesDateResult._fuzzyResolve) {
                // 模糊时段词：与标题分支同口径，交由 resolveFuzzyTimeConflict 做顺延 + 冲突检测
                // （否则 notes 里「明天早上交」会落成当天 00:00 而非偏好时段）
                const resolved = resolveFuzzyTimeConflict(notesDateResult.date, notesDateResult._fuzzyResolve);
                startTime = resolved.startTime;
                isAllDay = false;
                endTime = null;
                repeat = notesDateResult.repeat || null;
                fuzzyConflict = resolved.conflict;
                if (resolved.conflict) {
                    fuzzyWord = notesDateResult._fuzzyResolve.text || '';
                }
                if (resolved.prefTime && resolved.startTime
                    && resolved.startTime.getTime() !== resolved.prefTime.getTime()) {
                    fuzzyMoved = true;
                    fuzzyWord = fuzzyWord || notesDateResult._fuzzyResolve.text || '';
                }
            } else {
                startTime = notesDateResult.date;
                isAllDay = notesDateResult.isAllDay;
                endTime = notesDateResult.endTime || null;
                repeat = notesDateResult.repeat || null;
            }
            if (removeTimeText) {
                notesDateResult.matches.forEach(m => {
                    notes = notes.replace(m, ' ');
                });
            }
        }
    }

    // 3.6 凌晨提醒：当前处于 00:00-06:00 且命令使用了跨天相对日期（明天/后天/大后天/N天后）。
    //     凌晨时段用户口中的"明天"可能是其感知里的"当天"，故提示核对任务时间是否符合预期。
    const _curHour = new Date().getHours();
    lateNightWarning = !!(startTime && dayOffset >= 1 && _curHour >= 0 && _curHour < 6);

    // 3.7 @提及迁移：命令面板输入的是任务标题，而提及正文事实在详情（text 模式为 notes）。
    //     把标题中命中联系人的 @名字 移入 notes，标题保持干净；创建后由
    //     recomputeTaskPeopleIds 按正文重算 peopleIds，任务自动关联该联系人。
    if (titleText.indexOf('@') !== -1 && typeof parsePeopleMentions === 'function') {
        const mentions = parsePeopleMentions(titleText);
        if (mentions.length) {
            let moved = [];
            // 从后往前删除，保证前面的偏移不受影响
            for (let i = mentions.length - 1; i >= 0; i--) {
                const m = mentions[i];
                const end = m.end + (titleText.charAt(m.end) === ' ' ? 1 : 0);
                titleText = titleText.slice(0, m.start) + titleText.slice(end);
                moved.unshift('@' + m.name);
            }
            notes = (moved.join(' ') + (notes ? ' ' + notes : '')).trim();
        }
    }

    // 4. 清理标题：去除多余空格和已解析的标识
    titleText = titleText.replace(/\s+/g, ' ').trim();
    notes = notes.replace(/\s+/g, ' ').trim();

    // 5. 设置项 defaultTaskDate：未识别到日期时的默认日期
    if (!startTime && settings.defaultTaskDate && settings.defaultTaskDate !== 'none') {
        const defaultDate = getDefaultTaskDate(settings.defaultTaskDate);
        if (defaultDate) {
            startTime = defaultDate;
            isAllDay = true;
        }
    }

    return {
        title: titleText || '新任务',
        startTime,
        isAllDay,
        endTime,
        repeat,
        listId: listId || (settings.defaultListId || 'default'),
        tagIds,
        tagNamesToCreate,
        important,
        urgent,
        notes,
        removedParts,
        fuzzyConflict,
        fuzzyWord,
        fuzzyMoved,
        rangeTimeIgnored,
        dateLikeUnparsed,
        lateNightWarning
    };
}

// ==================== NLP 日期 / 时段文法（解析与区间识别共用） ====================
// 数字：阿拉伯数字或「一二三…十百千万两零」，与 parseNLPDate 内部 numPattern 同源
const NLP_NUM_NC = '(?:\\d{1,4}|[一二三四五六七八九十百千万两零]+)';
// 日期端点文法：单日期解析与区间两端共用同一套 token，保证「下周一到下周三」「11月16日至18日」同构。
// 注意顺序：长 token 在前（大前天 先于 前天、CN 月日 先于 裸日），否则会被前缀短 token 吃掉半截。
const NLP_DATE_TOKEN = [
    '\\d{4}年\\d{1,2}月\\d{1,2}[日号]',
    NLP_NUM_NC + '年' + NLP_NUM_NC + '月' + NLP_NUM_NC + '[日号]',
    '(?:下下|下|本|这)个?月' + NLP_NUM_NC + '[日号]',
    '\\d{1,2}月\\d{1,2}[日号]',
    NLP_NUM_NC + '月' + NLP_NUM_NC + '[日号]',
    '\\d{1,2}\\/\\d{1,2}',
    '\\d{1,2}[日号]',
    NLP_NUM_NC + '[日号]',
    '大前天|大后天|今天|明天|后天|昨天|前天|今日|明日|后日|昨日|前日',
    '(?:本|这|下|下下)?周末',
    NLP_NUM_NC + '天[以]?后',
    NLP_NUM_NC + '个?(?:周|星期|礼拜)[以]?后',
    NLP_NUM_NC + '个?月[以]?后',
    '(?:上上|上|下下|下|本|这)?(?:个)?(?:周|星期|礼拜)[一二三四五六日天]'
].join('|');
// 区间专用：额外容许「11.16」点号缩写（只出现在区间两端，避免把标题里的「版本 11.8」误判成日期）
const NLP_RANGE_TOKEN = '(?:' + NLP_DATE_TOKEN + '|\\d{1,2}\\.\\d{1,2})';
const NLP_RANGE_RE = new RegExp('从?(' + NLP_RANGE_TOKEN + ')\\s*(?:开始|起)?\\s*[到至~\\-—–]\\s*(' + NLP_RANGE_TOKEN + ')');
const NLP_DATE_TOKEN_START_RE = new RegExp('^(?:' + NLP_DATE_TOKEN + ')');
const NLP_DATE_TOKEN_END_RE = new RegExp('(?:' + NLP_DATE_TOKEN + ')$');

// `~` 既是「区间分隔符」又是「清单前缀」：左侧以日期结尾、右侧以日期开头时按区间处理，
// 否则「11/16~11/18」会被 parseNLPInput 的清单提取吃掉「~11/18」，结束日静默丢失
function nlpIsDateRangeTilde(text, idx) {
    if (text[idx] !== '~') return false;
    const left = text.slice(0, idx).replace(/\s+$/, '');
    const right = text.slice(idx + 1).replace(/^\s+/, '');
    if (!left || !right) return false;
    return NLP_DATE_TOKEN_END_RE.test(left) && NLP_DATE_TOKEN_START_RE.test(right);
}

// 时段词：语义类别决定「12 小时制 → 24 小时制」的折算方式。
//   dawn 凌晨（12 点 → 当日 0 点）        morning 早/早上/上午（不改）
//   noon 中午（1-5 点后移半天）           afternoon 午后/下午（不足 12 点后移半天）
//   evening 傍晚/晚/晚上/夜里（不足 12 点后移半天；12 点 → 次日 0 点）
//   night 深夜/半夜/午夜（不改；12 点 → 次日 0 点）
// 词表必须长词在前，否则「晚上」会被「晚」截断、「早上」会被「早」截断；
// 今晚/明晚/今早/明早 这类「日期+时段」合写字整体入表，由 NLP_PERIOD_DAY_OFFSET 补日期
const NLP_PERIOD_WORDS = '今晚|明晚|今早|明早|今晨|明晨|凌晨|早上|早晨|清晨|上午|中午|正午|午后|下午|傍晚|晚上|夜里|夜间|深夜|半夜|午夜|早|晚';
const NLP_PERIOD_KIND = {
    '今晚': 'evening', '明晚': 'evening', '今早': 'morning', '明早': 'morning', '今晨': 'morning', '明晨': 'morning',
    '凌晨': 'dawn', '早上': 'morning', '早晨': 'morning', '清晨': 'morning', '上午': 'morning', '早': 'morning',
    '中午': 'noon', '正午': 'noon', '午后': 'afternoon', '下午': 'afternoon', '傍晚': 'evening',
    '晚上': 'evening', '夜里': 'evening', '夜间': 'evening', '晚': 'evening',
    '深夜': 'night', '半夜': 'night', '午夜': 'night'
};
// 合写时段词隐含的日期偏移（仅在没有其它日期词时生效）：今晚=今天 / 明晚=明天
const NLP_PERIOD_DAY_OFFSET = { '今晚': 0, '今早': 0, '今晨': 0, '明晚': 1, '明早': 1, '明晨': 1 };

function nlpDaysInMonth(year, monthIndex) {
    return new Date(year, monthIndex + 1, 0).getDate();
}

// 时段折算：返回 { hour, roll }，roll=1 表示该时刻实际落在次日（晚上 12 点 = 24:00）
function nlpApplyPeriod(hour, kind) {
    if (kind === 'dawn') return { hour: hour === 12 ? 0 : hour, roll: 0 };
    if (kind === 'morning') return { hour: hour, roll: 0 };
    if (kind === 'noon') return { hour: (hour >= 1 && hour <= 5) ? hour + 12 : hour, roll: 0 };
    if (kind === 'afternoon') return { hour: hour < 12 ? hour + 12 : hour, roll: 0 };
    if (kind === 'evening') return hour === 12 ? { hour: 0, roll: 1 } : { hour: hour < 12 ? hour + 12 : hour, roll: 0 };
    if (kind === 'night') return hour === 12 ? { hour: 0, roll: 1 } : { hour: hour, roll: 0 };
    return { hour: hour, roll: 0 };
}

/**
 * NLP 日期时间解析（增强版）
 * 支持格式：
 *   - 今天/明天/后天/大后天，昨天/前天/大前天
 *   - N天后 / N周后 / N个月后 / 半个月后 / N小时·分钟后 / 半小时后 / 一个半小时后（支持中文数字）
 *   - 周X / 星期X / 礼拜X，可带 上·上上·下·下下·这·本 前缀；周末/本周末/下周末（→ 周六~周日）
 *   - X月X日 / X月X号 / YYYY年M月D日 / YYYY/M/D / YYYY-M-D / YYYY.M.D / M/D（均支持中文数字）
 *   - X号 / X日（当月X号，当月无该日则顺延到有该日的月份）
 *   - 本月/这月/下月/下下月 + X号
 *   - 月初/月底/本月底/下月初/年底/年末/明年底
 *   - 时段词：凌晨/早·早上·早晨·清晨·上午/中午/午后·下午/傍晚·晚·晚上·夜里/深夜·半夜·午夜
 *     以及「今晚/明晚/今早/明早」合写（自带日期偏移）；时段词与数字之间允许空格
 *   - X点X分 / X点半 / X点一刻 / X点三刻 / X点(X)分 / 9:30
 *   - 时间段：从X点到Y点 / X点到Y点 / X点-Y点（两端时段词各自独立折算）
 *   - 跨天全天区间（产出开始日 + 结束日，isAllDay=true）：
 *       今天到明天 / 明天至大后天 / 5天后~8天后 / 明天开始到周五
 *       下周一到下周三 / 这周一到周三 / 周一到周三 / 周五到下周一 / 下周一至周五
 *       11月16日到11月18日 / 11月16日至18日 / 11月30日-12月2日 / 12月30日到1月2日（跨年）
 *       28号到下月3号 / 11.16-11.18 / 周末到周一
 *     分隔符：到 / 至 / ~ / - / —（两端须都是日期词，与「X点到Y点」时段互斥）
 *   - 期限后缀：X之前 / X以前 / X为止（与日期一并消费，不残留进标题）
 *   - 重复：每天·每晚·每早 / 每周X / 每月X号 / 每年X月X日 / 每N天·周·月·年 / 每个工作日 / 每个节假日假期前一天
 *   - 组合：明天下午3点 / 下周一上午9点半 / 3天后下午2点到5点 / 每天早上 跑步
 * 不支持（刻意）：裸「本周/下周/下下周」「十二月」这类无具体日子的写法、每周多选（周一三五）、
 *   每月最后一天、24 点写法（「晚上12点」按 00:00 处理）
 */
function parseNLPDate(text) {
    const now = new Date();
    let date = null;
    let isAllDay = true;
    let endTime = null;
    let repeat = null;
    let matches = [];
    let remaining = text;
    let hour = null;
    let minute = 0;
    let endHour = null;
    let endMinute = 0;
    let periodSpecified = false;    // 起始时刻是否自带时段词
    let endPeriodSpecified = false; // 结束时刻是否自带时段词（时间段两端的时段词互不覆盖）
    let startPeriodWord = '';       // 起始时刻的时段词（凌晨/上午/下午/晚上），供结束时刻继承语义
    let startKind = '';             // 起始时刻的时段语义类别（dawn/morning/noon/afternoon/evening/night）
    let pendingPeriodWord = '';     // 「每晚/每早」等合写重复词挂起的时段词，供时刻解析继承
    let startRoll = 0;              // 起始时刻是否落到次日（晚上十二点 = 次日 00:00）
    let endRoll = 0;                // 结束时刻是否落到次日
    let _fuzzyResolve = null; // 命中模糊时段词时携带 {key,min,max,prefMin,text}，供 parseNLPInput 后处理
    let rangeTimeIgnored = false; // 跨天区间混写具体时刻：时刻写法已剥离且忽略，供预览弱提示（M2）
    // 相对日期的跨天偏移天数：明天=1 / 后天=2 / 大后天=3 / N天后=N；今天与具体日期=0。
    // 供 parseNLPInput 判断「凌晨时段 + 跨天相对日期」时给出提醒。
    let dayOffset = 0;

    // --- 辅助函数 ---
    const cnNumMap = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '两': 2, '零': 0 };
    const numPattern = '(\\d{1,4}|[一二三四五六七八九十百千万两零]+)';
    function parseCnNum(str) {
        if (/^\d+$/.test(str)) return parseInt(str);
        if (str === '十') return 10;
        if (str.startsWith('十')) return 10 + (cnNumMap[str[1]] || 0);
        if (str.endsWith('十')) return (cnNumMap[str[0]] || 0) * 10;
        if (str.length === 1) return cnNumMap[str] || 0;
        // 处理更复杂的中文数字
        let result = 0;
        for (let j = 0; j < str.length; j++) {
            const ch = str[j];
            if (ch === '百') { result = (result || 0) * 100; }
            else if (ch === '十') { result += (result === 0 ? 10 : 10); }
            else { const n = cnNumMap[ch]; if (n !== undefined) result += n; }
        }
        return result || 0;
    }
    function parseHour(str) {
        if (/^\d+$/.test(str)) return parseInt(str);
        return parseCnNum(str);
    }

    const dayMap = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 };

    // 非捕获数字（用于自建正则时保证分组序号稳定）
    const numNC = '(?:\\d{1,4}|[一二三四五六七八九十百千万两零]+)';
    // 中文年份「二零二六」按位拼读，不能走 parseCnNum（会按十百千累加）
    function parseCnYear(str) {
        if (/^\d+$/.test(str)) return parseInt(str, 10);
        const map = { '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
        if (str.length >= 3) {
            let y = 0;
            for (const ch of str) {
                const v = map[ch];
                if (v === undefined) return 0;
                y = y * 10 + v;
            }
            return y;
        }
        return parseCnNum(str);
    }

    const _todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const _addDays = (base, n) => { const d = new Date(base); d.setDate(d.getDate() + n); return d; };
    // 本周一（以周一为一周之始，与区间/单日期共用同一基准）
    const _thisMonday = () => _addDays(_todayStart, -((_todayStart.getDay() + 6) % 7));

    // 「周末」按工作日模式解析（决策：跟随模式，不再固定周六~周日）。
    // 返回 { start, span }：start=休息段首日、span=连续休息天数（闭区间 start..start+span-1）。
    // off = 0(本周/本)/1(下周)/2(下下周)；自定义周期无周对齐 → 走「第 N 个即将到来的连续休息段」。
    const _resolveModeWeekend = (off) => {
        const mode = (typeof getWorkdayMode === 'function') ? getWorkdayMode() : { type: 'double' };
        const valid = (typeof isValidWorkdayMode === 'function') ? isValidWorkdayMode(mode) : false;
        const t = valid ? mode.type : 'double';
        if (t === 'custom') {
            // 自定义周期：从今天起找第 (off+1) 个连续休息段
            let cursor = new Date(_todayStart);
            let found = null;
            for (let i = 0; i <= off; i++) {
                let d = new Date(cursor);
                if (!isWorkday(d)) {
                    while (!isWorkday(_addDays(d, -1))) d = _addDays(d, -1);   // 回溯到段首
                } else {
                    let guard = 0;
                    while (isWorkday(d) && guard++ < 400) d = _addDays(d, 1);  // 下一个休息日 = 段首
                }
                let span = 0, c = new Date(d);
                while (!isWorkday(c) && span < 60) { span++; c = _addDays(c, 1); }
                found = { start: d, span: Math.max(span, 1) };
                cursor = _addDays(d, span);   // 跳过本段，找下一段
            }
            return found;
        }
        const weekMonday = _addDays(_thisMonday(), off * 7);
        if (t === 'single') {
            const rd = mode.restDay || 0;
            return { start: _addDays(weekMonday, (rd + 6) % 7), span: 1 };
        }
        if (t === 'alternating') {
            const big = (typeof isBigWeek === 'function') ? isBigWeek(_addDays(weekMonday, 3)) : null;
            const rd = mode.restDay || 0;
            if (big === true) return { start: _addDays(weekMonday, (rd + 6) % 7), span: 2 };  // 大周：休前一天 + 所选日，连休两天
            return { start: _addDays(weekMonday, (rd + 6) % 7), span: 1 };                    // 小周：仅休所选日一天
        }
        return { start: _addDays(weekMonday, 5), span: 2 };                                  // 双休：周六~周日
    };

    // --- 重复规则解析（优先级最高，先匹配） ---
    let m;
    m = remaining.match(/每个工作日/);
    if (m) {
        repeat = { type: 'daily', repeatMode: 'startTime', workdayOnly: true };
        matches.push(m[0]);
        remaining = remaining.replace(m[0], ' ');
        if (!date) { date = new Date(now); date.setHours(0,0,0,0); }
    }

    // "每个节假日假期前一天" → repeat: { type: 'yearly', repeatMode: 'startTime', beforeHoliday: true }
    if (!repeat) {
        m = remaining.match(/每个?节假日前一天/);
        if (m) {
            repeat = { type: 'yearly', repeatMode: 'startTime', beforeHoliday: true };
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
            if (!date) { date = new Date(now); date.setHours(0,0,0,0); }
        }
    }

    // "每天"（每晚/每早/每晨 这三个合写形式同时隐含时段语义）→ repeat: { type: 'daily' }
    if (!repeat) {
        m = remaining.match(/每天|每晚|每早|每晨/);
        if (m) {
            repeat = { type: 'daily', repeatMode: 'startTime' };
            // 合写的时段部分不进 matches（否则标题里删不掉「晚」），改为挂起到时刻解析
            if (m[0] === '每晚') pendingPeriodWord = '晚上';
            else if (m[0] === '每早' || m[0] === '每晨') pendingPeriodWord = '早上';
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
            if (!date) { date = new Date(now); date.setHours(0,0,0,0); }
        }
    }

    // "每周X" → repeat: { type: 'weekly', dayOfWeek: N }
    if (!repeat) {
        m = remaining.match(/每(?:周|星期|礼拜)([一二三四五六日天])/);
        if (m) {
            const targetDay = dayMap[m[1]];
            if (targetDay !== undefined) {
                repeat = { type: 'weekly', repeatMode: 'startTime', dayOfWeek: targetDay };
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
                date = new Date(now);
                const currentDay = date.getDay();
                let daysAhead = targetDay - currentDay;
                // 今天正是该星期几时从今天开始（与「周X」单日期口径一致）
                if (daysAhead < 0) daysAhead += 7;
                date.setDate(date.getDate() + daysAhead);
                date.setHours(0,0,0,0);
            }
        }
    }

    // "每月X号/X日" → repeat: { type: 'monthly', dayOfMonth: N }
    if (!repeat) {
        m = remaining.match(new RegExp('每月(' + numNC + ')[号日]'));
        if (m) {
            const day = parseCnNum(m[1]);
            if (day >= 1 && day <= 31) {
                repeat = { type: 'monthly', repeatMode: 'startTime', dayOfMonth: day };
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
                // 今天就是该日时从今天开始（用 00:00 比较，避免「已过时刻」被推到下月）
                let y = now.getFullYear(), mo = now.getMonth();
                for (let i = 0; i < 24; i++) {
                    const cand = new Date(y, mo, 1);
                    cand.setDate(day);
                    if (cand.getDate() === day && cand >= _todayStart) { date = cand; break; }
                    mo++;
                    if (mo > 11) { mo = 0; y++; }
                }
                if (date) date.setHours(0, 0, 0, 0);
            }
        }
    }

    // "每年X月X日" → repeat: { type: 'yearly', month: N, day: N }
    if (!repeat) {
        m = remaining.match(new RegExp('每年(' + numNC + ')月(' + numNC + ')[日号]'));
        if (m) {
            const month = parseCnNum(m[1]);
            const day = parseCnNum(m[2]);
            if (month >= 1 && month <= 12 && day >= 1 && day <= nlpDaysInMonth(now.getFullYear(), month - 1)) {
                repeat = { type: 'yearly', repeatMode: 'startTime', month: month, day: day };
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
                date = new Date(now.getFullYear(), month - 1, day);
                if (date < _todayStart) date.setFullYear(date.getFullYear() + 1);
                date.setHours(0, 0, 0, 0);
            }
        }
    }

    // --- 每 N 天/周/月/年（自定义间隔重复）：每两天 / 每两周 / 每3个月 ---
    if (!repeat) {
        m = remaining.match(new RegExp('每(' + numNC + ')个?(天|周|星期|礼拜|月|年)'));
        if (m) {
            const unitMap = { '天': 'days', '周': 'weeks', '星期': 'weeks', '礼拜': 'weeks', '月': 'months', '年': 'years' };
            const n = parseCnNum(m[1]);
            if (n > 0) {
                repeat = { type: 'custom', interval: n, unit: unitMap[m[2]], repeatMode: 'startTime' };
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
                date = new Date(now);
                date.setHours(0, 0, 0, 0);
            }
        }
    }

    // --- 跨天日期区间（全天任务）：今天到明天 / 下周一到下周三 / 11月16日到11月18日 ---
    // 必须在单日期解析之前识别：否则「今天到明天」会被「明天」先消费掉一半，造成 matches 重叠
    // （标题残留「今天到」）、结束日丢失，且「下周一到下周三」里「下周三」无法与「周一」配对。
    // 命中后 date/结束日直接成型，后续各段 if (!date) 分支自动跳过；时段解析需另加守卫。
    let dateRangeEnd = null;  // 区间末日（当日 00:00，与详情面板「结束日期」存法一致）
    {
        // 端点 → { date, kind, offset, weekday }；kind 决定「结束早于开始」时能否顺延（跨年/跨月）。
        // 星期词的基准分四种，保证「下周X」始终落在真正的下一周（与单日期解析口径一致）：
        //   · 带「下」→ 下周一 + 目标偏移（「下周三」= 下周一后两天）
        //   · 带「下下」→ 下下周一 + 偏移
        //   · 带「上/上上」→ 上周/上上周对应日（允许已过去）
        //   · 带「这/本」→ 本周对应日；无前缀 → 今天或之后最近的该星期几
        const _resolveRangeToken = (s, anchor) => {
            let mm;
            if ((mm = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})[日号]$/))) {
                const y = +mm[1], mo = +mm[2], dy = +mm[3];
                if (mo < 1 || mo > 12 || dy < 1 || dy > nlpDaysInMonth(y, mo - 1)) return null;
                return { date: new Date(y, mo - 1, dy), kind: 'exact' };
            }
            if ((mm = s.match(new RegExp('^(' + numNC + ')年(' + numNC + ')月(' + numNC + ')[日号]$')))) {
                const y = parseCnYear(mm[1]), mo = parseCnNum(mm[2]), dy = parseCnNum(mm[3]);
                if (!(y > 1000) || mo < 1 || mo > 12 || dy < 1 || dy > nlpDaysInMonth(y, mo - 1)) return null;
                return { date: new Date(y, mo - 1, dy), kind: 'exact' };
            }
            if ((mm = s.match(new RegExp('^(下下|下|本|这)个?月(' + numNC + ')[日号]$')))) {
                const moOff = mm[1] === '下' ? 1 : (mm[1] === '下下' ? 2 : 0);
                const day = parseCnNum(mm[2]);
                const base = new Date(now.getFullYear(), now.getMonth() + moOff, 1);
                if (day < 1 || day > nlpDaysInMonth(base.getFullYear(), base.getMonth())) return null;
                return { date: new Date(base.getFullYear(), base.getMonth(), day), kind: 'monthPrefixed' };
            }
            if ((mm = s.match(new RegExp('^(' + numNC + ')月(' + numNC + ')[日号]$')))) {
                const mo = parseCnNum(mm[1]), dy = parseCnNum(mm[2]);
                if (mo < 1 || mo > 12 || dy < 1 || dy > nlpDaysInMonth(now.getFullYear(), mo - 1)) return null;
                const d = new Date(now.getFullYear(), mo - 1, dy);
                if (d < _todayStart) d.setFullYear(d.getFullYear() + 1);
                return { date: d, kind: 'year' };
            }
            if ((mm = s.match(/^(\d{1,2})[\/\.](\d{1,2})$/))) {
                const mo = +mm[1], dy = +mm[2];
                if (mo < 1 || mo > 12 || dy < 1 || dy > nlpDaysInMonth(now.getFullYear(), mo - 1)) return null;
                const d = new Date(now.getFullYear(), mo - 1, dy);
                if (d < _todayStart) d.setFullYear(d.getFullYear() + 1);
                return { date: d, kind: 'year' };
            }
            // 裸「18号 / 16日 / 十八号」：右端点以起点所在月为锚（11月16日至18日），
            // 左端点无锚时取当月，已过则推到下月
            if ((mm = s.match(new RegExp('^(' + numNC + ')[日号]$')))) {
                const dy = parseCnNum(mm[1]);
                if (!(dy >= 1 && dy <= 31)) return null;
                const baseY = anchor ? anchor.getFullYear() : now.getFullYear();
                const baseM = anchor ? anchor.getMonth() : now.getMonth();
                if (dy > nlpDaysInMonth(baseY, baseM)) return null;
                const d = new Date(baseY, baseM, dy);
                if (!anchor && d < _todayStart) d.setMonth(d.getMonth() + 1);
                return { date: d, kind: anchor ? 'dayAnchored' : 'month' };
            }
            // 周末：按工作日模式解析（双休→周六~周日；单休→仅所选休息日；
            // 大小周→按目标周实际大小；自定义周期→第 N 个连续休息段）
            if ((mm = s.match(/^(本|这|下|下下)?周末$/))) {
                const off = mm[1] === '下' ? 1 : (mm[1] === '下下' ? 2 : 0);
                const wr = _resolveModeWeekend(off);
                if (wr) return { date: wr.start, kind: 'weekend', weekendSpan: wr.span };
            }
            const relMap = { '大前天': -3, '前天': -2, '前日': -2, '昨天': -1, '昨日': -1, '今天': 0, '今日': 0, '明天': 1, '明日': 1, '后天': 2, '后日': 2, '大后天': 3 };
            if (relMap[s] !== undefined) {
                return { date: _addDays(_todayStart, relMap[s]), kind: 'day', offset: relMap[s] > 0 ? relMap[s] : 0 };
            }
            if ((mm = s.match(new RegExp('^(' + numNC + ')天[以]?后$')))) {
                const n = parseCnNum(mm[1]);
                if (!(n > 0)) return null;
                return { date: _addDays(_todayStart, n), kind: 'day', offset: n };
            }
            if ((mm = s.match(new RegExp('^(' + numNC + ')个?(?:周|星期|礼拜)[以]?后$')))) {
                const n = parseCnNum(mm[1]);
                if (!(n > 0)) return null;
                return { date: _addDays(_todayStart, n * 7), kind: 'day', offset: n * 7 };
            }
            if ((mm = s.match(new RegExp('^(' + numNC + ')个?月[以]?后$')))) {
                const n = parseCnNum(mm[1]);
                if (!(n > 0)) return null;
                const d = new Date(_todayStart);
                d.setMonth(d.getMonth() + n);
                return { date: d, kind: 'day', offset: 0 };
            }
            if ((mm = s.match(/^(上上|上|下下|下|本|这)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])$/))) {
                const target = dayMap[mm[2]];
                if (target === undefined) return null;
                const prefix = mm[1] || '';
                const targetOffset = (target + 6) % 7;                                 // 周一=0 … 周日=6
                const thisMonday = _thisMonday();
                if (prefix === '下') return { date: _addDays(thisMonday, 7 + targetOffset), kind: 'week' };
                if (prefix === '下下') return { date: _addDays(thisMonday, 14 + targetOffset), kind: 'week' };
                if (prefix === '上') return { date: _addDays(thisMonday, -7 + targetOffset), kind: 'week' };
                if (prefix === '上上') return { date: _addDays(thisMonday, -14 + targetOffset), kind: 'week' };
                if (prefix === '这' || prefix === '本') return { date: _addDays(thisMonday, targetOffset), kind: 'week' };
                let d = _addDays(thisMonday, targetOffset);
                if (d < _todayStart) d = _addDays(d, 7);
                return { date: d, kind: 'weekBare', weekday: target };
            }
            return null;
        };

        const _rangeMatch = remaining.match(NLP_RANGE_RE);
        if (_rangeMatch) {
            const startInfo = _resolveRangeToken(_rangeMatch[1], null);
            // 右端点裸「18日」以起点所在月为锚，避免跨月区间（1月5日到8日）被解析到当月
            const endInfo = _resolveRangeToken(_rangeMatch[2], startInfo ? startInfo.date : null);
            let end = null;
            if (startInfo && endInfo) {
                const start = startInfo.date;
                end = endInfo.date;
                // 终点不带前缀的星期词：以起点为锚取「之后的最近该星期几」（跨度 1~7 天），
                // 这样「周五到下周一」「周一到周三」都落在同一周序上，不受今天星期几影响
                if (endInfo.kind === 'weekBare') {
                    let ahead = (endInfo.weekday - start.getDay() + 7) % 7;
                    if (ahead === 0) ahead = 7;
                    end = _addDays(start, ahead);
                }
                // 终点早于起点：只有跨年/跨月写法才顺延（12月30日到1月2日 / 28号到下月3号），
                // 其余（明天的今天、5天后到3天后、同月的反向）判为非法，回退到单日期解析
                if (end < start) {
                    if (endInfo.kind === 'year' && end.getMonth() < start.getMonth()) end.setFullYear(end.getFullYear() + 1);
                    else if (endInfo.kind === 'month' || endInfo.kind === 'dayAnchored') end.setMonth(end.getMonth() + 1);
                    else end = null;
                }
                // 同一天不视为区间（「今天到今天」仍是单日全天）
                if (end && end.getTime() === start.getTime()) {
                    // 周末例外：周六到周六仍按周六~周日算
                    if (endInfo.kind !== 'weekend') end = null;
                }
                // 周末例外：「本周末到下周末」按起点侧的休息段长度收尾（双休=周六~周日，
                // 单休=单日；跨度随工作日模式变化）
                if (end && endInfo.kind === 'weekend' && startInfo.kind === 'weekend') end = _addDays(start, (startInfo.weekendSpan || 2) - 1);
            }
            if (end) {
                date = startInfo.date;
                dateRangeEnd = end;
                dayOffset = startInfo.offset || 0;
                matches.push(_rangeMatch[0]);
                remaining = remaining.replace(_rangeMatch[0], ' ');
            } else if (startInfo) {
                // 区间不成立（同日 / 反向 / 终点非法）：按起点单词处理，但整段一并消费，
                // 避免残留「到昨天」「到3天后」这类半截文字
                date = startInfo.date;
                dayOffset = startInfo.offset || 0;
                matches.push(_rangeMatch[0]);
                remaining = remaining.replace(_rangeMatch[0], ' ');
            } else if (endInfo) {
                date = endInfo.date;
                matches.push(_rangeMatch[0]);
                remaining = remaining.replace(_rangeMatch[0], ' ');
            }
        }
    }

    // --- 周末（单独出现）：按工作日模式解析的休息日区间 ---
    if (!date) {
        m = remaining.match(/(本|这|下|下下)?周末/);
        if (m) {
            const off = m[1] === '下' ? 1 : (m[1] === '下下' ? 2 : 0);
            const wr = _resolveModeWeekend(off);
            if (wr) {
                date = wr.start;
                dateRangeEnd = _addDays(wr.start, wr.span - 1);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // --- 日期解析 ---
    // N天后 / N天以后 / N日后（中文数字「三日」常见于「三日后」）
    // 前置否定：「11月16日后」是「某日之后」不是「16 天后」
    if (!date) {
        m = remaining.match(new RegExp('(?<![\\d月])' + numPattern + '(?:天|日)[以]?后'));
        if (m) {
            const days = parseCnNum(m[1]);
            date = new Date(now);
            date.setDate(date.getDate() + days);
            dayOffset = days;
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // N周后 / N个星期后 / 两周后
    if (!date) {
        m = remaining.match(new RegExp('(' + numNC + ')个?(?:周|星期|礼拜)[以]?后'));
        if (m) {
            const weeks = parseCnNum(m[1]);
            if (weeks > 0) {
                date = _addDays(_todayStart, weeks * 7);
                dayOffset = weeks * 7;
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // N个月后 / 半个月后
    if (!date) {
        m = remaining.match(new RegExp('(' + numNC + ')个?月[以]?后'));
        if (m) {
            const months = parseCnNum(m[1]);
            if (months > 0) {
                date = new Date(_todayStart);
                date.setMonth(date.getMonth() + months);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }
    if (!date) {
        m = remaining.match(/半个?月[以]?后/);
        if (m) {
            date = _addDays(_todayStart, 15);
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    if (!date || (date && hour === null)) {
        m = remaining.match(new RegExp(numPattern + '个?小时[以]?后'));
        if (m) {
            const hours = parseCnNum(m[1]);
            const targetDate = new Date(now.getTime() + hours * 3600 * 1000);
            if (!date) date = targetDate;
            hour = targetDate.getHours();
            minute = targetDate.getMinutes();
            isAllDay = false;
            periodSpecified = true; // 阻止智能时间修正
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // N分钟后 / N分钟以后（相对时间，设置具体时间点）
    if (!date || (date && hour === null)) {
        m = remaining.match(new RegExp(numPattern + '分钟?[以]?后'));
        if (m) {
            const mins = parseCnNum(m[1]);
            const targetDate = new Date(now.getTime() + mins * 60 * 1000);
            if (!date) date = targetDate;
            hour = targetDate.getHours();
            minute = targetDate.getMinutes();
            isAllDay = false;
            periodSpecified = true; // 阻止智能时间修正
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // 半小时后 / 半个小时后 / 半小时以后（相对时间，设置具体时间点）
    // 前置否定：不能把「一个半小时后」截成「半小时后」，那档 90 分钟由下面的分支处理
    if (!date || (date && hour === null)) {
        m = remaining.match(/(?<!个)半(?:个)?小时[以]?后/);
        if (m) {
            const targetDate = new Date(now.getTime() + 30 * 60 * 1000);
            if (!date) date = targetDate;
            hour = targetDate.getHours();
            minute = targetDate.getMinutes();
            isAllDay = false;
            periodSpecified = true; // 阻止智能时间修正
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // 一个半小时后 / 1个半小时后（相对时间，设置具体时间点）
    if (!date || (date && hour === null)) {
        m = remaining.match(/(一|1)?个?半小?时[以]?后/);
        if (m) {
            const targetDate = new Date(now.getTime() + 90 * 60 * 1000);
            if (!date) date = targetDate;
            hour = targetDate.getHours();
            minute = targetDate.getMinutes();
            isAllDay = false;
            periodSpecified = true; // 阻止智能时间修正
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // YYYY年M月D日（含中文数字「二零二六年十一月十六日」；非法日期不再静默顺延）
    if (!date) {
        m = remaining.match(new RegExp('(\\d{4}|[零〇一二三四五六七八九]{2,4})年(' + numNC + ')月(' + numNC + ')[日号]'));
        if (m) {
            const y = parseCnYear(m[1]);
            const mo = parseCnNum(m[2]);
            const dy = parseCnNum(m[3]);
            if (y > 1000 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= nlpDaysInMonth(y, mo - 1)) {
                date = new Date(y, mo - 1, dy);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // YYYY/M/D、YYYY-M-D、YYYY.M.D
    if (!date) {
        m = remaining.match(/(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/);
        if (m) {
            const y = parseInt(m[1]), mo = parseInt(m[2]), dy = parseInt(m[3]);
            if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= nlpDaysInMonth(y, mo - 1)) {
                date = new Date(y, mo - 1, dy);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // M/D (无年份，如 6/11)
    if (!date) {
        m = remaining.match(/(?<!\d)(\d{1,2})\/(\d{1,2})(?!\d)/);
        if (m) {
            const month = parseInt(m[1]);
            const day = parseInt(m[2]);
            if (month >= 1 && month <= 12 && day >= 1 && day <= nlpDaysInMonth(now.getFullYear(), month - 1)) {
                date = new Date(now.getFullYear(), month - 1, day);
                // 同一天即使时刻已过也保持今天，避免误判为明年
                if (date < _todayStart) date.setFullYear(date.getFullYear() + 1);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // X月X日/X月X号（含中文数字「十一月十六日」）
    if (!date) {
        m = remaining.match(new RegExp('(' + numNC + ')月(' + numNC + ')[日号]'));
        if (m) {
            const month = parseCnNum(m[1]) - 1;
            const day = parseCnNum(m[2]);
            if (month >= 0 && month <= 11 && day >= 1 && day <= nlpDaysInMonth(now.getFullYear(), month)) {
                date = new Date(now.getFullYear(), month, day);
                // 仅当日期严格早于今天（非同一天）才推进到下一年
                // 同一天即使时刻已过也保持今天，避免"今天7月7日"被误判为明年
                if (date < _todayStart) date.setFullYear(date.getFullYear() + 1);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // 本月/这月/下月/下下月 + X号（「下个月20号」不能落到本月）
    if (!date) {
        m = remaining.match(new RegExp('(下下|下|本|这)个?月(' + numNC + ')[日号]'));
        if (m) {
            const off = m[1] === '下' ? 1 : (m[1] === '下下' ? 2 : 0);
            const day = parseCnNum(m[2]);
            const base = new Date(now.getFullYear(), now.getMonth() + off, 1);
            if (day >= 1 && day <= nlpDaysInMonth(base.getFullYear(), base.getMonth())) {
                date = new Date(base.getFullYear(), base.getMonth(), day);
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // X号 / X日（当月X号，含中文数字「十六号」）；
    // 前面紧贴「数字月」时不参与（「2月30日」整体交给上面的月日分支判定，不能退化成「30日」）；
    // 「第3日」这类序数写法也不参与；中文「一日/三日」多是量词（一日游），只有 ≥10 才当日期
    if (!date) {
        let _dayRaw = null;
        m = remaining.match(new RegExp('(?<![\\d月第])(' + numNC + ')[号日](?!\\d)'));
        if (m) {
            const cnNumeral = !/^\d+$/.test(m[1]);
            const day = parseCnNum(m[1]);
            const isOk = day >= 1 && day <= 31 && !(cnNumeral && m[0].endsWith('日') && day < 10);
            if (isOk) _dayRaw = day;
        }
        if (_dayRaw !== null) {
            let y = now.getFullYear(), mo = now.getMonth();
            for (let i = 0; i < 24; i++) {
                const cand = new Date(y, mo, 1);
                cand.setDate(_dayRaw);
                if (cand.getDate() === _dayRaw && cand >= _todayStart) { date = cand; break; }
                mo++;
                if (mo > 11) { mo = 0; y++; }
            }
            if (date) {
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // 月初 / 月底 / 本月末 / 下月初 / 下下月底
    if (!date) {
        m = remaining.match(/(下下|下|本|这)?个?月(初|底|末)/);
        if (m) {
            const off = m[1] === '下' ? 1 : (m[1] === '下下' ? 2 : 0);
            const first = new Date(now.getFullYear(), now.getMonth() + off, 1);
            date = (m[2] === '初') ? first : new Date(first.getFullYear(), first.getMonth() + 1, 0);
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // 明年底/明年末（必须先于「年底」，否则「明年底」会被截成今年底）
    if (!date) {
        m = remaining.match(/明年底|明年末/);
        if (m) {
            date = new Date(now.getFullYear() + 1, 11, 31);
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // 年底/年末
    if (!date) {
        m = remaining.match(/年底|年末/);
        if (m) {
            date = new Date(now.getFullYear(), 11, 31);
            if (date < _todayStart) date.setFullYear(date.getFullYear() + 1);
            matches.push(m[0]);
            remaining = remaining.replace(m[0], ' ');
        }
    }

    // 相对日词（长词在前：大前天/大后天 必须先于 前天/后天）
    if (!date) {
        const _relWords = [['大前天', -3], ['大后天', 3], ['前天', -2], ['前日', -2], ['后天', 2], ['后日', 2], ['昨天', -1], ['昨日', -1], ['明天', 1], ['明日', 1], ['今天', 0], ['今日', 0]];
        for (const [word, off] of _relWords) {
            if (remaining.indexOf(word) !== -1) {
                date = _addDays(_todayStart, off);
                if (off > 0) dayOffset = off;
                matches.push(word);
                remaining = remaining.replace(word, ' ');
                break;
            }
        }
    }

    // 周X / 星期X / 礼拜X（可带 上/上上/下/下下/本/这 前缀）
    //   下  → 下周一 + 偏移（真正的下一周，与区间口径一致；旧实现是「最近的下一个X」，
    //         导致周一输入「下周三」落到本周三，与「下周一到下周三」互相矛盾）
    //   上/上上 → 上周/上上周对应日；本/这 → 本周对应日；无前缀 → 今天或之后最近
    if (!date) {
        m = remaining.match(/(上上|上|下下|下|本|这)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/);
        if (m) {
            const targetDay = dayMap[m[2]];
            if (targetDay !== undefined) {
                const prefix = m[1] || '';
                const targetOffset = (targetDay + 6) % 7;   // 周一=0 … 周日=6
                const monday = _thisMonday();
                if (prefix === '下') date = _addDays(monday, 7 + targetOffset);
                else if (prefix === '下下') date = _addDays(monday, 14 + targetOffset);
                else if (prefix === '上') date = _addDays(monday, -7 + targetOffset);
                else if (prefix === '上上') date = _addDays(monday, -14 + targetOffset);
                else if (prefix === '本' || prefix === '这') date = _addDays(monday, targetOffset);
                else {
                    date = _addDays(monday, targetOffset);
                    if (date < _todayStart) date = _addDays(date, 7);
                }
                matches.push(m[0]);
                remaining = remaining.replace(m[0], ' ');
            }
        }
    }

    // --- 时间段解析 ---

    // 辅助函数：解析单个时间部分（时段词按语义折算；支持 半 / 一刻 / 三刻 / N分）
    function parseTimePart(str) {
        str = str.trim();
        const mm = str.match(new RegExp('(' + NLP_PERIOD_WORDS + ')?\\s*(' + numNC + ')\\s*[点时:：]\\s*(半|一刻|三刻|' + numNC + '分?)?'));
        if (!mm) return null;
        const h0 = parseHour(mm[2]);
        const tail = mm[3] || '';
        let min = 0;
        if (tail === '半') min = 30;
        else if (tail === '一刻') min = 15;
        else if (tail === '三刻') min = 45;
        else if (tail) min = parseHour(tail.replace('分', ''));
        const word = mm[1] || '';
        const kind = NLP_PERIOD_KIND[word] || '';
        const applied = nlpApplyPeriod(h0, kind);
        return { hour: applied.hour, minute: min, periodSpecified: !!word, period: word, kind: kind, roll: applied.roll };
    }

    // 更简单的时间段解析
    // "从下午3点到5点" / "9点到11点" / "3点-5点" / "9:00-11:30"
    const _timeTail = '(?:半|一刻|三刻|' + numNC + '分?)?';
    const rangePatterns = [
        // 从X点到Y点（两端各自可带时段词，允许「下午 3点」这种带空格的写法）
        new RegExp('从?(' + NLP_PERIOD_WORDS + ')?\\s*' + numNC + '\\s*[点时:：]\\s*' + _timeTail + '\\s*[到至~\\-—]\\s*(' + NLP_PERIOD_WORDS + ')?\\s*' + numNC + '\\s*[点时:：]\\s*' + _timeTail),
        // X点-Y点（两端都不带时段词）
        new RegExp(numNC + '\\s*[点时:：]\\s*' + _timeTail + '\\s*[到至~\\-—]\\s*' + numNC + '\\s*[点时:：]\\s*' + _timeTail)
    ];

    let rangeMatched = false;
    for (const pat of rangePatterns) {
        m = remaining.match(pat);
        if (m) {
            const fullMatch = m[0];
            const parts = fullMatch.split(/\s*[到至~\-—]\s*/);
            if (parts.length === 2) {
                const startResult = parseTimePart(parts[0].replace(/^从/, ''));
                const endResult = parseTimePart(parts[1]);
                if (startResult && endResult) {
                    // 「每晚8点到10点」：合写重复词挂起的时段语义补给没有时段词的起点
                    if (!startResult.period && pendingPeriodWord) {
                        const _pk = NLP_PERIOD_KIND[pendingPeriodWord] || '';
                        const _applied = nlpApplyPeriod(startResult.hour, _pk);
                        startResult.hour = _applied.hour;
                        startResult.roll = _applied.roll;
                        startResult.kind = _pk;
                        startResult.period = pendingPeriodWord;
                        startResult.periodSpecified = true;
                    }
                    hour = startResult.hour;
                    minute = startResult.minute;
                    endHour = endResult.hour;
                    endMinute = endResult.minute;
                    // 两端的时段词各自独立：不能用 OR 合并，否则「下午3点到5点」的结束时刻
                    // 会误以为已指定时段而跳过智能修正，被解析成次日 05:00
                    periodSpecified = startResult.periodSpecified;
                    endPeriodSpecified = endResult.periodSpecified;
                    startPeriodWord = startResult.period || '';
                    startKind = startResult.kind || '';
                    startRoll = startResult.roll || 0;
                    endRoll = endResult.roll || 0;
                    // 合写时段词（今晚/明晚）自带日期偏移：仅在没写其它日期时生效
                    const _pOff = NLP_PERIOD_DAY_OFFSET[startPeriodWord];
                    if (_pOff !== undefined && !date) {
                        date = _addDays(_todayStart, _pOff);
                        if (_pOff > 0) dayOffset = _pOff;
                    }
                    rangeMatched = true;
                    matches.push(fullMatch);
                    remaining = remaining.replace(fullMatch, ' ');
                    isAllDay = false;
                }
            }
            break;
        }
    }

    // --- 单时间点解析（如果时间段未匹配） ---
    // 跨天日期区间命中后不再解析时刻：区间与「X点到Y点」语义互斥，混写（今天到明天下午3点）保留原样，
    // 避免把起点日 00:00 改成 15:00、或让 endHour 覆盖掉区间末日
    if (!rangeMatched && !dateRangeEnd) {
        m = remaining.match(new RegExp('(' + NLP_PERIOD_WORDS + ')?\\s*(' + numNC + ')\\s*[点时:：]\\s*(半|一刻|三刻|' + numNC + '分?)?'));
        // 「早一点/晚一点」是副词不是时刻，避免被解析成 01:00（匹配串可能带尾随空格）
        if (m && /^[早晚]一点\s*$/.test(m[0])) m = null;
        if (m) {
            const word = m[1] || pendingPeriodWord || '';
            const kind = NLP_PERIOD_KIND[word] || '';
            const tail = m[3] || '';
            let _min = 0;
            if (tail === '半') _min = 30;
            else if (tail === '一刻') _min = 15;
            else if (tail === '三刻') _min = 45;
            else if (tail) _min = parseHour(tail.replace('分', ''));
            const applied = nlpApplyPeriod(parseHour(m[2]), kind);
            hour = applied.hour;
            minute = _min;
            startRoll = applied.roll;
            periodSpecified = !!word;
            startPeriodWord = word;
            startKind = kind;
            // 合写时段词（今晚/明晚）自带日期偏移：仅在没写其它日期时生效
            const _pOff = NLP_PERIOD_DAY_OFFSET[word];
            if (_pOff !== undefined && !date) {
                date = _addDays(_todayStart, _pOff);
                if (_pOff > 0) dayOffset = _pOff;
            }
            matches.push(m[0]);
            isAllDay = false;
        }
    }

    // --- 模糊时段词解析（上午/早上/中午/下午/傍晚/晚上）：取用户偏好时间 ---
    // 仅当未匹配到具体小时时生效（"上午10点"仍以 10 点为准）；命中后直接返回，
    // 日期/顺延/冲突检测交由 parseNLPInput 的 resolveFuzzyTimeConflict 后处理。
    // 跨天区间命中时不走这里：区间已确定全天，不能被「下午」改写成具体时刻。
    // 带重复规则时也走这里（「每天早上 跑步」= 每天 09:00），重复信息原样带出。
    if (hour === null && !dateRangeEnd) {
        const _fuzzyPrefs = settings.commandTimePrefs || {};
        for (const fw of FUZZY_TIME_WORDS) {
            let fm = remaining.match(fw.word);
            if (!fm && fw.aliases) {
                for (const alias of fw.aliases) {
                    const hit = remaining.match(alias);
                    if (hit) { fm = hit; break; }
                }
            }
            if (fm) {
                let prefMin = (typeof _fuzzyPrefs[fw.key] === 'number') ? _fuzzyPrefs[fw.key] : fw.defaultMin;
                prefMin = Math.max(fw.min, Math.min(fw.max, prefMin));
                let _fdate = date ? new Date(date) : new Date(now);
                _fdate.setHours(0, 0, 0, 0);
                matches.push(fm[0]);
                return {
                    date: _fdate,
                    isAllDay: false,
                    endTime: null,
                    repeat: repeat,
                    matches: matches,
                    dayOffset: dayOffset,
                    _fuzzyResolve: { key: fw.key, min: fw.min, max: fw.max, prefMin: prefMin, text: fm[0] }
                };
            }
        }
    } else if (dateRangeEnd && hour === null) {
        // 跨天日期区间命中：残留的时间写法不参与排程（区间已确定为全天），
        // 但要加入 matches 从标题剥离，避免残留在任务标题里。
        // 必须先剥带数字的具体时刻（整串，含时段词），再剥纯时段词：
        // 顺序反了会把「下午3点」拆成「下午」「3点」两条，replace「下午」后「3点」就再也匹配不到，
        // 残留在标题里（「11/16到11/18 下午3点 跑步」→ 标题「3点 跑步」）。
        const _tm = remaining.match(new RegExp('(' + NLP_PERIOD_WORDS + ')?\\s*(' + numNC + ')\\s*[点时:：]\\s*(?:半|一刻|三刻|' + numNC + '分?)?'));
        if (_tm) {
            matches.push(_tm[0]);
            remaining = remaining.replace(_tm[0], ' ');
            rangeTimeIgnored = true; // 供预览弱提示「区间任务忽略时刻」（M2）
        }
        for (const fw of FUZZY_TIME_WORDS) {
            let fm = remaining.match(fw.word);
            if (!fm && fw.aliases) {
                for (const alias of fw.aliases) {
                    const hit = remaining.match(alias);
                    if (hit) { fm = hit; break; }
                }
            }
            if (fm) { matches.push(fm[0]); break; }
        }
    }

    // 仅有时段没有具体时间
    if (!date && hour === null && !repeat) return null;

    // 智能时间解析
    // 未指定时段时，1-7 点自动视为下午（+12）—— 时段词表已覆盖 早/晚/中午/傍晚/深夜 等常见写法
    if (hour !== null && !periodSpecified) {
        if (hour >= 1 && hour <= 7) hour += 12;
    }
    // 时间段的结束时刻：与起点逐端点判断（旧写法用 OR 合并两端的「是否带时段词」，
    // 导致「下午3点到5点」的终点跳过修正 → 次日 05:00）
    //   · 终点自带时段词 → 以它为准，parseTimePart 已折算
    //   · 起点晨间（凌晨/早/上午）→ 终点沿用晨间，不做下午化（早上6点到7点 = 06:00-07:00）
    //   · 起点中午/午后/傍晚 → 终点不到 12 点就后移半天（晚上7点到9点 = 19:00-21:00）
    //   · 起点夜间（深夜/半夜）→ 不做后移（深夜1点到3点 = 01:00-03:00）
    //   · 起点无时段 → 沿用旧规则，仅 1-7 点视为下午（3点到5点 = 15:00-17:00）
    // 后移后仍不晚于起点则不后移：说明用户要的是跨天（晚上11点到1点 → 次日 01:00）
    if (endHour !== null && !endPeriodSpecified) {
        const _startAbs = (hour === null ? 0 : hour * 60 + minute);
        const _pmInherit = (startKind === 'noon' || startKind === 'afternoon' || startKind === 'evening');
        if (_pmInherit) {
            if (startKind === 'evening' && endHour === 12) { endHour = 0; endRoll = 1; }
            else if (endHour >= 1 && endHour < 12 && (endHour + 12) * 60 + endMinute > _startAbs) endHour += 12;
        } else if (!startKind && endHour >= 1 && endHour <= 7) {
            // 起点也没写时段：与起点同一套「1-7 点视为下午」的语义
            if ((endHour + 12) * 60 + endMinute > _startAbs) endHour += 12;
        }
    }

    // 如果没有日期但有时间，默认今天（已过则次日）
    let _autoAdvanced = false;
    if (!date) {
        date = new Date(now);
        if (hour !== null) {
            const candidate = new Date(date);
            candidate.setHours(hour, minute, 0, 0);
            if (candidate <= now) { date.setDate(date.getDate() + 1); _autoAdvanced = true; }
        }
    }

    // 期限后缀（「周五之前」「12月1日为止」「11月16日后」）：与已解析日期一并消费，避免残留在标题
    if (matches.length && date) {
        const _qualifier = remaining.match(/^\s*(之前|之后|以前|以后|为止|前|后)(?=\s|$)/);
        if (_qualifier) {
            matches.push(_qualifier[1]);
            remaining = remaining.replace(_qualifier[1], ' ');
        }
    }

    // 设置时间
    if (hour !== null) {
        date.setHours(hour, minute, 0, 0);
        // 晚上十二点 / 半夜 12 点 = 次日 00:00（无日期时上面的「已过则次日」已处理，勿重复加一天）
        if (startRoll && !_autoAdvanced) date.setDate(date.getDate() + 1);
    } else {
        date.setHours(0, 0, 0, 0);
    }

    // 设置结束时间
    if (endHour !== null) {
        endTime = new Date(date);
        endTime.setHours(endHour, endMinute, 0, 0);
        if (endRoll) endTime.setDate(endTime.getDate() + 1);
        // 如果结束时间早于开始时间，结束时间为次日
        if (endTime <= date) endTime.setDate(endTime.getDate() + 1);
    }

    // 跨天日期区间：结束日按「末日 00:00」存（与详情面板结束日期一致，跨度为整数天，
    // 且 isMultiDayTask / fmtMDRange / 日程视图都只取日期部分，时刻不参与判定）
    if (dateRangeEnd) {
        endTime = new Date(dateRangeEnd.getFullYear(), dateRangeEnd.getMonth(), dateRangeEnd.getDate());
        isAllDay = true;
    }

    return { date, isAllDay, endTime, repeat, matches, dayOffset, rangeTimeIgnored: rangeTimeIgnored };
}

// ==================== 模糊时段词后处理：顺延 + 冲突检测 ====================
// 开关 settings.commandTimePrefs.smartSchedule（设置项「模糊时间任务智能计划时间」，默认 true）：
//   开启 → 完整智能排程；关闭 → 仅按偏好时间排程（当天已过则次日），不检测任务冲突。
// 步长 step = settings.commandTimePrefs.timeGranularity（设置项「任务时间粒度」，默认 30，1-120）。
// 规则（开启时）：
//   1. 当天该偏好时间已过 → 同日区间[min,max]内取当前时刻之后下一个时间块；
//      区间内已无时间块 → 次日偏好值。
//   2. 冲突检测：按步长推进，时段内有任务则顺延；到区间上限仍冲突 →
//      放置到「任务量最少」的时段（并列时取最接近偏好值的时段）。
// baseDate: 已确定为当天 00:00 的日期；fw: { key, min, max, prefMin }
function resolveFuzzyTimeConflict(baseDate, fw) {
    const now = new Date();
    const _prefs = settings.commandTimePrefs || {};
    // 时间块粒度（分钟）：默认 30，允许 1-120（设置项「任务时间粒度」）
    const step = Math.max(1, Math.min(120,
        (typeof _prefs.timeGranularity === 'number') ? _prefs.timeGranularity : FUZZY_TIME_STEP));
    // 智能计划时间开关（默认开启）：关闭时仅按偏好时间排程，不做同日就近与冲突检测
    const smart = _prefs.smartSchedule !== false;
    // 区间右端点可能为 1440（24:00）：它只是文案边界，不能作为可放置时刻（1440 会回绕到次日 00:00），
    // 故实际可放置/可回绕的最大分钟数封顶到 1439；偏好值同样封顶，避免越界回绕。
    const maxSlot = Math.min(fw.max, 1439);
    const prefMin = Math.min(fw.prefMin, maxSlot);
    // 当前时刻之后的第一个时间块起点（以偏好时间为基准对齐，保证偏好值本身也是块起点）
    function firstSlotAfter(min) {
        return prefMin + Math.ceil((min + 1 - prefMin) / step) * step;
    }
    function mkDateTime(day, mins) {
        const d = new Date(day);
        d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
        return d;
    }
    function sameDay(a, b) {
        return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    }
    function minsOfDay(d) { return d.getHours() * 60 + d.getMinutes(); }
    // 冲突判定：该时段（FUZZY_TIME_STEP 分钟）内已有任务即视为冲突。
// 与回绕时的任务量统计口径保持一致，避免 15:10 的任务不被 15:00 视为冲突这类漏判。
    function hasConflict(d) {
        return countTasksInSlot(d, d.getHours() * 60 + d.getMinutes()) > 0;
    }
    // 统计某个时间块（step 分钟）内的任务数量（按 startTime 落入 [start, start+step) 判定）。
    // 用于回绕时挑选「任务量最少」的时段：时段内可能有非整点任务，故按范围而非精确时分统计。
    function countTasksInSlot(day, startMin) {
        const endMin = startMin + step;
        return tasks.reduce(function (n, t) {
            if (!t.startTime) return n;
            const td = new Date(t.startTime);
            if (!sameDay(td, day)) return n;
            const tm = td.getHours() * 60 + td.getMinutes();
            return (tm >= startMin && tm < endMin) ? n + 1 : n;
        }, 0);
    }

    // 1. 确定候选日期与时间
    const prefCandidate = mkDateTime(baseDate, prefMin); // 用户偏好时刻（冲突/过期调整前），供提示对比
    let candidate = mkDateTime(baseDate, prefMin);
    if (sameDay(candidate, now) && candidate.getTime() <= now.getTime()) {
        if (!smart) {
            // 关闭智能计划：次日同一偏好时间
            candidate = mkDateTime(baseDate, prefMin);
            candidate.setDate(candidate.getDate() + 1);
        } else {
            // 已过：同日区间内取当前时刻之后的下一个时间块；区间内已无时间块 → 次日偏好值
            let next = firstSlotAfter(minsOfDay(now));
            if (next < fw.min) next = fw.min;
            if (next <= maxSlot) {
                candidate = mkDateTime(baseDate, next);
            } else {
                candidate = mkDateTime(baseDate, prefMin);
                candidate.setDate(candidate.getDate() + 1);
            }
        }
    }
    // 关闭智能计划：不检测任务冲突，直接返回
    if (!smart) return { startTime: candidate, conflict: false, prefTime: prefCandidate };

    // 2. 冲突检测顺延（在该词语区间内按步长推进）
    let conflict = false;
    const curDay = new Date(candidate);
    let curMin = minsOfDay(candidate);
    // 回绕统计的有效区间起点：当天时排除已过时段，未来日期取区间下限
    let effMin = fw.min;
    if (sameDay(candidate, now)) {
        effMin = Math.max(fw.min, firstSlotAfter(minsOfDay(now)));
    }
    while (hasConflict(candidate)) {
        curMin += step;
        if (curMin > maxSlot) {
            // 区间上限仍冲突 → 放置到「任务量最少」的时段（并列时取最接近偏好值的时段）
            let bestSlot = prefMin, bestCount = Infinity, bestDist = Infinity;
            for (let s = effMin; s <= maxSlot; s += step) {
                const cnt = countTasksInSlot(curDay, s);
                const dist = Math.abs(s - prefMin);
                // 同任务量时取最接近偏好值的时段；距离也相同时优先偏好值之后（保持「往后顺延」语义）
                const better = (cnt < bestCount)
                    || (cnt === bestCount && dist < bestDist)
                    || (cnt === bestCount && dist === bestDist && s >= prefMin && bestSlot < prefMin);
                if (better) { bestCount = cnt; bestDist = dist; bestSlot = s; }
            }
            candidate = mkDateTime(curDay, bestSlot);
            // 选中时段本就无任务时不应标记冲突
            conflict = bestCount > 0;
            break;
        }
        candidate = mkDateTime(curDay, curMin);
    }
    return { startTime: candidate, conflict: conflict, prefTime: prefCandidate };
}

// ==================== NLP 预览渲染 ====================

function renderNLPPreview(parsed) {
    const parts = [];

    // 日期预览
    if (parsed.startTime) {
        const d = parsed.startTime;
        let dateStr = `${d.getMonth() + 1}月${d.getDate()}日`;
        let timeStr = parsed.isAllDay ? '全天' : `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
        if (parsed.endTime && !parsed.isAllDay) {
            const ed = parsed.endTime;
            timeStr += `-${ed.getHours().toString().padStart(2, '0')}:${ed.getMinutes().toString().padStart(2, '0')}`;
        } else if (parsed.endTime && parsed.isAllDay && !isSameDay(d, parsed.endTime)) {
            // 跨天全天任务：日期段用与任务视图一致的 fmtMDRange（非今年自动带年份），
            // 末端不带时刻，避免出现「11月16日 - 11月17日 00:00」这样的假时间
            dateStr = fmtMDRange(d, parsed.endTime);
        }
        parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 accent-chip rounded text-xs"><i class="fas fa-calendar-alt"></i>${dateStr} ${timeStr}</span>`);
        // 模糊时段词命中后冲突回绕：提示该时间点已存在任务，并写明最终落点（M4：
        // 此前只有「时间冲突」三个字，不说改到几点、为何改，静默违背输入意图）
        if (parsed.fuzzyConflict) {
            const _rd = parsed.startTime;
            const _rt = _rd ? `${_rd.getHours().toString().padStart(2, '0')}:${_rd.getMinutes().toString().padStart(2, '0')}` : '';
            const _rw = parsed.fuzzyWord ? `「${parsed.fuzzyWord}」` : '该';
            parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 tone-soft-yellow rounded text-xs" title="${_rw}时段已有任务，已调整为 ${_rt}"><i class="fas fa-exclamation-circle"></i>时间冲突</span>`);
        }
    }

    // 重复预览
    if (parsed.repeat) {
        const repeatLabels = {
            'daily': '每天',
            'weekly': '每周',
            'monthly': '每月',
            'yearly': '每年',
            'weeklyFirstWorkday': '每周首个工作日',
            'weeklyLastWorkday': '工作周期最后一个工作日',
            'monthlyFirstWorkday': '每月首个工作日',
            'monthlyLastWorkday': '每月最后一个工作日'
        };
        let repeatLabel = repeatLabels[parsed.repeat.type] || '重复';
        if (parsed.repeat.type === 'weekly' && parsed.repeat.dayOfWeek !== undefined) {
            const weekDays = ['日', '一', '二', '三', '四', '五', '六'];
            repeatLabel = '每周' + weekDays[parsed.repeat.dayOfWeek];
        }
        if (parsed.repeat.type === 'monthly' && parsed.repeat.dayOfMonth) {
            repeatLabel = '每月' + parsed.repeat.dayOfMonth + '号';
        }
        if (parsed.repeat.type === 'yearly' && parsed.repeat.month && parsed.repeat.day) {
            repeatLabel = '每年' + parsed.repeat.month + '月' + parsed.repeat.day + '日';
        }
        if (parsed.repeat.workdayOnly) repeatLabel = '每个工作日';
        if (parsed.repeat.beforeHoliday) repeatLabel = '节假日假期前一天';
        parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 tone-soft-purple rounded text-xs"><i class="fas fa-redo"></i>${repeatLabel}</span>`);
    }

    // 清单预览
    const list = lists.find(l => l.id === parsed.listId);
    if (list) {
        parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs" style="background:${list.color}20;color:var(--text-primary)"><i class="fas fa-list"></i>${list.name}</span>`);
    }

    // 标签预览
    if (parsed.tagIds && parsed.tagIds.length > 0) {
        const allTags = settings.tags || [];
        parsed.tagIds.forEach(tagId => {
            const tag = allTags.find(t => t.id === tagId);
            if (tag) {
                parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs" style="background:${tag.color}33;color:var(--text-primary)"><i class="fas fa-tag"></i>${tag.name}</span>`);
            }
        });
    }
    // 待创建标签预览（用灰色占位）
    if (parsed.tagNamesToCreate && parsed.tagNamesToCreate.length > 0) {
        parsed.tagNamesToCreate.forEach(tagName => {
            parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 bg-theme-tertiary text-theme-secondary rounded text-xs"><i class="fas fa-tag"></i>${escapeHtml(tagName)}<span class="text-[10px] opacity-60">新建</span></span>`);
        });
    }

    // 优先级预览
    if (parsed.important && parsed.urgent) {
        parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 tone-soft-red rounded text-xs"><i class="fas fa-gavel"></i>重要且紧急</span>`);
    } else if (parsed.important) {
        parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 accent-chip rounded text-xs"><i class="fas fa-star"></i>重要不紧急</span>`);
    } else if (parsed.urgent) {
        parts.push(`<span class="inline-flex items-center gap-1 px-2 py-0.5 tone-soft-yellow rounded text-xs"><i class="fas fa-bolt"></i>紧急不重要</span>`);
    }

    const tagsHtml = parts.length > 0 ? `<div class="flex flex-wrap gap-1.5 mb-2">${parts.join('')}</div>` : '';
    // 凌晨提醒：紧贴在时间徽章下方（当前已过 0 点且用了"明天/后天"等跨天相对日期）
    // 结构与下方「创建任务」行保持一致（外层不设 text-*，图标按继承渲染；文字用 text-sm），
    // 使提示图标与 fa-plus-circle 同尺寸、提示文字与「创建任务」同字号。
    const lateNightHtml = parsed.lateNightWarning
        ? `<div class="flex items-center gap-2 mb-2 tone-ink-amber-500"><i class="fas fa-exclamation-circle"></i><span class="text-sm">当前已过凌晨0点，注意任务时间设置是否符合预期。</span></div>`
        : '';
    // 智能排程后落点偏离偏好时间（偏好已过顺延 / 冲突回绕）：整行弱提示说明最终落点（M4）
    const _fzWord = parsed.fuzzyWord ? `「${parsed.fuzzyWord}」` : '';
    const _fzTime = parsed.startTime ? `${parsed.startTime.getHours().toString().padStart(2, '0')}:${parsed.startTime.getMinutes().toString().padStart(2, '0')}` : '';
    const fuzzyMovedHtml = parsed.fuzzyMoved
        ? `<div class="flex items-center gap-2 mb-2 tone-ink-amber-500"><i class="fas fa-exclamation-circle"></i><span class="text-sm">已偏离${_fzWord}偏好时间，调整为 ${_fzTime}。</span></div>`
        : '';
    // 区间任务混写具体时刻：时刻已被忽略（任务按全天创建），避免用户以为时刻已生效（M2）
    const rangeTimeHtml = parsed.rangeTimeIgnored
        ? `<div class="flex items-center gap-2 mb-2 text-theme-muted"><i class="fas fa-calendar-alt"></i><span class="text-sm">日期区间任务已按全天创建，其中的具体时刻已忽略。</span></div>`
        : '';
    // 疑似日期写法解析失败（如「2月30日」）：提醒核对，避免以为日期已记下（L3）
    const dateLikeHtml = parsed.dateLikeUnparsed
        ? `<div class="flex items-center gap-2 mb-2 text-theme-muted"><i class="fas fa-calendar-times"></i><span class="text-sm">未能识别输入中的日期写法，请检查是否有效（如「2月30日」不存在）。</span></div>`
        : '';
    const notesHtml = parsed.notes ? `<div class="text-xs text-theme-secondary mt-1 ml-7 truncate"><i class="fas fa-align-left mr-1"></i>${escapeHtml(parsed.notes)}</div>` : '';

    return `<div class="px-5 py-4">
        ${tagsHtml}
        ${lateNightHtml}
        ${fuzzyMovedHtml}
        ${rangeTimeHtml}
        ${dateLikeHtml}
        <div class="flex items-center gap-2">
            <i class="fas fa-plus-circle text-green-500"></i>
            <span class="text-sm text-theme-secondary">创建任务：</span>
            <span class="text-sm font-medium text-theme-primary">${escapeHtml(parsed.title)}</span>
        </div>
        ${notesHtml}
    </div>`;
}

// ==================== 从 NLP 解析结果创建任务 ====================

function createTaskFromNLP(parsed) {
    // 创建不存在的标签
    const allTagIds = [...(parsed.tagIds || [])];
    if (parsed.tagNamesToCreate && parsed.tagNamesToCreate.length > 0) {
        if (!settings.tags) settings.tags = [];
        parsed.tagNamesToCreate.forEach(tagName => {
            // 再次检查，避免并发创建
            if (!settings.tags.find(t => t.name === tagName)) {
                const newTag = {
                    id: generateId(),
                    name: tagName,
                    color: '#' + Math.floor(Math.random() * 0xFFFFFF).toString(16).padStart(6, '0'),
                    createdAt: new Date().toISOString()
                };
                settings.tags.push(newTag);
                allTagIds.push(newTag.id);
            } else {
                const existing = settings.tags.find(t => t.name === tagName);
                allTagIds.push(existing.id);
            }
        });
        saveData();
    }

    const newTask = {
        id: generateId(),
        title: parsed.title,
        listId: parsed.listId,
        important: parsed.important,
        urgent: parsed.urgent,
        notes: (_cpPresetMention ? _cpPresetMention.text + (parsed.notes || '') : (parsed.notes || '')),
        tags: allTagIds,
        startTime: parsed.startTime ? parsed.startTime.toISOString() : null,
        endTime: parsed.endTime ? parsed.endTime.toISOString() : null,
        isAllDay: parsed.isAllDay,
        reminder: 0,
        repeat: parsed.repeat || null,
        completed: false,
        createdAt: new Date().toISOString(),
        mode: 'text',
        peopleIds: [],
        waitingForIds: [],
        subtasks: [{ id: generateId(), text: '', completed: false, originalOrder: 0, startTime: null, reminders: [] }],
        progress: 0,
        progressSource: 'manual'
    };

    // 人员功能：自然语言可能带 @提及，创建时按正文重算派生缓存
    if (typeof recomputeTaskPeopleIds === 'function') recomputeTaskPeopleIds(newTask);
    // FR-10：消费预置提及——更新该联系人最近使用时间（与 @ 候选插入同口径）
    if (_cpPresetMention) {
        const presetPerson = (typeof getPersonById === 'function') ? getPersonById(_cpPresetMention.personId) : null;
        if (presetPerson) presetPerson.lastUsedAt = Date.now();
        _cpPresetMention = null;
    }
    tasks.push(newTask);
    saveData();
    renderLists();
    renderView();

    // 双行消息提示：第1行「添加任务成功 · SUCCESS」，第2行"任务标题（任务时间）"
    showToast(buildTaskToastMessage(newTask), 'success', null, { line1: '添加任务成功' });
    return newTask;
}

// ==================== 快捷键系统 ====================
// 单一注册表 + 单一派发器。除「固定快捷键」（见下）外，所有键位都能在「设置 → 快捷键」自定义。
// 注册表由两路合并而来（2026-10-17）：
//   · 原「组合键」：Ctrl+Alt 的大动作（命令面板 Ctrl+Alt+N、番茄专注 Ctrl+Alt+P）与 Alt+数字的视图切换
//   · 原「导航键」：无修饰键单键（N 新建任务、/ 搜索任务、K 看板 …）
// ⚠️ 迁移后**不再保留任何无修饰键的默认键位**：单键在浏览界面时极易误触（敲一下就弹新建任务）。
// ⚠️ 命名空间分两族（2026-10-17 最终方案，用户拍板）：
//     · 动作类（newTask / searchTasks / editCurrentTask / filterToday / shortcutsHelp / commandPalette / togglePomodoro）
//       → 统一 **Ctrl+Alt+字母**。
//       ⚠️ 2026-10-25 调整：「新建任务」与「命令面板」默认键位**对调** ——
//          命令面板 = **Ctrl+Alt+N**（N 视作「新建入口」：一句话新建任务的主通道），
//          新建任务 = **Ctrl+Alt+K**。二者仍同处 Ctrl+Alt 命名空间，无冲突（Ctrl+Alt+K ≠ Alt+K 看板）。
//          改这里就够了：帮助浮层、设置面板键位按钮、引导文案都从这里派生，不要再硬编码键位字母。
//     · 视图类（viewTask~viewQuadrant + viewKanban + viewSummary）→ 统一 **Alt**（Alt+1~5 数字 + Alt+K 看板 + Alt+S 摘要）。
//       Alt+K / Alt+S 在主流浏览器均非菜单栏加速键（危险的是 Alt+F/E/T/H/V/B，已被赶到 Ctrl+Alt 命名空间），
//       故视图用裸 Alt+字母是安全的；而动作类一律 Ctrl+Alt，彻底避开浏览器菜单截胡。
//     派发器仍保留「无修饰键」分支（守卫：非输入焦点 + 无浮层打开），便于将来按需回退，当前无登记项。
// ⚠️ 固定快捷键不入注册表、不可自定义：撤销最近操作 Ctrl/Cmd+Z（trash.js:initUndoHotkey）、
//    关闭浮层 / 面板 Esc。二者只在帮助浮层里静态展示。
// ⚠️ 「完成 / 取消完成当前任务」的 Space 快捷键已整体移除：完成态只能通过勾选框修改。
const DEFAULT_SHORTCUTS = {
    commandPalette:  { ctrl: true,  alt: true,  shift: false, key: 'n', label: '命令面板' },
    togglePomodoro:  { ctrl: true,  alt: true,  shift: false, key: 'p', label: '番茄专注' },
    newTask:         { ctrl: true,  alt: true,  shift: false, key: 'k', label: '新建任务' },
    searchTasks:     { ctrl: true,  alt: true,  shift: false, key: 'f', label: '搜索任务' },
    editCurrentTask: { ctrl: true,  alt: true,  shift: false, key: 'e', label: '编辑当前任务' },
    filterToday:     { ctrl: true,  alt: true,  shift: false, key: 't', label: '今天' },
    viewTask:        { ctrl: false, alt: true,  shift: false, key: '1', label: '任务视图' },
    viewSchedule:    { ctrl: false, alt: true,  shift: false, key: '2', label: '日程视图' },
    viewWeek:        { ctrl: false, alt: true,  shift: false, key: '3', label: '周视图' },
    viewMonth:       { ctrl: false, alt: true,  shift: false, key: '4', label: '月视图' },
    viewQuadrant:    { ctrl: false, alt: true,  shift: false, key: '5', label: '四象限视图' },
    viewKanban:      { ctrl: false, alt: true,  shift: false, key: 'k', label: '看板' },
    viewSummary:     { ctrl: false, alt: true,  shift: false, key: 's', label: '摘要' },
    shortcutsHelp:   { ctrl: true,  alt: true,  shift: false, key: 'h', label: '快捷键帮助' }
};

// Ctrl/Cmd+Z 与 Esc 之外的键位都开放自定义；这两个键由各处在 keydown 里直接处理。
const FIXED_SHORTCUT_HINTS = [
    { label: '撤销最近操作', text: 'Ctrl+Z' },
    { label: '关闭浮层 / 面板', text: 'Esc' }
];

let _recordingShortcut = null;
let _resetAllShortcutsConfirming = false; // 「全部重置」两段式确认（二次点击才真正执行）
let _resetAllShortcutsTimer = null;

// ---- 单条读值口径 ----
// settings.shortcuts[key]：
//   undefined / 键不存在 → 沿用默认
//   组合对象            → 用户自定义键位
//   null                → 用户显式「不为该功能设置快捷键」（录入时按 Backspace）
// null 与 undefined 的区别只能靠 hasOwnProperty 判定，不能简写成 `settings.shortcuts[key] || DEFAULT`。
function _hasUserShortcut(key) {
    return !!(settings && settings.shortcuts && Object.prototype.hasOwnProperty.call(settings.shortcuts, key));
}

// 取生效的组合；返回 null = 该功能已停用快捷键
function getShortcutCombo(key) {
    const def = DEFAULT_SHORTCUTS[key];
    if (!def) return null;
    if (!_hasUserShortcut(key)) return { ...def };
    const v = settings.shortcuts[key];
    if (!v) return null;
    return {
        ctrl: !!v.ctrl, alt: !!v.alt, shift: !!v.shift,
        key: v.key,
        label: v.label || def.label
    };
}

function isShortcutDefault(key) {
    if (!_hasUserShortcut(key)) return true;
    const v = settings.shortcuts[key];
    if (!v) return false; // 停用 ≠ 默认：仍要给出「重置」入口
    const d = DEFAULT_SHORTCUTS[key];
    return !!v.ctrl === !!d.ctrl && !!v.alt === !!d.alt && !!v.shift === !!d.shift
        && String(v.key).toLowerCase() === String(d.key).toLowerCase();
}

// 生效清单（停用项不参与匹配、不进帮助浮层）
function getCurrentShortcuts() {
    const merged = {};
    for (const key of Object.keys(DEFAULT_SHORTCUTS)) {
        const combo = getShortcutCombo(key);
        if (!combo) continue;
        if (!combo.label) combo.label = DEFAULT_SHORTCUTS[key].label;
        merged[key] = combo;
    }
    return merged;
}

// 快捷键随其它设置一样即时落盘（settings.shortcuts 属于 settings 的一部分）
function _saveShortcutSettings() {
    if (typeof saveData === 'function') saveData();
}

function formatShortcut(combo) {
    const parts = [];
    if (combo.ctrl) parts.push('Ctrl');
    if (combo.alt) parts.push('Alt');
    if (combo.shift) parts.push('Shift');
    if (combo.key) parts.push(String(combo.key).toUpperCase());
    return parts.join('+');
}

function checkShortcutConflict(shortcutKey, combo) {
    if (!combo) return null;
    const shortcuts = getCurrentShortcuts();
    for (const [key, existing] of Object.entries(shortcuts)) {
        if (key === shortcutKey) continue;
        if (existing.ctrl === !!combo.ctrl &&
            existing.alt === !!combo.alt &&
            existing.shift === !!combo.shift &&
            String(existing.key).toLowerCase() === String(combo.key).toLowerCase()) {
            return existing.label;
        }
    }
    return null;
}

function executeShortcutAction(action) {
    switch (action) {
        case 'commandPalette':
            if (_commandPaletteOpen) closeCommandPalette();
            else openCommandPalette();
            break;
        case 'togglePomodoro':
            togglePomodoroPage();
            break;
        case 'newTask':
            openAddTaskModal();
            break;
        case 'searchTasks':
            openCommandPaletteWithSearch();
            break;
        case 'editCurrentTask':
            _shortcutEditCurrentTask();
            break;
        case 'filterToday':
            filterToday();
            break;
        case 'shortcutsHelp':
            openShortcutsHelp();
            break;
        case 'viewTask': case 'viewSchedule': case 'viewWeek': case 'viewMonth':
        case 'viewQuadrant': case 'viewKanban': case 'viewSummary': {
            const viewMap = {
                viewTask: 'task', viewSchedule: 'schedule', viewWeek: 'week',
                viewMonth: 'month', viewQuadrant: 'quadrant', viewKanban: 'kanban', viewSummary: 'summary'
            };
            _shortcutSwitchView(viewMap[action]);
            break;
        }
    }
}

// E：编辑当前选中任务（详情面板当前任务 > 多选态最近点击任务；无当前任务时轻提示）
function _shortcutEditCurrentTask() {
    const id = (typeof getBatchCurrentTaskId === 'function') ? getBatchCurrentTaskId() : null;
    if (!id || !tasks.some(function (t) { return t.id === id && !t.deletedAt; })) {
        showToast('没有当前任务：请先打开任务详情或多选', 'info');
        return;
    }
    if (typeof isBatchSelectActive === 'function' && isBatchSelectActive()) exitBatchSelectMode();
    openTaskDetailPanel(id, false, true);
}

// 视图切换前先收起番茄专注全屏页
function _shortcutSwitchView(view) {
    const pomodoroPage = document.getElementById('pomodoro-page');
    if (pomodoroPage && !pomodoroPage.classList.contains('hidden')) closePomodoroPage();
    switchView(view);
}

// 搜索任务（默认 Ctrl+Alt+F，原 `/` 单键已移除）：打开命令面板并预填 /s 进入搜索态（FR-08 入口）
function openCommandPaletteWithSearch() {
    openCommandPalette();
    const input = document.getElementById('command-palette-input');
    if (!input) return;
    input.value = '/s ';
    input.focus();
    handleCommandPaletteInput({});
}

// FR-10「给 TA 新建任务」：打开建任务面板并预置描述提及（创建时并入 notes，正文即事实）
function openCommandPaletteWithMention(personId) {
    const person = (typeof getPersonById === 'function') ? getPersonById(personId) : null;
    if (!person) { openCommandPalette(); return; }
    _cpPresetMention = { personId: person.id, text: '@' + person.name + ' ' };
    openCommandPalette();
    const input = document.getElementById('command-palette-input');
    if (input) {
        input.placeholder = '准备做什么？（详情将自动带上 @' + person.name + '）';
        input.focus();
    }
}

document.addEventListener('keydown', function(e) {
    // 录入快捷键模式
    if (_recordingShortcut) {
        e.preventDefault();
        e.stopPropagation();

        const modifierKeys = ['Control', 'Alt', 'Shift', 'Meta'];
        if (modifierKeys.includes(e.key)) return;

        // Backspace / Delete：不为该功能设置快捷键（退格 = 清空键位，且立即落盘）
        if (e.key === 'Backspace' || e.key === 'Delete') {
            const clearedKey = _recordingShortcut;
            if (!settings.shortcuts) settings.shortcuts = {};
            settings.shortcuts[clearedKey] = null; // null = 显式停用，区别于「未设置」
            _recordingShortcut = null;
            _saveShortcutSettings();
            renderShortcutsSettings();
            showToast('已取消「' + (DEFAULT_SHORTCUTS[clearedKey] ? DEFAULT_SHORTCUTS[clearedKey].label : clearedKey) + '」的快捷键', 'success');
            return;
        }
        // Esc：放弃本次录制，保留原键位
        if (e.key === 'Escape') {
            _recordingShortcut = null;
            renderShortcutsSettings();
            return;
        }

        const hasModifier = e.ctrlKey || e.altKey || e.shiftKey;
        if (!hasModifier) {
            const recordingBtn = document.querySelector(`[data-shortcut-key="${_recordingShortcut}"] .shortcut-record-btn`);
            if (recordingBtn) {
                recordingBtn.textContent = '需要修饰键';
                setTimeout(() => {
                    if (_recordingShortcut) {
                        recordingBtn.textContent = '请按下快捷键…';
                    }
                }, 1500);
            }
            return;
        }

        const combo = {
            ctrl: e.ctrlKey,
            alt: e.altKey,
            shift: e.shiftKey,
            key: e.key.toLowerCase()
        };

        const conflict = checkShortcutConflict(_recordingShortcut, combo);

        if (!settings.shortcuts) settings.shortcuts = {};
        settings.shortcuts[_recordingShortcut] = {
            ctrl: combo.ctrl,
            alt: combo.alt,
            shift: combo.shift,
            key: combo.key,
            label: (DEFAULT_SHORTCUTS[_recordingShortcut] || {}).label
        };

        _recordingShortcut = null;
        _saveShortcutSettings();
        renderShortcutsSettings();
        if (conflict) {
            const warningEl = document.getElementById('shortcut-conflict-warning');
            if (warningEl) {
                warningEl.textContent = `快捷键冲突：与「${conflict}」相同`;
                warningEl.classList.remove('hidden');
            }
        }
        return;
    }

    // 正常快捷键处理
    if (_commandPaletteOpen) return;
    // C4-1：IME 组字期间一律不响应全局快捷键（不吞字、不误触发）
    if (e.isComposing) return;

    // ? 由 Shift+/ 产出，按 e.key 原值匹配；其余键小写化匹配
    const evKey = (e.key === '?') ? '?' : (e.key || '').toLowerCase();
    const shortcuts = getCurrentShortcuts(); // 已排除「不设置快捷键」的功能
    const _t = e.target;
    const inEditable = !!(_t && (_t.tagName === 'INPUT' || _t.tagName === 'TEXTAREA' || _t.isContentEditable));

    // 单键分支：仅无修饰键单键命中（沿用原导航键层的守卫 C4-2/C4-4：
    // 输入焦点内不响应、任意浮层打开时不响应）。单键与组合键共用同一张注册表，
    // 区别只在这里多两道守卫 —— 单键不会在写字时误触发。
    if (!e.ctrlKey && !e.altKey && !e.metaKey) {
        if (inEditable) return;
        if (typeof isAnyOverlayOpen === 'function' && isAnyOverlayOpen()) return;
        for (const [action, combo] of Object.entries(shortcuts)) {
            if (!combo.ctrl && !combo.alt && !combo.shift && String(combo.key).toLowerCase() === evKey) {
                e.preventDefault();
                executeShortcutAction(action);
                return;
            }
        }
        return; // 无修饰键的其余键不参与组合键匹配
    }

    // FR-03 多选态组合键：Ctrl/Cmd+A 全选、Ctrl/Cmd+Backspace 删除选中（破坏性操作必须用组合键）。
    // C4-2：输入焦点内不拦截（保留输入框原生 Ctrl+A 全选 / Ctrl+Backspace 删词）
    if ((e.ctrlKey || e.metaKey) && !e.altKey
        && typeof isBatchSelectActive === 'function' && isBatchSelectActive()) {
        if (!inEditable) {
            if (e.key.toLowerCase() === 'a') {
                e.preventDefault();
                if (typeof toggleSelectAllBatchTasks === 'function') toggleSelectAllBatchTasks();
                return;
            }
            if (e.key === 'Backspace') {
                e.preventDefault();
                // skipConfirm：组合键本身已是 deliberate 门槛，直接执行（按钮点击才走二次确认）
                if (typeof batchDeleteSelected === 'function') batchDeleteSelected(true);
                return;
            }
        }
    }

    for (const [action, combo] of Object.entries(shortcuts)) {
    // C4-2 收严（2026-10-17）：输入焦点内只放行 Ctrl 系组合键（Ctrl+Alt+X 等），
    // Alt+X（视图类，如 Alt+K 看板 / Alt+1 视图）一律让位给文本框自身的按键处理 —— 否则在备注里打字时
    // 顺手按 Alt+K 会误切视图，等于把视图组合键又变成误触源。
        // Ctrl+Alt+X 之所以放行：既有的命令面板 / 番茄专注等高频入口依赖这条通道，
        // 且 Ctrl+Alt+字母不与浏览器任何文本编辑快捷键冲突。
        if (inEditable && !combo.ctrl) continue;
        if (e.ctrlKey === !!combo.ctrl &&
            e.altKey === !!combo.alt &&
            e.shiftKey === !!combo.shift &&
            String(combo.key).toLowerCase() === evKey) {
            e.preventDefault();
            executeShortcutAction(action);
            return;
        }
    }
});

// Esc 兜底：单击搜索结果后焦点会离开命令面板输入框（落到 body），
// 输入框上的 handleCommandPaletteKeydown 收不到按键 —— 这里补一条 document 级监听，
// 让「浮层模式详情 + 命令面板打开」组合下按 Esc 仍然能关面板并保留详情。
// 书写态退出（tasks.js）与子任务管理模式的 Esc 优先级更高，故先让位。
document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    // 输入法组字中的 Esc 属于「取消候选」，不能拿去关面板
    if (e.isComposing) return;
    if (!_commandPaletteOpen) return;
    if (typeof _taskDetailModalMode === 'undefined' || !_taskDetailModalMode) return;
    if (typeof _recordingShortcut !== 'undefined' && _recordingShortcut) return;
    if (typeof isDetailWriteMode === 'function' && isDetailWriteMode()) return;
    // 子任务管理模式 / 子任务提醒面板的 Esc 先收口各自状态，再轮到面板
    if (typeof subtaskManageMode !== 'undefined' && subtaskManageMode) return;
    if (typeof openSubtaskReminderPanelId !== 'undefined' && openSubtaskReminderPanelId
        && typeof closeSubtaskReminderPanel === 'function') {
        e.preventDefault();
        closeSubtaskReminderPanel();
        return;
    }
    e.preventDefault();
    closeCommandPaletteKeepDetail();
});

// 3 栏网格：功能补全后共 14 项，一栏会拖得过长；每格「标签一行 + 键位一行」，
// 竖排比左右分栏更抗压（栏宽约 190px，键位按钮也不至于挤成省略号）。
function renderShortcutsSettings() {
    const container = document.getElementById('shortcuts-settings-container');
    if (!container) return;

    let html = '<div class="grid grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-3">';

    for (const key of Object.keys(DEFAULT_SHORTCUTS)) {
        const combo = getShortcutCombo(key);           // null = 用户未给该功能设置快捷键
        const label = DEFAULT_SHORTCUTS[key].label;
        const disabled = combo === null;
        const isRecording = _recordingShortcut === key;
        let displayText;
        if (isRecording) displayText = '请按下快捷键…';
        else if (disabled) displayText = '未设置';
        else displayText = formatShortcut(combo);
        const btnClass = isRecording
            ? 'border-accent bg-accent text-white'
            : (disabled
                ? 'border-dashed border-theme text-theme-muted hover:bg-theme-tertiary'
                : 'border-theme bg-theme-tertiary text-theme-primary hover:bg-theme-secondary');

        html += `
            <div class="flex flex-col gap-1 min-w-0" data-shortcut-key="${key}">
                <div class="flex items-center gap-1 min-w-0">
                    <span class="flex-1 min-w-0 truncate text-xs font-medium text-theme-secondary" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
                    <span class="flex-shrink-0 w-5 inline-flex items-center justify-center ${isShortcutDefault(key) ? 'invisible' : ''}"><button class="p-0.5 text-theme-muted hover:text-theme-primary transition" onclick="resetShortcut('${key}')" title="重置为默认"><i class="fas fa-undo text-xs"></i></button></span>
                </div>
                <button class="shortcut-record-btn w-full px-2 py-1.5 text-xs border rounded-lg transition text-center truncate ${btnClass}"
                        onclick="startShortcutRecording('${key}')"
                        title="${isRecording ? '按下新快捷键；Backspace 不设置，Esc 取消' : (disabled ? '未设置快捷键，点击录制' : '点击修改快捷键')}">
                    ${escapeHtml(displayText)}
                </button>
            </div>`;
    }

    html += '</div>';
    html += `<div id="shortcut-conflict-warning" class="hidden text-xs text-red-500 mt-1"></div>`;
    html += `<div class="flex justify-between items-center mt-3">`;
    html += `<button class="px-3 py-1.5 text-xs text-theme-muted hover:text-theme-primary border border-theme rounded-lg transition" onclick="openShortcutsHelp()"><i class="fas fa-keyboard mr-1"></i>查看所有快捷键</button>`;
    html += `<button class="px-3 py-1.5 text-xs border rounded-lg transition ${_resetAllShortcutsConfirming ? 'border-red-500 bg-red-500 text-white' : 'text-theme-muted hover:text-theme-primary border-theme'}" onclick="requestResetAllShortcuts()" title="${_resetAllShortcutsConfirming ? '再次点击确认重置全部快捷键' : '重置全部快捷键为默认'}">${_resetAllShortcutsConfirming ? '再次点击确认重置' : '全部重置'}</button>`;
    html += `</div>`;

    container.innerHTML = html;
}

function startShortcutRecording(shortcutKey) {
    _recordingShortcut = shortcutKey;
    renderShortcutsSettings();
}

function resetShortcut(shortcutKey) {
    if (settings.shortcuts) {
        delete settings.shortcuts[shortcutKey];
    }
    _saveShortcutSettings();
    renderShortcutsSettings();
}

function requestResetAllShortcuts() {
    // 两段式确认：首次点击进入待确认态（按钮变红 + 文案提示），3 秒内再次点击才真正重置
    if (!_resetAllShortcutsConfirming) {
        _resetAllShortcutsConfirming = true;
        renderShortcutsSettings();
        _resetAllShortcutsTimer = setTimeout(function () {
            _resetAllShortcutsConfirming = false;
            _resetAllShortcutsTimer = null;
            renderShortcutsSettings();
        }, 3000);
        return;
    }
    // 二次确认：执行全部重置
    clearTimeout(_resetAllShortcutsTimer);
    _resetAllShortcutsTimer = null;
    _resetAllShortcutsConfirming = false;
    if (settings) {
        settings.shortcuts = {};
    }
    _saveShortcutSettings();
    renderShortcutsSettings();
}

// ==================== 快捷键帮助浮层（FR-04 一期） ====================
let _shortcutsHelpEscBound = false;

function openShortcutsHelp() {
    const modal = document.getElementById('shortcuts-help-modal');
    if (!modal) return;
    const content = document.getElementById('shortcuts-help-content');
    if (content) content.innerHTML = renderShortcutsHelpContent();
    // Esc 惰性绑定（对齐 openBgDirBrowser 范式）
    if (!_shortcutsHelpEscBound) {
        _shortcutsHelpEscBound = true;
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            const m = document.getElementById('shortcuts-help-modal');
            if (m && !m.classList.contains('hidden')) closeShortcutsHelp();
        });
    }
    modal.classList.remove('hidden');
    modal.classList.add('flex');
}

function closeShortcutsHelp() {
    const modal = document.getElementById('shortcuts-help-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
}

function _helpKbd(text) {
    return `<kbd class="px-1.5 py-0.5 bg-theme-tertiary text-theme-primary border border-theme rounded text-xs font-mono min-w-[2.5rem] text-center inline-block">${escapeHtml(text)}</kbd>`;
}

// 帮助内容四区：① 快捷键（导航键与组合键合并，全部可自定义）② 固定快捷键 ③ 批量管理 ④ 搜索语法
function renderShortcutsHelpContent() {
    let html = `<div>
        <h3 class="text-sm font-semibold text-theme-secondary mb-2">快捷键</h3>
        <div class="grid grid-cols-2 gap-x-6 gap-y-0.5">`;
    const combos = getCurrentShortcuts();
    for (const combo of Object.values(combos)) {
        html += _helpRow(escapeHtml(combo.label || ''), formatShortcut(combo));
    }
    html += `</div></div>`;

    html += `<div>
        <h3 class="text-sm font-semibold text-theme-secondary mb-2">固定快捷键</h3>
        <div class="space-y-0.5">`;
    for (const fixed of FIXED_SHORTCUT_HINTS) {
        html += _helpRow(escapeHtml(fixed.label), fixed.text);
    }
    html += `</div></div>`;

    html += `<div>
        <h3 class="text-sm font-semibold text-theme-secondary mb-2">任务视图批量管理</h3>
        <div class="space-y-1.5">
            <div class="flex items-center justify-between py-0.5">
                <span class="text-sm text-theme-primary">全选（多选态）</span>
                ${_helpKbd('Ctrl+A')}
            </div>
            <div class="flex items-center justify-between py-0.5">
                <span class="text-sm text-theme-primary">删除选中项（多选态）</span>
                ${_helpKbd('Ctrl+Backspace')}
            </div>
            <div class="flex items-center justify-between py-0.5">
                <span class="text-sm text-theme-primary">退出多选态</span>
                ${_helpKbd('Esc')}
            </div>
            <div class="text-xs text-theme-muted pt-1 space-y-0.5">
                <div>顶部「批量管理」按钮或命令面板 <span class="font-mono text-theme-primary">/select 关键词</span> 进入多选态</div>
                <div>多选态内：点击 = 选中，<span class="font-mono text-theme-primary">Shift+点击</span> = 连续区间，<span class="font-mono text-theme-primary">Ctrl+点击</span> = 离散补选；点分组前的方块可整组勾选</div>
                <div>退出多选需点击「退出多选」后二次确认；主动退出会恢复进入前的任务详情栏</div>
            </div>
        </div>
    </div>`;

    // 搜索语法：左右分离式（左 = 语法，右 = 含义），不用居中破折号串写，扫读更快
    html += `<div>
        <h3 class="text-sm font-semibold text-theme-secondary mb-2">搜索语法</h3>
        <div class="space-y-1">`;
    const searchSyntax = [
        ['/s 关键词', '搜索标题 / 备注 / 子任务 / 标签 / 清单名'],
        ['~清单名', '限定清单（如 ~工作）'],
        ['#标签名', '限定标签（如 #重要）'],
        ['is:已完成 / is:未完成', '完成态'],
        ['is:今天 / is:逾期 / is:无日期', '时间态']
    ];
    for (const [syntax, desc] of searchSyntax) {
        html += `<div class="flex items-baseline gap-3">
            <span class="flex-shrink-0 font-mono text-xs text-theme-primary truncate" style="width: 12rem;" title="${escapeHtml(syntax)}">${escapeHtml(syntax)}</span>
            <span class="flex-1 text-xs text-theme-secondary">${escapeHtml(desc)}</span>
        </div>`;
    }
    html += `<div class="text-xs text-theme-muted pt-1">多条件用空格分隔，语义为 AND；按 Enter 记入搜索历史</div>`;
    html += `</div></div>`;
    return html;
}

// 帮助浮层的一行：左侧功能名 / 右侧键位
function _helpRow(labelHtml, comboText) {
    return `<div class="flex items-center justify-between gap-2 py-0.5 min-w-0">
            <span class="text-sm text-theme-primary truncate">${labelHtml}</span>
            ${_helpKbd(comboText)}
        </div>`;
}

// 切换番茄专注页面
function togglePomodoroPage() {
    const pomodoroPage = document.getElementById('pomodoro-page');
    if (!pomodoroPage) return;
    if (pomodoroPage.classList.contains('hidden')) {
        switchToPomodoroPage();
    } else {
        closePomodoroPage();
    }
}
