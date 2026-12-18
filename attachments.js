// attachments.js — FR-06 任务附件
// 设计约束（《需求说明书_任务操作增强》FR-06）：
//   · 二进制只落盘（attachments/<taskId>/<fileId>_<name>），data.json 只存元数据 —— 全量 PUT + 5MB PATCH 上限
//     决定了 base64 内联不可行；
//   · 附件不进 data.json（二进制太大），但会随「导出 / 服务端备份」的 ZIP 包
//     一并打包（attachments/<taskId>/<fileId>_<name>），导入 ZIP 时整体还原；
//     旧版纯 JSON 备份不含附件文件，导入后附件条目降级为占位（见 V6-6）；
//   · 永久删除任务时级联删除附件目录（C6-3）；
//   · 离线版（无服务端）隐藏上传入口：两个入口都由本地服务提供，故用 /api/attachments/capabilities 实测（C6-1 之外的必要修正）。
// 依赖（运行时解析）：tasks / settings / saveData / renderView / escapeHtml / showToast / isAnyOverlayOpen

const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_INLINE_MIME = /^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/i;

let _attachmentsSupported = null;   // null = 尚未探测
let _attachmentsProbing = null;     // 探测中的 Promise（避免并发重复请求）
let _attachmentsCollapsed = false;  // 详情面板附件区折叠态（会话级，不持久化）
let _attachmentsExpanded = false;   // 「显示全部」展开态（>9 张时生效，切换任务复位）
let _attachmentsTaskId = null;      // 上次渲染的任务 id（切换任务时复位展开态）
const ATTACHMENT_GRID_LIMIT = 9;    // V6-8：超过 9 张先给「显示更多」，避免首屏过长
let _attLightboxEl = null;
let _attEscHandler = null;          // lightbox 的 Esc 关闭监听（打开时挂、关闭时摘）
let _attObserver = null;
// 删除两击确认（模板管理页同款）：首击图标变红 + 3s 超时复原，二击执行
let _attDeleteConfirmKey = null;
let _attDeleteConfirmTimer = null;

// ---- 能力探测 ----
function probeAttachmentSupport() {
    if (_attachmentsSupported !== null) return Promise.resolve(_attachmentsSupported);
    if (_attachmentsProbing) return _attachmentsProbing;
    _attachmentsProbing = fetch('/api/attachments/capabilities', { method: 'GET' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { _attachmentsSupported = !!(j && j.enabled); return _attachmentsSupported; })
        .catch(function () { _attachmentsSupported = false; return false; })
        .finally(function () { _attachmentsProbing = null; });
    return _attachmentsProbing;
}

function isAttachmentSupported() {
    return _attachmentsSupported === true;
}

// ---- 工具 ----
function attachmentUrl(taskId, attId) {
    return '/api/attachments/' + encodeURIComponent(taskId) + '/' + encodeURIComponent(attId);
}

function formatAttachmentSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function isInlineImage(att) {
    return !!(att && ATTACHMENT_INLINE_MIME.test(att.mime || ''));
}

function _attachmentsOf(task) {
    return (task && Array.isArray(task.attachments)) ? task.attachments : [];
}

// ---- 详情面板渲染 ----
let _attTriggerLayoutRaf = null;
let _attTriggerObserver = null;
let _attTriggerHostWidth = 0;

function _attachmentsReadOnly(task) {
    return (typeof detailReadOnly !== 'undefined' && detailReadOnly) || !!task.extSourceId;
}

function _attachmentsCanUpload(task) {
    return isAttachmentSupported() && !_attachmentsReadOnly(task);
}

function _setAttachmentGridOpen(open) {
    const panel = document.getElementById('task-detail-panel');
    if (panel) panel.classList.toggle('att-grid-open', !!open);
}

// 由 openTaskDetailPanel 在设置完标签后调用（见 tasks.js）
function renderAttachmentsSection(task) {
    const host = document.getElementById('detail-attachments');
    if (!host || !task) return;
    const list = _attachmentsOf(task);
    // 切换任务时复位「显示全部」
    if (_attachmentsTaskId !== task.id) {
        _attachmentsTaskId = task.id;
        _attachmentsExpanded = false;
    }
    // C6-4：外部订阅任务只读、详情面板只读态，均不提供上传入口
    const canUpload = _attachmentsCanUpload(task);
    const canEdit = !_attachmentsReadOnly(task);
    const hasList = list.length > 0;
    const collapsed = _attachmentsCollapsed && hasList;
    const showGrid = hasList && !collapsed;

    // 无附件且不支持上传（离线/无服务端）：整块隐藏，不占面板高度
    if (!hasList && !canUpload) {
        host.innerHTML = '';
        host.classList.add('hidden');
        _setAttachmentGridOpen(false);
        refreshDetailAttachmentTrigger(task);
        return;
    }

    // 网格只负责展开内容；折叠时清空，避免缩略图懒加载在隐藏态继续跑
    host.innerHTML = showGrid ? _attachmentGridHtml(task, list, canUpload, canEdit) : '';
    host.classList.toggle('hidden', !showGrid);
    _setAttachmentGridOpen(showGrid);
    if (showGrid) _observeAttachmentImages(host);

    refreshDetailAttachmentTrigger(task);
    _bindDetailPanelDropZone();
}

// 按钮挂在标签行内：能放下就与标签同行左侧，放不下则独占一行压在标签上方。
function refreshDetailAttachmentTrigger(task) {
    if (!task) task = tasks.find(t => t.id === currentDetailTaskId);
    if (!task) return;
    const host = document.getElementById('detail-tags-display');
    if (!host) return;
    const old = document.getElementById('detail-attachment-trigger');
    const restoreFocus = !!old && document.activeElement === old;
    if (old) old.remove();

    const list = _attachmentsOf(task);
    const hasList = list.length > 0;
    const canUpload = _attachmentsCanUpload(task);
    if (!hasList && !canUpload) {
        host.classList.remove('att-trigger-above');
        if (!host.querySelector('.detail-tag-chip')) host.classList.add('hidden');
        return;
    }

    host.classList.remove('hidden');
    const collapsed = _attachmentsCollapsed && hasList;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'detail-attachment-trigger';
    btn.className = 'detail-attachment-trigger';
    btn.title = hasList ? (collapsed ? '展开附件' : '收起附件') : '添加附件';
    btn.setAttribute('aria-expanded', hasList && !collapsed ? 'true' : 'false');
    btn.innerHTML =
        '<i class="fas fa-paperclip"></i><span>附件</span>' +
        (hasList
            ? '<span class="att-count">(' + list.length + ')</span>' +
              '<i class="fas fa-folder-open att-open-folder" title="打开所在文件夹"></i>' +
              '<i class="fas fa-chevron-' + (collapsed ? 'right' : 'down') + ' att-chevron"></i>'
            : '');
    btn.addEventListener('click', onDetailAttachmentTrigger);
    // 面板级 keydown 会对非输入框的回车直接关闭面板；阻止冒泡让按钮保留原生激活
    btn.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') e.stopPropagation();
    });
    host.insertBefore(btn, host.firstChild);
    if (restoreFocus) btn.focus({ preventScroll: true });

    _ensureAttachmentTriggerObserver();
    _scheduleAttachmentTriggerLayout();
}

function onDetailAttachmentTrigger(e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const task = tasks.find(t => t.id === currentDetailTaskId);
    if (!task) return;
    // 「打开所在文件夹」图标：只开目录，不参与折叠/展开
    if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('.att-open-folder')) {
        if (_attachmentsOf(task).length > 0) revealAttachmentFolder(task.id);
        return;
    }
    // 有附件 → 折叠/展开；无附件 → 直接走添加（与旧标题入口一致）
    if (_attachmentsOf(task).length > 0) {
        toggleAttachmentsSection();
    } else if (_attachmentsCanUpload(task)) {
        openAttachmentUpload();
    }
}

function _ensureAttachmentTriggerObserver() {
    if (_attTriggerObserver || typeof ResizeObserver === 'undefined') return;
    const host = document.getElementById('detail-tags-display');
    if (!host) return;
    _attTriggerObserver = new ResizeObserver(function (entries) {
        const w = entries[0] ? entries[0].contentRect.width : 0;
        // 只响应宽度变化：上方/同行切换会改高度，避免自我触发形成循环
        if (Math.abs(w - _attTriggerHostWidth) < 0.5) return;
        _attTriggerHostWidth = w;
        _scheduleAttachmentTriggerLayout();
    });
    _attTriggerObserver.observe(host);
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(_scheduleAttachmentTriggerLayout);
    }
}

function _scheduleAttachmentTriggerLayout() {
    if (_attTriggerLayoutRaf) cancelAnimationFrame(_attTriggerLayoutRaf);
    _attTriggerLayoutRaf = requestAnimationFrame(_layoutAttachmentTrigger);
}

function _layoutAttachmentTrigger() {
    _attTriggerLayoutRaf = null;
    const host = document.getElementById('detail-tags-display');
    const btn = document.getElementById('detail-attachment-trigger');
    if (!host || !btn) return;
    // 先回到「同行」态再量自然宽度；同一帧内完成，不会产生可见闪动
    host.classList.remove('att-trigger-above');
    const cs = getComputedStyle(host);
    const avail = host.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const chips = host.querySelectorAll('.detail-tag-chip');
    if (avail <= 0 || chips.length === 0) return;
    let tagsWidth = 0;
    chips.forEach(function (chip) {
        tagsWidth += chip.getBoundingClientRect().width + (parseFloat(getComputedStyle(chip).marginRight) || 0);
    });
    const btnWidth = btn.getBoundingClientRect().width;
    if (tagsWidth > avail || tagsWidth + btnWidth + 12 > avail) {
        host.classList.add('att-trigger-above');
    }
}

function _attachmentGridHtml(task, list, canUpload, canEdit) {
    // 展示顺序与上传顺序解耦：图片在前、非图片在后，各自内部保持上传顺序。
    const ordered = list
        .map(function (att, idx) { return { att: att, idx: idx, img: isInlineImage(att) }; })
        .sort(function (a, b) { return (b.img - a.img) || (a.idx - b.idx); })
        .map(function (x) { return x.att; });
    const shown = (_attachmentsExpanded || ordered.length <= ATTACHMENT_GRID_LIMIT)
        ? ordered
        : ordered.slice(0, ATTACHMENT_GRID_LIMIT);
    const more = ordered.length - shown.length;
    const imgCount = shown.filter(isInlineImage).length;
    const fileCount = shown.length - imgCount;
    // 文件区另起一行：用空单元补齐图片区最后一行的剩余列，首张文件卡不与图片同行。
    const padCount = (imgCount > 0 && fileCount > 0) ? (3 - (imgCount % 3)) % 3 : 0;
    const cells = [];
    let padsInserted = false;
    shown.forEach(function (att) {
        // 占位格必须排在图片之后、首张文件卡之前：排前面会把图片挤到右侧
        if (!padsInserted && !isInlineImage(att)) {
            padsInserted = true;
            for (let i = 0; i < padCount; i++) {
                cells.push('<div aria-hidden="true" style="pointer-events:none"></div>');
            }
        }
        const url = attachmentUrl(task.id, att.id);
        const name = escapeHtml(att.name || '文件');
        const size = formatAttachmentSize(att.size);
        const inline = isInlineImage(att);
        const confirming = _attDeleteConfirmKey === task.id + '/' + att.id;
        if (inline) {
            const removeBtn = canEdit
                ? '<button type="button" class="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/55 text-white text-[10px] opacity-0 group-hover:opacity-100 transition flex items-center justify-center' + (confirming ? ' att-img-del-confirm' : '') + '" ' +
                    'onclick="event.stopPropagation(); requestRemoveAttachment(\'' + task.id + '\',\'' + att.id + '\')" title="' + (confirming ? '再点一次确认删除' : '移除附件') + '"><i class="fas fa-times"></i></button>'
                : '';
            cells.push('<div class="relative group rounded-lg overflow-hidden border border-theme bg-theme-tertiary" style="aspect-ratio:1/1">' +
                '<button type="button" class="w-full h-full block" onclick="openAttachmentPreview(\'' + task.id + '\',\'' + att.id + '\')" title="' + name + '">' +
                    '<img data-att-src="' + url + '" alt="' + name + '" class="w-full h-full object-cover" style="opacity:0;transition:opacity .18s ease">' +
                '</button>' +
                removeBtn +
                '<div class="absolute bottom-0 left-0 right-0 px-1.5 py-1 bg-gradient-to-t from-black/65 to-transparent text-[10px] text-white truncate pointer-events-none">' + name + '</div>' +
            '</div>');
            return;
        }
        // 非图片：整行卡。左侧「图标 + 文件名」单击 = 可预览类型新标签页打开，
        // 否则打开所在文件夹；右侧模板管理页同款 32px 图标钮（仅图标 + title 悬浮提示）：
        // 复制文件名 / 删除（两击变红确认，模板页同款）。
        // 「打开所在文件夹」统一收口到附件区块头部的文件夹图标（revealAttachmentFolder）。
        const deleteBtn = canEdit
            ? '<button type="button" class="att-action-btn att-action-del' + (confirming ? ' is-confirming' : '') + '" ' +
                'onclick="requestRemoveAttachment(\'' + task.id + '\',\'' + att.id + '\')" title="' + (confirming ? '再点一次确认删除' : '删除') + '"><i class="fas fa-trash text-sm"></i></button>'
            : '';
        cells.push('<div class="att-file-card relative group rounded-lg overflow-hidden border border-theme bg-theme-tertiary">' +
            '<button type="button" class="att-file-open" onclick="openAttachmentFile(\'' + task.id + '\',\'' + att.id + '\')" title="' + name + '">' +
                '<i class="fas ' + _attachmentFileIcon(att.mime) + ' text-lg"></i>' +
                '<div class="att-file-body">' +
                    '<div class="att-file-name">' + name + '</div>' +
                    '<div class="att-file-size">' + size + '</div>' +
                '</div>' +
            '</button>' +
            '<div class="att-file-actions">' +
                '<button type="button" class="att-action-btn" onclick="copyAttachmentName(this,\'' + task.id + '\',\'' + att.id + '\')" title="复制文件名"><i class="fas fa-copy text-sm"></i></button>' +
                deleteBtn +
            '</div>' +
        '</div>');
    });
    // 列表末尾的虚线「+」卡片（与倒计时界面「添加倒计时」卡片同一套交互语言）
    if (canUpload) {
        cells.push('<button type="button" class="flex items-center justify-center rounded-lg border border-dashed border-theme text-theme-muted hover:bg-theme-tertiary hover:text-theme-primary transition" ' +
            'style="aspect-ratio:1/1" onclick="openAttachmentUpload()" title="添加附件"><i class="fas fa-plus text-lg"></i></button>');
    }
    const grid = '<div class="grid grid-cols-3 gap-2">' + cells.join('') + '</div>';
    if (more > 0) {
        return grid + '<button type="button" class="mt-1.5 w-full py-1 text-[11px] rounded border border-theme text-theme-secondary hover:bg-theme-tertiary transition" onclick="expandAttachmentsGrid()">显示全部 ' + list.length + ' 个（还有 ' + more + ' 个）</button>';
    }
    return grid;
}

function expandAttachmentsGrid() {
    _attachmentsExpanded = true;
    const task = tasks.find(function (t) { return t.id === currentDetailTaskId; });
    if (task) renderAttachmentsSection(task);
}

function _attachmentFileIcon(mime) {
    const m = (mime || '').toLowerCase();
    if (m.indexOf('pdf') !== -1) return 'fa-file-pdf text-red-400';
    if (m.indexOf('zip') !== -1) return 'fa-file-zipper text-amber-400';
    if (m.indexOf('word') !== -1) return 'fa-file-word text-blue-400';
    if (m.indexOf('sheet') !== -1 || m.indexOf('excel') !== -1) return 'fa-file-excel text-green-400';
    if (m.indexOf('presentation') !== -1 || m.indexOf('powerpoint') !== -1) return 'fa-file-powerpoint text-orange-400';
    if (m.indexOf('text') !== -1) return 'fa-file-lines text-theme-secondary';
    return 'fa-file text-theme-muted';
}

// 缩略图懒加载（C6-8）：复用项目既有 IntersectionObserver 范式
function _observeAttachmentImages(root) {
    const imgs = root.querySelectorAll('img[data-att-src]');
    if (!imgs.length) return;
    if (!('IntersectionObserver' in window)) {
        imgs.forEach(function (img) { img.src = img.dataset.attSrc; img.style.opacity = '1'; });
        return;
    }
    if (_attObserver) _attObserver.disconnect();
    _attObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            const img = entry.target;
            _attObserver.unobserve(img);
            img.onload = function () { img.style.opacity = '1'; };
            img.onerror = function () {
                // V6-6：附件目录被清掉（只拷了 data.json）时降级为占位，不白屏
                img.style.opacity = '1';
                const ph = document.createElement('div');
                ph.className = 'w-full h-full flex items-center justify-center text-theme-muted';
                ph.innerHTML = '<i class="fas fa-image text-lg"></i>';
                img.parentNode.replaceChild(ph, img);
            };
            img.src = img.dataset.attSrc;
        });
    }, { root: root.closest('#detail-body') || null, rootMargin: '200px 0px' });
    imgs.forEach(function (img) { _attObserver.observe(img); });
}

function toggleAttachmentsSection() {
    _attachmentsCollapsed = !_attachmentsCollapsed;
    const task = tasks.find(function (t) { return t.id === currentDetailTaskId; });
    if (task) renderAttachmentsSection(task);
}

// ---- 上传 ----
function openAttachmentUpload() {
    const taskId = currentDetailTaskId; // 选择器可能跨任务切换，固定点击时的任务
    if (!taskId) return;
    if (!isAttachmentSupported()) { showToast('当前环境不支持附件', 'info'); return; }
    const task = tasks.find(function (t) { return t.id === taskId; });
    if (!task || _attachmentsReadOnly(task)) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = function () {
        const files = Array.prototype.slice.call(input.files || []);
        uploadAttachmentFiles(taskId, files);
    };
    input.click();
}

function _setAttachmentUploadingUi(taskId, on) {
    if (currentDetailTaskId !== taskId) return;
    const zone = document.getElementById('detail-attachments');
    const trigger = document.getElementById('detail-attachment-trigger');
    if (zone) zone.style.opacity = on ? '0.55' : '';
    if (trigger) trigger.style.opacity = on ? '0.55' : '';
}

function _uploadAttachmentRaw(taskId, file) {
    const url = '/api/attachments/upload?taskId=' + encodeURIComponent(taskId) +
        '&name=' + encodeURIComponent(file.name || 'file');
    return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file
    }).then(function (r) {
        if (!r.ok) {
            // 读出服务端错误正文（{"error": "..."}），把"HTTP 415"这类裸状态码变成可定位的文案
            return r.json().catch(function () { return null; }).then(function (j) {
                throw new Error((j && j.error) ? j.error : ('HTTP ' + r.status));
            });
        }
        return r.json();
    }).then(function (meta) {
        if (!meta || !meta.id) throw new Error('bad response');
        return meta;
    });
}

// 多文件合并为一次落盘/重绘，避免 N 个文件触发 N 次全量 PUT 与 renderView
// options.onDone({ metas, results, failed, taskId })：粘贴图片通道用它把上传结果回写到备注占位处
async function uploadAttachmentFiles(taskId, files, options) {
    const opts = options || {};
    const notifyDone = function (payload) {
        if (typeof opts.onDone !== 'function') return;
        try { opts.onDone(payload); } catch (err) { console.error('[attachments] onDone failed:', err); }
    };
    if (!taskId || !Array.isArray(files) || files.length === 0) {
        notifyDone({ metas: [], results: [], failed: 0, taskId: taskId });
        return;
    }
    if (!isAttachmentSupported()) {
        showToast('当前环境不支持附件', 'info');
        notifyDone({ metas: [], results: [], failed: files.length, taskId: taskId });
        return;
    }
    const existingTask = tasks.find(function (t) { return t.id === taskId; });
    if (!existingTask) {
        showToast('任务不存在，附件未上传', 'warning');
        notifyDone({ metas: [], results: [], failed: files.length, taskId: taskId });
        return;
    }
    if (_attachmentsReadOnly(existingTask)) {
        showToast('只读任务不能上传附件', 'info');
        notifyDone({ metas: [], results: [], failed: files.length, taskId: taskId });
        return;
    }
    const accepted = [];
    files.forEach(function (file) {
        if (!file) return;
        if (file.size > ATTACHMENT_MAX_BYTES) {
            showToast(file.name + '（超过 20MB）', 'warning', null, { line1: '附件未上传' });
            return;
        }
        accepted.push(file);
    });
    if (accepted.length === 0) {
        notifyDone({ metas: [], results: [], failed: files.length, taskId: taskId });
        return;
    }
    _setAttachmentUploadingUi(taskId, true);
    let results;
    try {
        results = await Promise.all(accepted.map(async function (file) {
            try {
                return { meta: await _uploadAttachmentRaw(taskId, file) };
            } catch (err) {
                console.error('[attachments] upload failed:', file.name, err);
                return { error: err };
            }
        }));
    } finally {
        _setAttachmentUploadingUi(taskId, false);
    }
    const task = tasks.find(function (t) { return t.id === taskId; });
    if (!task) {
        showToast('任务已被删除，已上传的附件未关联', 'error');
        notifyDone({ metas: [], results: results, failed: accepted.length, taskId: taskId, taskMissing: true });
        return;
    }
    const metas = results.map(function (r) { return r.meta; }).filter(Boolean);
    if (metas.length) {
        if (!Array.isArray(task.attachments)) task.attachments = [];
        metas.forEach(function (meta) {
            task.attachments.push({
                id: meta.id, name: meta.name, size: meta.size, mime: meta.mime, addedAt: meta.addedAt
            });
        });
        if (typeof touchTask === 'function') touchTask(task);
        saveData();
        if (currentDetailTaskId === taskId) renderAttachmentsSection(task);
        if (typeof renderView === 'function') renderView();
    }
    const failed = accepted.length - metas.length;
    // 成功静默：不再弹「已添加…」确认条；仅在有失败时播报失败数量（全部失败走上方 error 分支）
    if (!metas.length) {
        const err = results.find(function (r) { return r.error; });
        showToast('附件上传失败：' + (err && err.error && err.error.message ? err.error.message : '未知错误'), 'error');
    } else if (failed) {
        showToast(failed + ' 个附件上传失败', 'warning');
    }
    notifyDone({ metas: metas, results: results, failed: failed, taskId: taskId });
}

function removeAttachment(taskId, attId, afterRemove) {
    const task = tasks.find(function (t) { return t.id === taskId; });
    if (!task || !Array.isArray(task.attachments)) return;
    if (_attachmentsReadOnly(task)) {
        showToast('只读任务不能移除附件', 'info');
        return;
    }
    const att = task.attachments.find(function (a) { return a.id === attId; });
    if (!att) return;
    // 两击确认已在 requestRemoveAttachment 完成，这里不再弹确认卡
    // 先删磁盘再改元数据；磁盘失败（文件已不存在）也照常清理元数据
    fetch(attachmentUrl(taskId, attId), { method: 'DELETE' })
        .catch(function () { /* 忽略：本地元数据仍需清理 */ })
        .finally(function () {
            task.attachments = task.attachments.filter(function (a) { return a.id !== attId; });
            if (typeof touchTask === 'function') touchTask(task);
            saveData();
            if (currentDetailTaskId === taskId) renderAttachmentsSection(task);
            if (typeof renderView === 'function') renderView();
            // 预览浮层场景：附件已删，大图 404，关闭 lightbox
            if (typeof afterRemove === 'function') afterRemove();
            // 成功静默：列表即时反馈已足够，不再弹「已移除附件…」
        });
}

// ---- 删除两击确认（模板管理页同款）：首击图标变红 + 3s 超时复原，二击执行 ----
function _resetAttachmentDeleteConfirm() {
    if (_attDeleteConfirmTimer) { clearTimeout(_attDeleteConfirmTimer); _attDeleteConfirmTimer = null; }
    _attDeleteConfirmKey = null;
}

// fromPreview = true 表示删除钮在图片预览 lightbox 内：
// 首击红色确认态需同步到浮层按钮（列表重渲染管不到浮层），删除成功后关闭浮层。
function requestRemoveAttachment(taskId, attId, fromPreview) {
    const key = taskId + '/' + attId;
    if (_attDeleteConfirmKey !== key) {
        _attDeleteConfirmKey = key;
        if (_attDeleteConfirmTimer) clearTimeout(_attDeleteConfirmTimer);
        _attDeleteConfirmTimer = setTimeout(function () {
            _attDeleteConfirmTimer = null;
            _attDeleteConfirmKey = null;
            const t = tasks.find(function (x) { return x.id === taskId; });
            if (t) renderAttachmentsSection(t);  // 仅复原红色态，列表本身不变
            if (fromPreview) _attSyncLightboxDeleteConfirm(taskId, attId, false);
        }, 3000);
        const task = tasks.find(function (t) { return t.id === taskId; });
        if (task) renderAttachmentsSection(task);
        if (fromPreview) _attSyncLightboxDeleteConfirm(taskId, attId, true);
        return;
    }
    _resetAttachmentDeleteConfirm();
    removeAttachment(taskId, attId, fromPreview ? closeAttachmentPreview : null);
}

// lightbox 内删除钮的两击确认态同步：首击红显 + 改 title，超时/复原时回退
function _attSyncLightboxDeleteConfirm(taskId, attId, confirming) {
    if (!_attLightboxEl) return;
    const btn = _attLightboxEl.querySelector('.att-action-del');
    if (!btn) return;
    btn.classList.toggle('is-confirming', !!confirming);
    btn.title = confirming ? '再点一次确认删除' : '删除';
}

// ---- 非图片附件：单击文件名打开 / 复制文件名 / 打开所在文件夹 ----
// 浏览器可内联预览的类型（PDF、纯文本、Markdown、CSV、JSON）走新标签页打开
// （服务端对这些类型放行 Content-Disposition: inline）；其余（Word/Excel/压缩包等）
// 浏览器打不开，先请求服务端用系统默认程序打开落盘文件，失败再回退打开所在文件夹。
const ATTACHMENT_BROWSER_PREVIEW_MIME = {
    'application/pdf': true,
    'text/plain': true,
    'text/markdown': true,
    'text/csv': true,
    'application/json': true
};

function _attachmentBrowserPreviewable(mime) {
    return !!ATTACHMENT_BROWSER_PREVIEW_MIME[(mime || '').toLowerCase()];
}

function openAttachmentFile(taskId, attId) {
    const task = tasks.find(function (t) { return t.id === taskId; });
    const att = task && (task.attachments || []).find(function (a) { return a.id === attId; });
    if (!att) return;
    if (_attachmentBrowserPreviewable(att.mime)) {
        window.open(attachmentUrl(taskId, attId), '_blank');
    } else {
        openAttachmentWithSystem(taskId, attId);
    }
}

// 用服务端所在机器的系统默认程序打开（Office 三件套 / WPS / 压缩包等）；
// 类型不在白名单、旧版服务端无此端点或调用失败时，回退到打开所在文件夹。
function openAttachmentWithSystem(taskId, attId) {
    fetch('/api/attachments/' + encodeURIComponent(taskId) + '/' + encodeURIComponent(attId) + '/open', { method: 'POST' })
        .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
        })
        .catch(function () {
            revealAttachment(taskId, attId);
        });
}

// 复制文件名：成功后图标原地变 ✓（方案B），1.2s 后复原；失败弹 error toast。
function copyAttachmentName(btn, taskId, attId) {
    const task = tasks.find(function (t) { return t.id === taskId; });
    const att = task && (task.attachments || []).find(function (a) { return a.id === attId; });
    if (!att || !btn) return;
    Promise.resolve(copyTextToClipboard(att.name || '')).then(function (ok) {
        if (!ok) { showToast('复制文件名失败', 'error'); return; }
        const original = btn.innerHTML;
        btn.classList.add('att-copied');
        btn.innerHTML = '<i class="fas fa-check text-sm"></i>';
        btn.disabled = true;
        setTimeout(function () {
            if (!btn.isConnected) return;   // 期间网格被重渲染则无需复原
            btn.innerHTML = original;
            btn.classList.remove('att-copied');
            btn.disabled = false;
        }, 1200);
    });
}

// 打开所在文件夹：服务在其所在机器上用资源管理器定位并选中该文件
// （Windows explorer /select；macOS open -R；Linux xdg-open 目录）。
// 仅当浏览器与服务同一台机器时对用户有意义。
function revealAttachment(taskId, attId) {
    fetch('/api/attachments/' + encodeURIComponent(taskId) + '/' + encodeURIComponent(attId) + '/reveal', { method: 'POST' })
        .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
        })
        .catch(function () {
            showToast('打开所在文件夹失败（需本地服务支持）', 'error');
        });
}

// 打开任务附件所在目录（附件区块头部文件夹图标入口）：
// 服务端打开 attachments/<taskId>/，Windows 定位到任务文件夹本身
function revealAttachmentFolder(taskId) {
    fetch('/api/attachments/' + encodeURIComponent(taskId) + '/reveal', { method: 'POST' })
        .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
        })
        .catch(function () {
            showToast('打开所在文件夹失败（需本地服务支持）', 'error');
        });
}

// ==================== 整面板拖放上传 ====================
// 拖放目标＝整个右侧任务详情面板（不再局限附件区）：拖到面板任意位置都能添加，
// 面板加 inset 描边 + 底部提示气泡。约束：
//   · 只有 dataTransfer.types 含 'Files' 才接管，避免把面板内文字拖拽/选中误判成上传；
//   · 外部订阅任务、只读态、无服务端能力时不接管（浏览器保持默认行为）。
let _attPanelCssInjected = false;
function _ensureAttachmentPanelCss() {
    if (_attPanelCssInjected) return;
    _attPanelCssInjected = true;
    const style = document.createElement('style');
    style.id = 'attachment-drop-css';
    style.textContent = `
#task-detail-panel.att-drop-active { box-shadow: inset 0 0 0 2px var(--accent-color, #3b82f6); }
#task-detail-panel.att-drop-active::after {
    content: '松开即可添加到当前任务';
    position: absolute; left: 50%; bottom: 96px; transform: translateX(-50%);
    padding: 6px 14px; border-radius: 9999px; font-size: 12px; line-height: 1.4;
    background: var(--accent-color, #3b82f6); color: #fff;
    pointer-events: none; z-index: 6; white-space: nowrap;
}
`;
    document.head.appendChild(style);
}

function _canAcceptAttachmentDrop() {
    if (!currentDetailTaskId || !isAttachmentSupported()) return false;
    if (typeof detailReadOnly !== 'undefined' && detailReadOnly) return false;
    const task = tasks.find(function (t) { return t.id === currentDetailTaskId; });
    return !!task && !task.extSourceId;
}

function _dragHasFiles(e) {
    const types = e.dataTransfer && e.dataTransfer.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i++) if (types[i] === 'Files') return true;
    return false;
}

function _bindDetailPanelDropZone() {
    const panel = document.getElementById('task-detail-panel');
    if (!panel || panel._attDropBound) return;
    panel._attDropBound = true;
    _ensureAttachmentPanelCss();
    panel.addEventListener('dragover', onDetailPanelDragOver);
    panel.addEventListener('dragleave', onDetailPanelDragLeave);
    panel.addEventListener('drop', onDetailPanelDrop);
}

function onDetailPanelDragOver(e) {
    if (!_canAcceptAttachmentDrop() || !_dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const panel = document.getElementById('task-detail-panel');
    if (panel) panel.classList.add('att-drop-active');
}

function onDetailPanelDragLeave(e) {
    const panel = document.getElementById('task-detail-panel');
    if (!panel) return;
    // dragleave 会在子元素间反复冒泡：relatedTarget 仍在面板内则忽略
    if (e.relatedTarget && panel.contains(e.relatedTarget)) return;
    panel.classList.remove('att-drop-active');
}

function onDetailPanelDrop(e) {
    const panel = document.getElementById('task-detail-panel');
    if (panel) panel.classList.remove('att-drop-active');
    if (!_canAcceptAttachmentDrop() || !_dragHasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const files = e.dataTransfer && e.dataTransfer.files ? Array.prototype.slice.call(e.dataTransfer.files) : [];
    uploadAttachmentFiles(currentDetailTaskId, files);
}

// 粘贴上传：备注框内 Ctrl+V 有图片时上传为附件，并在光标处写入 Markdown 图片链接（FR-10-5）。
// 上传期间先插入占位文本（upload:// token 不是合法链接，渲染器会按原文显示），
// 成功后替换为 ![](/api/attachments/...)，失败则清除占位。
const _pendingNotePlaceholders = new Map(); // taskId -> Set(token)

function _notePlaceholder(token) {
    return '![上传中…](upload://' + token + ')';
}

function _registerPendingNoteToken(taskId, token) {
    if (!_pendingNotePlaceholders.has(taskId)) _pendingNotePlaceholders.set(taskId, new Set());
    _pendingNotePlaceholders.get(taskId).add(token);
}

function _unregisterPendingNoteToken(taskId, token) {
    const set = _pendingNotePlaceholders.get(taskId);
    if (!set) return;
    set.delete(token);
    if (!set.size) _pendingNotePlaceholders.delete(taskId);
}

// 切任务 / 关面板 / 切换文本-子任务模式前调用：把未完成上传的占位从备注里摘掉，
// 避免用户已经离开该任务后占位文本被当作正文保存。
function cleanupPendingNotePlaceholders(taskId) {
    if (!taskId) return;
    const set = _pendingNotePlaceholders.get(taskId);
    if (!set || !set.size) return;
    const tokens = Array.from(set);
    _pendingNotePlaceholders.delete(taskId);
    tokens.forEach(function (token) {
        const ph = _notePlaceholder(token);
        if (typeof mdReplaceInNotes === 'function') mdReplaceInNotes(ph, '');
        else {
            const notes = document.getElementById('detail-task-notes');
            if (notes && notes.value.indexOf(ph) !== -1) notes.value = notes.value.split(ph).join('');
        }
        const task = tasks.find(function (t) { return t.id === taskId; });
        if (task && typeof task.notes === 'string' && task.notes.indexOf(ph) !== -1) {
            task.notes = task.notes.split(ph).join('');
        }
    });
}

function _attachmentMarkdownAlt(name) {
    return String(name || '图片').replace(/[\r\n]+/g, ' ').replace(/[\[\]]/g, '');
}

function handleAttachmentPaste(e) {
    const taskId = currentDetailTaskId;
    if (!taskId || !isAttachmentSupported()) return;
    const task = tasks.find(function (t) { return t.id === taskId; });
    if (!task || _attachmentsReadOnly(task)) return;
    const items = (e.clipboardData && e.clipboardData.items) ? Array.prototype.slice.call(e.clipboardData.items) : [];
    const imgs = items.filter(function (it) { return it.kind === 'file' && /^image\//.test(it.type); });
    if (!imgs.length) return;
    e.preventDefault();

    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const entries = [];
    imgs.forEach(function (it, i) {
        const f = it.getAsFile();
        if (!f) return;
        if (f.size > ATTACHMENT_MAX_BYTES) {
            showToast('粘贴的图片（超过 20MB）', 'warning', null, { line1: '附件未上传' });
            return;
        }
        const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const token = stamp + '-' + i;
        entries.push({
            token: token,
            file: new File([f], '粘贴图片-' + Date.now() + (i ? '-' + i : '') + '.' + ext, { type: f.type })
        });
    });
    if (!entries.length) return;

    entries.forEach(function (entry) { _registerPendingNoteToken(taskId, entry.token); });
    const insertText = entries.map(function (entry) { return _notePlaceholder(entry.token); }).join('\n');
    if (typeof mdEditorInsertText === 'function') {
        mdEditorInsertText(insertText);
    } else {
        const notes = document.getElementById('detail-task-notes');
        if (notes) {
            const start = notes.selectionStart == null ? notes.value.length : notes.selectionStart;
            const end = notes.selectionEnd == null ? start : notes.selectionEnd;
            notes.value = notes.value.slice(0, start) + insertText + notes.value.slice(end);
            notes.selectionStart = notes.selectionEnd = start + insertText.length;
            if (typeof scheduleWriteModeAutoSave === 'function') scheduleWriteModeAutoSave();
        }
    }

    uploadAttachmentFiles(taskId, entries.map(function (entry) { return entry.file; }), {
        onDone: function (res) {
            entries.forEach(function (entry, i) {
                const ph = _notePlaceholder(entry.token);
                _unregisterPendingNoteToken(taskId, entry.token);
                // 已经切换任务/关闭面板：不再往当前备注里写，只清掉旧任务已落盘的占位
                if (currentDetailTaskId !== taskId) {
                    const oldTask = tasks.find(function (t) { return t.id === taskId; });
                    if (oldTask && typeof oldTask.notes === 'string' && oldTask.notes.indexOf(ph) !== -1) {
                        oldTask.notes = oldTask.notes.split(ph).join('');
                    }
                    return;
                }
                const meta = res && res.results && res.results[i] && res.results[i].meta;
                if (meta) {
                    const url = attachmentUrl(taskId, meta.id);
                    const md = '![' + _attachmentMarkdownAlt(meta.name) + '](' + url + ')';
                    if (typeof mdReplaceInNotes === 'function') mdReplaceInNotes(ph, md);
                } else if (typeof mdReplaceInNotes === 'function') {
                    mdReplaceInNotes(ph, '');
                }
            });
        }
    });
}

// ---- 预览浮层（图片 lightbox）----
// 底部操作条：文件名区在上（完整名两行内换行，超长省略 + title）、
// 按钮行在下，与非图片文件卡右侧按钮同款同功能（.att-action-btn 图标钮 + title 悬浮）：
// 复制文件名 / 删除（两击变红确认）。关闭浮层 = 点遮罩或 Esc。
// 「打开所在文件夹」不进浮层，统一走附件区块头部入口。
function _attachmentPanelHtml(taskId, att, url) {
    const name = escapeHtml(att.name || '文件');
    const size = formatAttachmentSize(att.size);
    const confirming = _attDeleteConfirmKey === taskId + '/' + att.id;
    return '<div class="att-file-panel">' +
        '<div class="att-file-panel-name" title="' + name + '">' + name +
            ' <span class="att-file-panel-size">· ' + size + '</span></div>' +
        '<div class="att-file-panel-actions">' +
            '<button type="button" class="att-action-btn" onclick="copyAttachmentName(this,\'' + taskId + '\',\'' + att.id + '\')" title="复制文件名"><i class="fas fa-copy text-sm"></i></button>' +
            '<button type="button" class="att-action-btn att-action-del' + (confirming ? ' is-confirming' : '') + '" ' +
                'onclick="requestRemoveAttachment(\'' + taskId + '\',\'' + att.id + '\', true)" title="' + (confirming ? '再点一次确认删除' : '删除') + '"><i class="fas fa-trash text-sm"></i></button>' +
        '</div>' +
    '</div>';
}

// Esc 关闭监听：打开时挂 document 捕获阶段，关闭时摘除。
// 捕获 + stopPropagation：浮层在最上层，Esc 不应再落到下层（命令面板/快捷键派发）。
function _attBindEsc(closeFn) {
    _attDetachEsc();
    _attEscHandler = function (e) {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        e.preventDefault();
        closeFn();
    };
    document.addEventListener('keydown', _attEscHandler, true);
}

function _attDetachEsc() {
    if (_attEscHandler) {
        document.removeEventListener('keydown', _attEscHandler, true);
        _attEscHandler = null;
    }
}

function openAttachmentPreview(taskId, attId) {
    const task = tasks.find(function (t) { return t.id === taskId; });
    const att = task && (task.attachments || []).find(function (a) { return a.id === attId; });
    if (!att || !isInlineImage(att)) return;   // 仅图片走全屏 lightbox
    const url = attachmentUrl(taskId, attId);
    closeAttachmentPreview();
    // modal-overlay：自动纳入 isAnyOverlayOpen()，Esc/快捷键让位
    const overlay = document.createElement('div');
    overlay.id = 'attachment-lightbox';
    overlay.className = 'modal-overlay fixed inset-0 flex items-center justify-center';
    overlay.style.zIndex = '80';
    overlay.style.background = 'rgba(0,0,0,.72)';
    overlay.innerHTML =
        '<div class="max-w-[92vw] max-h-[90vh] flex flex-col items-center gap-3" onclick="event.stopPropagation()">' +
            '<img src="' + url + '" alt="' + escapeHtml(att.name || '') + '" class="max-w-[92vw] max-h-[76vh] rounded-lg shadow-2xl object-contain">' +
            '<div style="width:min(420px, 92vw);">' + _attachmentPanelHtml(taskId, att, url) + '</div>' +
        '</div>';
    overlay.addEventListener('click', closeAttachmentPreview);
    document.body.appendChild(overlay);
    _attLightboxEl = overlay;
    _attBindEsc(closeAttachmentPreview);
}

function closeAttachmentPreview() {
    _attDetachEsc();
    if (_attLightboxEl && _attLightboxEl.parentNode) _attLightboxEl.parentNode.removeChild(_attLightboxEl);
    _attLightboxEl = null;
}

// ---- 永久删除级联（C6-3 / C6-7）----
function cascadeDeleteAttachments(taskId) {
    if (!taskId || !isAttachmentSupported()) return;
    fetch('/api/attachments/task/' + encodeURIComponent(taskId), { method: 'DELETE' })
        .catch(function (err) { console.warn('[attachments] cascade delete failed:', err); });
}

// ---- 任务行角标（V6-2：不改变行高）----
function renderAttachmentBadge(task) {
    const n = _attachmentsOf(task).length;
    if (!n) return '';
    return '<i class="fas fa-paperclip text-[10px] text-theme-muted ml-1.5 flex-shrink-0" title="' + n + ' 个附件"></i>';
}
