/**
 * 版本显示与升级交互。
 * - 在线版：进入「设置 → 关于」时自动检查 Gitee（GitHub 兜底）最新 Release，可一键升级；
 *   单击「有新版本」徽章展开更新框，状态只显示"发现新版本 vX.Y.Z"，Release 说明以 Markdown 渲染展示；
 * - 离线版：鼠标悬浮关于页版本卡显示上传按钮，导入 zip / tar 更新包。
 * 实际的下载 / 解压 / 覆盖 / 备份回滚 / 重启都由本地服务端完成，前端只做交互与重连。
 */
(function () {
    'use strict';

    var IS_ONLINE = window._WEB_VERSION === 'online';
    var _appVersion = '';
    var _serverStartedAt = null;
    var _latestInfo = null;
    var _checking = false;
    var _applying = false;
    var _lastCheckFailed = false;
    var _aboutCheckStarted = false;
    // 升级包若增量写入了节假日/调休新条目，重载前清前端缓存让 init() 从服务端拉取
    var _holidayUpdated = false;

    function _byId(id) {
        return document.getElementById(id);
    }

    function _setStatus(text, tone) {
        var el = _byId('update-status-text');
        if (!el) return;
        el.textContent = text || '';
        el.classList.remove('hidden', 'text-theme-muted', 'text-accent', 'text-red-500');
        if (tone === 'accent') el.classList.add('text-accent');
        else if (tone === 'error') el.classList.add('text-red-500');
        else el.classList.add('text-theme-muted');
    }

    function _setPanelVisible(show) {
        var panel = _byId('settings-update-panel');
        if (panel) panel.classList.toggle('hidden', !show);
    }

    function toggleUpdatePanel() {
        var panel = _byId('settings-update-panel');
        if (panel) panel.classList.toggle('hidden');
    }

    function _setBusy(busy) {
        ['update-check-btn', 'update-apply-btn'].forEach(function (id) {
            var btn = _byId(id);
            if (!btn) return;
            btn.disabled = busy;
            btn.classList.toggle('opacity-50', busy);
            btn.classList.toggle('cursor-not-allowed', busy);
        });
    }

    // tone: busy（检查中）/ accent（有新版本）/ error（检查失败）/ muted（已是最新）
    function _setBadge(text, tone) {
        var badge = _byId('update-badge');
        if (!badge) return;
        badge.textContent = text;
        badge.classList.remove(
            'hidden', 'text-white', 'text-theme-muted', 'text-red-500',
            'border-theme', 'bg-theme-secondary', 'bg-transparent', 'cursor-pointer', 'cursor-default'
        );
        badge.style.backgroundColor = '';
        badge.style.borderColor = '';
        if (tone === 'accent') {
            badge.title = '点击查看更新';
            badge.classList.add('text-white', 'cursor-pointer');
            badge.style.backgroundColor = 'var(--accent-color)';
            badge.style.borderColor = 'transparent';
        } else if (tone === 'error') {
            badge.title = '点击重试';
            badge.classList.add('text-red-500', 'border-theme', 'bg-transparent', 'cursor-pointer');
        } else if (tone === 'busy') {
            badge.title = '正在检查新版本';
            badge.classList.add('text-theme-muted', 'border-theme', 'bg-theme-secondary', 'cursor-default');
        } else {
            badge.title = '点击重新检查';
            badge.classList.add('text-theme-muted', 'border-theme', 'bg-theme-secondary', 'cursor-pointer');
        }
    }

    // 点击徽章：有更新 → 展开/收起更新框（渲染更新说明）；已是最新或检查失败 → 重新检查
    function onUpdateBadgeClick() {
        if (!IS_ONLINE || _checking || _applying) return;
        if (!_lastCheckFailed && _latestInfo && _latestInfo.hasUpdate) {
            _renderUpdateNotes();
            toggleUpdatePanel();
            return;
        }
        checkForAppUpdate(true);
    }

    function _setApplyVisible(show) {
        var btn = _byId('update-apply-btn');
        if (btn) btn.classList.toggle('hidden', !show);
    }

    function _setNotesVisible(show) {
        var wrap = _byId('update-notes-wrap');
        if (wrap) wrap.classList.toggle('hidden', !show);
    }

    // markdown.js 未加载时的兜底转义（正常情况 markdown.js 先于 updater.js 加载）
    function _notesEscape(str) {
        return String(str == null ? '' : str).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    // Release 说明 → HTML：复用 markdown.js 的块解析与块渲染（readOnly 纯展示），
    // 行内链接/图片走其白名单，与详情面板备注渲染同源同规则。
    function _renderNotesHtml(notes) {
        var source = String(notes == null ? '' : notes).replace(/\r\n?/g, '\n').trim();
        if (!source) return '';
        if (typeof mdParseBlocks !== 'function' || typeof mdRenderBlock !== 'function') {
            // 兜底：按纯文本渲染（转义 + 保留换行）
            return '<div class="md-p md-p-line">' + _notesEscape(source).replace(/\n/g, '<br>') + '</div>';
        }
        return mdParseBlocks(source).map(function (block) {
            return mdRenderBlock(block, source, { readOnly: true });
        }).join('');
    }

    // 把 _latestInfo.notes 渲染进「更新内容」区；无内容则整体隐藏
    function _renderUpdateNotes() {
        var content = _byId('update-notes-content');
        if (!content) return;
        var notes = _latestInfo && typeof _latestInfo.notes === 'string' ? _latestInfo.notes : '';
        var html = _renderNotesHtml(notes);
        if (!html) {
            _setNotesVisible(false);
            content.innerHTML = '';
            return;
        }
        content.innerHTML = html;
        _setNotesVisible(true);
    }

    // 关于页的版本号以后端 APP_VERSION 为单一事实来源，避免升级后与页面硬编码不一致
    function refreshAppVersionText() {
        return fetch('/api/version', { cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
                if (!data || !data.version) return;
                _appVersion = data.version;
                if (data.startedAt) _serverStartedAt = data.startedAt;
                var el = _byId('app-version-text');
                if (el) el.textContent = 'v' + data.version;
            })
            .catch(function () {});
    }

    function checkForAppUpdate(userInitiated) {
        if (!IS_ONLINE || _checking || _applying) return Promise.resolve();
        if (!_byId('settings-update-panel')) return Promise.resolve();
        _checking = true;
        _lastCheckFailed = false;
        _aboutCheckStarted = true;
        _setBusy(true);
        _setApplyVisible(false);
        _setNotesVisible(false);
        _setBadge('检查中…', 'busy');
        _setStatus('正在从 Gitee / GitHub 检查新版本…', 'muted');
        var url = '/api/update/check' + (userInitiated ? '?force=1' : '');
        return fetch(url, { cache: 'no-store' })
            .then(function (r) {
                return r.json().then(function (data) {
                    if (!r.ok) throw new Error(data.error || '检查更新失败');
                    return data;
                });
            })
            .then(function (data) {
                _latestInfo = data;
                if (!_appVersion && data.current) {
                    _appVersion = data.current;
                    var verEl = _byId('app-version-text');
                    if (verEl) verEl.textContent = 'v' + data.current;
                }
                _lastCheckFailed = false;
                if (data.hasUpdate) {
                    // 默认不展开更新框，只把徽章变成"有新版本"，由用户点击展开
                    _setBadge('有新版本', 'accent');
                    _setStatus('发现新版本 v' + data.latest, 'accent');
                    _renderUpdateNotes();
                    _setApplyVisible(true);
                    if (userInitiated && typeof showToast === 'function') {
                        showToast('v' + data.latest, 'info', null, { line1: '发现新版本' });
                    }
                } else {
                    _setBadge('已是最新', 'muted');
                    _setStatus('已是最新版本 v' + data.current, 'muted');
                    _setApplyVisible(false);
                    _setPanelVisible(false);
                    if (userInitiated && typeof showToast === 'function') {
                        showToast('v' + data.current, 'success', null, { line1: '已是最新版本' });
                    }
                }
            })
            .catch(function (err) {
                _lastCheckFailed = true;
                _setBadge('检查失败', 'error');
                _setStatus('检查更新失败：' + err.message, 'error');
                _setApplyVisible(false);
                if (userInitiated && typeof showToast === 'function') {
                    showToast('检查更新失败：' + err.message, 'error');
                }
            })
            .then(function () {
                _checking = false;
                _setBusy(false);
            });
    }

    // 设置导航高亮到「关于」时由 app.js 调用（点击导航 / 滚动到该节 / 搜索直达都会触发）
    function onAboutSectionShown() {
        if (!IS_ONLINE || _aboutCheckStarted || _applying) return;
        checkForAppUpdate(false);
    }

    // 升级完成后服务端会自动重启；优先用 startedAt 判断已换成新进程，其次看断连/版本号
    function _waitForServerAndReload(expectedVersion, previousStart) {
        var attempts = 0;
        var sawDown = false;

        function tick() {
            attempts += 1;
            fetch('/api/version', { cache: 'no-store' })
                .then(function (r) {
                    if (!r.ok) throw new Error('not ready');
                    return r.json();
                })
                .then(function (data) {
                    if (!data || !data.version) throw new Error('not ready');
                    var restarted = previousStart ? (data.startedAt && data.startedAt !== previousStart) : false;
                    var matched = expectedVersion && data.version === expectedVersion;
                    if (restarted || sawDown || matched || attempts >= 30) {
                        var mismatch = expectedVersion
                            ? (data.version !== expectedVersion)
                            : (!!_appVersion && data.version === _appVersion);
                        if (typeof showToast === 'function') {
                            if (mismatch) showToast('升级未生效，服务可能已回滚到 v' + data.version + '，请查看 server.log', 'warning', 'long');
                            else showToast('升级完成，正在重新加载…', 'success');
                        }
                        if (!mismatch && _holidayUpdated) {
                            // 服务端 holiday_data.json 已增量写入新条目；清掉旧缓存，重载后由 loadHolidayData() 重新拉取
                            try { localStorage.removeItem('holidayData'); } catch (e) {}
                        }
                        setTimeout(function () { location.reload(); }, 400);
                        return;
                    }
                    setTimeout(tick, 1000);
                })
                .catch(function () {
                    sawDown = true;
                    if (attempts < 30) {
                        setTimeout(tick, 1000);
                    } else {
                        _applying = false;
                        _setBusy(false);
                        _setStatus('服务重启超时，请手动刷新页面或重启服务', 'error');
                        if (typeof showToast === 'function') {
                            showToast('服务重启超时，请手动刷新页面', 'error', 'long');
                        }
                    }
                });
        }

        setTimeout(tick, 1600);
    }

    function applyAppUpdate() {
        if (!IS_ONLINE || _applying) return;
        if (!_latestInfo || !_latestInfo.hasUpdate) return;
        // 多行文案走 <br>（showConfirmToast 的 html:true 渲染原始 HTML，此处为静态文案无注入风险）
        var message = '确认升级？<br>将会重启服务，进行中的番茄计时将会中断。';
        if (typeof showConfirmToast === 'function') {
            showConfirmToast(message, function () { _doApplyUpdate(); }, function () {}, {
                html: true,
                confirmLabel: '升级', cancelLabel: '取消'
            });
        } else if (window.confirm('确认升级？\n将会重启服务，进行中的番茄计时将会中断。')) {
            _doApplyUpdate();
        }
    }

    function _doApplyUpdate() {
        _applying = true;
        _setBusy(true);
        _setApplyVisible(false);
        _setBadge('升级中…', 'busy');
        _setStatus('正在下载并安装 v' + _latestInfo.latest + '，请勿关闭页面…', 'accent');
        fetch('/api/update/apply', {
            method: 'POST',
            headers: { 'X-TackList-Update': '1' }
        }).then(function (r) {
            return r.json().then(function (data) {
                if (!r.ok || data.ok === false) throw new Error(data.error || '升级失败');
                return data;
            });
        }).then(function (data) {
            _holidayUpdated = !!data.holidayAdded;
            _setStatus('升级完成，正在重启服务…', 'accent');
            if (typeof showToast === 'function') showToast('升级完成，正在重启服务…', 'success');
            _waitForServerAndReload(data.to || _latestInfo.latest, data.previousStart);
        }).catch(function (err) {
            _applying = false;
            _setBusy(false);
            _setApplyVisible(true);
            _setBadge('有新版本', 'accent');
            _setStatus('升级失败：' + err.message, 'error');
            if (typeof showToast === 'function') showToast('升级失败：' + err.message, 'error', 'long');
        });
    }

    // ==================== 离线版：导入更新包 ====================
    function _onOfflineFileChosen(input) {
        var file = input.files && input.files[0];
        input.value = '';
        if (!file) return;
        if (!/\.(zip|tar|tar\.gz|tgz)$/i.test(file.name)) {
            if (typeof showToast === 'function') showToast('请选择 zip / tar / tar.gz 更新包', 'warning');
            return;
        }
        if (file.size / (1024 * 1024) > 300) {
            if (typeof showToast === 'function') showToast('更新包过大（上限 300MB）', 'warning');
            return;
        }
        // 多行文案走 <br>（showConfirmToast 的 html:true 渲染原始 HTML，此处为静态文案无注入风险）
        var message = '确认升级？<br>将会重启服务，进行中的番茄计时将会中断。';
        if (typeof showConfirmToast === 'function') {
            showConfirmToast(message, function () { _uploadOfflineUpdate(file); }, function () {}, {
                html: true,
                confirmLabel: '升级', cancelLabel: '取消'
            });
        } else if (window.confirm('确认升级？\n将会重启服务，进行中的番茄计时将会中断。')) {
            _uploadOfflineUpdate(file);
        }
    }

    function _uploadOfflineUpdate(file) {
        if (_applying) return;
        _applying = true;
        _setBusy(true);
        _setStatus('正在上传更新包…', 'accent');
        var xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/update/upload?filename=' + encodeURIComponent(file.name));
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-TackList-Update', '1');
        if (xhr.upload) {
            xhr.upload.onprogress = function (e) {
                if (!e.lengthComputable) return;
                var pct = Math.round(e.loaded / e.total * 100);
                if (pct >= 100) _setStatus('正在校验并安装更新…', 'accent');
                else _setStatus('正在上传更新包… ' + pct + '%', 'accent');
            };
        }
        xhr.onload = function () {
            var data = null;
            try { data = JSON.parse(xhr.responseText); } catch (e) {}
            if (xhr.status >= 200 && xhr.status < 300 && data && data.ok !== false) {
                _holidayUpdated = !!data.holidayAdded;
                _setStatus('升级完成，正在重启服务…', 'accent');
                if (typeof showToast === 'function') showToast('升级完成，正在重启服务…', 'success');
                _waitForServerAndReload(data.to, data.previousStart);
                return;
            }
            var msg = (data && data.error) || ('HTTP ' + xhr.status);
            _applying = false;
            _setBusy(false);
            _setStatus('升级失败：' + msg, 'error');
            if (typeof showToast === 'function') showToast('升级失败：' + msg, 'error', 'long');
        };
        xhr.onerror = function () {
            // 服务端可能在响应未能读到时就已重启，先按"等待重启"处理
            _setStatus('正在等待服务重启…', 'accent');
            _waitForServerAndReload('', _serverStartedAt || '');
        };
        xhr.send(file);
    }

    function _bindOfflineUpload() {
        var btn = _byId('offline-upload-btn');
        var input = _byId('offline-update-input');
        if (!input) return;
        // 版本卡本身不再可点；上传按钮默认隐藏，悬浮版本卡时显示（CSS 控制），点击弹出文件选择
        if (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                if (!_applying) input.click();
            });
        }
        input.addEventListener('change', function () { _onOfflineFileChosen(input); });
    }

    function init() {
        refreshAppVersionText();
        if (!IS_ONLINE) _bindOfflineUpload();
    }

    window.onAboutSectionShown = onAboutSectionShown;
    window.onUpdateBadgeClick = onUpdateBadgeClick;
    window.checkForAppUpdate = checkForAppUpdate;
    window.applyAppUpdate = applyAppUpdate;
    window.refreshAppVersionText = refreshAppVersionText;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
