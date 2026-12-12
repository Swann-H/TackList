// ==================== 任务导出（详情栏） ====================
// 入口：
//   1. 详情顶部「…」面板 →「导出任务」
//   2. 书写态顶栏 → 绿色圆形导出按钮
// 设计对齐摘要页「导出摘要」：
//   · 入口图标统一 fa-upload；格式菜单项图标/排版与摘要导出一致
//   · MD / TXT 客户端直接生成；PDF 走浏览器打印（另存为 PDF）；DOCX 走服务端
//   · 附件只列文件名与大小，不打包二进制

let _taskExportMenuAnchor = null;
let _taskExportMenuBound = false;
let _taskExportPinned = false;
let _taskExportOpenTimer = null;
let _taskExportCloseTimer = null;
let _taskExportPanelResizeObserver = null;

const TASK_EXPORT_PRIORITY_TEXT = {
    'urgent-important': '重要紧急',
    'urgent-not-important': '紧急不重要',
    'important-not-urgent': '重要不紧急',
    'not-urgent-not-important': '不紧急不重要'
};

const TASK_EXPORT_WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function taskExportPad(n) {
    return String(n).padStart(2, '0');
}

function taskExportDateStamp(date) {
    const d = date || new Date();
    return d.getFullYear() + '-' + taskExportPad(d.getMonth() + 1) + '-' + taskExportPad(d.getDate());
}

function taskExportFormatDateTime(value) {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + taskExportPad(d.getMonth() + 1) + '-' + taskExportPad(d.getDate()) +
        ' ' + taskExportPad(d.getHours()) + ':' + taskExportPad(d.getMinutes());
}

// 导出用绝对日期：不使用「今天/明天」等相对词，保证文件离开应用后仍然可读
function taskExportFullDate(date) {
    const d = new Date(date);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
        TASK_EXPORT_WEEKDAY[d.getDay()];
}

function taskExportTimeText(task) {
    if (!task || !task.startTime) return '';
    const start = new Date(task.startTime);
    if (isNaN(start.getTime())) return '';
    if (task.isAllDay) {
        if (task.endTime) {
            const end = new Date(task.endTime);
            if (!isNaN(end.getTime()) && !isSameDay(start, end)) {
                return taskExportFullDate(start) + ' - ' + taskExportFullDate(end) + '（全天）';
            }
        }
        return taskExportFullDate(start) + '（全天）';
    }
    const startText = taskExportFullDate(start) + ' ' +
        taskExportPad(start.getHours()) + ':' + taskExportPad(start.getMinutes());
    if (task.endTime) {
        const end = new Date(task.endTime);
        if (!isNaN(end.getTime())) {
            if (!isSameDay(start, end)) {
                return startText + ' - ' + taskExportFullDate(end) + ' ' +
                    taskExportPad(end.getHours()) + ':' + taskExportPad(end.getMinutes());
            }
            return startText + ' - ' + taskExportPad(end.getHours()) + ':' + taskExportPad(end.getMinutes());
        }
    }
    return startText;
}

function taskExportSafeFilename(name) {
    return String(name || '')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
}

function taskExportListName(listId) {
    const list = (lists || []).find(function (l) { return l.id === listId; });
    return list ? (list.name || '') : '';
}

function taskExportTagNames(task) {
    const map = new Map();
    (settings.tags || []).forEach(function (tag) { map.set(tag.id, tag); });
    return (task.tags || [])
        .map(function (id) { return map.get(id); })
        .filter(Boolean)
        .map(function (tag) { return String(tag.name || '').trim(); })
        .filter(Boolean);
}

function taskExportPersonNames(ids) {
    const map = new Map();
    (settings.people || []).forEach(function (person) { map.set(person.id, person); });
    return (ids || [])
        .map(function (id) { return map.get(id); })
        .filter(Boolean)
        .map(function (person) { return String(person.name || '').trim(); })
        .filter(Boolean);
}

function taskExportPriorityText(task) {
    const key = (typeof getTaskPriority === 'function')
        ? getTaskPriority(task)
        : (task.important && task.urgent ? 'urgent-important'
            : task.urgent ? 'urgent-not-important'
                : task.important ? 'important-not-urgent' : 'not-urgent-not-important');
    return TASK_EXPORT_PRIORITY_TEXT[key] || '';
}

function taskExportDetailRaw(task) {
    if (!task) return '';
    if ((task.mode || 'text') === 'subtasks') return task.description || '';
    return task.notes || '';
}

// 子任务只在子任务模式下导出，避免与文本模式下 notes 中已拼接的内容重复
function taskExportSubtasks(task) {
    if (!task || (task.mode || 'text') !== 'subtasks') return [];
    return (task.subtasks || [])
        .filter(function (st) { return st && String(st.text || '').trim(); })
        .sort(function (a, b) {
            if (!a.completed && b.completed) return -1;
            if (a.completed && !b.completed) return 1;
            return (a.originalOrder || 0) - (b.originalOrder || 0);
        })
        .map(function (st) {
            return { text: String(st.text).trim(), completed: !!st.completed };
        });
}

// Markdown → 无格式块模型，供服务端 DOCX 序列化。
// 块级结构保留标题/列表/引用/代码，行内强调与链接降级为纯文本（与 mdToPlainText 口径一致）。
function taskExportDetailBlocks(raw, markdownOn) {
    if (!raw || !String(raw).trim()) return [];
    if (!markdownOn || typeof mdParseBlocks !== 'function') {
        return String(raw).split(/\r?\n/).map(function (line) {
            return line.trim() ? { type: 'p', text: line } : { type: 'blank' };
        });
    }
    const blocks = [];
    mdParseBlocks(raw).forEach(function (block) {
        if (!block) return;
        if (block.type === 'blank') {
            blocks.push({ type: 'blank' });
            return;
        }
        if (block.type === 'hr') {
            blocks.push({ type: 'hr' });
            return;
        }
        if (block.type === 'heading') {
            const text = typeof mdInlineToPlain === 'function'
                ? mdInlineToPlain(block.text || '').trim()
                : String(block.text || '').trim();
            if (text) blocks.push({ type: 'h', level: block.level || 1, text: text });
            return;
        }
        if (block.type === 'li') {
            const text = typeof mdInlineToPlain === 'function'
                ? mdInlineToPlain(block.content || '').trim()
                : String(block.content || '').trim();
            if (!text) return;
            blocks.push({
                type: 'li',
                depth: typeof mdListDepth === 'function' ? mdListDepth(block.indent || '') : 0,
                ordered: !!block.ordered,
                marker: block.marker || '-',
                task: !!block.task,
                checked: !!block.checked,
                text: text
            });
            return;
        }
        if (block.type === 'quote') {
            const text = typeof mdInlineToPlain === 'function'
                ? mdInlineToPlain(block.text || '').trim()
                : String(block.text || '').trim();
            if (text) blocks.push({ type: 'quote', text: text });
            return;
        }
        if (block.type === 'code') {
            const text = String(block.codeText || '');
            if (text.trim()) blocks.push({ type: 'code', text: text });
            return;
        }
        const text = typeof mdInlineToPlain === 'function'
            ? mdInlineToPlain(block.raw || '').trim()
            : String(block.raw || '').trim();
        if (text) blocks.push({ type: 'p', text: text });
    });
    return blocks;
}

function buildTaskExportModel(task) {
    const title = String(task.title || '').replace(/\s+/g, ' ').trim() || '未命名任务';
    const completed = !!task.completed;
    const overdue = !completed && typeof isTaskOverdue === 'function' && isTaskOverdue(task);
    const statusText = completed ? '已完成' : (overdue ? '未完成（已逾期）' : '未完成');

    const reminders = typeof getAdvanceMinutes === 'function' ? getAdvanceMinutes(task) : [];
    const reminderText = reminders.length && typeof formatReminderSummary === 'function'
        ? formatReminderSummary(reminders) : '';
    const repeatText = task.repeat && typeof getTaskTemplateRepeatLabel === 'function'
        ? getTaskTemplateRepeatLabel(task.repeat) : '';
    const focusMinutes = typeof getTaskFocusMinutes === 'function'
        ? getTaskFocusMinutes(task.id) : 0;
    const focusText = focusMinutes > 0 && typeof formatFocusMinutes === 'function'
        ? formatFocusMinutes(focusMinutes) : '';
    const tags = taskExportTagNames(task);
    const people = taskExportPersonNames(task.peopleIds || []);
    const waiting = taskExportPersonNames(task.waitingForIds || []);
    const sourceText = task.extSourceId && typeof getCalendarSubscriptionName === 'function'
        ? (getCalendarSubscriptionName(task.extSourceId) || '') : '';
    const progress = Number(task.progress) || 0;

    const detailRaw = taskExportDetailRaw(task);
    const markdownOn = typeof _mdIsMarkdownOn === 'function' ? _mdIsMarkdownOn() : true;
    const detailPlain = detailRaw
        ? (markdownOn && typeof mdToPlainText === 'function' ? mdToPlainText(detailRaw) : String(detailRaw))
        : '';
    const detailBlocks = taskExportDetailBlocks(detailRaw, markdownOn);
    const subtasks = taskExportSubtasks(task);

    const attachments = (task.attachments || []).map(function (att) {
        const size = Number(att.size) || 0;
        return {
            name: String(att.name || '未命名附件'),
            sizeText: size > 0 && typeof formatAttachmentSize === 'function'
                ? formatAttachmentSize(size) : ''
        };
    });

    const fields = [];
    const addField = function (label, value) {
        const text = String(value == null ? '' : value).trim();
        if (label && text) fields.push({ label: label, value: text });
    };
    addField('状态', statusText);
    addField('清单', taskExportListName(task.listId));
    addField('优先级', taskExportPriorityText(task));
    addField('任务时间', taskExportTimeText(task));
    addField('提醒', reminderText);
    addField('重复', repeatText);
    if (progress > 0) addField('进度', progress + '%');
    addField('专注', focusText);
    addField('标签', tags.map(function (name) { return '#' + name; }).join(' '));
    addField('人员', people.join('、'));
    addField('等待', waiting.join('、'));
    addField('来源', sourceText);
    addField('创建时间', taskExportFormatDateTime(task.createdAt));
    addField('完成时间', completed ? taskExportFormatDateTime(task.completedAt) : '');

    return {
        title: title,
        completed: completed,
        statusText: statusText,
        fields: fields,
        detailRaw: detailRaw,
        detailPlain: detailPlain,
        detailBlocks: detailBlocks,
        subtasks: subtasks,
        attachments: attachments,
        filenameBase: (taskExportSafeFilename(title) || '未命名任务') + '_' + taskExportDateStamp(new Date()),
        generatedText: taskExportFormatDateTime(new Date()),
        hasContent: !!(String(task.title || '').trim() || String(detailRaw || '').trim() ||
            subtasks.length > 0 || attachments.length > 0)
    };
}

// ==================== Markdown / TXT ====================

// MD 导出专用：正文中的一级标题只保留文字，去掉 "# " 标记。
// 任务标题以普通文本行放在首行（不使用 # 标记）；正文里的 "# xxx" 同样
// 改为普通文本行，避免文档中出现一级标题。围栏代码块内不处理。
function taskExportStripDetailH1(raw) {
    const text = String(raw || '');
    if (!text) return '';
    const lines = text.split(/\r?\n/);
    const out = [];
    let fenceChar = '';
    let fenceLen = 0;
    lines.forEach(function (line) {
        const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
        if (fence) {
            const marker = fence[1];
            if (!fenceChar) {
                fenceChar = marker.charAt(0);
                fenceLen = marker.length;
            } else if (marker.charAt(0) === fenceChar && marker.length >= fenceLen &&
                       !String(fence[2] || '').trim()) {
                fenceChar = '';
                fenceLen = 0;
            }
            out.push(line);
            return;
        }
        if (fenceChar) {
            out.push(line);
            return;
        }
        const h1 = line.match(/^#\s+(.*)$/);
        if (h1) {
            const content = h1[1].trim();
            if (content) out.push(content);
            return;
        }
        out.push(line);
    });
    return out.join('\n');
}

function renderTaskExportMarkdown(model) {
    // 首行只用任务标题的普通文本，不加 # 一级标题；属性列表也不再使用三级标题
    let out = model.title + '\n\n';
    if (model.fields.length) {
        out += model.fields.map(function (field) {
            return '- ' + field.label + '：' + field.value;
        }).join('\n') + '\n\n';
    }
    const detail = taskExportStripDetailH1(model.detailRaw).trim();
    if (detail) out += detail + '\n\n';
    if (model.attachments.length) {
        out += '### 附件\n\n' + model.attachments.map(function (att) {
            return '- ' + att.name + (att.sizeText ? '（' + att.sizeText + '）' : '');
        }).join('\n') + '\n\n';
    }
    // 子任务统一放在文末，使用 Markdown 待办列表；不再单独加二级标题
    if (model.subtasks.length) {
        out += model.subtasks.map(function (st) {
            return '- [' + (st.completed ? 'x' : ' ') + '] ' + st.text;
        }).join('\n') + '\n\n';
    }
    return out.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function renderTaskExportTxt(model) {
    const lines = [];
    lines.push(model.title);
    lines.push('================================================');
    if (model.fields.length) {
        model.fields.forEach(function (field) {
            lines.push(field.label + '：' + field.value);
        });
        lines.push('');
    }
    const detail = String(model.detailPlain || '').trim();
    if (detail) {
        lines.push('任务详情描述');
        lines.push('------------------------------------------------');
        detail.split(/\r?\n/).forEach(function (line) { lines.push(line); });
        lines.push('');
    }
    if (model.subtasks.length) {
        lines.push('子任务');
        lines.push('------------------------------------------------');
        model.subtasks.forEach(function (st) {
            lines.push('[' + (st.completed ? 'x' : ' ') + '] ' + st.text);
        });
        lines.push('');
    }
    if (model.attachments.length) {
        lines.push('附件');
        lines.push('------------------------------------------------');
        model.attachments.forEach(function (att) {
            lines.push('- ' + att.name + (att.sizeText ? '（' + att.sizeText + '）' : ''));
        });
        lines.push('');
    }
    lines.push('------------------------------------------------');
    lines.push('由 TackList 导出 · ' + model.generatedText);
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// ==================== PDF（浏览器打印 → 另存为 PDF） ====================

function renderTaskExportPrintHtml(model) {
    const esc = escapeHtml;
    let fieldsHtml = '';
    if (model.fields.length) {
        fieldsHtml = '<table class="kv"><tbody>' + model.fields.map(function (field) {
            return '<tr><th>' + esc(field.label) + '</th><td>' + esc(field.value) + '</td></tr>';
        }).join('') + '</tbody></table>';
    }
    const detail = String(model.detailPlain || '').trim();
    const detailHtml = detail
        ? '<h2>任务详情描述</h2><div class="notes">' + esc(detail) + '</div>'
        : '';
    const subtasksHtml = model.subtasks.length
        ? '<h2>子任务</h2><ul class="subtasks">' + model.subtasks.map(function (st) {
            return '<li class="' + (st.completed ? 'done' : '') + '">' +
                (st.completed ? '☑' : '☐') + ' ' + esc(st.text) + '</li>';
        }).join('') + '</ul>'
        : '';
    const attachmentsHtml = model.attachments.length
        ? '<h2>附件</h2><ul class="subtasks">' + model.attachments.map(function (att) {
            return '<li>' + esc(att.name) + (att.sizeText ? '（' + esc(att.sizeText) + '）' : '') + '</li>';
        }).join('') + '</ul>'
        : '';

    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<title>' + esc(model.filenameBase) + '</title><style>' +
        '@page{size:A4;margin:16mm}' +
        '*{box-sizing:border-box}' +
        'body{font-family:"Microsoft YaHei","PingFang SC","Noto Sans CJK SC","Source Han Sans SC",sans-serif;' +
        'color:#1f2937;font-size:10.5pt;line-height:1.65;margin:0}' +
        'h1{font-size:20pt;margin:0 0 4pt}' +
        '.range{color:#6b7280;font-size:9.5pt;margin-bottom:14pt}' +
        'h2{font-size:13.5pt;margin:16pt 0 6pt;padding-bottom:3pt;border-bottom:1px solid #e5e7eb;' +
        'page-break-after:avoid;break-after:avoid}' +
        'table{border-collapse:collapse;width:100%;font-size:9.5pt;margin:6pt 0 10pt}' +
        'th,td{border:1px solid #e5e7eb;padding:4pt 6pt;text-align:left;vertical-align:top}' +
        'th{background:#f3f4f6;font-weight:600;width:24%;white-space:nowrap}' +
        '.notes{color:#4b5563;font-size:9.5pt;white-space:pre-wrap;margin-top:2pt;padding-left:12pt;' +
        'border-left:2px solid #f3f4f6}' +
        '.subtasks{margin:2pt 0 0 12pt;padding:0;list-style:none;color:#4b5563;font-size:9pt}' +
        '.subtasks li{margin:0}' +
        '.subtasks .done{color:#9ca3af;text-decoration:line-through}' +
        '.footer{margin-top:16pt;color:#9ca3af;font-size:8pt;text-align:center}' +
        '</style></head><body>' +
        '<h1>' + esc(model.title) + '</h1>' +
        '<div class="range">任务导出 ｜ 导出时间 ' + esc(model.generatedText) + '</div>' +
        fieldsHtml + detailHtml + subtasksHtml + attachmentsHtml +
        '<div class="footer">由 TackList 导出</div>' +
        '</body></html>';
}

function printTaskExportDocument(model) {
    const html = renderTaskExportPrintHtml(model);
    if (typeof printHtmlInHiddenIframe === 'function') {
        printHtmlInHiddenIframe(html, 'task-export-print-frame',
            '当前浏览器不支持直接打印，请改用 Markdown 或 TXT 导出');
        return;
    }
    showToast('当前浏览器不支持直接打印，请改用 Markdown 或 TXT 导出', 'error');
}

// ==================== 导出分发 ====================

async function requestTaskExportDocx(model) {
    if (window.location.protocol === 'file:') {
        throw new Error('当前以文件方式打开，无法使用服务端导出，请改用 Markdown、TXT 或 PDF');
    }
    const payload = {
        meta: {
            title: model.title,
            filenameBase: model.filenameBase,
            generatedAt: new Date().toISOString(),
            generatedLabel: model.generatedText
        },
        task: {
            title: model.title,
            completed: model.completed,
            fields: model.fields,
            detailBlocks: model.detailBlocks,
            subtasks: model.subtasks,
            attachments: model.attachments.map(function (att) {
                return { name: att.name, sizeText: att.sizeText };
            })
        }
    };
    const response = await fetch('/api/task/export?format=docx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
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
    downloadBlobFile(model.filenameBase + '.docx', blob);
}

function exportCurrentTask(format) {
    closeTaskExportMenu();
    if (!currentDetailTaskId) {
        showToast('当前没有可导出的任务', 'warning');
        return;
    }
    let task = tasks.find(function (t) { return t.id === currentDetailTaskId; });
    if (!task) {
        showToast('任务不存在或已被删除', 'error');
        return;
    }

    // 导出前落定未保存的编辑，保证文件内容与当前面板一致
    if (!detailReadOnly) {
        try {
            if (typeof mdEditorCommit === 'function') mdEditorCommit({ render: false });
            if (typeof saveTaskDetailWithoutClose === 'function') saveTaskDetailWithoutClose();
        } catch (e) {
            console.warn('Task export flush failed:', e);
        }
        task = tasks.find(function (t) { return t.id === currentDetailTaskId; });
        if (!task) {
            showToast('任务不存在或已被删除', 'error');
            return;
        }
    }

    const model = buildTaskExportModel(task);
    if (!model.hasContent) {
        showToast('任务还没有内容，暂时无法导出', 'warning');
        return;
    }

    if (format === 'md') {
        downloadTextFile(model.filenameBase + '.md', renderTaskExportMarkdown(model), 'text/markdown;charset=utf-8');
        showToast('已导出 Markdown', 'success');
        return;
    }
    if (format === 'txt') {
        downloadTextFile(model.filenameBase + '.txt', renderTaskExportTxt(model), 'text/plain;charset=utf-8');
        showToast('已导出 TXT', 'success');
        return;
    }
    if (format === 'pdf') {
        printTaskExportDocument(model);
        showToast('已打开打印窗口，请在目标打印机中选择「另存为 PDF」', 'info');
        return;
    }
    if (format === 'docx') {
        requestTaskExportDocx(model).then(function () {
            showToast('已导出 Word', 'success');
        }).catch(function (error) {
            showToast('导出失败：' + (error.message || '未知错误'), 'error');
        });
    }
}

// ==================== 格式菜单 ====================

// 书写态导出按钮：与摘要页一致的悬浮展开 / 移出收起（150ms / 240ms）。
// 「…」面板里的导出条目保持点击打开，不受这套悬浮逻辑影响。
function _taskExportIsOpenFor(anchor) {
    const menu = document.getElementById('task-export-menu');
    return !!(menu && menu.classList.contains('is-open') && _taskExportMenuAnchor === anchor);
}

function _clearTaskExportHoverTimers() {
    if (_taskExportOpenTimer) {
        clearTimeout(_taskExportOpenTimer);
        _taskExportOpenTimer = null;
    }
    if (_taskExportCloseTimer) {
        clearTimeout(_taskExportCloseTimer);
        _taskExportCloseTimer = null;
    }
}

function _scheduleTaskExportHoverOpen(anchor) {
    _clearTaskExportHoverTimers();
    if (_taskExportIsOpenFor(anchor)) return;
    _taskExportOpenTimer = setTimeout(function () {
        _taskExportOpenTimer = null;
        openTaskExportMenu(anchor, { pinned: false });
    }, 150);
}

function _scheduleTaskExportHoverClose() {
    _clearTaskExportHoverTimers();
    if (_taskExportPinned) return;
    _taskExportCloseTimer = setTimeout(function () {
        _taskExportCloseTimer = null;
        if (_taskExportPinned) return;
        const menu = document.getElementById('task-export-menu');
        if (!menu || !menu.classList.contains('is-open')) return;
        closeTaskExportMenu();
    }, 240);
}

function ensureTaskExportMenu() {
    let menu = document.getElementById('task-export-menu');
    if (menu) return menu;
    menu = document.createElement('div');
    menu.id = 'task-export-menu';
    menu.className = 'w-72 rounded-xl bg-theme-secondary border border-theme shadow-2xl p-2';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '导出任务');
    menu.setAttribute('aria-hidden', 'true');

    const item = function (format, icon, label, hint) {
        return '<button type="button" role="menuitem" data-format="' + format + '"' +
            ' class="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-theme-tertiary text-theme-primary text-sm transition">' +
            '<i class="fas ' + icon + ' w-4 text-center text-theme-secondary"></i>' +
            '<span class="flex-1 text-left">' + label + '</span>' +
            '<span class="text-[11px] text-theme-muted">' + hint + '</span>' +
            '</button>';
    };
    menu.innerHTML =
        item('md', 'fa-file-lines', 'Markdown', '.md') +
        item('txt', 'fa-file-alt', 'TXT', '.txt') +
        item('pdf', 'fa-file-pdf', 'PDF', '.pdf') +
        item('docx', 'fa-file-word', 'Word', '.docx');

    document.body.appendChild(menu);
    menu.querySelectorAll('button[data-format]').forEach(function (button) {
        button.addEventListener('click', function () {
            exportCurrentTask(button.dataset.format);
        });
    });

    // 鼠标从按钮移入菜单（穿过 8px 间距）时取消收起计时；离开菜单后按摘要页的节奏收起
    menu.addEventListener('pointerenter', function (event) {
        if (event.pointerType !== 'mouse') return;
        _clearTaskExportHoverTimers();
    });
    menu.addEventListener('pointerleave', function (event) {
        if (event.pointerType !== 'mouse') return;
        _scheduleTaskExportHoverClose();
    });

    if (!_taskExportMenuBound) {
        document.addEventListener('pointerdown', _onTaskExportOutside, true);
        document.addEventListener('keydown', _onTaskExportKeydown, true);
        window.addEventListener('resize', closeTaskExportMenu);
        window.addEventListener('scroll', closeTaskExportMenu, true);
        _taskExportMenuBound = true;
    }
    return menu;
}

function _ensureTaskExportResizeObserver() {
    if (_taskExportPanelResizeObserver || typeof ResizeObserver === 'undefined') return;
    const panel = document.getElementById('task-detail-panel');
    if (!panel) return;
    // 书写态进入/退出 morph、侧栏宽度动画等都会改变面板几何；菜单打开期间跟随重定位，
    // 避免锚点移动后菜单停留在旧位置（表现为过于靠右/超出屏幕）。
    _taskExportPanelResizeObserver = new ResizeObserver(function () {
        if (!_taskExportMenuAnchor || !_taskExportMenuAnchor.isConnected) return;
        const menu = document.getElementById('task-export-menu');
        if (menu && menu.classList.contains('is-open')) {
            _positionTaskExportMenu(_taskExportMenuAnchor);
        }
    });
    _taskExportPanelResizeObserver.observe(panel);
}

function _taskExportViewportWidth() {
    // 优先 visualViewport：浏览器缩放/移动端下它才是真正可见的宽度；
    // 都没有时退回 clientWidth（排除纵向滚动条），避免菜单贴到滚动条下方。
    if (window.visualViewport && window.visualViewport.width) return window.visualViewport.width;
    return document.documentElement.clientWidth || window.innerWidth || 0;
}

function _positionTaskExportMenu(anchor) {
    const menu = document.getElementById('task-export-menu');
    if (!menu || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const gap = 8;
    const margin = 8;
    const viewportWidth = _taskExportViewportWidth();
    const bounds = menu.getBoundingClientRect();
    const menuWidth = bounds.width || menu.offsetWidth || 288;
    const menuHeight = bounds.height || menu.offsetHeight || 200;
    // 详情面板在命令面板搜索态会临时抬到 z-index:10001，菜单必须始终压在其上；
    // 普通状态下取面板 z-index + 1，避免反过来盖住模态框/Toast 等更高层浮层。
    const panel = document.getElementById('task-detail-panel');
    const panelZ = panel ? (parseInt(window.getComputedStyle(panel).zIndex, 10) || 40) : 40;
    menu.style.zIndex = String(panelZ + 1);
    // 以按钮右缘为基准向左展开；始终夹在可视宽度内，菜单比视口还宽时左缘保底
    let left = rect.right - menuWidth;
    const maxLeft = viewportWidth - menuWidth - margin;
    left = maxLeft <= margin ? margin : Math.max(margin, Math.min(left, maxLeft));
    let top = rect.bottom + gap;
    if (top + menuHeight > window.innerHeight - margin) top = rect.top - menuHeight - gap;
    if (top < margin) top = margin;
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
}

function openTaskExportMenu(anchor, options) {
    if (!anchor) return;
    options = options || {};
    _clearTaskExportHoverTimers();
    const menu = ensureTaskExportMenu();
    _taskExportMenuAnchor = anchor;
    // 悬浮打开不固定（移出即收）；点击打开 / 「…」条目打开固定
    _taskExportPinned = options.pinned !== false;
    _ensureTaskExportResizeObserver();
    _positionTaskExportMenu(anchor);
    menu.classList.add('is-open');
    menu.setAttribute('aria-hidden', 'false');
    // 两个锚点（「…」面板条目 / 书写态按钮）都带 aria-haspopup，直接同步展开态
    if (anchor.setAttribute) anchor.setAttribute('aria-expanded', 'true');
    // 动态菜单首次出现时 Tailwind/字体可能晚一帧生效，落帧后再按实际宽度夹一次，
    // 保证任何宽度变化都不会把菜单右缘顶出屏幕。
    requestAnimationFrame(function () {
        if (_taskExportMenuAnchor === anchor && menu.classList.contains('is-open')) {
            _positionTaskExportMenu(anchor);
        }
    });
}

function toggleTaskExportMenu(event, anchor) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    if (_taskExportIsOpenFor(anchor)) {
        if (_taskExportPinned) {
            closeTaskExportMenu();
        } else {
            // 悬浮展开中点击 → 固定，移出后不收起
            _taskExportPinned = true;
            _clearTaskExportHoverTimers();
        }
        return;
    }
    openTaskExportMenu(anchor);
}

function closeTaskExportMenu() {
    _clearTaskExportHoverTimers();
    _taskExportPinned = false;
    const menu = document.getElementById('task-export-menu');
    if (menu) {
        menu.classList.remove('is-open');
        menu.setAttribute('aria-hidden', 'true');
    }
    if (_taskExportMenuAnchor && _taskExportMenuAnchor.setAttribute) {
        _taskExportMenuAnchor.setAttribute('aria-expanded', 'false');
    }
    _taskExportMenuAnchor = null;
}

function _onTaskExportOutside(event) {
    const menu = document.getElementById('task-export-menu');
    if (!menu || !menu.classList.contains('is-open')) return;
    if (menu.contains(event.target)) return;
    if (_taskExportMenuAnchor && _taskExportMenuAnchor.contains && _taskExportMenuAnchor.contains(event.target)) return;
    closeTaskExportMenu();
}

function _onTaskExportKeydown(event) {
    if (event.key !== 'Escape') return;
    const menu = document.getElementById('task-export-menu');
    if (!menu || !menu.classList.contains('is-open')) return;
    event.preventDefault();
    event.stopPropagation();
    closeTaskExportMenu();
}

// 书写态导出按钮：悬浮 150ms 展开、移出 240ms 收起；点击固定/收起。
// 只绑定书写态按钮；「…」面板条目的点击逻辑保持不变。
(function initTaskExportHoverButton() {
    if (window.__taskExportHoverButtonBound) return;
    const button = document.getElementById('detail-export-btn');
    if (!button) return;
    window.__taskExportHoverButtonBound = true;
    button.addEventListener('pointerenter', function (event) {
        if (event.pointerType !== 'mouse') return;
        if (_taskExportIsOpenFor(button)) {
            _clearTaskExportHoverTimers();
            return;
        }
        _scheduleTaskExportHoverOpen(button);
    });
    button.addEventListener('pointerleave', function (event) {
        if (event.pointerType !== 'mouse') return;
        _scheduleTaskExportHoverClose();
    });
})();
