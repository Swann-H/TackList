// ==================== 侧边栏：清单、标签、过滤器（从 views.js 拆分） ====================

// 当前正在编辑/新建的清单ID（null=新建，id=编辑）
let editingListId = null;

// 点击编辑框外部时保存并关闭
document.addEventListener('click', function(e) {
    // 清单编辑框
    if (editingListId !== null) {
        const listEditForm = document.querySelector('#lists-container [data-edit-form="list"]');
        if (listEditForm && !listEditForm.contains(e.target)) {
            const nameInput = document.getElementById('new-list-name');
            if (nameInput && nameInput.value.trim()) {
                saveListInput();
            } else {
                hideAddListInput();
            }
        }
    }
    // 标签编辑框
    if (editingTagId !== null) {
        const tagEditForm = document.querySelector('#sidebar-tags-container [data-edit-form="tag"]');
        if (tagEditForm && !tagEditForm.contains(e.target)) {
            const nameInput = document.getElementById('new-tag-name');
            if (nameInput && nameInput.value.trim()) {
                saveTagInput();
            } else {
                hideAddTagInput();
            }
        }
    }
});

// ==================== 清单渲染与归档管理 ====================

// ==================== 清单树（多级层级）辅助 ====================
function getList(id) { return lists.find(l => l.id === id); }


// 将 lists 重排为树的前序遍历，保证父节点总在其子节点之前；
// 同时把 parentId 指向不存在节点的孤儿回退顶层，避免悬空引用。
function normalizeListsOrder() {
    lists.forEach(l => { if (l.parentId && !getList(l.parentId)) l.parentId = null; });
    const byParent = {};
    lists.forEach(l => { const p = l.parentId || null; (byParent[p] = byParent[p] || []).push(l); });
    const result = [];
    (function emit(pid) {
        (byParent[pid] || []).forEach(ch => { result.push(ch); if (ch.isFolder) emit(ch.id); });
    })(null);
    // 安全兜底：任何未被发出的节点（理论上不会发生）补到末尾
    lists.forEach(l => { if (result.indexOf(l) === -1) result.push(l); });
    lists = result;
}

// ancestorId 是否为 nodeId 的祖先（含间接）
function isAncestor(ancestorId, nodeId) {
    let cur = getList(nodeId);
    while (cur && cur.parentId) {
        if (cur.parentId === ancestorId) return true;
        cur = getList(cur.parentId);
    }
    return false;
}

function isAncestorOfCurrent(folderId) {
    if (!currentListId) return false;
    return isAncestor(folderId, currentListId);
}

// 文件夹是否应展开：默认展开；但若其为当前选中清单的祖先则强制展开（保证可见/高亮）
function shouldExpandFolder(folderId) {
    const f = getList(folderId);
    if (!f) return false;
    if (isAncestorOfCurrent(folderId)) return true;
    return f.collapsed !== true;
}

// 递归统计某清单集下所有叶子清单的未完成任务数（map: listId -> 未完成数）
function folderUncompleted(map, folderId) {
    let c = 0;
    lists.filter(l => l.parentId === folderId && !l.archived).forEach(ch => {
        if (ch.isFolder) c += folderUncompleted(map, ch.id);
        else c += (map[ch.id] || 0);
    });
    return c;
}

// ==================== 清单渲染与归档管理 ====================

let draggingListId = null;     // 当前正在拖拽的清单/清单集 id
let pendingNewFolder = null;   // 刚由"合并"新建、仍在命名中的清单集（取消时回退）

function renderLists(force) {
    const container = document.getElementById('lists-container');
    if (!container) return;

    // 编辑中跳过自动刷新触发的重建（避免行内编辑焦点丢失）；force=true 时强制重建（editList/showAddListInput 等显式调用）
    if (!force && editingListId !== null) return;

    container.innerHTML = '';

    // 未完成任务按清单预聚合，避免递归计数时重复遍历 tasks
    const uncompletedMap = {};
    // FR-02：回收站任务不计入清单未完成数（此处直读 tasks，绕过 filterTasks，需单独排除）
    tasks.forEach(t => { if (!t.completed && !t.deletedAt) uncompletedMap[t.listId] = (uncompletedMap[t.listId] || 0) + 1; });

    const topLevel = lists.filter(l => !l.archived && (!l.parentId || !getList(l.parentId)) && !shouldHideExternalList(l));
    for (let i = 0; i < topLevel.length; i++) {
        appendListGap(container, null, i);
        renderListNode(topLevel[i], 0, container, uncompletedMap);
    }
    appendListGap(container, null, topLevel.length);

    // 注：外部日历同步已改为右上角「外部日历同步」按钮入口，侧边栏不再提供该入口

    // 已归档清单入口（放在清单分组末位，"新建清单"按钮之前）
    const archivedLists = lists.filter(l => l.archived);
    if (archivedLists.length > 0) {
        const archivedBtn = document.createElement('button');
        archivedBtn.id = 'sidebar-archived-btn';
        archivedBtn.className = `w-full text-left px-3 py-1 rounded-lg hover:bg-theme-tertiary transition text-theme-muted flex items-center justify-center gap-2 ${currentListId === '__archived__' ? 'sidebar-active' : ''}`;
        archivedBtn.innerHTML = `
            <i class="fas fa-archive w-3 text-center text-xs"></i>
            <span class="sidebar-text flex-1">已归档</span>
        `;
        archivedBtn.onclick = () => viewArchivedLists();
        container.appendChild(archivedBtn);
    }

    // 如果正在新建清单，在末位插入表单
    if (editingListId === '__new__') {
        container.appendChild(createListEditForm(null));
    }

    updateSettingsListSelect();
    updateSidebarHighlight();
    applySectionCollapse();
    // 右上角同步按钮显隐跟随渲染刷新（仅在线版定义该函数）：初始加载后即显示，无需等待 30s 定时刷新
    if (typeof updateCalendarSyncBtnVisibility === 'function') updateCalendarSyncBtnVisibility();
    if (editingListId) ensureSectionVisible('lists');
}

// 在兄弟节点之间插入一个"落点空隙"，用于排序/同级移动/移入文件夹
function appendListGap(parentEl, parentId, index) {
    const gap = document.createElement('div');
    gap.className = '';
    gap.style.height = '3px';
    gap.style.borderRadius = '4px';
    gap.addEventListener('dragover', e => handleListDragOver(e, 'gap'));
    gap.addEventListener('drop', e => handleListDrop(e, null, 'gap', parentId, index));
    parentEl.appendChild(gap);
}

// 行内名称输入框：编辑态下替换行内名称文本为 input（方案A：名称原地编辑，其余控件留在下方表单）
// saveCall / cancelCall 为内联 JS 表达式（如 saveListInput() / editingListId=null; renderLists();）
function inlineNameInput(id, value, saveCall, cancelCall, options = {}) {
    // onblur 时先确认自身仍存在（避免 Enter 保存后元素被移除再次触发 blur 导致二次保存报错）
    // options.blurSave === false：关闭失焦自动提交。用于带独立配置面板的编辑态（过滤器），
    //   配置面板里的清单/标签胶囊、单选框等点击会让名称框失焦，若自动提交会误触发整份保存；
    //   此类表单统一由底部「保存」按钮提交，Enter 仍作为明确的提交动作保留。
    // options.stopClick === true：阻止点击输入框冒泡到外层侧边栏按钮（避免误触发筛选并重渲染表单）。
    const blurAttr = options.blurSave === false ? '' :
        ` onblur="if(document.getElementById('${id}') && !(event.relatedTarget && event.relatedTarget.closest('[data-edit-form]'))){ ${saveCall} }"`;
    const clickAttr = options.stopClick === true ? ' onclick="event.stopPropagation()"' : '';
    const phAttr = options.placeholder ? ` placeholder="${escapeHtml(options.placeholder)}"` : '';
    return `<input id="${id}" type="text" value="${escapeHtml(value)}" maxlength="20"${phAttr} class="flex-1 min-w-0 px-1 py-0 rounded border border-accent bg-theme-secondary text-theme-primary text-sm"${clickAttr} onkeydown="if(event.key==='Enter'){event.preventDefault(); ${saveCall}} else if(event.key==='Escape'){event.preventDefault(); ${cancelCall}}"${blurAttr}>`;
}

function renderListNode(node, depth, container, uncompletedMap) {
    const isFolder = !!node.isFolder;
    const row = document.createElement('button');
    row.dataset.listId = node.id;
    row.className = `w-full text-left px-3 py-1 rounded-lg hover:bg-theme-tertiary transition text-theme-primary flex items-center justify-center gap-2 group ${currentListId === node.id ? 'sidebar-active' : ''}`;
    row.style.cursor = 'pointer';

    // 默认清单不可拖拽、不可作为合并目标
    if (node.id !== 'default') {
        row.draggable = true;
        row.addEventListener('dragstart', e => handleListDragStart(e, node.id));
        row.addEventListener('dragend', handleListDragEnd);
        row.addEventListener('dragover', e => handleListDragOver(e, 'merge'));
        row.addEventListener('drop', e => handleListDrop(e, node.id, 'merge', null, null));
    }

    if (isFolder) {
        const expanded = shouldExpandFolder(node.id);
        // 改进：去掉展开箭头，文件夹图标直接作为展开/收起开关（fa-folder-open=展开 / fa-folder=收起），
        // 名称与普通清单/标签同竖线对齐（文件夹图标占 w-3，与普通清单圆点 w-3 同宽）
        const nameHtml = editingListId === node.id && node.id !== 'default'
            ? inlineNameInput('new-list-name', node.name || '', 'saveListInput()', 'editingListId=null; renderLists();')
            : `<span class="sidebar-text flex-1 min-w-0 truncate cursor-pointer" ondblclick="event.stopPropagation(); editList('${node.id}')" title="双击编辑清单集">${node.name || '未命名清单集'}</span>`;
        const folderCount = folderUncompleted(uncompletedMap, node.id);
        // 行尾：默认展示任务计数，悬停时替换为编辑图标（w-5 等宽，避免悬停引起布局抖动）
        row.innerHTML = `
            <i class="fas ${expanded ? 'fa-folder-open' : 'fa-folder'} w-3 text-center text-sm flex-shrink-0 cursor-pointer hover:ring-2 hover:ring-offset-1 hover:ring-accent-secondary transition" style="color:${node.color || '#f59e0b'}" onclick="event.stopPropagation(); toggleFolder('${node.id}')" ondblclick="event.stopPropagation(); editList('${node.id}')" title="${expanded ? '收起' : '展开'}清单集（双击编辑）"></i>
            ${nameHtml}
            ${folderCount > 0 ? `<span class="sidebar-count text-xs text-theme-muted flex-shrink-0 group-hover:hidden">${folderCount}</span>` : '<span class="sidebar-count flex-shrink-0 group-hover:hidden"></span>'}
            <i class="fas fa-pen text-xs text-theme-muted hidden group-hover:flex items-center justify-center w-5 h-5 cursor-pointer hover:text-theme-primary transition flex-shrink-0" onclick="event.stopPropagation(); editList('${node.id}')" title="编辑清单集"></i>
        `;
        // 单击清单集整行 = 筛选其内部所有清单的任务（复用 selectList，与普通清单行为一致）；
        // 展开/收起仅由前面的文件夹图标触发（见上方 <i> 的 onclick，已 stopPropagation）。
        row.onclick = () => selectList(node.id);
    } else {
        const uncompletedCount = uncompletedMap[node.id] || 0;
        const nameHtml = editingListId === node.id && node.id !== 'default'
            ? inlineNameInput('new-list-name', node.name || '', 'saveListInput()', 'editingListId=null; renderLists();')
            : `<span class="sidebar-text flex-1 min-w-0 truncate cursor-pointer" ondblclick="event.stopPropagation(); editList('${node.id}')" title="双击编辑名称">${node.name}</span>`;
        row.innerHTML = `
            <span class="w-3 h-3 rounded-full flex-shrink-0 cursor-pointer hover:ring-2 hover:ring-offset-1 hover:ring-accent-secondary transition" style="background-color: ${node.color}" onclick="event.stopPropagation(); editList('${node.id}')"></span>
            ${nameHtml}
            ${uncompletedCount > 0 ? `<span class="sidebar-count text-xs text-theme-muted">${uncompletedCount}</span>` : '<span class="sidebar-count"></span>'}
        `;
        row.onclick = () => selectList(node.id);
    }
    container.appendChild(row);

    // 正在编辑此节点时，在其下方插入编辑表单
    if (editingListId === node.id) {
        container.appendChild(createListEditForm(node));
    }

    // 文件夹且展开时，递归渲染其子节点：取消左侧缩进（paddingLeft=0），
    // 使清单集内的清单与一级清单左对齐（行内 px-3 一致），仅保留左侧竖线以区分是否在清单集内。
    // 注意：用背景线而非 border-left —— border 会占用 3px 布局宽度，导致子清单内容右移 3px 与一级清单错位。
    // 提示线首尾各内缩 3px（= appendListGap 占位高度），只在首个子清单顶边到最后一个子清单底边之间绘制，
    // 避免选中首/末子清单时竖线悬空超出高亮条。
    if (isFolder && shouldExpandFolder(node.id)) {
        const childContainer = document.createElement('div');
        childContainer.className = 'mt-1';
        childContainer.style.paddingLeft = '0px';
        childContainer.style.backgroundImage = 'linear-gradient(var(--border-color, rgba(128,128,128,0.25)), var(--border-color, rgba(128,128,128,0.25)))';
        childContainer.style.backgroundSize = '3px calc(100% - 6px)';
        childContainer.style.backgroundPosition = '0 3px';
        childContainer.style.backgroundRepeat = 'no-repeat';
        const children = lists.filter(l => l.parentId === node.id && !l.archived && !shouldHideExternalList(l));
        for (let i = 0; i < children.length; i++) {
            appendListGap(childContainer, node.id, i);
            renderListNode(children[i], depth + 1, childContainer, uncompletedMap);
        }
        appendListGap(childContainer, node.id, children.length);
        container.appendChild(childContainer);
    }
}

// ==================== 清单拖拽 / 合并 / 排序 ====================

// 当前高亮的元素（仅一个）+ rAF 收敛，避免每次 dragover 全文档扫描与反复重排
let activeDragEl = null;
let dragOverRAF = null;
let pendingDragEl = null;
let pendingDragMode = null;

function clearListDragHighlight() {
    if (dragOverRAF) { cancelAnimationFrame(dragOverRAF); dragOverRAF = null; }
    if (activeDragEl) {
        activeDragEl.style.background = '';
        activeDragEl.style.boxShadow = '';
        activeDragEl.style.transform = '';
        activeDragEl.style.transition = '';
        activeDragEl = null;
    }
}

// 仅当目标元素变化时才写 DOM；gap 用 transform（合成层）而非改 height，避免重排卡顿
function applyDragHighlight(el, mode) {
    if (el === activeDragEl) return;
    if (activeDragEl) {
        activeDragEl.style.background = '';
        activeDragEl.style.boxShadow = '';
        activeDragEl.style.transform = '';
        activeDragEl.style.transition = '';
    }
    activeDragEl = el;
    el.style.transition = 'none'; // 高亮期间关闭补间，消除动画拖影
    if (mode === 'gap') {
        el.style.background = '#3b82f6';
        el.style.transform = 'scaleY(2.4)';
    } else {
        el.style.boxShadow = 'inset 0 0 0 2px #3b82f6';
    }
}

function handleListDragStart(e, id) {
    if (id === 'default') { e.preventDefault(); return; }
    draggingListId = id;
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', id); } catch (_) {}
    // 让被拖拽行变淡提示"已拿起"；opacity 走合成层，不触发重排
    const src = e.currentTarget;
    if (src && src.style) src.style.opacity = '0.4';
}

function handleListDragEnd(e) {
    if (e) { const src = e.currentTarget; if (src && src.style) src.style.opacity = ''; }
    clearListDragHighlight();
    draggingListId = null;
}

function handleListDragOver(e, mode) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    // 记录最新目标，再用 rAF 把高亮收敛到每帧一次、与绘制对齐，避免高频事件丢帧/不跟手
    pendingDragEl = e.currentTarget;
    pendingDragMode = mode;
    if (dragOverRAF) return;
    dragOverRAF = requestAnimationFrame(() => {
        dragOverRAF = null;
        applyDragHighlight(pendingDragEl, pendingDragMode);
    });
}

function handleListDrop(e, targetId, mode, parentId, index) {
    e.preventDefault();
    const draggedId = draggingListId;
    clearListDragHighlight();
    draggingListId = null;
    if (!draggedId) return;
    if (mode === 'gap') doReorderToGap(draggedId, parentId, index);
    else doMerge(draggedId, targetId);
}

function toggleFolder(folderId) {
    const f = getList(folderId);
    if (!f) return;
    f.collapsed = (f.collapsed === true) ? false : true;
    saveData();
    renderLists();
}

// ==================== 侧边栏分区（清单/标签/过滤器）展开/收起 ====================
// 折叠状态持久化到 localStorage，刷新后保持
const SECTION_COLLAPSE_KEY = 'tacklist_section_collapsed';
let sectionCollapsed = { lists: false, tags: false, people: false, filters: false };
(function loadSectionCollapse() {
    try {
        const saved = JSON.parse(localStorage.getItem(SECTION_COLLAPSE_KEY) || '{}');
        if (saved && typeof saved === 'object') {
            sectionCollapsed.lists = !!saved.lists;
            sectionCollapsed.tags = !!saved.tags;
            sectionCollapsed.people = !!saved.people;
            sectionCollapsed.filters = !!saved.filters;
        }
    } catch (_) {}
})();
function saveSectionCollapse() {
    try { localStorage.setItem(SECTION_COLLAPSE_KEY, JSON.stringify(sectionCollapsed)); } catch (_) {}
}
function toggleSectionCollapse(key) {
    if (!(key in sectionCollapsed)) return;
    sectionCollapsed[key] = !sectionCollapsed[key];
    saveSectionCollapse();
    applySectionCollapse();
}
// 依据状态设置各分区容器可见性与头部箭头
function applySectionCollapse() {
    const containers = { lists: 'lists-container', tags: 'sidebar-tags-container', people: 'sidebar-people-container', filters: 'sidebar-filters-container' };
    const headers = { lists: 'sidebar-lists-header', tags: 'sidebar-tags-section', people: 'sidebar-people-section', filters: 'sidebar-filters-section' };
    ['lists', 'tags', 'people', 'filters'].forEach(key => {
        const c = document.getElementById(containers[key]);
        if (c) c.classList.toggle('hidden', !!sectionCollapsed[key]);
        const h = document.getElementById(headers[key]);
        if (h) {
            const chev = h.querySelector('.section-chevron');
            if (chev) chev.className = `section-chevron fas ${sectionCollapsed[key] ? 'fa-chevron-right' : 'fa-chevron-down'} w-3 text-xs text-theme-muted flex-shrink-0 opacity-0 group-hover:opacity-100 transition`;
        }
    });
    // 分区折叠/展开会改变上方内容高度，选中高亮指示条需重新落位
    if (typeof _updateSidebarIndicator === 'function') _updateSidebarIndicator();
}
// 编辑某分区时强制展开（不影响已保存的折叠状态）
function ensureSectionVisible(key) {
    const containers = { lists: 'lists-container', tags: 'sidebar-tags-container', people: 'sidebar-people-container', filters: 'sidebar-filters-container' };
    const headers = { lists: 'sidebar-lists-header', tags: 'sidebar-tags-section', people: 'sidebar-people-section', filters: 'sidebar-filters-section' };
    const c = document.getElementById(containers[key]);
    if (c) c.classList.remove('hidden');
    const h = document.getElementById(headers[key]);
    if (h) {
        const chev = h.querySelector('.section-chevron');
        if (chev) chev.className = 'section-chevron fas fa-chevron-down w-3 text-xs text-theme-muted flex-shrink-0 opacity-0 group-hover:opacity-100 transition';
    }
    if (key in sectionCollapsed && sectionCollapsed[key]) {
        sectionCollapsed[key] = false;
        saveSectionCollapse();
    }
}

// 拖到清单/清单集"行上"：合并成清单集
function doMerge(draggedId, targetId) {
    if (!draggedId || !targetId) return;
    if (draggedId === targetId) return;
    // 若上一个合并产生的清单集尚未命名/取消，先回退它，避免叠加
    if (pendingNewFolder) { revertNewFolder(); }
    if (targetId === 'default') { showToast('默认清单不能放入清单集', 'warning'); return; }
    const dragged = getList(draggedId), target = getList(targetId);
    if (!dragged || !target) return;
    // 防循环：不能把清单集放入自身或其子孙
    if (isAncestor(draggedId, targetId) || isAncestor(targetId, draggedId)) {
        showToast('不能将清单集放入自身的子级', 'warning');
        return;
    }
    if (target.isFolder) {
        // 加入已有清单集（不再询问名称）
        dragged.parentId = targetId;
        normalizeListsOrder();
        saveData();
        renderLists();
        showToast('已加入清单集', 'success');
        return;
    }
    // 首次合并：新建清单集，并把双方归入，随后内联输入名称
    const newFolder = {
        id: generateId(),
        name: '',
        color: target.color || '#f59e0b',
        isFolder: true,
        parentId: dragged.parentId || null
    };
    const draggedOldParent = dragged.parentId || null;
    const targetOldParent = target.parentId || null;
    const idx = lists.findIndex(l => l.id === draggedId);
    lists.splice(idx, 0, newFolder);
    dragged.parentId = newFolder.id;
    target.parentId = newFolder.id;
    normalizeListsOrder();
    pendingNewFolder = {
        id: newFolder.id,
        revert: { [draggedId]: draggedOldParent, [targetId]: targetOldParent, folderParent: newFolder.parentId }
    };
    editingListId = newFolder.id;
    saveData();
    renderLists(true); // 正处于编辑态（editingListId 已设置），须强制重建以立即显示清单集与命名输入框
    setTimeout(() => { const inp = document.getElementById('new-list-name'); if (inp) inp.focus(); }, 50);
}

// 拖到"空隙"：排序 / 移出原集 / 移入某集（reparent）
function doReorderToGap(draggedId, parentId, index) {
    if (!draggedId) return;
    if (parentId && (parentId === draggedId || isAncestor(draggedId, parentId))) {
        showToast('不能将清单集拖入自身或其子级', 'warning');
        return;
    }
    const dragged = getList(draggedId);
    if (!dragged) return;
    if (draggedId === 'default' && parentId) { showToast('默认清单必须保持在顶层', 'warning'); return; }
    const newParent = parentId || null;
    const siblings = lists.filter(l => (l.parentId || null) === newParent && !l.archived);
    const targetSibling = siblings[index];
    if (targetSibling && targetSibling.id === draggedId) return; // 落入自身原位，无变化
    lists = lists.filter(l => l.id !== draggedId);
    let insertAt;
    if (targetSibling) {
        insertAt = lists.findIndex(l => l.id === targetSibling.id);
    } else {
        const childrenNow = lists.filter(l => (l.parentId || null) === newParent);
        if (childrenNow.length > 0) {
            insertAt = lists.findIndex(l => l.id === childrenNow[childrenNow.length - 1].id) + 1;
        } else if (newParent) {
            insertAt = lists.findIndex(l => l.id === newParent) + 1;
        } else {
            insertAt = lists.length;
        }
    }
    if (insertAt < 0) insertAt = lists.length;
    dragged.parentId = newParent;
    lists.splice(insertAt, 0, dragged);
    normalizeListsOrder();
    saveData();
    renderLists(true); // drop 属显式操作，强制重建确保即时反馈（编辑态守卫会拦截非强制渲染）
}

// 取消新建清单集的命名时，回退到合并前状态
function revertNewFolder() {
    const pf = pendingNewFolder;
    pendingNewFolder = null;
    if (!pf) return;
    const folder = getList(pf.id);
    if (folder) lists = lists.filter(l => l.id !== pf.id);
    Object.keys(pf.revert).forEach(id => {
        if (id === 'folderParent') return;
        const l = getList(id);
        if (l) l.parentId = pf.revert[id];
    });
    normalizeListsOrder();
    saveData();
}

let listDeleteConfirming = null;
let listArchiveConfirming = null;

function createListEditForm(existingList) {
    const form = document.createElement('div');
    form.className = 'mt-1 mb-1 p-3 bg-theme-tertiary rounded-lg border border-theme';
    form.setAttribute('data-edit-form', 'list');
    const isDefault = existingList && existingList.id === 'default';
    const isFolder = existingList && existingList.isFolder;
    form.innerHTML = `
        <input type="hidden" id="edit-list-id" value="${existingList ? existingList.id : ''}">
        <div class="flex items-center gap-2">
            ${!existingList ? `<input id="new-list-name" type="text" value="" maxlength="20" class="flex-1 min-w-0 px-1 py-0 rounded border border-accent bg-theme-secondary text-theme-primary text-sm" onkeydown="if(event.key==='Enter'){event.preventDefault(); saveListInput()}">` : ''}
            <input type="color" id="new-list-color" value="${existingList ? existingList.color : '#3b82f6'}" class="w-8 h-8 rounded cursor-pointer flex-shrink-0">
            ${existingList && existingList.id !== 'default' ? `
                <button onclick="deleteListInput()" id="list-delete-inline-btn" class="flex items-center justify-center w-8 h-8 transition ${listDeleteConfirming === existingList.id ? 'text-red-500' : 'text-theme-muted hover:text-red-500'}" title="${listDeleteConfirming === existingList.id ? '确认删除' : (isFolder ? '删除清单集' : '删除清单')}">
                    <i class="fas fa-trash text-sm"></i>
                </button>
            ` : ''}
            ${existingList && existingList.id !== 'default' && !existingList.archived && !existingList.isFolder ? `
                <button onclick="archiveListConfirm()" id="list-archive-inline-btn" class="flex items-center justify-center w-8 h-8 transition ${listArchiveConfirming === existingList.id ? 'text-amber-500' : 'text-theme-muted hover:text-amber-500'}" title="${listArchiveConfirming === existingList.id ? '确认归档' : '归档清单'}">
                    <i class="fas fa-archive text-sm"></i>
                </button>
            ` : ''}
            ${existingList ? '<div class="flex-1"></div>' : ''}
            <button onclick="saveListInput()" id="list-save-btn" class="flex items-center justify-center w-8 h-8 text-green-500 hover:text-green-600 transition" title="${existingList ? '保存' : '添加'}">
                <i class="fas fa-check text-sm"></i>
            </button>
            <button onclick="hideAddListInput()" class="flex items-center justify-center w-8 h-8 text-theme-muted hover:text-theme-primary transition" title="取消">
                <i class="fas fa-times text-sm"></i>
            </button>
        </div>
    `;
    setTimeout(() => {
        const nameInput = document.getElementById('new-list-name');
        if (nameInput && !isDefault) nameInput.focus();
    }, 50);
    return form;
}

function deleteListInput() {
    const listId = document.getElementById('edit-list-id').value;
    if (!listId || listId === 'default') return;

    if (listDeleteConfirming === listId) {
        // 第二次点击：确认删除
        const list = lists.find(l => l.id === listId);
        const listName = list ? list.name : '该清单';
        const isFolder = list && list.isFolder;

        if (isFolder) {
            // 删除前把过滤器 / 摘要中的动态清单集引用展开为后代叶子，
            // 避免「只含该清单集」的条件在删除后变成「全部清单」
            const formerLeafIds = [];
            const descendantIds = getDescendantListIds(listId);
            lists.forEach(l => {
                if (descendantIds.has(l.id) && !l.isFolder && !l.archived && !shouldHideExternalList(l)) {
                    formerLeafIds.push(l.id);
                }
            });
            (settings.filters || []).forEach(f => {
                const c = f && f.conditions;
                if (!c || !Array.isArray(c.folderIds) || !c.folderIds.includes(listId)) return;
                c.folderIds = c.folderIds.filter(id => id !== listId);
                if (!Array.isArray(c.listIds)) c.listIds = [];
                formerLeafIds.forEach(id => { if (!c.listIds.includes(id)) c.listIds.push(id); });
            });
            if (_filterConfigPicks && _filterConfigPicks.folder && _filterConfigPicks.folder.has(listId)) {
                _filterConfigPicks.folder.delete(listId);
                formerLeafIds.forEach(id => { if (!_filterConfigPicks.list.has(id)) _filterConfigPicks.list.add(id); });
                normalizeListSelectionState(_filterListSelectionState(), { dropInvalid: false });
            }
            if (_filterConfigListScope === listId) _filterConfigListScope = '__all__';
            if (typeof summaryFolderIds !== 'undefined' && Array.isArray(summaryFolderIds) && summaryFolderIds.includes(listId)) {
                summaryFolderIds = summaryFolderIds.filter(id => id !== listId);
                if (typeof summaryListIds !== 'undefined' && Array.isArray(summaryListIds)) {
                    formerLeafIds.forEach(id => { if (!summaryListIds.includes(id)) summaryListIds.push(id); });
                }
                if (typeof summaryActiveListSet !== 'undefined' && summaryActiveListSet === listId) {
                    summaryActiveListSet = '__all__';
                }
            }
            if (document.getElementById('summary-content') && typeof applySummaryPillFilters === 'function') {
                applySummaryPillFilters('list');
            }
            if (document.getElementById('summary-pill-menu') &&
                typeof _summaryPillMenuKind !== 'undefined' && _summaryPillMenuKind === 'list' &&
                typeof renderSummaryPillMenuList === 'function') {
                renderSummaryPillMenuList('list');
            }

            // 清单集：子清单回退顶层（不删除其中的任务）
            lists.forEach(l => { if (l.parentId === listId) l.parentId = null; });
            lists = lists.filter(l => l.id !== listId);
            if (currentListId === listId) {
                currentListId = null;
                _saveFilterState();
            }
            listDeleteConfirming = null;
            editingListId = null;
            normalizeListsOrder();
            saveData();
            renderLists();
            renderTags();
            renderFilters();
            if (_filterConfigCurrentId) {
                _renderFilterConfigListSets();
                _renderFilterConfigRows('list');
            }
            renderView();
            updateSidebarHighlight();
            showToast(listName, 'success', null, { line1: '已删除清单集', note: '子清单已移回顶层' });
            return;
        }

        // 普通清单：弹出选择弹窗，让用户决定任务处理方式（回收站任务不计入清单任务数）
        const taskCount = tasks.filter(t => t.listId === listId && !t.deletedAt).length;
        listDeleteConfirming = null;
        editingListId = null;
        renderLists(); // 先关闭编辑表单
        openKanbanListDeleteChoice(listId, listName, taskCount);
        return;
    }

    listDeleteConfirming = listId;
    const btn = document.getElementById('list-delete-inline-btn');
    if (btn) {
        btn.classList.add('text-red-500');
        btn.classList.remove('text-theme-muted', 'hover:text-red-500');
        btn.title = '确认删除';
    }

    setTimeout(() => {
        listDeleteConfirming = null;
        if (btn) {
            btn.classList.remove('text-red-500');
            btn.classList.add('text-theme-muted', 'hover:text-red-500');
            btn.title = '删除清单';
        }
    }, 3000);
}

function archiveListConfirm() {
    const listId = document.getElementById('edit-list-id').value;
    if (!listId || listId === 'default') return;

    if (listArchiveConfirming === listId) {
        listArchiveConfirming = null;
        editingListId = null;
        archiveList(listId);
        return;
    }

    listArchiveConfirming = listId;
    const btn = document.getElementById('list-archive-inline-btn');
    if (btn) {
        btn.classList.add('text-amber-500');
        btn.classList.remove('text-theme-muted', 'hover:text-amber-500');
        btn.title = '确认归档';
    }

    setTimeout(() => {
        listArchiveConfirming = null;
        if (btn) {
            btn.classList.remove('text-amber-500');
            btn.classList.add('text-theme-muted', 'hover:text-amber-500');
            btn.title = '归档清单';
        }
    }, 3000);
}

// ==================== 已归档清单 ====================

let archivedDeleteConfirming = null;
let archivedViewListId = null; // 当前查看的归档清单ID

function viewArchivedLists() {
    // 切换到归档清单视图
    // FR-01-4：筛选上下文变化后撤销栈失效
    if (typeof clearUndoStack === 'function') clearUndoStack();
    currentListId = '__archived__';
    currentFilter = null;
    currentTagIds = [];
    currentFilterId = null;
    currentPersonId = null;
    if (typeof _clearWaitingFilterSilent === 'function') _clearWaitingFilterSilent();
    archivedViewListId = null;
    archivedDeleteConfirming = null;

    if (currentView !== 'task') {
        switchView('task');
    } else {
        renderView();
    }
    renderLists();
    renderTags();
    renderFilters();
    updateSidebarHighlight();
}

function viewArchivedListTasks(listId) {
    archivedViewListId = listId;
    renderView();
}

function renderArchivedView(container) {
    const archivedLists = lists.filter(l => l.archived);

    // 保存旧滚动位置（自动刷新等重渲染场景），避免跳回顶部
    const prevArchivedScroll = container.querySelector('.archived-view-scroll');
    const savedScrollTop = prevArchivedScroll ? prevArchivedScroll.scrollTop : 0;

    if (archivedViewListId) {
        // 查看某个归档清单的任务
        const list = lists.find(l => l.id === archivedViewListId);
        if (!list) { archivedViewListId = null; renderView(); return; }

        // FR-02：回收站任务不进入归档清单任务列表
        const listTasks = tasks.filter(t => t.listId === archivedViewListId && !t.deletedAt);

        container.innerHTML = `
            <div class="archived-view-scroll p-4 h-full overflow-y-auto">
                <div class="flex items-center gap-2 mb-4">
                    <button onclick="archivedViewListId=null; renderView();" class="w-10 h-10 rounded-full border-2 border-slate-400 text-slate-500 flex items-center justify-center hover:bg-slate-400 hover:text-white active:bg-slate-500 active:scale-95 transition" title="返回">
                        <i class="fas fa-arrow-left"></i>
                    </button>
                    <span class="w-3 h-3 rounded-full opacity-50" style="background-color: ${list.color}"></span>
                    <h2 class="text-lg font-semibold text-theme-primary">${list.name}</h2>
                    <span class="text-sm text-theme-muted">${listTasks.length} 个任务</span>
                    <div class="ml-auto flex gap-2">
                        <button onclick="restoreList('${list.id}')" class="px-3 py-1.5 text-sm rounded-lg tone-outline-green transition">
                            <i class="fas fa-undo mr-1"></i>恢复
                        </button>
                        <button onclick="deleteArchivedList('${list.id}')" class="px-3 py-1.5 text-sm rounded-lg tone-outline-red transition" id="archived-delete-btn-${list.id}">
                            <i class="fas fa-trash mr-1"></i>永久删除
                        </button>
                    </div>
                </div>
                ${listTasks.length === 0 ? '<p class="text-theme-muted text-center py-8">该清单下没有任务</p>' : ''}
                <div class="relative pl-6">
                    <div class="absolute left-0 top-0 bottom-0 w-0.5 bg-theme"></div>
                    ${listTasks.map(task => renderArchivedTaskCard(task)).join('')}
                </div>
            </div>
        `;
    } else {
        // 显示所有归档清单列表
        container.innerHTML = `
            <div class="archived-view-scroll p-4 h-full overflow-y-auto">
                <div class="flex items-center gap-2 mb-4">
                    <button onclick="currentListId=null; renderLists(); renderView(); updateSidebarHighlight();" class="w-10 h-10 rounded-full border-2 border-slate-400 text-slate-500 flex items-center justify-center hover:bg-slate-400 hover:text-white active:bg-slate-500 active:scale-95 transition" title="返回">
                        <i class="fas fa-arrow-left"></i>
                    </button>
                    <h2 class="text-lg font-semibold text-theme-primary">已归档的清单</h2>
                </div>
                ${archivedLists.length === 0 ? '<p class="text-theme-muted text-center py-8">没有已归档的清单</p>' : ''}
                <div class="space-y-2">
                    ${archivedLists.map(list => {
                        const taskCount = tasks.filter(t => t.listId === list.id && !t.deletedAt).length;
                        return `
                            <div class="flex items-center gap-3 p-3 rounded-lg border border-theme hover:bg-theme-tertiary transition cursor-pointer" onclick="viewArchivedListTasks('${list.id}')">
                                <span class="w-3 h-3 rounded-full flex-shrink-0 opacity-50" style="background-color: ${list.color}"></span>
                                <span class="flex-1 text-theme-primary">${list.name}</span>
                                <span class="text-sm text-theme-muted">${taskCount} 个任务</span>
                                <i class="fas fa-chevron-right text-xs text-theme-muted"></i>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `;
    }

    // 同步恢复滚动位置，实现自动刷新无感
    const newArchivedScroll = container.querySelector('.archived-view-scroll');
    if (newArchivedScroll && savedScrollTop > 0) {
        newArchivedScroll.scrollTop = savedScrollTop;
    }
}

function renderArchivedTaskCard(task) {
    const list = lists.find(l => l.id === task.listId);
    const listName = list ? list.name : '';
    const listColor = list ? list.color : '#9ca3af';
    const colors = getQuadrantColorClass(task);

    let timeDisplay = '';
    if (task.startTime) {
        const d = new Date(task.startTime);
        const startHour = d.getHours().toString().padStart(2, '0');
        const startMin = d.getMinutes().toString().padStart(2, '0');
        if (task.isAllDay) {
            timeDisplay = `${d.getMonth() + 1}月${d.getDate()}日 全天`;
        } else {
            timeDisplay = `${startHour}:${startMin}`;
        }
        if (task.endTime && task.endTime !== task.startTime) {
            const ed = new Date(task.endTime);
            if (task.isAllDay) {
                timeDisplay += ` - ${ed.getMonth() + 1}月${ed.getDate()}日`;
            } else {
                const endHour = ed.getHours().toString().padStart(2, '0');
                const endMin = ed.getMinutes().toString().padStart(2, '0');
                timeDisplay += ` - ${endHour}:${endMin}`;
            }
        }
    }

    const focusMinutes = getTaskFocusMinutes(task.id);
    const progress = task.progress || 0;

    return `
        <div class="archived-task-item task-row group flex items-start gap-4 mb-3 task-item ${task.completed ? 'opacity-55' : ''}"
             onclick="event.stopPropagation(); openTaskDetailPanel('${task.id}', true, true)">
            <div class="w-8 flex-shrink-0 flex flex-col items-center justify-between self-stretch relative">
                ${renderTaskCheckbox(task)}
            </div>
            <div class="${colors.bg} rounded-r-lg p-3 flex-1 hover:opacity-80 transition" style="border-left: 4px solid ${getTaskBarColor(task, listColor)}; border-top-left-radius: 0; border-bottom-left-radius: 0;">
                <div class="flex items-center gap-2 text-sm mb-1 text-theme-secondary">
                    ${timeDisplay ? `<span>${timeDisplay}</span>` : ''}
                    ${listName ? `<span class="flex items-center gap-1"><span class="w-2 h-2 rounded-full" style="background-color: ${listColor}"></span>${listName}</span>` : ''}
                    ${renderTagCapsules(task, 'auto', 'right')}
                    ${focusMinutes > 0 ? `<span class="flex items-center gap-1"><i class="fas fa-stopwatch text-red-500"></i>${formatFocusMinutes(focusMinutes)}</span>` : ''}
                    ${renderTaskProgressBadge(progress, { iconClass: 'text-accent' })}
                </div>
                <div class="font-medium ${task.completed ? 'text-theme-muted' : 'text-theme-primary'}">
                    ${task.title || '新任务'}
                    ${task.important ? '<i class="fas fa-star text-yellow-500 text-sm ml-1"></i>' : ''}
                    ${task.urgent ? '<i class="fas fa-fire text-red-500 text-sm ml-1"></i>' : ''}
                </div>
                ${(typeof renderTaskDetailsBlock === 'function') ? renderTaskDetailsBlock(task, { maxLines: 4 }) : ''}
            </div>
        </div>
    `;
}

function archiveList(listId) {
    if (listId === 'default') {
        showToast('默认清单不能归档', 'warning');
        return;
    }

    const list = lists.find(l => l.id === listId);
    if (!list) return;

    list.archived = true;
    list.archivedAt = new Date().toISOString();

    // 如果当前正在查看此清单，清除筛选
    if (currentListId === listId) {
        currentListId = null;
        _saveFilterState();
    }

    editingListId = null;
    saveData();
    renderLists();
    renderTags();
    renderFilters();
    renderView();
    showToast(list.name, 'success', null, { line1: '已归档清单' });
}

function restoreList(listId) {
    const list = lists.find(l => l.id === listId);
    if (!list) return;

    delete list.archived;
    delete list.archivedAt;

    archivedDeleteConfirming = null;
    archivedViewListId = null;
    if (currentListId === '__archived__') currentListId = null;
    saveData();
    renderLists();
    renderTags();
    renderFilters();
    renderView();
    updateSidebarHighlight();
    showToast(list.name, 'success', null, { line1: '已恢复清单' });
}

function deleteArchivedList(listId) {
    if (archivedDeleteConfirming === listId) {
        // 第二次点击：彻底删除
        const list = lists.find(l => l.id === listId);
        const listName = list ? list.name : '该清单';

        // 删除该清单下的所有任务
        tasks = tasks.filter(t => t.listId !== listId);
        // 删除清单
        lists = lists.filter(l => l.id !== listId);

        if (currentListId === listId || currentListId === '__archived__') {
            currentListId = null;
        }

        archivedDeleteConfirming = null;
        archivedViewListId = null;
        saveData();
        renderLists();
        renderTags();
        renderFilters();
        renderView();
        updateSidebarHighlight();
        showToast(listName, 'success', null, { line1: '已永久删除清单', note: '及其所有任务' });
        return;
    }

    // 第一次点击：进入确认状态（只换色+改文案，不换图标 —— 与回收站工具栏/批量管理即时钮同口径）
    archivedDeleteConfirming = listId;
    const btn = document.getElementById(`archived-delete-btn-${listId}`);
    if (btn) {
        btn.style.cssText = 'padding: 0.375rem 0.75rem; font-size: 0.875rem; color: #ffffff; background-color: #dc2626; border: 1px solid #dc2626; border-radius: 0.5rem; cursor: pointer; transition: all 0.2s;';
        btn.innerHTML = '<i class="fas fa-trash mr-1"></i>确认永久删除';
    }

    setTimeout(() => {
        if (archivedDeleteConfirming === listId) {
            archivedDeleteConfirming = null;
            if (btn) {
                btn.style.cssText = '';
                btn.innerHTML = '<i class="fas fa-trash mr-1"></i>永久删除';
            }
        }
    }, 3000);
}

function selectList(listId) {
    // FR-01-4：清单切换后撤销栈失效
    if (typeof clearUndoStack === 'function') clearUndoStack();
    // 看板内切换清单时，先提交/清理行内改名和未命名分组
    if (currentView === 'kanban' && typeof leaveKanbanView === 'function') {
        leaveKanbanView();
    }
    currentListId = listId;
    currentFilter = null;
    // 侧边栏分组单选语义：清单 / 标签 / 自定义过滤器 互斥。
    // 之前这里漏清 currentTagIds（与 toggleTagFilter 不对称），导致「选标签 → 再选清单」时
    // currentListId 与 currentTagIds 同时非空，而 filterTasks 中二者是 AND 交集
    // → 结果为空集（右侧无任务），且 updateSidebarHighlight 中标签分支优先于清单分支
    // → 高亮仍停在标签上。选清单必须一并清空标签与自定义过滤器。
    currentTagIds = [];
    currentFilterId = null;
    currentPersonId = null;
    if (typeof _clearWaitingFilterSilent === 'function') _clearWaitingFilterSilent();
    // per-list 视图偏好：清单有偏好视图时切换到该视图
    const prefView = _getCurrentListViewPrefView();
    if (prefView && currentView !== prefView) {
        switchView(prefView); // 内部已调用 renderView/renderLists/updateSidebarHighlight
    } else if (!prefView && VIEW_ORDER_DEFAULT.indexOf(currentView) === -1) {
        // 无偏好视图且当前不在任务筛选视图中，切换到默认任务视图
        switchView('task');
    } else {
        // 偏好视图已是当前视图，或无偏好视图但在任务筛选视图中：仅刷新当前视图
        renderView();
        renderLists();
        updateSidebarHighlight();
    }
    _saveFilterState();
    renderTags();
}

function updateSettingsListSelect() {
    const select = document.getElementById('settings-default-list');
    if (select) {
        select.innerHTML = '';
        lists.filter(l => !l.archived && !l.isFolder && !shouldHideExternalList(l)).forEach(list => {
            const option = document.createElement('option');
            option.value = list.id;
            option.textContent = list.name;
            if (list.id === settings.defaultListId) {
                option.selected = true;
            }
            select.appendChild(option);
        });
    }
}

// ==================== 侧边栏固定项筛选（今天/明天/最近3天/最近7天）====================

// 统一的固定时间筛选入口：切换筛选上下文 + 按该项的偏好视图渲染
function _applySpecialTimeFilter(filter) {
    // FR-01-4：时间筛选切换后撤销栈失效
    if (typeof clearUndoStack === 'function') clearUndoStack();
    currentListId = null;
    currentFilter = filter;
    currentTagIds = [];
    currentFilterId = null;
    currentPersonId = null;
    if (typeof _clearWaitingFilterSilent === 'function') _clearWaitingFilterSilent();
    // 视图偏好：该项有偏好视图时切换到该视图
    const prefView = _getSpecialViewPrefView(filter);
    if (prefView && currentView !== prefView) {
        switchView(prefView); // 内部已调用 renderView/renderLists/updateSidebarHighlight
    } else if (!prefView && VIEW_ORDER_DEFAULT.indexOf(currentView) === -1) {
        switchView('task');
    } else {
        // 偏好视图已是当前视图，或无偏好视图但在任务筛选视图中：仅刷新当前视图
        renderView();
        renderLists();
        updateSidebarHighlight();
    }
    _saveFilterState();
    renderTags();
    renderFilters();
}

function filterToday() { _applySpecialTimeFilter('today'); }
function filterTomorrow() { _applySpecialTimeFilter('tomorrow'); }
function filterRecent3Days() { _applySpecialTimeFilter('recent3days'); }
function filterNext7Days() { _applySpecialTimeFilter('recent7days'); }

// ==================== 侧边栏清单配置（显隐） ====================
// 配置存于 settings.sidebarItems，键与取值见 utils.js 的 SIDEBAR_ITEM_DEFAULTS。
// 侧边栏固定项（按钮）与分组（标签/过滤器容器）的显隐统一由本段控制。

// 固定项 key → 侧边栏按钮元素 id
const SIDEBAR_ITEM_BTN_IDS = {
    allTasks: 'sidebar-all-tasks-btn',
    today: 'sidebar-today-btn',
    tomorrow: 'sidebar-tomorrow-btn',
    recent3days: 'sidebar-recent3days-btn',
    recent7days: 'sidebar-next7days-btn',
    summary: 'sidebar-summary-btn',
    trash: 'sidebar-trash-btn'
};

// 「有内容时显示」的内容量：time 项取对应筛选的任务数，标签取标签个数，其余恒为有内容
function _sidebarItemContentCount(key, counts) {
    if (key === 'tags') return (settings.tags || []).length;
    if (key === 'people') return (typeof countPeopleWithTasks === 'function') ? countPeopleWithTasks() : 0;
    if (key === 'filters' || key === 'summary') return 1;
    const c = counts || _computeSidebarSpecialCounts();
    if (key === 'trash') return c.trash || 0; // 回收站按已删除任务数判断「有内容」
    return (c[key] === undefined) ? 1 : c[key];
}

// 综合「配置值 + 内容量」判断某项是否可见
function _sidebarItemVisible(key, contentCount) {
    const v = getSidebarItemVisibility(key);
    if (v === 'hide') return false;
    if (v === 'auto') return contentCount > 0;
    return true;
}

// 应用侧边栏清单配置（设置保存后、数据加载后、任务数变化后均需调用）
function applySidebarItemsConfig(counts) {
    const c = counts || _computeSidebarSpecialCounts();
    Object.keys(SIDEBAR_ITEM_BTN_IDS).forEach(function (key) {
        const el = document.getElementById(SIDEBAR_ITEM_BTN_IDS[key]);
        if (!el) return;
        // 用 style.display 覆盖，避免与 renderTags/renderFilters 中的 classList 操作互相打架
        el.style.display = _sidebarItemVisible(key, _sidebarItemContentCount(key, c)) ? '' : 'none';
    });
    const tagsSection = document.getElementById('sidebar-tags-section');
    if (tagsSection) tagsSection.style.display = _sidebarItemVisible('tags', _sidebarItemContentCount('tags', c)) ? '' : 'none';
    const peopleSection = document.getElementById('sidebar-people-section');
    if (peopleSection) peopleSection.style.display = _sidebarItemVisible('people', _sidebarItemContentCount('people', c)) ? '' : 'none';
    const filtersSection = document.getElementById('sidebar-filters-section');
    if (filtersSection) filtersSection.style.display = _sidebarItemVisible('filters', 1) ? '' : 'none';
}

// 当前激活的侧边栏项 key（无对应项时返回 null）
function _getActiveSidebarItemKey() {
    if (currentFilterId) return 'filters';
    if (currentTagIds && currentTagIds.length) return 'tags';
    if (isSpecialTimeFilter()) return currentFilter;
    if (currentView === 'trash') return 'trash';
    if (currentView === 'summary') return 'summary';
    if (!currentListId && !currentFilter) return 'allTasks';
    return null;
}

// 当前激活项被隐藏（或「有内容时显示」但无内容）时，自动切回「所有任务」
function redirectIfActiveSidebarItemHidden() {
    const key = _getActiveSidebarItemKey();
    if (!key) return;
    if (_sidebarItemVisible(key, _sidebarItemContentCount(key))) return;
    if (typeof filterAllTasks === 'function') filterAllTasks();
}

// ==================== 新建任务的默认清单/标签（跟随侧边栏上下文） ====================
// 侧边栏正停留在某个清单/标签/过滤器上时，新建任务默认带入该上下文，
// 避免「在某个清单里点添加任务，任务却落到设置里的默认清单」。
// 只采用能唯一确定的清单/标签：过滤器同时勾选了多个清单（或多个标签）时无法判断用户意图，
// 此时回落到设置项 defaultListId，不猜第一个。
// 日期不参与推断（仍由设置项 defaultTaskDate / 日历传入的 presetDate 决定）。
// 返回 { listId, tagIds, important, urgent }，null 表示「该维度无上下文、沿用设置项」。
function getSidebarNewTaskDefaults() {
    const out = { listId: null, tagIds: [], important: null, urgent: null };

    // 1) 侧边栏选中的清单：排除归档视图(__archived__)、外部订阅聚合视图(__extsrc__:)、
    //    清单集(isFolder)、订阅专属清单(extSourceId)与已归档清单
    if (currentListId) {
        const l = getList(currentListId);
        if (l && !l.archived && !l.isFolder && !shouldHideExternalList(l)) {
            out.listId = l.id;
        }
    }

    // 2) 侧边栏选中的标签（单选）
    if (currentTagIds && currentTagIds.length) {
        out.tagIds = [currentTagIds[0]];
    }

    // 3) 侧边栏选中的过滤器：取「唯一确定」的清单/标签，以及「必须为真」的优先级
    //    （过滤器要求重要/紧急时，新任务若不带上就会立刻从当前视图消失）
    if (currentFilterId) {
        const f = (settings.filters || []).find(x => x.id === currentFilterId);
        const c = f && f.conditions;
        if (c) {
            // 清单范围可能是清单集引用：解析后只有唯一叶子清单时才作为默认值
            if (!out.listId) {
                const resolved = resolveListSelectionSet(c);
                if (resolved.size === 1) out.listId = Array.from(resolved)[0];
            }
            if (!out.tagIds.length && Array.isArray(c.tagIds) && c.tagIds.length === 1) out.tagIds = [c.tagIds[0]];
            if (c.important === true) out.important = true;
            if (c.urgent === true) out.urgent = true;
        }
    }

    return out;
}

// ==================== 侧边栏高亮 ====================

function updateSidebarHighlight() {
    // 更新侧边栏计数
    updateSidebarCounts();

    // 清除所有侧边栏按钮的高亮
    const sidebarBtns = ['sidebar-all-tasks-btn', 'sidebar-today-btn', 'sidebar-tomorrow-btn',
        'sidebar-recent3days-btn', 'sidebar-next7days-btn',
        'sidebar-summary-btn', 'sidebar-trash-btn'];
    sidebarBtns.forEach(id => {
        const btn = document.getElementById(id);
        if (btn) {
            btn.classList.remove('sidebar-active');
        }
    });

    // 清除标签按钮高亮
    document.querySelectorAll('.sidebar-tag-btn').forEach(btn => {
        btn.classList.remove('sidebar-active');
    });

    // 清除过滤器按钮高亮
    document.querySelectorAll('.sidebar-filter-btn').forEach(btn => {
        btn.classList.remove('sidebar-active');
    });

    // 清除清单按钮高亮
    document.querySelectorAll('#lists-container button').forEach(btn => {
        btn.classList.remove('sidebar-active');
    });

    // 清除侧边栏倒计时框高亮
    const cdBox = document.getElementById('holiday-countdown');
    if (cdBox) cdBox.classList.remove('cd-active');

    // 高亮当前视图对应的按钮
    if (currentView === 'calendarsync') {
        // 外部日历同步是独立视图（入口在右上角按钮）：不继承残留的清单/标签/时间筛选高亮
    } else if (currentFilterId) {
        // 自定义过滤器激活时
        const btn = document.getElementById(`sidebar-filter-${currentFilterId}`);
        if (btn) btn.classList.add('sidebar-active');
    } else if (currentTagIds && currentTagIds.length > 0) {
        // 标签筛选激活时，高亮对应的标签按钮
        currentTagIds.forEach(tagId => {
            const btn = document.getElementById(`sidebar-tag-${tagId}`);
            if (btn) btn.classList.add('sidebar-active');
        });
    } else if (isSpecialTimeFilter()) {
        const btnId = SIDEBAR_ITEM_BTN_IDS[currentFilter];
        const btn = btnId ? document.getElementById(btnId) : null;
        if (btn) btn.classList.add('sidebar-active');
    } else if (currentView === 'summary') {
        const btn = document.getElementById('sidebar-summary-btn');
        if (btn) btn.classList.add('sidebar-active');
    } else if (currentView === 'trash') {
        const btn = document.getElementById('sidebar-trash-btn');
        if (btn) btn.classList.add('sidebar-active');
    } else if (currentView === 'countdown') {
        if (cdBox) cdBox.classList.add('cd-active');
    } else if (currentView === 'holiday') {
        // 独立管理视图：不与侧边栏任何导航项（含“所有任务”）联动高亮
    } else if (currentListId && VIEW_ORDER_DEFAULT.indexOf(currentView) !== -1) {
        // 六个任务筛选视图（任务/日程/周/月/四象限/看板）中选中清单时，跨视图保持清单高亮
        if (currentListId === '__archived__') {
            const btn = document.getElementById('sidebar-archived-btn');
            if (btn) btn.classList.add('sidebar-active');
        } else {
            // 清单选中时，高亮对应的清单按钮
            const listBtn = document.querySelector(`#lists-container button[data-list-id="${currentListId}"]`);
            if (listBtn) listBtn.classList.add('sidebar-active');
        }
    } else if (currentPersonId) {
        // 联系人快捷筛选：高亮由 renderPeopleSidebar 重建时设置，这里不再落回「所有任务」
    } else if (currentWaitingFilter) {
        // 「我在等谁」快捷筛选：高亮由 _renderWaitingFilterEntry 设置，这里不再落回「所有任务」
    } else if (!currentListId) {
        // "所有任务"：不依赖 currentView，跨视图保持高亮（与"最近7天"逻辑一致）
        const btn = document.getElementById('sidebar-all-tasks-btn');
        if (btn) btn.classList.add('sidebar-active');
    }

    // 「我在等谁」固定入口：计数/显隐/高亮随任务状态即时刷新（上面的清除循环已先去掉旧高亮）
    _renderWaitingFilterEntry();

    // 同步选中高亮滑动指示条位置
    _updateSidebarIndicator();
}

// 侧边栏选中高亮滑动指示条（与视图切换 #view-tab-indicator 同款）：
// fx-smooth 开启且恰好只有一个激活项时，胶囊底 + 左缘竖条由 #sidebar-indicator 承担，
// 切换固定项/清单/联系人/标签/过滤器时从旧条目平滑滑到新条目；
// 同时高亮多项（如多选标签）时单条指示条无法表达移动，退回逐项底色。
let _sidebarIndicatorResizeBound = false;
let _sidebarIndicatorVisible = false;
function _updateSidebarIndicator() {
    const scroll = document.getElementById('sidebar-scroll');
    if (!scroll) return;
    // 同步更新高亮项边缘钉住副本（独立于指示条：关闭「界面交互动效」时依旧生效）
    _updateSidebarActivePin();
    // 以 body.fx-smooth 为准（与 CSS 同口径）：设置项若已开启但 body 类尚未同步
    // （启动早期 applyDisplaySettings 之前），此时建立指示条会因缺少层级样式而压住文字
    const smoothFx = typeof settings !== 'undefined' && settings.smoothAnimations === true
        && document.body.classList.contains('fx-smooth');
    let pill = document.getElementById('sidebar-indicator');
    // 关闭「界面交互动效」：移除指示条，恢复激活项自身的胶囊底
    if (!smoothFx) {
        if (pill) pill.remove();
        document.body.classList.remove('sidebar-indicator-on');
        _sidebarIndicatorVisible = false;
        return;
    }
    const actives = scroll.querySelectorAll('.sidebar-active');
    // 无激活项 / 同时高亮多项：退回逐项底色
    if (actives.length !== 1) {
        document.body.classList.remove('sidebar-indicator-on');
        if (pill) pill.style.display = 'none';
        _sidebarIndicatorVisible = false;
        return;
    }
    const el = actives[0];
    // 激活项不可见（如所在分区被折叠）：隐藏指示条并退回逐项底色，避免残留漂浮高亮
    if (el.offsetWidth === 0 || el.offsetHeight === 0) {
        document.body.classList.remove('sidebar-indicator-on');
        if (pill) pill.style.display = 'none';
        _sidebarIndicatorVisible = false;
        return;
    }
    if (!pill) {
        pill = document.createElement('div');
        pill.id = 'sidebar-indicator';
        scroll.appendChild(pill);
        if (!_sidebarIndicatorResizeBound) {
            window.addEventListener('resize', _updateSidebarIndicator);
            _sidebarIndicatorResizeBound = true;
        }
    }
    // 首次出现 / 从隐藏态恢复：直接落位，不播放滑入
    const jump = !_sidebarIndicatorVisible;
    if (jump) pill.classList.add('fx-no-trans');
    pill.style.display = '';
    document.body.classList.add('sidebar-indicator-on');
    // 以 #sidebar-scroll 的内容坐标定位（绝对定位基准为 padding box，叠加滚动偏移）
    const cRect = scroll.getBoundingClientRect();
    const bRect = el.getBoundingClientRect();
    const left = bRect.left - cRect.left + scroll.scrollLeft;
    const top = bRect.top - cRect.top + scroll.scrollTop;
    pill.style.width = el.offsetWidth + 'px';
    pill.style.height = el.offsetHeight + 'px';
    pill.style.transform = `translate(${left}px, ${top}px)`;
    if (jump) {
        void pill.offsetWidth; // 强制重排后恢复过渡能力
        pill.classList.remove('fx-no-trans');
    }
    _sidebarIndicatorVisible = true;
}

// ==================== 侧边栏高亮项边缘钉住 ====================
// 当前唯一高亮项随滚动离开 #sidebar-scroll 可视区（完全滚出，或越过顶/底缘超过自身
// 一半）时，在对应边缘固定一枚高亮胶囊副本——只钉高亮条目本身，不携带分组标题。
// 顶部钉住时胶囊上缘与滚动区裁切边缘齐平（最顶端，无内容能出现在其上方），
// 吸顶分组标题经 body.sidebar-pin-top + --sidebar-pin-shift 让位到胶囊下方，
// 让位与回位均带 0.22s 滑动过渡（fx-smooth）。
// 切换高亮项时旧钉住副本渐隐、新高亮按可视性重新落位，指示条的滑动切换动效不受
// 影响；点击钉住副本可平滑滚回真实条目。
// 副本挂在 #sidebar 上（不随内容滚动，也不落在 #sidebar-scroll 的底部淡出遮罩内），
// 独立于 #sidebar-indicator：关闭「界面交互动效」时依旧生效（仅无渐隐过渡）。
let _sidebarPinKey = null;          // 当前钉住副本对应的激活项标识（id / data-list-id）
let _sidebarPinSide = null;         // 'top' | 'bottom'
let _sidebarPinScrollBound = false; // #sidebar-scroll 滚动监听只绑一次
let _sidebarPinFadeTimer = null;    // 切换渐隐后对新激活项重新评估的定时器
let _sidebarPinScrollRAF = null;    // 滚动事件 rAF 收敛，避免每帧重复求值

function _sidebarPinItemKey(el) {
    return el.id || el.dataset.listId || el.dataset.tagId || el.dataset.filterId
        || el.dataset.personId || ('txt:' + (el.textContent || '').trim());
}

// 清除顶部钉住期间的吸顶标题让位（恢复 sticky top:-1rem 原值）
function _clearSidebarPinTopShift() {
    document.body.classList.remove('sidebar-pin-top');
    document.body.style.removeProperty('--sidebar-pin-shift');
}

function _getSidebarPinEl() {
    let pin = document.getElementById('sidebar-active-pin');
    if (!pin) {
        pin = document.createElement('div');
        pin.id = 'sidebar-active-pin';
        pin.title = '回到当前选中项';
        pin.addEventListener('click', function () {
            const scroll = document.getElementById('sidebar-scroll');
            const actives = scroll ? scroll.querySelectorAll('.sidebar-active') : [];
            if (actives.length === 1) {
                actives[0].scrollIntoView({
                    behavior: document.body.classList.contains('fx-smooth') ? 'smooth' : 'auto',
                    block: 'center'
                });
            }
        });
        const sidebar = document.getElementById('sidebar');
        if (sidebar) sidebar.appendChild(pin);
    }
    return pin;
}

// 定位：左右与 #sidebar-scroll 的 p-4 内容区对齐；顶/底缘贴滚动区可见边界。
// 宽度取 clientWidth - 32（内容区宽）：getBoundingClientRect 的 width 含滚动条，
// 用它钉住副本会比真实条目长出一根滚动条，右侧计数值的位置也随之对不上。
function _positionSidebarPin(pin, side, cRect) {
    const sidebar = document.getElementById('sidebar');
    const scroll = document.getElementById('sidebar-scroll');
    if (!sidebar || !scroll) return;
    const sRect = sidebar.getBoundingClientRect();
    pin.style.left = (cRect.left - sRect.left + 16) + 'px';
    pin.style.width = (scroll.clientWidth - 32) + 'px';
    if (side === 'top') {
        pin.style.top = (cRect.top - sRect.top) + 'px';
        pin.style.bottom = 'auto';
    } else {
        pin.style.bottom = (sRect.bottom - cRect.bottom) + 'px';
        pin.style.top = 'auto';
    }
}

function _showSidebarPin(el, side, cRect) {
    const pin = _getSidebarPinEl();
    // 复用真实条目的排版类（去掉 sidebar-active：避免被指示条逻辑认成第二个激活项；
    // 去掉 group：防止克隆内容里的 group-hover 编辑按钮在副本中显露）
    const row = document.createElement('div');
    row.className = el.className.replace(/\b(?:sidebar-active|group)\b/g, '').trim() + ' sidebar-pin-row';
    row.innerHTML = el.innerHTML;
    // 克隆内容里的内联 onclick/ondblclick 一并摘除，避免点击副本误触编辑等操作
    row.querySelectorAll('[onclick],[ondblclick]').forEach(function (n) {
        n.removeAttribute('onclick');
        n.removeAttribute('ondblclick');
    });
    pin.innerHTML = '';
    pin.appendChild(row);
    _positionSidebarPin(pin, side, cRect);
    // display:none → flex 后强制重排，保证 opacity 0→1 的渐入过渡生效
    pin.classList.add('sidebar-pin-on');
    void pin.offsetWidth;
    pin.classList.remove('sidebar-pin-out');
    // 顶部钉住：胶囊在上，吸顶分组标题经 CSS 变量让位到胶囊下方（间隙 4px）；
    // 底部钉住则确保清除让位状态
    if (side === 'top') {
        document.body.classList.add('sidebar-pin-top');
        document.body.style.setProperty('--sidebar-pin-shift', (pin.offsetHeight + 4) + 'px');
    } else {
        _clearSidebarPinTopShift();
    }
}

function _hideSidebarPin(instant) {
    const pin = document.getElementById('sidebar-active-pin');
    if (!pin) {
        _clearSidebarPinTopShift();
        return;
    }
    if (!pin.classList.contains('sidebar-pin-on')) {
        pin.classList.remove('sidebar-pin-out');
        _clearSidebarPinTopShift();
        return;
    }
    if (instant || !document.body.classList.contains('fx-smooth')) {
        pin.classList.remove('sidebar-pin-on', 'sidebar-pin-out');
        _clearSidebarPinTopShift();
    } else {
        pin.classList.add('sidebar-pin-out');
        // 渐隐期间让位变量保持，吸顶标题等副本淡出后经 CSS 过渡滑回最顶端；
        // 若渐隐中途副本重新显示（如滚动回又滚出），则不打断其让位状态
        setTimeout(function () {
            if (pin.classList.contains('sidebar-pin-out')) {
                pin.classList.remove('sidebar-pin-on', 'sidebar-pin-out');
            }
            // 切换场景下有待执行的重新评估定时器（即将钉住新条目）：
            // 保持让位，避免标题先弹回顶端又被新胶囊压下去的来回抖动
            if (!_sidebarPinFadeTimer) {
                _clearSidebarPinTopShift();
            }
        }, 220);
    }
}

function _updateSidebarActivePin() {
    const scroll = document.getElementById('sidebar-scroll');
    if (!scroll) return;
    if (!_sidebarPinScrollBound) {
        scroll.addEventListener('scroll', _onSidebarScrollPin, { passive: true });
        _sidebarPinScrollBound = true;
    }
    const actives = scroll.querySelectorAll('.sidebar-active');
    const el = actives.length === 1 ? actives[0] : null;
    // 无/多个激活项、激活项不可见（如所在分区被折叠）：钉住副本无意义，隐藏
    if (!el || el.offsetWidth === 0 || el.offsetHeight === 0) {
        _sidebarPinKey = null;
        _sidebarPinSide = null;
        _hideSidebarPin(false);
        return;
    }
    const key = _sidebarPinItemKey(el);
    const cRect = scroll.getBoundingClientRect();
    const bRect = el.getBoundingClientRect();
    // 判定是否需要钉住与钉在哪一侧：完全滚出按所在侧；部分越过边缘时可见高度不足
    // 一半才钉（避免与真实条目长时间同屏重复）
    let side = null;
    if (bRect.bottom <= cRect.top + 1) {
        side = 'top';
    } else if (bRect.top >= cRect.bottom - 1) {
        side = 'bottom';
    } else {
        const visTop = Math.max(bRect.top, cRect.top);
        const visBottom = Math.min(bRect.bottom, cRect.bottom);
        if (visBottom - visTop < el.offsetHeight / 2) {
            side = bRect.top < cRect.top ? 'top' : 'bottom';
        }
    }
    if (_sidebarPinFadeTimer) { clearTimeout(_sidebarPinFadeTimer); _sidebarPinFadeTimer = null; }
    if (!side) {
        _sidebarPinKey = key;
        _sidebarPinSide = null;
        _hideSidebarPin(false);
        return;
    }
    const pin = _getSidebarPinEl();
    const showing = pin.classList.contains('sidebar-pin-on') && !pin.classList.contains('sidebar-pin-out');
    if (showing && _sidebarPinKey && _sidebarPinKey !== key) {
        // 切换高亮项：旧钉住副本渐隐，落位完成后对新激活项重新评估（渐入或保持隐藏）
        _sidebarPinKey = key;
        _sidebarPinSide = null;
        _hideSidebarPin(false);
        _sidebarPinFadeTimer = setTimeout(function () {
            _sidebarPinFadeTimer = null;
            _updateSidebarActivePin();
        }, 240);
        return;
    }
    if (showing && _sidebarPinKey === key && _sidebarPinSide === side) {
        // 同一条目同一侧持续钉住：内容不变，仅刷新定位（窗口缩放时几何可能变化）
        _positionSidebarPin(pin, side, cRect);
        return;
    }
    _sidebarPinKey = key;
    _sidebarPinSide = side;
    _showSidebarPin(el, side, cRect);
}

function _onSidebarScrollPin() {
    if (_sidebarPinScrollRAF) return;
    _sidebarPinScrollRAF = requestAnimationFrame(function () {
        _sidebarPinScrollRAF = null;
        _updateSidebarActivePin();
    });
}

// 侧边栏固定项计数：未完成且未归档，落在各时间窗内的任务数（与 filterTasks 的过滤口径一致）
function _computeSidebarSpecialCounts() {
    const b = getDateBounds();
    const archivedSet = new Set();
    lists.forEach(function (l) { if (l.archived) archivedSet.add(l.id); });
    const todayStart = b.todayStart.getTime();
    const tomorrowStart = b.tomorrowStart.getTime();
    const dayAfterStart = b.dayAfterTomorrowStart.getTime();
    const recent3End = b.threeDaysLaterStart.getTime();
    const recent7End = b.sevenDaysLaterEnd.getTime();
    const counts = { allTasks: 0, today: 0, tomorrow: 0, recent3days: 0, recent7days: 0, trash: 0 };
    for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        // FR-02：软删除任务只计入回收站徽标，不计入各时间窗统计
        if (t.deletedAt) {
            counts.trash++;
            continue;
        }
        if (t.completed || archivedSet.has(t.listId)) continue;
        counts.allTasks++;
        if (!t.startTime) continue;
        const d = new Date(t.startTime).getTime();
        if (d < todayStart) continue;
        if (d < tomorrowStart) counts.today++;
        else if (d < dayAfterStart) counts.tomorrow++;
        if (d < recent3End) counts.recent3days++;
        if (d < recent7End) counts.recent7days++;
    }
    return counts;
}

function updateSidebarCounts() {
    const counts = _computeSidebarSpecialCounts();
    // 超过 99 显示「99+」：配合 .sidebar-count 的 min-width，三位数不再把标题文字挤爆；
    // 被截断时把准确值挂到 title，鼠标悬浮即可看到真实数字
    const setCount = function (id, n) {
        const el = document.getElementById(id);
        if (!el) return;
        if (n > 99) {
            el.textContent = '99+';
            el.title = String(n);
        } else {
            el.textContent = n > 0 ? String(n) : '';
            el.removeAttribute('title');
        }
    };
    setCount('sidebar-all-tasks-count', counts.allTasks);
    setCount('sidebar-today-count', counts.today);
    setCount('sidebar-tomorrow-count', counts.tomorrow);
    setCount('sidebar-recent3days-count', counts.recent3days);
    setCount('sidebar-next7days-count', counts.recent7days);
    setCount('sidebar-trash-count', counts.trash);
    // 「有内容时显示」随任务数量变化实时生效
    applySidebarItemsConfig(counts);
}

// ==================== 标签渲染与筛选 ====================

let editingTagId = null;

// ==================== 标签 / 过滤器拖拽排序（扁平数组重排，无清单集概念） ====================
let draggingTagId = null;
let draggingFilterId = null;

// 通用：在扁平数组内把 draggedId 移动到 gap 位置（gap index = 插入到 arr[index] 之前）
function reorderFlatArray(arr, draggedId, index) {
    const from = arr.findIndex(x => x.id === draggedId);
    if (from === -1) return false;
    if (index === from) return false; // 落在自身原位，无变化
    const target = arr[index];
    const item = arr[from];
    arr.splice(from, 1);
    let insertAt;
    if (target && target.id !== draggedId) insertAt = arr.findIndex(x => x.id === target.id);
    else insertAt = arr.length;
    if (insertAt < 0) insertAt = arr.length;
    arr.splice(insertAt, 0, item);
    return true;
}

function doReorderTags(draggedId, index) {
    const tags = settings.tags || [];
    if (reorderFlatArray(tags, draggedId, index)) { saveData(); renderTags(); }
}
function doReorderFilters(draggedId, index) {
    const filters = settings.filters || [];
    if (reorderFlatArray(filters, draggedId, index)) { saveData(); renderFilters(); }
}

// 在容器内插入一个"排序落点"（复用清单的同款高亮机制：handleListDragOver / clearListDragHighlight）
function appendFlatGap(container, index, onDrop) {
    const gap = document.createElement('div');
    gap.className = '';
    gap.style.height = '3px';
    gap.style.borderRadius = '4px';
    gap.addEventListener('dragover', e => handleListDragOver(e, 'gap'));
    gap.addEventListener('drop', e => {
        e.preventDefault();
        clearListDragHighlight();
        onDrop();
    });
    container.appendChild(gap);
}

function renderTags() {
    const section = document.getElementById('sidebar-tags-section');
    const container = document.getElementById('sidebar-tags-container');
    if (!section || !container) return;

    const tags = settings.tags || [];

    // 始终显示标签区域（方便创建新标签）
    section.classList.remove('hidden');

    container.innerHTML = '';

    tags.forEach((tag, i) => {
        // 排序落点（插入到当前标签之前）
        appendFlatGap(container, i, () => { if (draggingTagId) doReorderTags(draggingTagId, i); draggingTagId = null; });

        const uncompletedCount = tasks.filter(t => (t.tags || []).includes(tag.id) && !t.completed && !t.deletedAt).length;
        const isActive = currentTagIds && currentTagIds.includes(tag.id);
        const btn = document.createElement('button');
        btn.id = `sidebar-tag-${tag.id}`;
        btn.className = `w-full text-left px-3 py-1 rounded-lg hover:bg-theme-tertiary transition text-theme-primary flex items-center justify-center gap-2 sidebar-tag-btn ${isActive ? 'sidebar-active' : ''}`;
        const tagNameHtml = editingTagId === tag.id
            ? inlineNameInput('new-tag-name', tag.name || '', 'saveTagInput()', 'editingTagId=null; renderTags();')
            : `<span class="sidebar-text flex-1 min-w-0 truncate cursor-pointer" ondblclick="event.stopPropagation(); showAddTagInput('${tag.id}')" title="双击编辑名称">${tag.name}</span>`;
        btn.innerHTML = `
            <span class="w-3 h-3 rounded-full flex-shrink-0 cursor-pointer hover:ring-2 hover:ring-offset-1 hover:ring-green-400 transition" style="background-color: ${tag.color}" onclick="event.stopPropagation(); showAddTagInput('${tag.id}')"></span>
            ${tagNameHtml}
            ${uncompletedCount > 0 ? `<span class="sidebar-count text-xs text-theme-muted">${uncompletedCount}</span>` : '<span class="sidebar-count"></span>'}
        `;
        btn.onclick = () => toggleTagFilter(tag.id);
        // 拖拽排序（仅重排顺序，不使用清单集概念）
        btn.draggable = true;
        btn.addEventListener('dragstart', e => {
            draggingTagId = tag.id;
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', tag.id); } catch (_) {}
            btn.style.opacity = '0.4';
        });
        btn.addEventListener('dragend', e => {
            if (e) { const s = e.currentTarget; if (s && s.style) s.style.opacity = ''; }
            clearListDragHighlight();
            draggingTagId = null;
        });
        container.appendChild(btn);

        // 如果正在编辑此标签，在其下方插入编辑表单
        if (editingTagId === tag.id) {
            const editForm = createTagEditForm(tag);
            container.appendChild(editForm);
        }
    });

    // 末尾排序落点（插入到所有标签之后）
    appendFlatGap(container, tags.length, () => { if (draggingTagId) doReorderTags(draggingTagId, tags.length); draggingTagId = null; });

    // 如果正在新建标签，在所有标签之后插入新建表单
    if (editingTagId === '__new__') {
        const newForm = createTagEditForm(null);
        container.appendChild(newForm);
    }
    applySectionCollapse();
    if (editingTagId) ensureSectionVisible('tags');
    // 标签数量变化后重新应用显隐配置（「有内容时显示」需即时响应）
    if (typeof applySidebarItemsConfig === 'function') applySidebarItemsConfig();
}

function createTagEditForm(existingTag) {
    const form = document.createElement('div');
    form.className = 'mt-1 mb-1 p-3 bg-theme-tertiary rounded-lg border border-theme';
    form.setAttribute('data-edit-form', 'tag');
    form.innerHTML = `
        <input type="hidden" id="edit-tag-id" value="${existingTag ? existingTag.id : ''}">
        <div class="flex items-center gap-2">
            ${!existingTag ? `<input id="new-tag-name" type="text" value="" maxlength="20" class="flex-1 min-w-0 px-1 py-0 rounded border border-accent bg-theme-secondary text-theme-primary text-sm" onkeydown="if(event.key==='Enter'){event.preventDefault(); saveTagInput()}">` : ''}
            <input type="color" id="new-tag-color" value="${existingTag ? existingTag.color : '#10b981'}" class="w-8 h-8 rounded cursor-pointer flex-shrink-0">
            ${existingTag ? `
                <button onclick="deleteTagInput()" id="tag-delete-inline-btn" class="flex items-center justify-center w-8 h-8 text-theme-muted hover:text-red-500 transition" title="删除标签">
                    <i class="fas fa-trash text-sm"></i>
                </button>
            ` : ''}
            ${existingTag ? '<div class="flex-1"></div>' : ''}
            <button onclick="saveTagInput()" id="tag-save-btn" class="flex items-center justify-center w-8 h-8 text-green-500 hover:text-green-600 transition" title="${existingTag ? '保存' : '添加'}">
                <i class="fas fa-check text-sm"></i>
            </button>
            <button onclick="hideAddTagInput()" class="flex items-center justify-center w-8 h-8 text-theme-muted hover:text-theme-primary transition" title="取消">
                <i class="fas fa-times text-sm"></i>
            </button>
        </div>
    `;
    setTimeout(() => {
        const nameInput = document.getElementById('new-tag-name');
        if (nameInput) nameInput.focus();
    }, 50);
    return form;
}

// 标签筛选切换（单选模式：点击已选标签取消，点击新标签替换）
function toggleTagFilter(tagId) {
    // FR-01-4：标签筛选切换后撤销栈失效
    if (typeof clearUndoStack === 'function') clearUndoStack();
    if (currentTagIds && currentTagIds.includes(tagId)) {
        // 再次点击取消选中
        currentTagIds = [];
    } else {
        // 单选：替换为当前标签
        currentTagIds = [tagId];
        // 清除清单和过滤器筛选
        currentListId = null;
        currentFilter = null;
        currentFilterId = null;
        currentPersonId = null;
        if (typeof _clearWaitingFilterSilent === 'function') _clearWaitingFilterSilent();
    }
    _saveFilterState();

    // 确保在支持任务筛选的视图中
    if (VIEW_ORDER_DEFAULT.indexOf(currentView) === -1) {
        switchView('task');
    } else {
        renderView();
        renderLists();
    }

    renderTags();
    updateSidebarHighlight();
}


// ==================== 过滤器渲染与筛选 ====================

// 过滤器配置已搬到右侧滑出面板（复用 utils.js 的统一视图配置框架）。
// filterConfigId: null | filterId | '__new__'；面板开关由 _viewConfigPanels['filter'] 统一管理。
let filterDeleteConfirming = null;
let _filterConfigData = { list: [], tag: [], people: [] };
let _filterConfigPicks = { list: new Set(), folder: new Set(), tag: new Set(), people: new Set(), waiting: false };
let _filterConfigCurrentId = null;   // 当前面板正在编辑的目标（null 表示未打开）
let _filterConfigListScope = '__all__'; // 清单集范围：__all__ | __ungrouped__ | folderId
if (typeof _registerViewConfig === 'function') {
    // 第三参为 CSS 选择器：点外关闭时豁免侧栏的编辑入口（色块 / 名称 / ＋）
    _registerViewConfig('filter', 'filterConfigPanel', '.filter-config-trigger');
}

// 「我在等谁」固定快捷入口（过滤器分组顶部，先于自定义过滤器）：
// 有等待中任务或筛选激活时显示；激活高亮，再点一次退出并返回原界面（toggleWaitingFilter）。
// 独立成函数供 renderFilters 与 updateSidebarHighlight 复用——任务完成/取消完成等
// 不经过 renderFilters 的操作也能即时刷新计数、显隐与高亮。
function _renderWaitingFilterEntry() {
    const container = document.getElementById('sidebar-filters-container');
    if (!container) return;
    const waitingCount = tasks.filter(function (t) {
        return !t.deletedAt && !t.completed && (t.waitingForIds || []).length;
    }).length;
    let btn = document.getElementById('sidebar-waiting-btn');
    if (!(waitingCount > 0 || currentWaitingFilter)) {
        if (btn) btn.remove();
        return;
    }
    if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'sidebar-waiting-btn';
        btn.onclick = function () { toggleWaitingFilter(); };
        container.insertBefore(btn, container.firstChild);
    }
    btn.className = 'w-full text-left px-3 py-1 rounded-lg hover:bg-theme-tertiary transition text-theme-primary flex items-center gap-2 sidebar-filter-btn sidebar-waiting-btn' + (currentWaitingFilter ? ' sidebar-active' : '');
    btn.title = currentWaitingFilter ? '退出「我在等谁」筛选并返回原界面' : '只看未完成且标记了等待对方的任务';
    btn.innerHTML =
        '<i class="fas fa-hourglass-half text-xs text-theme-muted w-3 text-center flex-shrink-0"></i>' +
        '<span class="sidebar-text flex-1 min-w-0 truncate">我在等谁</span>' +
        '<span class="sidebar-count text-xs text-theme-muted">' + (waitingCount > 0 ? waitingCount : '') + '</span>';
}

function renderFilters() {
    const section = document.getElementById('sidebar-filters-section');
    const container = document.getElementById('sidebar-filters-container');
    if (!section || !container) return;

    const filters = settings.filters || [];

    // 始终显示过滤器区域（至少显示"新建过滤器"按钮）
    section.classList.remove('hidden');

    container.innerHTML = '';

    // 固定快捷入口置顶（自定义过滤器的排序落点均在其后，拖拽重排不影响它）
    _renderWaitingFilterEntry();

    // 清单树定义整个侧栏只构建一次，供各过滤器的清单集展开复用
    const listSetDefs = buildListSetDefs();

    filters.forEach((filter, i) => {
        // 排序落点（插入到当前过滤器之前）
        appendFlatGap(container, i, () => { if (draggingFilterId) doReorderFilters(draggingFilterId, i); draggingFilterId = null; });

        const isActive = currentFilterId === filter.id;
        // 清单集展开在循环外完成，避免逐任务递归
        const filterListSet = hasListFilterCondition(filter.conditions)
            ? resolveListSelectionSet(filter.conditions, listSetDefs)
            : null;
        const uncompletedCount = tasks.filter(t => {
            // 简单计数：检查任务是否满足过滤条件（FR-02：回收站任务不计入）
            return !t.deletedAt && !t.completed && matchFilterConditions(t, filter, filterListSet);
        }).length;

        const btn = document.createElement('button');
        btn.id = `sidebar-filter-${filter.id}`;
        btn.className = `w-full text-left px-3 py-1 rounded-lg hover:bg-theme-tertiary transition text-theme-primary flex items-center justify-center gap-2 sidebar-filter-btn ${isActive ? 'sidebar-active' : ''}`;
        // 名称保留双击进入配置面板（面板内含名称输入框）；色块单击直接进入配置。
        // 两个入口都带 filter-config-trigger，供点外关闭逻辑豁免。
        btn.innerHTML = `
            <span class="w-3 h-3 rounded-full flex-shrink-0 cursor-pointer hover:ring-2 hover:ring-offset-1 hover:ring-accent-secondary transition filter-config-trigger" style="background-color: ${filter.color}" onclick="event.stopPropagation(); editFilter('${filter.id}')" title="编辑过滤器配置"></span>
            <span class="sidebar-text flex-1 min-w-0 truncate cursor-pointer filter-config-trigger" ondblclick="event.stopPropagation(); editFilter('${filter.id}')" title="双击编辑配置">${filter.name}</span>
            ${uncompletedCount > 0 ? `<span class="sidebar-count text-xs text-theme-muted">${uncompletedCount}</span>` : '<span class="sidebar-count"></span>'}
        `;
        btn.onclick = () => applyFilter(filter.id);
        // 拖拽排序（仅重排顺序，不使用清单集概念）
        btn.draggable = true;
        btn.addEventListener('dragstart', e => {
            draggingFilterId = filter.id;
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', filter.id); } catch (_) {}
            btn.style.opacity = '0.4';
        });
        btn.addEventListener('dragend', e => {
            if (e) { const s = e.currentTarget; if (s && s.style) s.style.opacity = ''; }
            clearListDragHighlight();
            draggingFilterId = null;
        });
        container.appendChild(btn);
    });

    // 末尾排序落点（插入到所有过滤器之后）
    appendFlatGap(container, filters.length, () => { if (draggingFilterId) doReorderFilters(draggingFilterId, filters.length); draggingFilterId = null; });
    applySectionCollapse();
    // 过滤器数量变化后重新应用显隐配置
    if (typeof applySidebarItemsConfig === 'function') applySidebarItemsConfig();
}

function matchFilterConditions(task, filter, listSet) {
    if (!filter.conditions) return true;
    const c = filter.conditions;

    // 过滤已归档清单
    const taskList = lists.find(l => l.id === task.listId);
    if (taskList && taskList.archived) return false;

    // 清单范围：显式叶子 + 清单集动态展开；空解析结果按“条件为空”处理
    if (hasListFilterCondition(c)) {
        const set = listSet || resolveListSelectionSet(c);
        if (!set.has(task.listId)) return false;
    }
    if (c.tagIds && c.tagIds.length > 0) {
        const taskTags = task.tags || [];
        if (!taskTags.some(tagId => c.tagIds.includes(tagId))) return false;
    }
    if (c.peopleIds && c.peopleIds.length > 0) {
        const taskPeople = task.peopleIds || [];
        if (!taskPeople.some(pid => c.peopleIds.includes(pid))) return false;
    }
    // FR-08 等待对方：未完成且含等待标记（与「我在等谁」快捷筛选同口径，可与联系人条件 AND 组合）
    if (c.waitingOnly === true) {
        if (task.completed || !(task.waitingForIds || []).length) return false;
    }
    if (c.important === true && !task.important) return false;
    if (c.important === false && task.important) return false;
    if (c.urgent === true && !task.urgent) return false;
    if (c.urgent === false && task.urgent) return false;
    if (c.recurring === true && !isRecurringTask(task)) return false;
    if (c.recurring === false && isRecurringTask(task)) return false;

    if (c.timeRange) {
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const todayEnd = new Date(todayStart.getTime() + 86400000);
        const dayOffset = settings.weekStart === 'monday' ? 1 : 0;
        switch (c.timeRange) {
            case 'today':
                if (!task.startTime || new Date(task.startTime) < todayStart || new Date(task.startTime) >= todayEnd) return false;
                break;
            case 'yesterday':
                const yesterdayStart = new Date(todayStart.getTime() - 86400000);
                if (!task.startTime || new Date(task.startTime) < yesterdayStart || new Date(task.startTime) >= todayStart) return false;
                break;
            case 'last3days':
                const last3Start = new Date(todayStart.getTime() - 2 * 86400000);
                if (!task.startTime || new Date(task.startTime) < last3Start || new Date(task.startTime) >= todayEnd) return false;
                break;
            case 'week':
                const weekStart = new Date(todayStart);
                weekStart.setDate(weekStart.getDate() - weekStart.getDay() + dayOffset);
                if (todayStart.getDay() === 0 && dayOffset === 1) weekStart.setDate(weekStart.getDate() - 7);
                const weekEnd = new Date(weekStart.getTime() + 7 * 86400000);
                if (!task.startTime || new Date(task.startTime) < weekStart || new Date(task.startTime) >= weekEnd) return false;
                break;
            case 'lastweek':
                const lastWeekStart = new Date(todayStart);
                lastWeekStart.setDate(lastWeekStart.getDate() - lastWeekStart.getDay() + dayOffset - 7);
                if (todayStart.getDay() === 0 && dayOffset === 1) lastWeekStart.setDate(lastWeekStart.getDate() - 7);
                const lastWeekEnd = new Date(lastWeekStart.getTime() + 7 * 86400000);
                if (!task.startTime || new Date(task.startTime) < lastWeekStart || new Date(task.startTime) >= lastWeekEnd) return false;
                break;
            case 'month':
                const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
                const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
                if (!task.startTime || new Date(task.startTime) < monthStart || new Date(task.startTime) >= monthEnd) return false;
                break;
            case 'lastmonth':
                const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
                const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 1);
                if (!task.startTime || new Date(task.startTime) < lastMonthStart || new Date(task.startTime) >= lastMonthEnd) return false;
                break;
            case 'overdue':
                if (!task.startTime || task.completed || new Date(task.startTime) >= todayStart) return false;
                break;
            case 'nodate':
                if (task.startTime) return false;
                break;
            case 'custom':
                if (!c.customStartDate || !c.customEndDate) return false;
                const customStart = new Date(c.customStartDate);
                const customEnd = new Date(c.customEndDate);
                customEnd.setHours(23, 59, 59, 999);
                if (!task.startTime || new Date(task.startTime) < customStart || new Date(task.startTime) > customEnd) return false;
                break;
        }
    }
    return true;
}

// 过滤器配置面板：三个维度各自「搜索框常驻 + 行区限高滚动」，已选置顶。
// 搜索只重写行区 DOM，不动搜索框本身，避免中文输入法丢焦点（同模板选择器）。
const FILTER_CONFIG_KINDS = {
    list: { label: '清单', getItems: () => lists.filter(l => !l.archived && !l.isFolder && !shouldHideExternalList(l)), empty: '暂无清单' },
    tag: { label: '标签', getItems: () => settings.tags || [], empty: '暂无标签' },
    people: { label: '联系人', getItems: () => (settings.people || []).filter(p => !p.archived), empty: '暂无联系人' }
};

function _filterConfigItemColor(kind, item) {
    return kind === 'people' ? getPersonColor(item) : (item.color || '#6b7280');
}

// 当前配置面板的清单选择状态（引用 _filterConfigPicks 的 Set）
function _filterListSelectionState() {
    return { listIds: _filterConfigPicks.list, folderIds: _filterConfigPicks.folder };
}

// 当前清单集范围对应的叶子 id 集合；__all__ 返回 null
function _filterListScopeLeafIdSet(defs) {
    if (_filterConfigListScope === '__ungrouped__') return new Set(defs.ungrouped);
    if (_filterConfigListScope === '__all__') return null;
    const def = defs.folders.find(f => f.id === _filterConfigListScope);
    return def ? new Set(def.leafIds) : null;
}

function _filterConfigRowsHtml(kind, query) {
    const q = (query || '').trim().toLowerCase();
    const picks = _filterConfigPicks[kind];
    const listState = kind === 'list' ? _filterListSelectionState() : null;
    let scopeLeafSet = null;

    if (kind === 'list') {
        const defs = buildListSetDefs();
        if ((_filterConfigListScope === '__ungrouped__' && !defs.ungrouped.length) ||
            (_filterConfigListScope !== '__all__' && _filterConfigListScope !== '__ungrouped__' &&
                !defs.folders.some(f => f.id === _filterConfigListScope))) {
            _filterConfigListScope = '__all__';
        }
        scopeLeafSet = _filterListScopeLeafIdSet(defs);
    }

    const items = _filterConfigData[kind].filter(it => {
        if (scopeLeafSet && !scopeLeafSet.has(it.id)) return false;
        return !q || (it.name || '').toLowerCase().includes(q);
    });
    const isPicked = kind === 'list'
        ? (it => listSelectionHasLeaf(listState, it.id))
        : (it => picks.has(it.id));
    // 已选置顶，组内保持原始顺序
    items.sort((a, b) => (isPicked(b) ? 1 : 0) - (isPicked(a) ? 1 : 0));

    if (!items.length) {
        let empty = FILTER_CONFIG_KINDS[kind].empty;
        if (q) empty = '无匹配项';
        else if (kind === 'list' && _filterConfigListScope === '__ungrouped__') empty = '暂无独立清单';
        else if (kind === 'list' && _filterConfigListScope !== '__all__') empty = '该清单集暂无清单';
        return `<span class="text-xs text-theme-muted">${empty}</span>`;
    }
    return items.map(item => {
        const on = isPicked(item);
        const color = _filterConfigItemColor(kind, item);
        return `<button type="button" class="filter-pill ${on ? 'detail-tag-pill-selected' : 'detail-tag-pill'}" data-id="${item.id}" aria-pressed="${on}" style="--tag-color:${color};${getTagSolidStyle(color)}" title="${on ? '已选中，点击取消' : '点击选择'}">${escapeHtml(item.name || '')}</button>`;
    }).join('');
}

function _updateFilterConfigCount(kind) {
    const el = document.getElementById(`filter-config-count-${kind}`);
    if (!el) return;
    let n = _filterConfigPicks[kind].size;
    let title = '';
    if (kind === 'list') {
        const state = _filterListSelectionState();
        n = resolveListSelectionSet({
            listIds: Array.from(state.listIds),
            folderIds: Array.from(state.folderIds)
        }).size;
        const parts = [];
        if (state.folderIds.size) parts.push(`${state.folderIds.size} 个清单集`);
        if (state.listIds.size) parts.push(`${state.listIds.size} 个清单`);
        title = n > 0 ? `已选 ${parts.join('、')}，共 ${n} 个清单` : '';
    }
    if (n > 0) el.textContent = `已选 ${n}`;
    else if (kind === 'list') {
        const state = _filterListSelectionState();
        el.textContent = (state.folderIds.size || state.listIds.size) ? '所选范围为空' : '';
    } else {
        el.textContent = '';
    }
    el.title = title;
}

// 顶部清单集栏：与摘要浮层共用 buildListSetChipsHtml
function _renderFilterConfigListSets() {
    const wrap = document.getElementById('filter-config-list-sets');
    if (!wrap) return;
    const defs = buildListSetDefs();
    if ((_filterConfigListScope === '__ungrouped__' && !defs.ungrouped.length) ||
        (_filterConfigListScope !== '__all__' && _filterConfigListScope !== '__ungrouped__' &&
            !defs.folders.some(f => f.id === _filterConfigListScope))) {
        _filterConfigListScope = '__all__';
    }
    const html = buildListSetChipsHtml(_filterListSelectionState(), _filterConfigListScope);
    wrap.innerHTML = html;
    wrap.style.display = html ? 'flex' : 'none';
}

// 选择变化后同步行区选中态与清单集栏三态（不重排行区，保持焦点）
function _syncFilterListRowStates() {
    const rows = document.getElementById('filter-config-rows-list');
    if (!rows) return;
    const state = _filterListSelectionState();
    rows.querySelectorAll('.filter-pill').forEach(btn => {
        const on = listSelectionHasLeaf(state, btn.dataset.id);
        btn.classList.toggle('detail-tag-pill-selected', on);
        btn.classList.toggle('detail-tag-pill', !on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.title = on ? '已选中，点击取消' : '点击选择';
    });
    _updateFilterConfigCount('list');
}

function _refreshFilterListSelectionUi() {
    _syncFilterListRowStates();
    _renderFilterConfigListSets();
}

function _bindFilterConfigListSets() {
    const wrap = document.getElementById('filter-config-list-sets');
    if (!wrap || wrap.dataset.bound === '1') return;
    wrap.dataset.bound = '1';
    wrap.addEventListener('click', e => {
        const action = e.target.closest('[data-set-action]');
        if (action) {
            e.stopPropagation();
            const folderId = action.dataset.setActionScope || _filterConfigListScope;
            if (!folderId || folderId === '__all__' || folderId === '__ungrouped__') return;
            const state = _filterListSelectionState();
            const info = getFolderSelectionState(state, folderId);
            const wantAll = action.dataset.setAction === 'all';
            let changed = false;
            if (wantAll && info.state !== 'all') changed = toggleListSelectionFolder(state, folderId);
            else if (!wantAll && info.state === 'all') changed = toggleListSelectionFolder(state, folderId);
            if (changed) {
                // 整组变化会改变多行选中态，重渲染以保持“已选置顶”
                _renderFilterConfigListSets();
                _renderFilterConfigRows('list');
                const next = document.querySelector('#filter-config-list-sets [data-set-action]');
                if (next) next.focus();
            }
            return;
        }
        const scopeBtn = e.target.closest('[data-set-scope]');
        if (scopeBtn) {
            e.stopPropagation();
            const scope = scopeBtn.dataset.setScope || '__all__';
            _filterConfigListScope = scope;
            _renderFilterConfigListSets();
            _renderFilterConfigRows('list');
            const safeScope = (window.CSS && CSS.escape) ? CSS.escape(scope) : scope;
            const next = document.querySelector(
                '#filter-config-list-sets [data-set-scope="' + safeScope + '"]');
            if (next) next.focus();
        }
    });
}

function _renderFilterConfigRows(kind) {
    const rows = document.getElementById(`filter-config-rows-${kind}`);
    if (!rows) return;
    const input = document.getElementById(`filter-config-search-${kind}`);
    rows.innerHTML = _filterConfigRowsHtml(kind, input ? input.value : '');
    _updateFilterConfigCount(kind);
}

// 分区标题右侧放大镜：默认收起，单击呼出；再次单击或「失焦且为空」自动收起。
// 搜索框与行区都在面板 body 里，展开/收起只切 hidden 与按钮配色，不重建 DOM，中文输入法不丢焦点。
function toggleFilterConfigSearch(kind, forceHide) {
    const input = document.getElementById(`filter-config-search-${kind}`);
    const wrap = document.getElementById(`filter-config-search-wrap-${kind}`);
    const btn = document.getElementById(`filter-config-search-toggle-${kind}`);
    if (!input || !wrap || !btn) return;
    const hide = forceHide === true ? true : wrap.classList.contains('hidden') === false;
    wrap.classList.toggle('hidden', hide);
    input.classList.toggle('is-open', !hide);
    btn.classList.toggle('text-accent', !hide);
    btn.classList.toggle('border-accent', !hide);
    btn.classList.toggle('text-theme-muted', hide);
    btn.classList.toggle('border-theme', hide);
    btn.title = hide ? `搜索${FILTER_CONFIG_KINDS[kind].label}` : '收起搜索';
    if (hide) {
        if (input.value) { input.value = ''; _renderFilterConfigRows(kind); }
        _syncFilterConfigClearBtn(kind);
    } else {
        input.focus();
    }
}

// 有文字时显示输入框右侧清除按钮；只切按钮自身，不重建 input（保住中文输入法焦点）
function _syncFilterConfigClearBtn(kind) {
    const input = document.getElementById(`filter-config-search-${kind}`);
    const clear = document.getElementById(`filter-config-clear-${kind}`);
    if (!input || !clear) return;
    clear.classList.toggle('hidden', !input.value);
}

function onFilterConfigSearchInput(kind) {
    _syncFilterConfigClearBtn(kind);
    _renderFilterConfigRows(kind);
}

function clearFilterConfigSearch(kind) {
    const input = document.getElementById(`filter-config-search-${kind}`);
    if (!input) return;
    input.value = '';
    _syncFilterConfigClearBtn(kind);
    _renderFilterConfigRows(kind);
    input.focus();
}

function _bindFilterConfigRows(kind) {
    const rows = document.getElementById(`filter-config-rows-${kind}`);
    if (!rows) return;
    rows.addEventListener('click', e => {
        const btn = e.target.closest('.filter-pill');
        if (!btn || !rows.contains(btn)) return;
        e.stopPropagation();
        const id = btn.dataset.id;
        if (kind === 'list') {
            const state = _filterListSelectionState();
            if (toggleListSelectionLeaf(state, id)) _refreshFilterListSelectionUi();
            return;
        }
        const picks = _filterConfigPicks[kind];
        const on = !picks.has(id);
        if (on) picks.add(id); else picks.delete(id);
        btn.classList.toggle('detail-tag-pill-selected', on);
        btn.classList.toggle('detail-tag-pill', !on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.title = on ? '已选中，点击取消' : '点击选择';
        _updateFilterConfigCount(kind);
    });
    _renderFilterConfigRows(kind);
}

function renderFilterConfigPanel(existingFilter) {
    const body = document.getElementById('filter-config-body');
    if (!body) return;
    const c = existingFilter ? (existingFilter.conditions || {}) : {};
    const isNew = !existingFilter;

    _filterConfigData = {
        list: FILTER_CONFIG_KINDS.list.getItems(),
        tag: FILTER_CONFIG_KINDS.tag.getItems(),
        people: FILTER_CONFIG_KINDS.people.getItems()
    };
    _filterConfigPicks = {
        list: new Set(c.listIds || []),
        folder: new Set(c.folderIds || []),
        tag: new Set(c.tagIds || []),
        people: new Set(c.peopleIds || []),
        waiting: c.waitingOnly === true
    };
    _filterConfigListScope = '__all__';
    // 回显时归一化冗余项；保留失效 id，避免保存后条件被意外放宽
    normalizeListSelectionState(_filterListSelectionState(), { dropInvalid: false });

    const optionSection = (kind) => {
        const cfg = FILTER_CONFIG_KINDS[kind];
        const icon = kind === 'list' ? 'fa-inbox' : kind === 'tag' ? 'fa-tag' : 'fa-user-group';
        return `
        <div class="people-cfg-section">
            <div class="flex items-center justify-between gap-2">
                <div class="people-cfg-title"><i class="fas ${icon}"></i>${cfg.label}</div>
                <div class="flex items-center gap-1.5 flex-shrink-0">
                    <span id="filter-config-count-${kind}" class="text-xs text-theme-muted"></span>
                    <button type="button" id="filter-config-search-toggle-${kind}" title="搜索${cfg.label}"
                            class="w-8 h-8 flex items-center justify-center text-theme-muted hover:text-accent transition"
                            onmousedown="event.preventDefault()" onclick="toggleFilterConfigSearch('${kind}')"><i class="fas fa-search text-sm"></i></button>
                    <div id="filter-config-search-wrap-${kind}" class="filter-config-search-wrap hidden relative">
                        <input id="filter-config-search-${kind}" type="text"
                               placeholder="${kind === 'list' ? '搜索当前范围…' : '搜索' + cfg.label + '…'}" autocomplete="off"
                               title="${kind === 'list' ? '搜索当前清单集范围内的清单' : '搜索' + cfg.label}"
                               class="filter-config-search-input w-full"
                               oninput="onFilterConfigSearchInput('${kind}')"
                               onblur="if(!this.value.trim()) toggleFilterConfigSearch('${kind}', true)">
                        <button type="button" id="filter-config-clear-${kind}" class="filter-config-clear-btn hidden"
                                title="清除搜索内容" aria-label="清除搜索内容"
                                onmousedown="event.preventDefault()" onclick="clearFilterConfigSearch('${kind}')"><i class="fas fa-xmark text-xs"></i></button>
                    </div>
                </div>
            </div>
            ${kind === 'list' ? '<div id="filter-config-list-sets" class="flex flex-wrap items-center gap-3 mt-2 border-b border-theme"></div>' : ''}
            <div id="filter-config-rows-${kind}" class="filter-config-options filter-pill-group flex flex-wrap gap-1.5 mt-2"></div>
        </div>`;
    };

    body.innerHTML = `
        <div class="people-cfg-section">
            <div class="people-cfg-title"><i class="fas fa-sliders-h"></i>过滤器信息</div>
            <div class="mt-3 flex items-center gap-2">
                <label class="text-xs text-theme-muted flex-shrink-0">名称</label>
                <input id="new-filter-name" type="text" value="${existingFilter ? escapeHtml(existingFilter.name || '') : ''}" maxlength="20" placeholder="过滤器名称"
                       class="flex-1 min-w-0 px-2 py-1.5 rounded border border-theme bg-theme-primary text-theme-primary text-sm"
                       onkeydown="if(event.key==='Enter'){event.preventDefault();saveFilterInput()} else if(event.key==='Escape'){event.preventDefault();closeFilterConfig()}">
            </div>
            <div class="mt-2 text-xs text-theme-muted">时间范围</div>
            <div class="flex items-center gap-2 mt-1">
                <input type="color" id="new-filter-color" value="${existingFilter ? existingFilter.color : '#8b5cf6'}" class="w-8 h-8 rounded cursor-pointer flex-shrink-0" title="过滤器颜色">
                <select id="new-filter-timeRange" class="flex-1 min-w-0 px-2 py-1.5 border border-theme rounded-lg bg-theme-tertiary text-theme-primary text-sm" onchange="toggleCustomDateRange()">
                    <option value="" ${!c.timeRange ? 'selected' : ''}>不限</option>
                    <option value="today" ${c.timeRange === 'today' ? 'selected' : ''}>今天</option>
                    <option value="yesterday" ${c.timeRange === 'yesterday' ? 'selected' : ''}>昨天</option>
                    <option value="last3days" ${c.timeRange === 'last3days' ? 'selected' : ''}>最近三天</option>
                    <option value="week" ${c.timeRange === 'week' ? 'selected' : ''}>本周</option>
                    <option value="lastweek" ${c.timeRange === 'lastweek' ? 'selected' : ''}>上周</option>
                    <option value="month" ${c.timeRange === 'month' ? 'selected' : ''}>本月</option>
                    <option value="lastmonth" ${c.timeRange === 'lastmonth' ? 'selected' : ''}>上月</option>
                    <option value="overdue" ${c.timeRange === 'overdue' ? 'selected' : ''}>已过期</option>
                    <option value="nodate" ${c.timeRange === 'nodate' ? 'selected' : ''}>无日期</option>
                    <option value="custom" ${c.timeRange === 'custom' ? 'selected' : ''}>自定义</option>
                </select>
            </div>
            <div id="custom-date-range-inputs" class="mt-2 ${c.timeRange === 'custom' ? '' : 'hidden'}">
                <div class="mb-2">
                    <label class="text-xs text-theme-muted block mb-1">开始日期</label>
                    <input type="date" id="new-filter-customStart" class="w-full min-w-0 px-2 py-1 border border-theme rounded-lg bg-theme-primary text-theme-primary text-sm" value="${c.customStartDate || ''}">
                </div>
                <div>
                    <label class="text-xs text-theme-muted block mb-1">结束日期</label>
                    <input type="date" id="new-filter-customEnd" class="w-full min-w-0 px-2 py-1 border border-theme rounded-lg bg-theme-primary text-theme-primary text-sm" value="${c.customEndDate || ''}">
                </div>
            </div>
        </div>
        ${optionSection('list')}
        ${optionSection('tag')}
        ${optionSection('people')}
        <div class="people-cfg-section">
            <div class="people-cfg-title"><i class="fas fa-flag"></i>任务属性</div>
            <div class="mt-2">
                <div class="text-xs text-theme-muted mb-1">重要</div>
                <div class="flex gap-2">
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-important" value="" ${c.important === null || c.important === undefined ? 'checked' : ''}> 不限</label>
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-important" value="true" ${c.important === true ? 'checked' : ''}> 重要</label>
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-important" value="false" ${c.important === false ? 'checked' : ''}> 不重要</label>
                </div>
            </div>
            <div class="mt-2">
                <div class="text-xs text-theme-muted mb-1">紧急</div>
                <div class="flex gap-2">
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-urgent" value="" ${c.urgent === null || c.urgent === undefined ? 'checked' : ''}> 不限</label>
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-urgent" value="true" ${c.urgent === true ? 'checked' : ''}> 紧急</label>
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-urgent" value="false" ${c.urgent === false ? 'checked' : ''}> 不紧急</label>
                </div>
            </div>
            <div class="mt-2">
                <div class="text-xs text-theme-muted mb-1">重复任务</div>
                <div class="flex gap-2">
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-recurring" value="" ${c.recurring === null || c.recurring === undefined ? 'checked' : ''}> 不限</label>
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-recurring" value="true" ${c.recurring === true ? 'checked' : ''}> 仅重复任务</label>
                    <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary"><input type="radio" name="filter-recurring" value="false" ${c.recurring === false ? 'checked' : ''}> 仅非重复任务</label>
                </div>
            </div>
            <div class="mt-2">
                <div class="text-xs text-theme-muted mb-1">等待中</div>
                <label class="inline-flex items-center gap-1 text-xs cursor-pointer text-theme-secondary" title="只显示未完成且标记了等待对方的任务"><input type="checkbox" id="filter-config-waiting" ${_filterConfigPicks.waiting ? 'checked' : ''}> 仅等待中任务</label>
            </div>
        </div>
    `;

    _renderFilterConfigListSets();
    _bindFilterConfigListSets();
    ['list', 'tag', 'people'].forEach(kind => _bindFilterConfigRows(kind));

    const waitingCheck = document.getElementById('filter-config-waiting');
    if (waitingCheck) {
        waitingCheck.addEventListener('change', () => {
            _filterConfigPicks.waiting = waitingCheck.checked;
        });
    }

    const delBtn = document.getElementById('filter-delete-inline-btn');
    if (delBtn) {
        delBtn.classList.toggle('hidden', isNew);
        delBtn.classList.remove('text-red-500');
        delBtn.classList.add('text-theme-muted', 'hover:text-red-500');
        delBtn.title = '删除过滤器';
    }

    // edit-filter-id 常驻 footer（不占 body 的 space-y-4 流式间隔），打开时回填目标 id
    const idEl = document.getElementById('edit-filter-id');
    if (idEl) idEl.value = existingFilter ? existingFilter.id : '';
    _filterConfigCurrentId = existingFilter ? existingFilter.id : '__new__';
    setTimeout(() => { const n = document.getElementById('new-filter-name'); if (n) n.focus(); }, 50);
}

function openFilterConfig(filterId) {
    filterDeleteConfirming = null;
    // 与任务详情面板互斥：右侧同占一个槽位
    if (typeof closeTaskDetailPanel === 'function' && typeof currentDetailTaskId !== 'undefined' && currentDetailTaskId) {
        closeTaskDetailPanel();
    }
    const id = filterId || '__new__';
    const f = id === '__new__' ? null : (settings.filters || []).find(x => x.id === id);
    if (id !== '__new__' && !f) return;
    renderFilterConfigPanel(f);
    if (typeof openViewConfigPanel === 'function') openViewConfigPanel('filter');
}

function closeFilterConfig() {
    filterDeleteConfirming = null;
    _filterConfigCurrentId = null;
    if (typeof closeViewConfigPanel === 'function') closeViewConfigPanel('filter');
}


function toggleCustomDateRange() {
    const select = document.getElementById('new-filter-timeRange');
    const customInputs = document.getElementById('custom-date-range-inputs');
    if (!select || !customInputs) return;
    if (select.value === 'custom') {
        customInputs.classList.remove('hidden');
    } else {
        customInputs.classList.add('hidden');
    }
}

function applyFilter(filterId) {
    // FR-01-4：自定义过滤器切换后撤销栈失效
    if (typeof clearUndoStack === 'function') clearUndoStack();
    if (currentFilterId === filterId) {
        // 再次点击取消过滤器
        currentFilterId = null;
    } else {
        currentFilterId = filterId;
        // 清除其他筛选
        currentListId = null;
        currentFilter = null;
        currentTagIds = [];
        currentPersonId = null;
        if (typeof _clearWaitingFilterSilent === 'function') _clearWaitingFilterSilent();
    }
    _saveFilterState();

    if (VIEW_ORDER_DEFAULT.indexOf(currentView) === -1) {
        switchView('task');
    } else {
        renderView();
        renderLists();
        renderTags();
    }

    renderFilters();
    updateSidebarHighlight();
}

// 侧栏 / 双入口兼容包装：统一转为打开右侧配置面板
function showAddFilterInput() { openFilterConfig('__new__'); }
function editFilter(filterId) { openFilterConfig(filterId); }
function hideFilterInput() { closeFilterConfig(); }

function saveFilterInput() {
    const nameEl = document.getElementById('new-filter-name');
    if (!nameEl) return;
    const name = nameEl.value.trim();
    const color = document.getElementById('new-filter-color').value;
    const editId = document.getElementById('edit-filter-id').value;
    const timeRange = document.getElementById('new-filter-timeRange').value;

    if (!name) {
        showToast('请输入过滤器名称', 'warning');
        return;
    }

    // 自定义时间范围校验
    if (timeRange === 'custom') {
        const customStart = document.getElementById('new-filter-customStart')?.value;
        const customEnd = document.getElementById('new-filter-customEnd')?.value;
        if (!customStart || !customEnd) {
            showToast('请选择自定义时间范围的开始和结束日期', 'warning');
            return;
        }
        if (customStart > customEnd) {
            showToast('开始日期必须早于结束日期', 'warning');
            return;
        }
    }

    // 清单 / 标签 / 联系人选择态存于 _filterConfigPicks（面板搜索重绘行区也不丢失）
    normalizeListSelectionState(_filterListSelectionState(), { dropInvalid: false });
    const listIds = Array.from(_filterConfigPicks.list);
    const folderIds = Array.from(_filterConfigPicks.folder);
    const tagIds = Array.from(_filterConfigPicks.tag);
    const peopleIds = Array.from(_filterConfigPicks.people);
    const waitingOnly = _filterConfigPicks.waiting === true;

    // 收集优先级
    const importantRadio = document.querySelector('input[name="filter-important"]:checked');
    const urgentRadio = document.querySelector('input[name="filter-urgent"]:checked');
    const recurringRadio = document.querySelector('input[name="filter-recurring"]:checked');
    const important = importantRadio ? (importantRadio.value === '' ? null : importantRadio.value === 'true') : null;
    const urgent = urgentRadio ? (urgentRadio.value === '' ? null : urgentRadio.value === 'true') : null;
    const recurring = recurringRadio ? (recurringRadio.value === '' ? null : recurringRadio.value === 'true') : null;

    const conditions = {
        listIds: listIds,
        folderIds: folderIds,
        tagIds: tagIds,
        peopleIds: peopleIds,
        waitingOnly: waitingOnly,
        important: important,
        urgent: urgent,
        recurring: recurring,
        timeRange: timeRange || null,
        customStartDate: timeRange === 'custom' ? (document.getElementById('new-filter-customStart')?.value || null) : null,
        customEndDate: timeRange === 'custom' ? (document.getElementById('new-filter-customEnd')?.value || null) : null
    };

    if (!settings.filters) settings.filters = [];

    if (editId) {
        const filter = settings.filters.find(f => f.id === editId);
        if (filter) {
            filter.name = name;
            filter.color = color;
            filter.conditions = conditions;
        }
        saveData();
        closeFilterConfig();
        renderFilters();
        renderView();
        updateSidebarHighlight();
        showToast('过滤器已更新', 'success');
    } else {
        if (settings.filters.length >= 10) {
            showToast('过滤器数量已达上限（10 个）', 'warning');
            return;
        }
        const newFilter = {
            id: generateId(),
            name: name,
            color: color,
            conditions: conditions,
            createdAt: new Date().toISOString()
        };
        settings.filters.push(newFilter);
        saveData();
        closeFilterConfig();
        renderFilters();
        renderView();
        updateSidebarHighlight();
        showToast('已新建过滤器', 'success');
    }
}

function deleteFilterInput() {
    const filterId = document.getElementById('edit-filter-id').value;
    if (!filterId) return;

    if (filterDeleteConfirming === filterId) {
        settings.filters = (settings.filters || []).filter(f => f.id !== filterId);
        if (currentFilterId === filterId) {
            currentFilterId = null;
        }
        saveData();
        closeFilterConfig();
        renderFilters();
        renderView();
        updateSidebarHighlight();
        showToast('过滤器已删除', 'success');
        return;
    }

    filterDeleteConfirming = filterId;
    const btn = document.getElementById('filter-delete-inline-btn');
    if (btn) {
        btn.classList.add('text-red-500');
        btn.classList.remove('text-theme-muted', 'hover:text-red-500');
        btn.title = '确认删除';
    }

    setTimeout(() => {
        filterDeleteConfirming = null;
        if (btn) {
            btn.classList.remove('text-red-500');
            btn.classList.add('text-theme-muted', 'hover:text-red-500');
            btn.title = '删除过滤器';
        }
    }, 3000);
}

// 统一跨天事件：侧边栏「今日 / 最近3天 / 未来7天」固定项计数按 getDateBounds() 计算，
// 原来只在数据变更时更新，挂机过夜后会停在昨天，需随日期变化重算。
document.addEventListener('tacklist:daychange', function () {
    if (typeof updateSidebarCounts === 'function') updateSidebarCounts();
});
