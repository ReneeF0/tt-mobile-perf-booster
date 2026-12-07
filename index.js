const MODULE_NAME = 'tt_perf_booster';
const PANEL_ID = 'tt_pb_settings_panel';

const DEFAULT_SETTINGS = {
    enabled: true,
    drawerInstantScroll: true,
    collapseOldIframes: true,
    keepRecentCharCount: 1,
    pauseMediaInBackground: true,
    keepLastSwipeOnClean: true,
    auditGlobalRegex: true,
    auditPresetRegex: true,
    auditScopedRegex: false,
    ignoredRegexIds: [],
};

// 环境检测（专攻 TauriTavern 2.3.0 iOS / 2.5.1，同时安全兜底普通模式）
function detectEnv() {
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isTauri = Boolean(window.__TAURITAVERN__);
    const chatSurfaceApi = window.__TAURITAVERN__?.api?.chatSurface || null;
    const isBoundedSurface = chatSurfaceApi?.isManagedOwnershipRequired?.() === true;
    const isAndroid = /Android/i.test(ua);
    return { isIOS, isAndroid, isTauri, isBoundedSurface, chatSurfaceApi };
}

const KNOWN_HOST_TOP_IDS = new Set([
    'top-settings-holder',
    'sheld',
    'bg1',
    'bg_custom',
    'top-bar',
    'shadow_popup',
    'dialogue_popup',
    'toast-container',
    'movingDivs',
    'loading_prompt',
    'preloader',
]);

const storedIframes = new WeakMap();
let scanTimer = null;
let genWatchdogTimer = null;
let isInitialized = false;
let isGenerating = false;
let chatSurfaceRegistered = false;
let pendingSwipeConfirm = false;
let pendingSwipeTimer = null;
let lastAuditUnmatchedEnabled = [];
let lastAuditMatchedDisabled = [];

function getContextSafe() {
    if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
        return window.SillyTavern.getContext();
    }
    return null;
}

function getSettings() {
    const ctx = getContextSafe();
    if (!ctx || !ctx.extensionSettings) {
        return { ...DEFAULT_SETTINGS };
    }
    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
    }
    const cfg = ctx.extensionSettings[MODULE_NAME];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (cfg[k] === undefined) {
            cfg[k] = v;
        }
    }
    return cfg;
}

function saveSettings() {
    const ctx = getContextSafe();
    if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}
function applyBodyClasses() {
    const cfg = getSettings();
    const active = !!cfg.enabled;
    document.body.classList.toggle('tt-pb-drawer-fast', active && !!cfg.drawerInstantScroll);
}


// ----------------------------------------------------------------------------
// 模块 A：极轻量 O(1) 旧角色楼层 iframe 无损收起（零同步回流、零主题干预）
// ----------------------------------------------------------------------------
function removeRecollapseBars(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll('.tt-pb-recollapse-bar').forEach((bar) => bar.remove());
}

function wakeUpIframeOnExpand(iframe) {
    if (!iframe || !iframe.isConnected) return;
    try {
        if (iframe.contentWindow) {
            iframe.contentWindow.dispatchEvent(new Event('resize'));
        }
    } catch (_) {}
    // 异步轻检查高度，绝不在滚动挂载期间同步触发回流
    setTimeout(() => {
        if (!iframe.isConnected || iframe.classList.contains('tt-pb-iframe-collapsed')) return;
        try {
            const curH = iframe.getBoundingClientRect().height;
            if (curH < 30) {
                const doc = iframe.contentDocument;
                const realH = doc ? Math.max(doc.documentElement?.scrollHeight || 0, doc.body?.scrollHeight || 0) : 0;
                iframe.style.height = realH >= 40 ? `${realH}px` : '280px';
            }
            iframe.contentWindow?.dispatchEvent(new Event('resize'));
        } catch (_) {}
    }, 100);
}

function reloadIframe(iframe) {
    if (!iframe || !iframe.isConnected) return;
    try {
        if (iframe.hasAttribute('srcdoc')) {
            const html = iframe.getAttribute('srcdoc');
            iframe.setAttribute('srcdoc', html);
        } else if (iframe.src && iframe.src !== 'about:blank') {
            const s = iframe.src;
            iframe.src = s;
        } else if (iframe.contentWindow && typeof iframe.contentWindow.location?.reload === 'function') {
            iframe.contentWindow.location.reload();
        }
    } catch (_) {}
    setTimeout(() => wakeUpIframeOnExpand(iframe), 160);
}

function createRecollapseBar(iframe) {
    const bar = document.createElement('div');
    bar.className = 'tt-pb-recollapse-bar';
    bar.setAttribute('role', 'button');
    bar.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'tt-pb-collapsed-label';
    label.textContent = '▲ 旧楼内嵌网页 (iframe) 已展开';

    const actions = document.createElement('div');
    actions.className = 'tt-pb-recollapse-actions';

    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'tt-pb-recollapse-btn';
    reloadBtn.textContent = '🔄 重载';
    reloadBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        reloadIframe(iframe);
    });

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'tt-pb-recollapse-btn';
    collapseBtn.textContent = '收起';

    const collapseBack = (e) => {
        e.preventDefault();
        e.stopPropagation();
        delete iframe.dataset.ttPbExpanded;
        bar.remove();
        collapseIframeElement(iframe);
    };
    collapseBtn.addEventListener('click', collapseBack);
    bar.addEventListener('click', collapseBack);

    actions.appendChild(reloadBtn);
    actions.appendChild(collapseBtn);
    bar.appendChild(label);
    bar.appendChild(actions);
    return bar;
}

function createPlaceholder(iframe) {
    const box = document.createElement('div');
    box.className = 'tt-pb-collapsed-box';
    box.setAttribute('role', 'button');
    box.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'tt-pb-collapsed-label';
    label.textContent = '⚡ 已收起旧楼内嵌网页 (iframe，点击展开)';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tt-pb-collapsed-btn';
    btn.textContent = '展开';

    box.appendChild(label);
    box.appendChild(btn);

    const expand = (e) => {
        e.preventDefault();
        e.stopPropagation();
        iframe.dataset.ttPbExpanded = '1';
        restorePlaceholder(box, true);
    };
    box.addEventListener('click', expand);

    storedIframes.set(box, iframe);
    return box;
}

function collapseIframeElement(iframe) {
    if (!iframe || !iframe.isConnected || !iframe.parentNode) return;
    if (iframe.dataset.ttPbHidden === '1' || iframe.dataset.ttPbExpanded === '1') return;

    // 关键性能优化：绝不调用 getBoundingClientRect()，避免在虚拟滚动挂载时触发同步回流！
    const placeholder = createPlaceholder(iframe);
    iframe.classList.add('tt-pb-iframe-collapsed');
    iframe.dataset.ttPbHidden = '1';
    iframe.parentNode.insertBefore(placeholder, iframe);
}

function restorePlaceholder(placeholder, addRecollapseBar = false) {
    const iframe = storedIframes.get(placeholder);
    if (!iframe) return;

    iframe.classList.remove('tt-pb-iframe-collapsed');
    delete iframe.dataset.ttPbHidden;
    if (placeholder.parentNode) placeholder.remove();
    storedIframes.delete(placeholder);
    wakeUpIframeOnExpand(iframe);

    if (addRecollapseBar && iframe.parentNode) {
        if (iframe.previousElementSibling?.classList.contains('tt-pb-recollapse-bar')) {
            iframe.previousElementSibling.remove();
        }
        const bar = createRecollapseBar(iframe);
        iframe.parentNode.insertBefore(bar, iframe);
    }
}

function restoreAllCollapsed(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    removeRecollapseBars(scope);
    const placeholders = scope.querySelectorAll('.tt-pb-collapsed-box');
    placeholders.forEach((ph) => restorePlaceholder(ph, false));
    scope.querySelectorAll('.tt-pb-iframe-collapsed').forEach((el) => {
        el.classList.remove('tt-pb-iframe-collapsed');
        delete el.dataset.ttPbHidden;
    });
}

// 计算需要保留完整渲染的最新 N 个角色楼层 (A) 的 mesid 集合
function getProtectedCharMesIds(keepCharCount) {
    const protectedSet = new Set();
    if (keepCharCount <= 0) return protectedSet;

    const ctx = getContextSafe();
    if (ctx && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
        let found = 0;
        for (let i = ctx.chat.length - 1; i >= 0 && found < keepCharCount; i--) {
            const msg = ctx.chat[i];
            if (!msg) continue;
            if (!msg.is_user && !msg.is_system) {
                protectedSet.add(i);
                found++;
            }
        }
        return protectedSet;
    }

    const messages = Array.from(document.querySelectorAll('#chat .mes'));
    let found = 0;
    for (let i = messages.length - 1; i >= 0 && found < keepCharCount; i--) {
        const mes = messages[i];
        if (mes.getAttribute('is_user') !== 'true' && mes.getAttribute('is_system') !== 'true') {
            const id = parseInt(mes.getAttribute('mesid'), 10);
            if (!Number.isNaN(id)) {
                protectedSet.add(id);
                found++;
            }
        }
    }
    return protectedSet;
}

// 极速单消息处理：专供 TauriTavern Bounded ChatSurface didCommitContent 调用
function processSingleMessageIframes(contentEl, mesid) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.collapseOldIframes || !contentEl) return;
    if (isGenerating) return;

    // 99% 无 iframe 消息直接 O(1) 快速退出，零性能损耗
    const iframes = contentEl.querySelectorAll('iframe');
    if (iframes.length === 0) return;

    const keepCharCount = Math.max(0, Number(cfg.keepRecentCharCount) || 0);
    const protectedIds = getProtectedCharMesIds(keepCharCount);
    const isProtected = typeof mesid === 'number' && !Number.isNaN(mesid) && protectedIds.has(mesid);

    if (isProtected) {
        restoreAllCollapsed(contentEl);
        return;
    }

    for (const iframe of iframes) {
        collapseIframeElement(iframe);
    }
}

function scanOldMessagesIframes() {
    const cfg = getSettings();
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    if (!cfg.enabled || !cfg.collapseOldIframes) {
        restoreAllCollapsed(chatEl);
        return;
    }
    if (isGenerating) return;

    // 整页无 iframe 时直接跳过，避免无谓遍历
    if (!chatEl.querySelector('iframe')) return;

    const keepCharCount = Math.max(0, Number(cfg.keepRecentCharCount) || 0);
    const protectedIds = getProtectedCharMesIds(keepCharCount);

    const messages = chatEl.querySelectorAll('.mes');
    for (const mes of messages) {
        const textContainer = mes.querySelector('.mes_text');
        if (!textContainer) continue;
        const iframes = textContainer.querySelectorAll('iframe');
        if (iframes.length === 0) continue;

        const isUser = mes.getAttribute('is_user') === 'true';
        const mesid = parseInt(mes.getAttribute('mesid'), 10);
        const isProtected = !isUser && !Number.isNaN(mesid) && protectedIds.has(mesid);

        if (isProtected) {
            restoreAllCollapsed(textContainer);
        } else {
            for (const iframe of iframes) {
                collapseIframeElement(iframe);
            }
        }
    }
}

function scheduleScan(delay = 300) {
    if (isGenerating) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
        scanTimer = null;
        scanOldMessagesIframes();
    }, delay);
}

// ----------------------------------------------------------------------------
// TauriTavern 2.3.0 & 2.5.1 Bounded ChatSurface v1 官方 Hook 适配
// ----------------------------------------------------------------------------
export async function registerChatSurface() {
    if (chatSurfaceRegistered) return;
    try {
        const api = window.__TAURITAVERN__?.api?.chatSurface;
        if (!api || api.isManagedOwnershipRequired?.() !== true) {
            return;
        }
        chatSurfaceRegistered = true;
        api.registerParticipant({
            id: `${MODULE_NAME}/iframe-folder`,
            protocolVersion: api.protocolVersion,
            didCommitContent({ content, mesid }) {
                try {
                    processSingleMessageIframes(content, Number(mesid));
                } catch (err) {
                    console.warn('[TT-Perf-Booster] didCommitContent warning:', err);
                }
                return () => {
                    try {
                        restoreAllCollapsed(content);
                    } catch (_) {}
                };
            },
        });
        console.log('[TT-Perf-Booster] 已接入 TauriTavern Bounded ChatSurface v1 (极轻模式)');
    } catch (err) {
        console.warn('[TT-Perf-Booster] registerChatSurface skipped:', err);
    }
}

// ----------------------------------------------------------------------------
// 模块 B：生成态防误折保护 & 切后台暂停音视频（零 CSS 干扰）
// ----------------------------------------------------------------------------
function resetGenerationState() {
    isGenerating = false;
    if (genWatchdogTimer) {
        clearTimeout(genWatchdogTimer);
        genWatchdogTimer = null;
    }
}

function onGenerationStart() {
    isGenerating = true;
    if (genWatchdogTimer) clearTimeout(genWatchdogTimer);
    genWatchdogTimer = setTimeout(() => {
        genWatchdogTimer = null;
        isGenerating = false;
    }, 180000);
}

function onGenerationEnd() {
    resetGenerationState();
    scheduleScan(750);
}

function onVisibilityChange() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.pauseMediaInBackground) return;
    if (document.hidden) {
        document.querySelectorAll('video, audio').forEach((media) => {
            try {
                if (!media.paused) media.pause();
            } catch (_) {}
        });
    }
}

// ----------------------------------------------------------------------------
// 模块 C：双向正则体检（含“多选一”同类美化自动过滤 + 手动永久忽略）
// ----------------------------------------------------------------------------
function parseStRegex(findRegexStr, ctx) {
    if (!findRegexStr || typeof findRegexStr !== 'string') return null;
    let raw = findRegexStr;
    if (ctx && typeof ctx.substituteParams === 'function') {
        try {
            raw = ctx.substituteParams(raw);
        } catch (_) {}
    }

    const match = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
    try {
        if (match) {
            const flags = match[2].replace(/[gy]/g, '');
            return new RegExp(match[1], flags);
        }
        return new RegExp(raw);
    } catch (_) {
        return null;
    }
}

function collectScopedRegexScripts(ctx, cfg) {
    const list = [];

    if (cfg.auditGlobalRegex) {
        const globalList = Array.isArray(ctx.extensionSettings?.regex) ? ctx.extensionSettings.regex : [];
        for (const s of globalList) {
            if (s) list.push({ script: s, scope: '全局', scopeKey: 'global' });
        }
    }

    if (cfg.auditPresetRegex) {
        try {
            const pm = typeof ctx.getPresetManager === 'function' ? ctx.getPresetManager() : null;
            const presetScripts = pm && typeof pm.readPresetExtensionField === 'function'
                ? pm.readPresetExtensionField({ path: 'regex_scripts' })
                : [];
            if (Array.isArray(presetScripts)) {
                for (const s of presetScripts) {
                    if (s) list.push({ script: s, scope: '预设', scopeKey: 'preset' });
                }
            }
        } catch (_) {}
    }

    if (cfg.auditScopedRegex) {
        const chid = ctx.characterId;
        const charObj = (chid !== undefined && chid !== null && Array.isArray(ctx.characters))
            ? ctx.characters[chid]
            : null;
        const scopedList = Array.isArray(charObj?.data?.extensions?.regex_scripts)
            ? charObj.data.extensions.regex_scripts
            : [];
        for (const s of scopedList) {
            if (s) list.push({ script: s, scope: '局部', scopeKey: 'scoped' });
        }
    }

    return list;
}

function collectMatchSpans(re, text, maxHits = 20) {
    const spans = [];
    if (!re || !text) return spans;
    try {
        const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
        const gRe = new RegExp(re.source, flags);
        let m;
        let guard = 0;
        while ((m = gRe.exec(text)) !== null && guard < maxHits) {
            guard++;
            const len = m[0].length;
            if (len === 0) {
                gRe.lastIndex++;
                continue;
            }
            spans.push([m.index, m.index + len]);
        }
    } catch (_) {}
    return spans;
}

function spansOverlap(aStart, aEnd, bStart, bEnd) {
    const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
    if (overlap <= 0) return false;
    const minLen = Math.min(aEnd - aStart, bEnd - bStart);
    return minLen > 0 && (overlap / minLen) >= 0.4;
}

function runRegexAudit() {
    const ctx = getContextSafe();
    const cfg = getSettings();
    const box = document.getElementById('tt_pb_regex_audit_box');
    if (!ctx || !box) return;

    if (!Array.isArray(cfg.ignoredRegexIds)) {
        cfg.ignoredRegexIds = [];
    }
    const ignoredSet = new Set(cfg.ignoredRegexIds);

    if (!cfg.auditGlobalRegex && !cfg.auditPresetRegex && !cfg.auditScopedRegex) {
        box.classList.add('open');
        box.innerHTML = '<div>请先至少勾选一个要体检的正则作用域（全局 / 预设 / 局部）。</div>';
        return;
    }

    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
    const corpus = [];
    for (const msg of chatArr) {
        if (!msg) continue;
        if (typeof msg.mes === 'string' && msg.mes) corpus.push(msg.mes);
        if (msg.extra && typeof msg.extra.reasoning === 'string' && msg.extra.reasoning) {
            corpus.push(msg.extra.reasoning);
        }
    }
    document.querySelectorAll('#chat .mes_text').forEach((el) => {
        if (el.innerHTML) corpus.push(el.innerHTML);
    });

    const allScripts = collectScopedRegexScripts(ctx, cfg);

    const allEnabledScripts = collectScopedRegexScripts(ctx, {
        auditGlobalRegex: true,
        auditPresetRegex: true,
        auditScopedRegex: true,
    }).filter((item) => item.script && !item.script.disabled && !(item.script.promptOnly && !item.script.markdownOnly));

    const enabledSpansByDoc = corpus.map(() => []);
    for (const item of allEnabledScripts) {
        const re = parseStRegex(item.script.findRegex, ctx);
        if (!re) continue;
        for (let i = 0; i < corpus.length; i++) {
            const hits = collectMatchSpans(re, corpus[i], 15);
            if (hits.length > 0) {
                enabledSpansByDoc[i].push(...hits);
            }
        }
    }

    let enabledMatched = 0;
    let promptOnlySkipped = 0;
    let alternativeSkipped = 0;
    let manualIgnoredSkipped = 0;
    const unmatchedEnabled = [];
    const matchedDisabled = [];

    for (const item of allScripts) {
        const s = item.script;
        if (s.promptOnly && !s.markdownOnly) {
            promptOnlySkipped++;
            continue;
        }
        const re = parseStRegex(s.findRegex, ctx);

        if (!s.disabled) {
            let hit = false;
            if (re) {
                for (const text of corpus) {
                    if (re.test(text)) {
                        hit = true;
                        break;
                    }
                }
            }
            if (hit) {
                enabledMatched++;
            } else {
                unmatchedEnabled.push({
                    id: s.id,
                    name: s.scriptName || '(未命名正则)',
                    scope: item.scope,
                    pattern: s.findRegex || '(空或无效正则)',
                });
            }
        } else {
            if (!re) continue;
            if (s.id && ignoredSet.has(s.id)) {
                manualIgnoredSkipped++;
                continue;
            }

            let anyHit = false;
            let hasUncoveredHit = false;

            for (let i = 0; i < corpus.length; i++) {
                const hits = collectMatchSpans(re, corpus[i], 10);
                if (hits.length === 0) continue;
                anyHit = true;

                const coveredSpans = enabledSpansByDoc[i];
                for (const [hStart, hEnd] of hits) {
                    const alreadyCovered = coveredSpans.some(([cStart, cEnd]) => spansOverlap(hStart, hEnd, cStart, cEnd));
                    if (!alreadyCovered) {
                        hasUncoveredHit = true;
                        break;
                    }
                }
                if (hasUncoveredHit) break;
            }

            if (anyHit) {
                if (!hasUncoveredHit) {
                    alternativeSkipped++;
                } else {
                    matchedDisabled.push({
                        id: s.id,
                        name: s.scriptName || '(未命名正则)',
                        scope: item.scope,
                        pattern: s.findRegex || '',
                    });
                }
            }
        }
    }

    lastAuditUnmatchedEnabled = unmatchedEnabled;
    lastAuditMatchedDisabled = matchedDisabled;
    box.classList.add('open');

    if (allScripts.length === 0) {
        box.innerHTML = '<div>所选作用域下暂无任何正则脚本。</div>';
        return;
    }

    const scopeNames = [
        cfg.auditGlobalRegex ? '全局' : null,
        cfg.auditPresetRegex ? '预设' : null,
        cfg.auditScopedRegex ? '局部' : null,
    ].filter(Boolean).join(' + ');

    const skipNotes = [];
    if (alternativeSkipped > 0) skipNotes.push(`自动跳过同类多选一 ${alternativeSkipped} 条`);
    if (manualIgnoredSkipped > 0) skipNotes.push(`手动忽略 ${manualIgnoredSkipped} 条`);
    if (promptOnlySkipped > 0) skipNotes.push(`仅提示词 ${promptOnlySkipped} 条`);

    const parts = [
        `<div>🔎 体检范围：<b>${scopeNames}</b>（共 ${allScripts.length} 条 ｜ 命中已开 <b>${enabledMatched}</b>）</div>`,
        skipNotes.length > 0 ? `<div class="tt-pb-hint">已过滤：${skipNotes.join(' ｜ ')}</div>` : '',
    ];

    if (matchedDisabled.length > 0) {
        const enableHtml = matchedDisabled.map((u, idx) => `
            <div class="tt-pb-regex-item">
                <input type="checkbox" class="tt-pb-regex-enable-pick" data-idx="${idx}" checked />
                <div class="tt-pb-regex-meta">
                    <div><b>[${escapeHtml(u.scope)}]</b> ${escapeHtml(u.name)}</div>
                    <div class="tt-pb-regex-pattern">${escapeHtml(u.pattern)}</div>
                </div>
                <button type="button" class="tt-pb-regex-ignore-btn" data-id="${escapeHtml(u.id || '')}" title="以后不再提醒开启此条">忽略</button>
            </div>
        `).join('');
        parts.push(`
            <div class="tt-pb-section-title">🟢 已关闭但有未覆盖匹配 (${matchedDisabled.length} 条)</div>
            <div class="tt-pb-regex-list">${enableHtml}</div>
            <button id="tt_pb_regex_enable_picked" type="button" class="tt-pb-action-btn">🔔 一键开启所选命中正则</button>
        `);
    } else {
        parts.push('<div>✅ 没有发现遗漏未开的正则（同类多选一已自动过滤）。</div>');
    }

    if (unmatchedEnabled.length > 0) {
        const disableHtml = unmatchedEnabled.map((u, idx) => `
            <label class="tt-pb-regex-item">
                <input type="checkbox" class="tt-pb-regex-disable-pick" data-idx="${idx}" checked />
                <div class="tt-pb-regex-meta">
                    <div><b>[${escapeHtml(u.scope)}]</b> ${escapeHtml(u.name)}</div>
                    <div class="tt-pb-regex-pattern">${escapeHtml(u.pattern)}</div>
                </div>
            </label>
        `).join('');
        parts.push(`
            <div class="tt-pb-section-title">🔴 已开启但当前聊天未命中 (${unmatchedEnabled.length} 条，可关闭省算力)</div>
            <div class="tt-pb-regex-list">${disableHtml}</div>
            <button id="tt_pb_regex_disable_picked" type="button" class="tt-pb-action-btn">🔕 一键关闭所选未命中正则</button>
        `);
    } else {
        parts.push('<div>✅ 所选范围内没有“已开启但未命中”的闲置正则。</div>');
    }

    const footerBtns = [];
    if (cfg.ignoredRegexIds.length > 0) {
        footerBtns.push(`<button id="tt_pb_regex_reset_ignore" type="button" class="tt-pb-action-btn">♻️ 清空忽略 (${cfg.ignoredRegexIds.length})</button>`);
    }
    footerBtns.push('<button id="tt_pb_regex_close_box" type="button" class="tt-pb-action-btn">✖ 收起体检结果</button>');
    parts.push(`<div class="tt-pb-btn-grid">${footerBtns.join('')}</div>`);

    box.innerHTML = parts.join('');

    box.querySelectorAll('.tt-pb-regex-ignore-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const id = btn.dataset.id;
            if (!id) return;
            const c = getSettings();
            if (!Array.isArray(c.ignoredRegexIds)) c.ignoredRegexIds = [];
            if (!c.ignoredRegexIds.includes(id)) {
                c.ignoredRegexIds.push(id);
                saveSettings();
            }
            if (window.toastr) window.toastr.info('已忽略该条正则，以后不再提醒开启。');
            runRegexAudit();
        });
    });

    document.getElementById('tt_pb_regex_reset_ignore')?.addEventListener('click', () => {
        const c = getSettings();
        c.ignoredRegexIds = [];
        saveSettings();
        if (window.toastr) window.toastr.success('已清空正则忽略列表。');
        runRegexAudit();
    });

    document.getElementById('tt_pb_regex_enable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.tt-pb-regex-enable-pick:checked', lastAuditMatchedDisabled, false);
    });
    document.getElementById('tt_pb_regex_disable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.tt-pb-regex-disable-pick:checked', lastAuditUnmatchedEnabled, true);
    });
    document.getElementById('tt_pb_regex_close_box')?.addEventListener('click', () => {
        box.classList.remove('open');
    });
}

function applyRegexToggle(selector, sourceList, targetDisabled) {
    const picks = Array.from(document.querySelectorAll(selector));
    if (picks.length === 0) {
        if (window.toastr) window.toastr.info('请先勾选至少一条正则。');
        return;
    }

    let changedCount = 0;
    for (const cb of picks) {
        const idx = parseInt(cb.dataset.idx, 10);
        const item = sourceList[idx];
        if (!item || !item.id) continue;

        const row = document.getElementById(item.id);
        const toggle = row ? row.querySelector('.disable_regex') : null;
        if (toggle && toggle.checked !== targetDisabled) {
            toggle.checked = targetDisabled;
            toggle.dispatchEvent(new Event('input', { bubbles: true }));
            toggle.dispatchEvent(new Event('change', { bubbles: true }));
            changedCount++;
        }
    }

    if (window.toastr) {
        const actionText = targetDisabled ? '关闭' : '开启';
        if (changedCount > 0) {
            window.toastr.success(`已安全${actionText} ${changedCount} 条正则并同步保存！`);
        } else {
            window.toastr.info('未找到对应的正则开关（请先点开一次原生正则抽屉再试）。');
        }
    }
    runRegexAudit();
}

// ----------------------------------------------------------------------------
// 模块 D：按需 DOM 体检 & iOS 友好 Swipe 瘦身（平时 0 后台开销）
// ----------------------------------------------------------------------------
function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function describeEl(el) {
    if (!el) return '?';
    if (el.id === 'secrets_datalists') return '酒馆自带密钥表 (#secrets_datalists)';
    let s = el.tagName.toLowerCase();
    if (el.id) {
        s += `#${el.id}`;
    } else if (el.className && typeof el.className === 'string' && el.className.trim()) {
        const cls = el.className.trim().split(/\s+/).slice(0, 2).join('.');
        s += `.${cls}`;
    } else {
        const innerIdEl = el.querySelector('[id]');
        if (innerIdEl && innerIdEl.id) {
            s += ` (含 #${innerIdEl.id.slice(0, 24)})`;
        } else {
            const titleEl = el.querySelector('h1, h2, h3, h4, b, header, button');
            const hint = titleEl && titleEl.textContent ? titleEl.textContent.replace(/\s+/g, ' ').trim().slice(0, 14) : '';
            if (hint) s += ` ("${hint}")`;
        }
    }
    return s;
}

function extractExtensionLabel(el) {
    const header = el.querySelector('.inline-drawer-header b, .inline-drawer-header span, .inline-drawer-header, h3, h4');
    if (header && header.textContent) {
        const txt = header.textContent.replace(/\s+/g, ' ').trim();
        if (txt) return txt.slice(0, 32);
    }
    if (el.id) return `#${el.id}`;
    return describeEl(el);
}

function refreshStatsUI() {
    const box = document.getElementById('tt_pb_stats_box');
    if (!box) return;

    const ctx = getContextSafe();
    const env = detectEnv();
    const chatArr = (ctx && Array.isArray(ctx.chat)) ? ctx.chat : [];
    const domNodes = document.getElementsByTagName('*').length;
    const renderedMes = document.querySelectorAll('#chat .mes').length;
    const collapsedIframes = document.querySelectorAll('#chat .tt-pb-collapsed-box').length;
    const activeIframes = document.querySelectorAll('#chat iframe:not(.tt-pb-iframe-collapsed)').length;

    let hiddenSwipes = 0;
    for (const msg of chatArr) {
        if (msg && Array.isArray(msg.swipes) && msg.swipes.length > 1) {
            hiddenSwipes += (msg.swipes.length - 1);
        }
    }

    const extItems = [];
    const containers = [
        document.getElementById('extensions_settings'),
        document.getElementById('extensions_settings2'),
    ].filter(Boolean);

    for (const container of containers) {
        for (const child of Array.from(container.children)) {
            if (!child || child.nodeType !== 1) continue;
            const count = child.getElementsByTagName('*').length + 1;
            const name = extractExtensionLabel(child);
            const isSelf = child.id === PANEL_ID;
            extItems.push({ name: isSelf ? `${name} (本助手)` : name, count, source: '设置面板' });
        }
    }

    for (const child of Array.from(document.body.children)) {
        if (!child || child.nodeType !== 1) continue;
        if (child.id && KNOWN_HOST_TOP_IDS.has(child.id)) continue;
        const count = child.getElementsByTagName('*').length + 1;
        if (count >= 150) {
            extItems.push({ name: describeEl(child), count, source: '顶层浮层' });
        }
    }
    extItems.sort((a, b) => b.count - a.count);

    const extHtml = extItems.slice(0, 8).map((x) => {
        const badge = x.count >= 1500 ? '🔴' : (x.count >= 500 ? '🟡' : '🟢');
        return `<li>${badge} ${escapeHtml(x.name)} <span style="opacity:0.7;">[${x.source}]</span>：<b>${x.count}</b></li>`;
    }).join('');

    const domWarn = domNodes > 15000 ? ' 🔴过高' : (domNodes > 8000 ? ' ⚠️偏高' : ' ✅健康');
    const windowNote = env.isTauri ? '（当前窗口）' : '';

    box.innerHTML = [
        `<div>页面总 DOM 节点：<b>${domNodes}</b>${domWarn}</div>`,
        `<div>已挂载楼层：<b>${renderedMes}</b> 楼 ｜ 活动 iframe：<b>${activeIframes}</b> ｜ 已收起：<b>${collapsedIframes}</b></div>`,
        `<div>载入楼层${windowNote}：<b>${chatArr.length}</b> 楼 ｜ 隐藏 Swipe：<b>${hiddenSwipes}</b> 条</div>`,
        extHtml ? `<div class="tt-pb-section-title">🔌 单个拓展/浮层 DOM 排行 Top 8</div><ul class="tt-pb-top-list">${extHtml}</ul>` : '',
    ].join('');
}

async function cleanHiddenSwipes(btnEl) {
    const ctx = getContextSafe();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
        if (window.toastr) window.toastr.info('当前没有可清理的聊天记录。');
        return;
    }

    const cfg = getSettings();
    const endIndex = cfg.keepLastSwipeOnClean ? ctx.chat.length - 1 : ctx.chat.length;
    let count = 0;
    for (let i = 0; i < endIndex; i++) {
        const msg = ctx.chat[i];
        if (msg && Array.isArray(msg.swipes) && msg.swipes.length > 1) {
            count += (msg.swipes.length - 1);
        }
    }

    if (count === 0) {
        if (window.toastr) window.toastr.info('当前窗口没有多余的隐藏 Swipe 分支。');
        return;
    }

    if (!pendingSwipeConfirm) {
        pendingSwipeConfirm = true;
        if (btnEl) btnEl.textContent = `⚠️ 再点一次确认 (${count}条)`;
        if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
        pendingSwipeTimer = setTimeout(() => {
            pendingSwipeConfirm = false;
            if (btnEl) btnEl.textContent = '🧹 清理隐藏 Swipe 分支';
        }, 5000);
        return;
    }

    pendingSwipeConfirm = false;
    if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
    if (btnEl) btnEl.textContent = '🧹 清理隐藏 Swipe 分支';

    for (let i = 0; i < endIndex; i++) {
        const msg = ctx.chat[i];
        if (!msg || !Array.isArray(msg.swipes) || msg.swipes.length <= 1) continue;

        const idx = Number.isInteger(msg.swipe_id) ? msg.swipe_id : 0;
        const activeText = msg.swipes[idx] !== undefined ? msg.swipes[idx] : msg.mes;
        msg.swipes = [activeText];
        msg.swipe_id = 0;

        if (Array.isArray(msg.swipe_info) && msg.swipe_info.length > 1) {
            msg.swipe_info = [msg.swipe_info[idx] || {}];
        }
    }

    if (typeof ctx.saveChatConditional === 'function') {
        await ctx.saveChatConditional();
    }
    refreshStatsUI();
    if (window.toastr) {
        window.toastr.success(`已清理 ${count} 条隐藏分支并保存！`);
    }
}

// ----------------------------------------------------------------------------
// 设置面板 UI 构建
// ----------------------------------------------------------------------------
function buildSettingsPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const container = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings');
    if (!container) return;

    const cfg = getSettings();
    const env = detectEnv();
    const hostLabel = env.isTauri
        ? (env.isBoundedSurface ? 'TauriTavern (有界虚拟化)' : 'TauriTavern (标准模式)')
        : '非 TauriTavern 环境';
    const osLabel = env.isIOS ? 'iOS WKWebView' : (env.isAndroid ? 'Android' : 'Desktop/Web');

    const html = `
<div id="${PANEL_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>🪶 TT 专属轻量性能助手 v1.1</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="tt-pb-settings-group">
            <div class="tt-pb-env-badge">
                <span>运行环境：<b>${hostLabel}</b> ｜ <b>${osLabel}</b></span>
                <span style="opacity:0.85;">✨ 零美化主题篡改 · 零键盘干预 · 零滚动回流</span>
            </div>

            <label class="checkbox_label">
                <input id="tt_pb_enabled" type="checkbox" ${cfg.enabled ? 'checked' : ''} />
                <span>启用 TT 轻量助手总开关</span>
            </label>

            <label class="checkbox_label">
                <input id="tt_pb_drawer_fast" type="checkbox" ${cfg.drawerInstantScroll ? 'checked' : ''} />
                <span>⚡ 全顶栏抽屉首滑秒响（消除打开抽屉第一下滑动的卡顿延迟）</span>
            </label>
            <div class="tt-pb-hint">覆盖预设/API/A格式化/世界书/美化/背景/拓展/人设/角色库，不改动任何主题样式与字体。</div>

            <label class="checkbox_label">
                <input id="tt_pb_collapse_iframes" type="checkbox" ${cfg.collapseOldIframes ? 'checked' : ''} />
                <span>自动无损收起旧角色楼层内嵌网页 (iframe)</span>
            </label>
            <div class="tt-pb-hint">仅收起旧楼 iframe 省 iOS 内存与主线程，绝不触碰纯 HTML 状态栏和美化主题样式。</div>

            <div class="tt-pb-row">
                <label for="tt_pb_keep_recent_char">保留最新完整「角色楼层(A)」数：</label>
                <input id="tt_pb_keep_recent_char" class="text_pole" type="number" min="0" max="20" style="width:72px;" value="${cfg.keepRecentCharCount}" />
            </div>

            <label class="checkbox_label">
                <input id="tt_pb_bg_media" type="checkbox" ${cfg.pauseMediaInBackground ? 'checked' : ''} />
                <span>切后台自动暂停页面音视频（防后台耗电）</span>
            </label>

            <hr />

            <div class="tt-pb-scope-bar">
                <span><b>正则体检范围：</b></span>
                <label class="checkbox_label"><input id="tt_pb_audit_global" type="checkbox" ${cfg.auditGlobalRegex ? 'checked' : ''} /><span>全局</span></label>
                <label class="checkbox_label"><input id="tt_pb_audit_preset" type="checkbox" ${cfg.auditPresetRegex ? 'checked' : ''} /><span>预设</span></label>
                <label class="checkbox_label"><input id="tt_pb_audit_scoped" type="checkbox" ${cfg.auditScopedRegex ? 'checked' : ''} /><span>局部</span></label>
            </div>

            <div id="tt_pb_stats_box" class="tt-pb-stats-card">平时零后台开销，点击下方「🔄 刷新诊断」按需查看 DOM 体检。</div>
            <div id="tt_pb_regex_audit_box" class="tt-pb-regex-audit-box"></div>

            <label class="checkbox_label">
                <input id="tt_pb_keep_last_swipe" type="checkbox" ${cfg.keepLastSwipeOnClean ? 'checked' : ''} />
                <span>清理 Swipe 时保留最新 1 楼的分支</span>
            </label>

            <div class="tt-pb-btn-grid">
                <button id="tt_pb_btn_refresh" type="button" class="tt-pb-action-btn">🔄 刷新诊断</button>
                <button id="tt_pb_btn_regex_audit" type="button" class="tt-pb-action-btn">🔎 双向体检正则</button>
                <button id="tt_pb_btn_rescan" type="button" class="tt-pb-action-btn">⚡ 收起旧楼 iframe</button>
                <button id="tt_pb_btn_expand_all" type="button" class="tt-pb-action-btn">📂 全部展开</button>
                <button id="tt_pb_btn_clean_swipes" type="button" class="tt-pb-action-btn tt-pb-span-2">🧹 清理隐藏 Swipe 分支</button>
            </div>
        </div>
    </div>
</div>`;

    container.insertAdjacentHTML('beforeend', html);

    const bindCheckbox = (id, key, afterFn) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            const c = getSettings();
            c[key] = el.checked;
            saveSettings();
            if (afterFn) afterFn();
        });
    };

    const bindNumber = (id, key, min, max, afterFn) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            const c = getSettings();
            let val = parseInt(el.value, 10);
            if (Number.isNaN(val)) val = DEFAULT_SETTINGS[key];
            val = Math.min(max, Math.max(min, val));
            el.value = String(val);
            c[key] = val;
            saveSettings();
            if (afterFn) afterFn();
        });
    };

    bindCheckbox('tt_pb_enabled', 'enabled', () => { applyBodyClasses(); scheduleScan(50); });
    bindCheckbox('tt_pb_drawer_fast', 'drawerInstantScroll', applyBodyClasses);
    bindCheckbox('tt_pb_collapse_iframes', 'collapseOldIframes', () => scheduleScan(50));
    bindCheckbox('tt_pb_bg_media', 'pauseMediaInBackground');
    bindCheckbox('tt_pb_keep_last_swipe', 'keepLastSwipeOnClean');
    bindCheckbox('tt_pb_audit_global', 'auditGlobalRegex');
    bindCheckbox('tt_pb_audit_preset', 'auditPresetRegex');
    bindCheckbox('tt_pb_audit_scoped', 'auditScopedRegex');

    bindNumber('tt_pb_keep_recent_char', 'keepRecentCharCount', 0, 20, () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });

    document.getElementById('tt_pb_btn_refresh')?.addEventListener('click', refreshStatsUI);
    document.getElementById('tt_pb_btn_regex_audit')?.addEventListener('click', runRegexAudit);
    document.getElementById('tt_pb_btn_rescan')?.addEventListener('click', () => {
        removeRecollapseBars(document.getElementById('chat') || document);
        document.querySelectorAll('#chat iframe[data-tt-pb-expanded]').forEach((el) => {
            delete el.dataset.ttPbExpanded;
        });
        scanOldMessagesIframes();
    });
    document.getElementById('tt_pb_btn_expand_all')?.addEventListener('click', () => {
        restoreAllCollapsed();
    });
    const cleanBtn = document.getElementById('tt_pb_btn_clean_swipes');
    cleanBtn?.addEventListener('click', () => cleanHiddenSwipes(cleanBtn));
}

// ----------------------------------------------------------------------------
// 初始化入口（适配 TauriTavern 2.3.0 & 2.5.1）
// ----------------------------------------------------------------------------
async function init() {
    if (isInitialized) return;

    const ttReady = window.__TAURITAVERN__?.ready || window.__TAURITAVERN_MAIN_READY__;
    if (ttReady && typeof ttReady.then === 'function') {
        try {
            await ttReady;
        } catch (_) {}
    }

    const ctx = getContextSafe();
    if (!ctx) return;
    isInitialized = true;

    const env = detectEnv();
    applyBodyClasses();
    buildSettingsPanel();

    const { eventSource, event_types } = ctx;
    if (eventSource && event_types) {
        if (!env.isBoundedSurface) {
            const scanEvents = [
                event_types.CHAT_CHANGED,
                event_types.CHAT_LOADED,
                event_types.CHARACTER_MESSAGE_RENDERED,
                event_types.MORE_MESSAGES_LOADED,
                event_types.MESSAGE_SWIPED,
            ].filter(Boolean);

            for (const ev of scanEvents) {
                eventSource.on(ev, () => {
                    if (ev === event_types.CHAT_CHANGED || ev === event_types.CHAT_LOADED) {
                        resetGenerationState();
                    }
                    scheduleScan(300);
                });
            }
        } else if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, resetGenerationState);
        }

        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED, onGenerationStart);
        }
        if (event_types.GENERATION_ENDED) {
            eventSource.on(event_types.GENERATION_ENDED, onGenerationEnd);
        }
        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, onGenerationEnd);
        }
    }

    document.addEventListener('visibilitychange', onVisibilityChange);

    if (!env.isBoundedSurface) {
        scheduleScan(700);
    }

    console.log(`[TT-Perf-Booster] v1.1.0 已加载 (Tauri=${env.isTauri}, Bounded=${env.isBoundedSurface}, iOS=${env.isIOS})`);
}

function bootstrap() {
    if (getContextSafe()) {
        init();
        return;
    }
    if (window.jQuery) {
        window.jQuery(() => init());
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => init(), { once: true });
    } else {
        setTimeout(() => init(), 300);
    }
}

bootstrap();
