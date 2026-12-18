// slashCommand.js — 任务详情栏「/ 命令提示框」
//
// 设计口径：
//   · 仅作用于 #task-detail-panel 内的备注 / 描述编辑区（行级 Markdown 编辑器的活动块 textarea，
//     以及 Markdown 关闭时的原始 textarea）；模板编辑面板不启用；
//   · 输入行首或空白后的 `/` 触发，查询只允许字母/数字/中文；Esc / 点空白关闭并粘性静默；
//   · 格式类命令直接改写当前行源码（走 _mdUpdateActiveSource 同步链路），保留活动编辑态；
//     任务类命令先移除触发词并落定当前块，再复用附件 / 子任务既有入口；
//   · 与 @ 候选面板互斥；面板挂 body 下 fixed 定位（z-45，同 @ 候选层）。
//
// 依赖（运行时解析）：_mdEditor / _mdActiveBlock / _mdUpdateActiveSource / _mdAutoGrow /
// _mdScheduleSave / _mdRerenderGlass / _mdCommitActive / _mdActivateBlockAt / _mdStartEmptyBlock /
// mdEditorCommit / mdParseListLine / _maskMentionCodeRegions / closePeopleMentionPicker /
// openAttachmentUpload / toggleTaskMode / createSubtask / touchTask / renderSubtasks / saveData / showToast

/* ==================== 命令注册表 ==================== */

const SLASH_COMMANDS = [
    { id: 'h1', label: '一级标题', icon: '<span class="slash-h-glyph">H<sub>1</sub></span>', aliases: ['h1', 'heading1', 'title1', '一级标题', '标题1'], group: 'format', type: 'prefix', prefix: '# ' },
    { id: 'h2', label: '二级标题', icon: '<span class="slash-h-glyph">H<sub>2</sub></span>', aliases: ['h2', 'heading2', 'title2', '二级标题', '标题2'], group: 'format', type: 'prefix', prefix: '## ' },
    { id: 'h3', label: '三级标题', icon: '<span class="slash-h-glyph">H<sub>3</sub></span>', aliases: ['h3', 'heading3', 'title3', '三级标题', '标题3'], group: 'format', type: 'prefix', prefix: '### ' },
    { id: 'ul', label: '无序列表', icon: '<i class="fas fa-list-ul"></i>', aliases: ['ul', 'list', 'bullet', '无序列表', '无序'], group: 'format', type: 'prefix', prefix: '- ' },
    { id: 'ol', label: '有序列表', icon: '<i class="fas fa-list-ol"></i>', aliases: ['ol', 'ordered', 'number', '有序列表', '有序'], group: 'format', type: 'prefix', prefix: '1. ' },
    { id: 'task', label: '检查项', icon: '<i class="fas fa-square-check"></i>', aliases: ['todo', 'task', 'check', 'checkbox', 'checklist', '检查项', '待办'], group: 'format', type: 'prefix', prefix: '- [ ] ' },
    { id: 'quote', label: '引用', icon: '<i class="fas fa-quote-left"></i>', aliases: ['quote', 'blockquote', '引用'], group: 'format', type: 'prefix', prefix: '> ' },
    { id: 'link', label: '添加超链接', icon: '<i class="fas fa-link"></i>', aliases: ['link', 'url', 'href', '超链接', '链接', '添加超链接'], group: 'format', type: 'link' },
    { id: 'hr', label: '水平分割线', icon: '<i class="fas fa-grip-lines"></i>', aliases: ['hr', 'divider', 'line', '分割线', '水平分割线'], group: 'format', type: 'hr' },
    { id: 'attachment', label: '附件', icon: '<i class="fas fa-paperclip"></i>', aliases: ['attachment', 'attach', 'file', '附件', '上传'], group: 'task', type: 'attachment' },
    { id: 'subtask', label: '子任务', icon: '<i class="fas fa-diagram-next"></i>', aliases: ['subtask', '子任务'], group: 'task', type: 'subtask' }
];

/* ==================== 状态 ==================== */

const _sc = { open: false, ta: null, slash: -1, query: '', items: [], active: 0 };
// 粘性静默：Esc / 点击空白关闭后，同一 `/` 位置继续输入不再重弹；退格缩短查询、删除 `/`、
// 移动光标或重新输入 `/` 时自然解除
let _scDismissed = { ta: null, slash: -1, queryLength: 0 };
// 本次 Esc 已被面板消费：防止按键重复/穿透到「Esc 落定块」或书写态退出
let _scEscDown = false;

let _scQueryCharRe = null;
try { _scQueryCharRe = /[\p{L}\p{N}]/u; }
catch (e) { _scQueryCharRe = /[A-Za-z0-9\u00C0-\u024F\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/; }

function _scIsQueryChar(ch) {
    return !!ch && _scQueryCharRe.test(ch);
}

// 仅详情面板内的备注 / 描述编辑区允许触发（模板编辑面板不启用）
function _scAllowed(ta) {
    if (!ta || ta.readOnly || ta.disabled) return false;
    if (ta.id === 'detail-task-notes' || ta.id === 'detail-task-description') {
        return !!(ta.closest && ta.closest('#task-detail-panel'));
    }
    if (ta.classList && ta.classList.contains('md-block-input')) {
        if (!ta.closest || !ta.closest('#task-detail-panel')) return false;
        if (typeof _mdEditor !== 'undefined' && _mdEditor.readOnly) return false;
        return true;
    }
    return false;
}

/* ==================== 输入检测 ==================== */

function slashCommandInputHook(ta) {
    if (!_scAllowed(ta) || !ta.isConnected) { closeSlashCommandPicker(); return; }
    if (ta._scComposing) { closeSlashCommandPicker(); return; }
    if (ta.classList && ta.classList.contains('md-block-input')
        && typeof _mdEditor !== 'undefined' && _mdEditor.composing) {
        closeSlashCommandPicker();
        return;
    }
    const caret = ta.selectionStart;
    if (caret == null || ta.selectionEnd !== caret) { closeSlashCommandPicker(); return; }
    const value = ta.value;
    if (!value) { closeSlashCommandPicker(); return; }

    // 围栏代码块块内不触发
    if (ta.classList && ta.classList.contains('md-block-input') && typeof _mdActiveBlock === 'function') {
        const block = _mdActiveBlock();
        if (block && block.type === 'code') { closeSlashCommandPicker(); return; }
    }

    // 从光标向前找 `/`：中间只能是查询字符，遇换行/其他字符即终止
    let at = -1;
    for (let i = caret - 1; i >= 0 && caret - i <= 21; i--) {
        const ch = value.charAt(i);
        if (ch === '/') { at = i; break; }
        if (ch === '\n' || !_scIsQueryChar(ch)) break;
    }
    if (at === -1) {
        if (_sc.open && _sc.ta === ta && _sc.slash >= 0 && value.charAt(_sc.slash) === '/') {
            dismissSlashCommandPicker();
        } else {
            closeSlashCommandPicker();
        }
        return;
    }
    // 仅在行首或空白后触发，排除路径 / URL 等误触
    if (at > 0 && !/\s/.test(value.charAt(at - 1))) { closeSlashCommandPicker(); return; }
    // 行内代码 / 围栏代码区内的 `/` 不触发
    if (typeof _maskMentionCodeRegions === 'function') {
        const masked = _maskMentionCodeRegions(value);
        if (masked.charAt(at) !== '/') { closeSlashCommandPicker(); return; }
    }

    const query = value.slice(at + 1, caret);
    if (_scDismissed.ta === ta && _scDismissed.slash === at
        && query.length >= Math.max(_scDismissed.queryLength, 1)) {
        closeSlashCommandPicker();
        return;
    }
    const items = _scFilter(query);
    if (!items.length) { closeSlashCommandPicker(); return; }

    // 与 @ 候选互斥
    if (typeof closePeopleMentionPicker === 'function') closePeopleMentionPicker();
    const sameTarget = _sc.open && _sc.ta === ta && _sc.slash === at && _sc.query === query;
    _scDismissed = { ta: null, slash: -1, queryLength: 0 };
    _sc.open = true;
    _sc.ta = ta;
    _sc.slash = at;
    _sc.query = query;
    _sc.items = items;
    if (!sameTarget) _sc.active = 0;
    else _sc.active = Math.min(_sc.active, items.length - 1);
    _scRender();
    _scPosition();
}

function _scFilter(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return SLASH_COMMANDS.slice();
    const scored = [];
    SLASH_COMMANDS.forEach(function (cmd, idx) {
        const label = cmd.label.toLowerCase();
        let best = -1;
        if (label.indexOf(q) === 0) best = 0;
        else if (label.indexOf(q) !== -1) best = 1;
        for (let i = 0; i < cmd.aliases.length; i++) {
            const a = cmd.aliases[i].toLowerCase();
            if (a.indexOf(q) === 0) { if (best === -1 || best > 0) best = 0; }
            else if (a.indexOf(q) !== -1) { if (best === -1) best = 2; }
        }
        if (best !== -1) scored.push({ cmd: cmd, score: best, idx: idx });
    });
    scored.sort(function (a, b) { return (a.score - b.score) || (a.idx - b.idx); });
    return scored.map(function (x) { return x.cmd; });
}

/* ==================== 渲染与定位 ==================== */

function _scRender() {
    const picker = document.getElementById('slash-command-picker');
    if (!picker) return;
    let html = '';
    let lastGroup = null;
    _sc.items.forEach(function (item, i) {
        if (lastGroup !== null && item.group !== lastGroup) {
            html += '<div class="slash-cmd-divider" role="separator"></div>';
        }
        lastGroup = item.group;
        const active = i === _sc.active;
        html += '<div class="slash-cmd-item' + (active ? ' slash-cmd-active' : '') + '" role="option" aria-selected="'
            + (active ? 'true' : 'false') + '" data-sc-idx="' + i + '">'
            + '<span class="slash-cmd-icon">' + item.icon + '</span>'
            + '<span class="slash-cmd-label">' + escapeHtml(item.label) + '</span>'
            + '</div>';
    });
    picker.innerHTML = html;
    picker.classList.remove('hidden');
    const activeEl = picker.querySelector('.slash-cmd-active');
    if (activeEl) {
        const pr = picker.getBoundingClientRect();
        const ar = activeEl.getBoundingClientRect();
        if (ar.top < pr.top) picker.scrollTop -= (pr.top - ar.top);
        else if (ar.bottom > pr.bottom) picker.scrollTop += (ar.bottom - pr.bottom);
    }
}

// 光标坐标：镜像 div 测量（textarea 无原生 caret rect API）
function _scCaretCoords(ta) {
    const cs = getComputedStyle(ta);
    const div = document.createElement('div');
    ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'boxSizing'
    ].forEach(function (k) { div.style[k] = cs[k]; });
    div.style.position = 'absolute';
    div.style.visibility = 'hidden';
    div.style.whiteSpace = 'pre-wrap';
    div.style.wordWrap = 'break-word';
    div.style.overflow = 'hidden';
    div.style.width = cs.width;
    div.style.top = '0';
    div.style.left = '-9999px';
    const caret = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    div.textContent = ta.value.slice(0, caret);
    const marker = document.createElement('span');
    marker.textContent = '\u200b';
    div.appendChild(marker);
    document.body.appendChild(div);
    const top = marker.offsetTop;
    const left = marker.offsetLeft;
    div.remove();
    const rect = ta.getBoundingClientRect();
    const lineH = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 14) * 1.4;
    return { x: rect.left + left - ta.scrollLeft, y: rect.top + top - ta.scrollTop, lineH: lineH };
}

function _scPosition() {
    const picker = document.getElementById('slash-command-picker');
    if (!picker || !_sc.open || !_sc.ta) return;
    const pos = _scCaretCoords(_sc.ta);
    const w = picker.offsetWidth || 240;
    const h = picker.offsetHeight || 240;
    let left = Math.min(Math.max(8, pos.x), window.innerWidth - w - 8);
    if (left < 8) left = 8;
    let top = pos.y + pos.lineH + 4;
    if (top + h > window.innerHeight - 8) top = Math.max(8, pos.y - h - 4);
    picker.style.left = left + 'px';
    picker.style.top = top + 'px';
}

function closeSlashCommandPicker() {
    if (!_sc.open) return;
    _sc.open = false;
    _sc.ta = null;
    _sc.slash = -1;
    _sc.query = '';
    _sc.items = [];
    _sc.active = 0;
    const picker = document.getElementById('slash-command-picker');
    if (picker) { picker.classList.add('hidden'); picker.innerHTML = ''; }
}

function dismissSlashCommandPicker() {
    const ta = (_sc.open && _sc.ta) ? _sc.ta : null;
    if (ta && _sc.slash >= 0) {
        _scDismissed = { ta: ta, slash: _sc.slash, queryLength: _sc.query.length };
    }
    closeSlashCommandPicker();
    if (ta && ta.isConnected && document.activeElement !== ta) {
        try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); }
    }
}

/* ==================== 键盘钩子 ==================== */

function slashCommandKeydownHook(e, ta) {
    if (e.key !== 'Escape' && _scEscDown) _scEscDown = false;
    if (e.key === 'Escape' && (e.repeat || _scEscDown)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return true;
    }
    if (!_sc.open || _sc.ta !== ta) return false;
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        _sc.active = (_sc.active + 1) % _sc.items.length;
        _scRender();
        return true;
    }
    if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        _sc.active = (_sc.active - 1 + _sc.items.length) % _sc.items.length;
        _scRender();
        return true;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        _scSelect(_sc.active);
        return true;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        _scSelect(_sc.active);
        return true;
    }
    if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        dismissSlashCommandPicker();
        _scEscDown = true;
        return true;
    }
    return false;
}

/* ==================== 执行命令 ==================== */

function _scSelect(idx) {
    const item = _sc.items[idx];
    const ta = _sc.ta;
    const slash = _sc.slash;
    if (!item || !ta || slash < 0 || !ta.isConnected) { closeSlashCommandPicker(); return; }
    const caret = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    if (ta.value.charAt(slash) !== '/') { closeSlashCommandPicker(); return; }
    closeSlashCommandPicker();
    _scApplyCommand(item, ta, slash, caret);
}

// 剥离当前行已有的块级前缀（标题 / 引用 / 分割线 / 列表 / 任务列表）
function _scStripLinePrefix(line) {
    let m = line.match(/^(\s*)(#{1,3})\s+(.*)$/);
    if (m) return { indent: '', content: m[3] };
    m = line.match(/^(\s*)>\s?(.*)$/);
    if (m) return { indent: m[1], content: m[2] };
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return { indent: '', content: '' };
    if (typeof mdParseListLine === 'function') {
        const list = mdParseListLine(line);
        if (list) return { indent: list.indent || '', content: list.content || '' };
    }
    return { indent: '', content: line };
}

function _scApplyCommand(item, ta, slash, caret) {
    const value = ta.value;
    const before = value.slice(0, slash);
    const after = value.slice(caret);
    const lineStart = before.lastIndexOf('\n') + 1;
    const linePrefix = before.slice(0, lineStart);
    const lineBeforeSlash = before.slice(lineStart);
    const nl = after.indexOf('\n');
    const lineAfter = nl === -1 ? after : after.slice(0, nl);
    const suffix = nl === -1 ? '' : after.slice(nl);
    const isMdBlock = !!(ta.classList && ta.classList.contains('md-block-input'));

    // 任务类命令：只移除触发词并落定当前块，再走既有入口
    if (item.type === 'attachment' || item.type === 'subtask') {
        const newValue = before + after;
        ta.value = newValue;
        ta.setSelectionRange(slash, slash);
        if (isMdBlock) {
            if (typeof _mdUpdateActiveSource === 'function') _mdUpdateActiveSource();
            if (typeof _mdAutoGrow === 'function') _mdAutoGrow(ta);
            if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
            if (typeof mdEditorCommit === 'function') mdEditorCommit();
        } else {
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (item.type === 'attachment') {
            if (typeof openAttachmentUpload === 'function') openAttachmentUpload();
            return;
        }
        _scRunSubtaskCommand();
        return;
    }

    const currentLine = lineBeforeSlash + lineAfter;

    // 水平分割线：当前行替换为 `---`，原行正文下移；落定并新建/激活下一行
    if (item.type === 'hr') {
        const stripped = _scStripLinePrefix(currentLine);
        const content = stripped.content;
        const newLine = '---\n' + content;
        const newValue = linePrefix + newLine + suffix;
        const caretPos = linePrefix.length + 4 + content.length;
        ta.value = newValue;
        ta.setSelectionRange(caretPos, caretPos);
        if (isMdBlock) {
            if (typeof _mdUpdateActiveSource === 'function') _mdUpdateActiveSource();
            if (typeof _mdAutoGrow === 'function') _mdAutoGrow(ta);
            if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
            if (typeof _mdCommitActive === 'function') _mdCommitActive();
            const blocks = (typeof _mdEditor !== 'undefined' && _mdEditor.blocks) ? _mdEditor.blocks : [];
            let target = blocks.find(function (b) { return b.start <= caretPos && caretPos <= b.end; });
            if (target && typeof _mdActivateBlockAt === 'function') {
                _mdActivateBlockAt(target.start, Math.max(0, caretPos - target.start));
            } else if (typeof _mdStartEmptyBlock === 'function') {
                _mdStartEmptyBlock();
            }
            if (typeof _mdRerenderGlass === 'function') _mdRerenderGlass();
        } else {
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
    }

    // 添加超链接：光标处插入 [链接名称](链接)，选中「链接名称」便于直接输入
    if (item.type === 'link') {
        const template = '[链接名称](链接)';
        const newLine = lineBeforeSlash + template + lineAfter;
        const newValue = linePrefix + newLine + suffix;
        const selStart = linePrefix.length + lineBeforeSlash.length + 1;
        const selEnd = selStart + '链接名称'.length;
        ta.value = newValue;
        ta.setSelectionRange(selStart, selEnd);
        if (isMdBlock) {
            if (typeof _mdUpdateActiveSource === 'function') _mdUpdateActiveSource();
            if (typeof _mdAutoGrow === 'function') _mdAutoGrow(ta);
            if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
            if (typeof _mdRerenderGlass === 'function') _mdRerenderGlass();
        } else {
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
    }

    // 前缀类：标题 / 无序列表 / 有序列表 / 检查项 / 引用
    const stripped = _scStripLinePrefix(currentLine);
    const isHeading = item.id === 'h1' || item.id === 'h2' || item.id === 'h3';
    const indent = isHeading ? '' : stripped.indent;
    const newLine = indent + (item.prefix || '') + stripped.content;
    const newValue = linePrefix + newLine + suffix;
    const newCaret = linePrefix.length + newLine.length;
    ta.value = newValue;
    ta.setSelectionRange(newCaret, newCaret);
    if (isMdBlock) {
        if (typeof _mdUpdateActiveSource === 'function') _mdUpdateActiveSource();
        if (typeof _mdAutoGrow === 'function') _mdAutoGrow(ta);
        if (typeof _mdScheduleSave === 'function') _mdScheduleSave();
        if (typeof _mdRerenderGlass === 'function') _mdRerenderGlass();
    } else {
        ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

// 子任务命令：文本模式先切到子任务模式（按既有空行规则拆分），再追加/聚焦末尾空子任务
function _scRunSubtaskCommand() {
    if (typeof currentTaskMode !== 'undefined' && currentTaskMode === 'text'
        && typeof toggleTaskMode === 'function') {
        toggleTaskMode();
        setTimeout(_scAppendOrFocusSubtask, 70);
        return;
    }
    _scAppendOrFocusSubtask();
}

function _scAppendOrFocusSubtask() {
    if (typeof currentDetailTaskId === 'undefined' || !currentDetailTaskId) return;
    if (typeof tasks === 'undefined' || !Array.isArray(tasks)) return;
    const task = tasks.find(function (t) { return t.id === currentDetailTaskId; });
    if (!task) return;
    if (!Array.isArray(task.subtasks)) task.subtasks = [];
    const sorted = task.subtasks.slice().sort(function (a, b) {
        if (!a.completed && b.completed) return -1;
        if (a.completed && !b.completed) return 1;
        return (a.originalOrder || 0) - (b.originalOrder || 0);
    });
    const last = sorted[sorted.length - 1];
    if (last && !last.completed && !String(last.text || '').trim()) {
        _scFocusSubtaskInput(last.id);
        return;
    }
    let maxOrder = 0;
    task.subtasks.forEach(function (st) {
        const o = (st.originalOrder !== undefined) ? st.originalOrder : 0;
        if (o > maxOrder) maxOrder = o;
    });
    const newSubtask = (typeof createSubtask === 'function')
        ? createSubtask('', maxOrder + 1)
        : { id: 'st_' + Date.now(), text: '', completed: false, originalOrder: maxOrder + 1, completedAt: null, startTime: null, reminders: [] };
    task.subtasks.push(newSubtask);
    if (typeof touchTask === 'function') touchTask(task);
    if (typeof saveData === 'function') saveData();
    if (typeof renderSubtasks === 'function') renderSubtasks();
    _scFocusSubtaskInput(newSubtask.id);
}

function _scFocusSubtaskInput(id) {
    setTimeout(function () {
        const input = document.querySelector('#subtasks-container textarea[data-subtask-id="' + id + '"]');
        if (!input) return;
        input.focus();
        const len = input.value.length;
        input.setSelectionRange(len, len);
        if (input.scrollIntoView) {
            try { input.scrollIntoView({ block: 'nearest' }); } catch (e) { input.scrollIntoView(false); }
        }
    }, 10);
}

/* ==================== 原始 textarea 绑定（Markdown 关闭时） ==================== */

function bindSlashCommandRawTextarea(ta) {
    if (!ta || ta._scBound) return;
    ta._scBound = true;
    ta.addEventListener('input', function () { slashCommandInputHook(ta); });
    ta.addEventListener('keydown', function (e) {
        if (e.isComposing) return;
        slashCommandKeydownHook(e, ta);
    });
    ta.addEventListener('blur', function () { closeSlashCommandPicker(); });
    ta.addEventListener('compositionstart', function () {
        ta._scComposing = true;
        closeSlashCommandPicker();
    });
    ta.addEventListener('compositionend', function () {
        ta._scComposing = false;
        slashCommandInputHook(ta);
    });
}

/* ==================== 全局绑定 ==================== */

(function initSlashCommandBindings() {
    if (window.__slashCommandBound) return;
    window.__slashCommandBound = true;

    const picker = document.getElementById('slash-command-picker');
    if (picker) {
        picker.addEventListener('mousedown', function (e) {
            e.preventDefault();
            const row = e.target.closest('[data-sc-idx]');
            if (row) _scSelect(parseInt(row.dataset.scIdx, 10));
        });
    }
    ['detail-task-notes', 'detail-task-description'].forEach(function (id) {
        const ta = document.getElementById(id);
        if (ta) bindSlashCommandRawTextarea(ta);
    });

    // 候选打开时，点击非交互空白区域 = 仅关闭面板（粘性静默），不落定块、不切换编辑块
    document.addEventListener('pointerdown', function (e) {
        if (!_sc.open || !_sc.ta) return;
        const t = e.target;
        if (!t || !t.closest) return;
        if (t.closest('#slash-command-picker')) return;
        if (t.closest('input, textarea, button, select, a, [contenteditable="true"]')) return;
        dismissSlashCommandPicker();
        e.preventDefault();
        e.stopPropagation();
    }, true);

    // 滚动时重新跟随光标定位（fixed 定位不跟随滚动）；面板自身内部滚动不处理。
    // 不能直接关闭：输入停顿后的自动保存会重渲染主视图/侧栏并恢复 scrollTop，
    // 该编程滚动同样会派发 scroll 事件，直接关闭会导致 / 面板在输入后一两秒被误关。
    let _scScrollRaf = 0;
    document.addEventListener('scroll', function (e) {
        if (!_sc.open || !_sc.ta) return;
        const pickerEl = document.getElementById('slash-command-picker');
        if (pickerEl && e.target && (e.target === pickerEl
            || (pickerEl.contains && pickerEl.contains(e.target)))) return;
        if (_scScrollRaf) return;
        _scScrollRaf = requestAnimationFrame(function () {
            _scScrollRaf = 0;
            if (!_sc.open || !_sc.ta) return;
            if (!_sc.ta.isConnected) { closeSlashCommandPicker(); return; }
            const rect = _sc.ta.getBoundingClientRect();
            if (rect.bottom < 0 || rect.top > window.innerHeight) {
                closeSlashCommandPicker();
                return;
            }
            _scPosition();
        });
    }, true);
    window.addEventListener('resize', function () {
        if (_sc.open) _scPosition();
    });

    document.addEventListener('keyup', function (e) {
        if (e.key === 'Escape') _scEscDown = false;
    });
    window.addEventListener('blur', function () { _scEscDown = false; });
})();
