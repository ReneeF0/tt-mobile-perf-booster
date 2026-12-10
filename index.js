const MODULE_NAME = 'tt_perf_booster';
const PANEL_ID = 'tt_pb_settings_panel';

// ----------------------------------------------------------------------------
// 开机级轻量 setInterval 登记器（平时零开销，仅在 3 秒发热体检时统计耗时）
// ----------------------------------------------------------------------------
const SELF_SCRIPT_URL = (() => {
    try { return new URL(import.meta.url).pathname; } catch (_) { return ''; }
})();
const trackedIntervals = new Map();
let isHeatScanning = false;

function extractEarlyCaller(stackStr) {
    if (!stackStr || typeof stackStr !== 'string') return null;
    const lines = stackStr.split('\n');
    const frames = [];
    for (let i = 0; i < lines.length && frames.length < 2; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (
            (SELF_SCRIPT_URL && line.includes(SELF_SCRIPT_URL))
            || line.includes('perf-booster')
            || line.includes('perf_booster')
            || line.includes('__ttPbTrace')
            || line.includes('recordNoopBlock')
            || line.includes('extractEarlyCaller')
            || line.includes('extractCallerFromStack')
            || line.includes('recordCaller')
        ) {
            continue;
        }
        if (/jquery[^/\s]*\.js/i.test(line)) continue;
        const urlMatch = line.match(/(?:https?:\/\/[^/\s)]+|tauri:\/\/[^/\s)]+|capacitor:\/\/[^/\s)]+)(\/[^\s):]+:\d+)/i);
        if (urlMatch) {
            const segs = urlMatch[1].split('/').filter(Boolean);
            const shortPath = segs.length > 3 ? segs.slice(-3).join('/') : segs.join('/');
            frames.push(shortPath.slice(0, 56));
            continue;
        }
        const fnMatch = line.match(/^([^@\s]+)@/);
        if (fnMatch && fnMatch[1] && !['global code', 'eval code', 'setAttribute', 'toggleAttribute', 'add', 'remove', 'toggle', 'appendChild', 'insertBefore', 'set', 'get', 'setInterval', 'setTimeout', 'requestAnimationFrame'].includes(fnMatch[1])) {
            frames.push(`fn:${fnMatch[1].slice(0, 38)}`);
            continue;
        }
        if (line.includes('eval') || line.includes('blob:') || line.includes('Function')) {
            frames.push(line.slice(0, 48));
        }
    }
    return frames.length > 0 ? frames.join(' ← ') : null;
}

(function installBootIntervalTracker() {
    if (window.__ttPbIntervalTrackerInstalled) return;
    window.__ttPbIntervalTrackerInstalled = true;
    try {
        const origSetInt = window.setInterval;
        const origClrInt = window.clearInterval;
        if (typeof origSetInt !== 'function') return;

        window.setInterval = function __ttPbTraceSetInt(fn, delay, ...rest) {
            if (typeof fn !== 'function') {
                return origSetInt.call(this, fn, delay, ...rest);
            }
            let src = null;
            try { src = extractEarlyCaller(new Error().stack); } catch (_) {}
            const meta = {
                src: src || (fn.name ? `fn:${fn.name}` : '匿名setInterval'),
                delay: Number(delay) || 0,
                hits: 0,
                totalMs: 0,
                maxMs: 0,
            };
            const wrapped = function (...a) {
                if (!isHeatScanning) {
                    return fn.apply(this, a);
                }
                const t0 = performance.now();
                try {
                    return fn.apply(this, a);
                } finally {
                    const dt = performance.now() - t0;
                    meta.hits++;
                    meta.totalMs += dt;
                    if (dt > meta.maxMs) meta.maxMs = dt;
                }
            };
            const id = origSetInt.call(this, wrapped, delay, ...rest);
            trackedIntervals.set(id, meta);
            return id;
        };

        window.clearInterval = function __ttPbTraceClrInt(id) {
            trackedIntervals.delete(id);
            return origClrInt.call(this, id);
        };
    } catch (_) {}
})();



const DEFAULT_SETTINGS = {
    enabled: true,
    drawerInstantScroll: true,
    noopDomGuard: true,
    gentleGpuCool: false,
    collapseOldIframes: true,
    collapseOldHtml: true,
    keepRecentCharCount: 1,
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
    document.body.classList.toggle('tt-pb-gpu-cool', active && !!cfg.gentleGpuCool);
    syncNoopGuardState();
}

// ----------------------------------------------------------------------------
// 模块 0：通用防插件空转拦截（拦截第三方脚本重复写入相同 DOM 属性，阻断死循环）
// ----------------------------------------------------------------------------
let noopGuardInstalled = false;
let noopGuardActive = false;
let noopBlockedTotal = 0;
let onNoopBlockedTrace = null;


const NOOP_GUARD_SKIP_ATTRS = new Set([
    'src', 'srcdoc', 'href', 'value', 'checked', 'selected', 'open', 'style',
]);

function recordNoopBlock(tag) {
    noopBlockedTotal++;
    if (typeof onNoopBlockedTrace === 'function') {
        try { onNoopBlockedTrace(tag); } catch (_) {}
    }
}

function installNoopDomGuard() {
    if (noopGuardInstalled) return;
    noopGuardInstalled = true;

    try {
        const origSetAttr = Element.prototype.setAttribute;
        if (typeof origSetAttr === 'function') {
            Element.prototype.setAttribute = function (name, value) {
                if (noopGuardActive && typeof name === 'string') {
                    const lower = name.toLowerCase();
                    if (!NOOP_GUARD_SKIP_ATTRS.has(lower)) {
                        const strVal = String(value);
                        if (this.hasAttribute(name) && this.getAttribute(name) === strVal) {
                            recordNoopBlock(`拦截setAttr:${name}`);
                            return;
                        }
                    }
                }
                return origSetAttr.call(this, name, value);
            };
        }
    } catch (_) {}

    try {
        const origToggleAttr = Element.prototype.toggleAttribute;
        if (typeof origToggleAttr === 'function') {
            Element.prototype.toggleAttribute = function (name, force) {
                if (noopGuardActive && force !== undefined && typeof name === 'string') {
                    const lower = name.toLowerCase();
                    if (!NOOP_GUARD_SKIP_ATTRS.has(lower)) {
                        const has = this.hasAttribute(name);
                        if (Boolean(force) === has) {
                            recordNoopBlock(`拦截toggleAttr:${name}`);
                            return has;
                        }
                    }
                }
                return origToggleAttr.apply(this, arguments);
            };
        }
    } catch (_) {}

    const guardProp = (proto, prop, normalize) => {
        try {
            const desc = Object.getOwnPropertyDescriptor(proto, prop);
            if (!desc || !desc.configurable || typeof desc.get !== 'function' || typeof desc.set !== 'function') return;
            Object.defineProperty(proto, prop, {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get,
                set(val) {
                    if (noopGuardActive) {
                        try {
                            if (normalize(val) === desc.get.call(this)) {
                                recordNoopBlock(`拦截prop:${prop}`);
                                return;
                            }
                        } catch (_) {}
                    }
                    desc.set.call(this, val);
                },
            });
        } catch (_) {}
    };

    guardProp(HTMLElement.prototype, 'hidden', (v) => Boolean(v));
    guardProp(HTMLElement.prototype, 'title', (v) => (v == null ? '' : String(v)));
    guardProp(HTMLElement.prototype, 'tabIndex', (v) => Number(v));
    guardProp(Element.prototype, 'className', (v) => (v == null ? '' : String(v)));

    try {
        const origAdd = DOMTokenList.prototype.add;
        if (typeof origAdd === 'function') {
            DOMTokenList.prototype.add = function (...tokens) {
                if (noopGuardActive && tokens.length > 0) {
                    let allHave = true;
                    for (let i = 0; i < tokens.length; i++) {
                        if (!this.contains(tokens[i])) {
                            allHave = false;
                            break;
                        }
                    }
                    if (allHave) {
                        recordNoopBlock('拦截classAdd');
                        return;
                    }
                }
                return origAdd.apply(this, tokens);
            };
        }
        const origRemove = DOMTokenList.prototype.remove;
        if (typeof origRemove === 'function') {
            DOMTokenList.prototype.remove = function (...tokens) {
                if (noopGuardActive && tokens.length > 0) {
                    let anyHas = false;
                    for (let i = 0; i < tokens.length; i++) {
                        if (this.contains(tokens[i])) {
                            anyHas = true;
                            break;
                        }
                    }
                    if (!anyHas) {
                        recordNoopBlock('拦截classRem');
                        return;
                    }
                }
                return origRemove.apply(this, tokens);
            };
        }
    } catch (_) {}
}

function syncNoopGuardState() {
    const cfg = getSettings();
    const shouldRun = Boolean(cfg.enabled && cfg.noopDomGuard);
    if (shouldRun && !noopGuardInstalled) {
        installNoopDomGuard();
    }
    noopGuardActive = shouldRun;
}



// ----------------------------------------------------------------------------
// 模块 A：极轻量旧角色楼层无损收起（iframe 零高度 + 纯 HTML 浅层识别秒开，零同步回流）
// ----------------------------------------------------------------------------
function removeRecollapseBars(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll('.tt-pb-recollapse-bar').forEach((bar) => bar.remove());
}

function isThirdPartyPlaceholder(el) {
    if (!el || el.nodeType !== 1) return false;
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    const id = (el.id || '').toLowerCase();
    return cls.includes('cocktail')
        || cls.includes('baibai')
        || cls.includes('st-mate')
        || cls.includes('placeholder')
        || id.includes('cocktail')
        || id.includes('baibai');
}

function wakeUpIframeOnExpand(iframe) {
    if (!iframe || !iframe.isConnected) return;
    try {
        if (iframe.contentWindow) {
            iframe.contentWindow.dispatchEvent(new Event('resize'));
        }
    } catch (_) {}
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

function createRecollapseBar(el, mode = 'iframe') {
    const isIframe = mode === 'iframe';
    const bar = document.createElement('div');
    bar.className = 'tt-pb-recollapse-bar';
    bar.setAttribute('role', 'button');
    bar.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'tt-pb-collapsed-label';
    label.textContent = isIframe ? '▲ 旧楼内嵌网页 (iframe) 已展开' : '▲ 旧楼状态栏已展开（点击收起）';

    const actions = document.createElement('div');
    actions.className = 'tt-pb-recollapse-actions';

    if (isIframe) {
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.className = 'tt-pb-recollapse-btn';
        reloadBtn.textContent = '🔄 重载';
        reloadBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            reloadIframe(el);
        });
        actions.appendChild(reloadBtn);
    }

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'tt-pb-recollapse-btn';
    collapseBtn.textContent = '收起';

    const collapseBack = (e) => {
        e.preventDefault();
        e.stopPropagation();
        delete el.dataset.ttPbExpanded;
        bar.remove();
        collapseTargetElement(el, mode);
    };
    collapseBtn.addEventListener('click', collapseBack);
    bar.addEventListener('click', collapseBack);

    actions.appendChild(collapseBtn);
    bar.appendChild(label);
    bar.appendChild(actions);
    return bar;
}

function createPlaceholder(el, mode = 'iframe') {
    const isIframe = mode === 'iframe';
    const box = document.createElement('div');
    box.className = 'tt-pb-collapsed-box';
    box.setAttribute('role', 'button');
    box.setAttribute('tabindex', '0');

    const label = document.createElement('span');
    label.className = 'tt-pb-collapsed-label';
    label.textContent = isIframe
        ? '⚡ 已收起旧楼内嵌网页 (iframe，点击展开)'
        : '⚡ 已无损隐藏旧楼状态栏（点击秒开）';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tt-pb-collapsed-btn';
    btn.textContent = '展开';

    box.appendChild(label);
    box.appendChild(btn);

    const expand = (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.dataset.ttPbExpanded = '1';
        restorePlaceholder(box, true);
    };
    box.addEventListener('click', expand);

    storedIframes.set(box, { el, mode });
    return box;
}

function collapseTargetElement(el, mode = 'iframe') {
    if (!el || !el.isConnected || !el.parentNode) return;
    if (el.dataset.ttPbHidden === '1' || el.dataset.ttPbExpanded === '1') return;

    // 关键性能优化：绝不调用 getBoundingClientRect() 或全子树节点统计，零同步回流
    const placeholder = createPlaceholder(el, mode);
    if (mode === 'iframe') {
        el.classList.add('tt-pb-iframe-collapsed');
    } else {
        el.classList.add('tt-pb-html-collapsed');
    }
    el.dataset.ttPbHidden = '1';
    el.parentNode.insertBefore(placeholder, el);
}

function restorePlaceholder(placeholder, addRecollapseBar = false) {
    const entry = storedIframes.get(placeholder);
    if (!entry || !entry.el) return;

    const { el, mode } = entry;
    if (mode === 'iframe') {
        el.classList.remove('tt-pb-iframe-collapsed');
        delete el.dataset.ttPbHidden;
        if (placeholder.parentNode) placeholder.remove();
        storedIframes.delete(placeholder);
        wakeUpIframeOnExpand(el);
    } else {
        el.classList.remove('tt-pb-html-collapsed');
        delete el.dataset.ttPbHidden;
        if (placeholder.parentNode) placeholder.remove();
        storedIframes.delete(placeholder);
    }

    if (addRecollapseBar && el.parentNode) {
        if (el.previousElementSibling?.classList.contains('tt-pb-recollapse-bar')) {
            el.previousElementSibling.remove();
        }
        const bar = createRecollapseBar(el, mode);
        el.parentNode.insertBefore(bar, el);
    }
}

function restoreAllCollapsed(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    removeRecollapseBars(scope);
    const placeholders = scope.querySelectorAll('.tt-pb-collapsed-box');
    placeholders.forEach((ph) => restorePlaceholder(ph, false));
    scope.querySelectorAll('.tt-pb-html-collapsed').forEach((el) => {
        el.classList.remove('tt-pb-html-collapsed');
        delete el.dataset.ttPbHidden;
    });
    scope.querySelectorAll('.tt-pb-iframe-collapsed').forEach((el) => {
        el.classList.remove('tt-pb-iframe-collapsed');
        delete el.dataset.ttPbHidden;
    });
}

// 极速浅层特征判断：仅识别明确的状态栏/重型纯 HTML 块，不做全子树计数，绝不误伤普通正文段落
function isLightweightStatusBlock(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.classList.contains('tt-pb-collapsed-box') || el.classList.contains('tt-pb-recollapse-bar')) return false;
    if (isThirdPartyPlaceholder(el)) return false;
    if (el.dataset && (el.dataset.ttPbExpanded === '1' || el.dataset.ttPbHidden === '1')) return false;

    const tag = el.tagName;
    if (tag === 'P' || tag === 'SPAN' || tag === 'BR' || tag === 'HR' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'IFRAME') {
        return false;
    }
    // 如果内部包含 iframe，交给 iframe 折叠路径处理，避免双重包裹
    if (el.querySelector && el.querySelector('iframe')) return false;

    if (tag === 'DETAILS' || tag === 'TABLE') return true;
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'MAIN' || tag === 'ASIDE' || tag === 'FORM') {
        if (el.querySelector('style, table, svg, details')) return true;
        // 直接子元素较多且不含正文段落，通常为网格/卡片型纯 HTML 状态栏
        if (el.children.length >= 6 && !el.querySelector('p')) return true;
    }
    return false;
}

function collapseContainerBlocks(contentEl, cfg) {
    if (!contentEl) return;

    if (cfg.collapseOldIframes) {
        const iframes = contentEl.querySelectorAll('iframe');
        for (const iframe of iframes) {
            collapseTargetElement(iframe, 'iframe');
        }
    }

    if (cfg.collapseOldHtml) {
        const children = Array.from(contentEl.children);
        for (const child of children) {
            if (!child.isConnected) continue;
            if (child.classList.contains('tt-pb-collapsed-box') || child.classList.contains('tt-pb-recollapse-bar')) continue;
            if (isThirdPartyPlaceholder(child)) continue;

            // 若外层容器同时包了正文 <p> 和状态栏子块，只折叠非 <p> 的状态栏子块
            if ((child.tagName === 'DIV' || child.tagName === 'SECTION') && child.children.length >= 2 && child.querySelector('p')) {
                const subChildren = Array.from(child.children);
                let foldedChild = false;
                for (const sub of subChildren) {
                    if (!sub.isConnected || sub.tagName === 'P') continue;
                    if (isLightweightStatusBlock(sub)) {
                        collapseTargetElement(sub, 'html');
                        foldedChild = true;
                    }
                }
                if (foldedChild) continue;
            }

            if (isLightweightStatusBlock(child)) {
                collapseTargetElement(child, 'html');
            }
        }
    }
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
function processSingleMessageBlocks(contentEl, mesid) {
    const cfg = getSettings();
    if (!cfg.enabled || (!cfg.collapseOldIframes && !cfg.collapseOldHtml) || !contentEl) return;
    if (isGenerating) return;

    const keepCharCount = Math.max(0, Number(cfg.keepRecentCharCount) || 0);
    const protectedIds = getProtectedCharMesIds(keepCharCount);
    const isProtected = typeof mesid === 'number' && !Number.isNaN(mesid) && protectedIds.has(mesid);

    if (isProtected) {
        restoreAllCollapsed(contentEl);
        return;
    }

    collapseContainerBlocks(contentEl, cfg);
}

function scanOldMessages() {
    const cfg = getSettings();
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    if (!cfg.enabled || (!cfg.collapseOldIframes && !cfg.collapseOldHtml)) {
        restoreAllCollapsed(chatEl);
        return;
    }
    if (isGenerating) return;

    const keepCharCount = Math.max(0, Number(cfg.keepRecentCharCount) || 0);
    const protectedIds = getProtectedCharMesIds(keepCharCount);

    const messages = chatEl.querySelectorAll('.mes');
    for (const mes of messages) {
        const textContainer = mes.querySelector('.mes_text');
        if (!textContainer) continue;

        const isUser = mes.getAttribute('is_user') === 'true';
        const mesid = parseInt(mes.getAttribute('mesid'), 10);
        const isProtected = !isUser && !Number.isNaN(mesid) && protectedIds.has(mesid);

        if (isProtected) {
            restoreAllCollapsed(textContainer);
        } else {
            collapseContainerBlocks(textContainer, cfg);
        }
    }
}

function scheduleScan(delay = 300) {
    if (isGenerating) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
        scanTimer = null;
        scanOldMessages();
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
            id: `${MODULE_NAME}/block-folder`,
            protocolVersion: api.protocolVersion,
            didCommitContent({ content, mesid }) {
                try {
                    processSingleMessageBlocks(content, Number(mesid));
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
// 模块 B：生成态防误折保护（仅延迟旧楼收起，零 CSS 干扰）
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


function parseStRegexExact(findRegexStr, ctx) {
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
            const flags = match[2].replace(/y/g, '');
            return new RegExp(match[1], flags);
        }
        return new RegExp(raw, 'g');
    } catch (_) {
        return null;
    }
}

function runRegexBenchmark() {
    const ctx = getContextSafe();
    const cfg = getSettings();
    const box = document.getElementById('tt_pb_regex_audit_box');
    if (!ctx || !box) return;

    if (!cfg.auditGlobalRegex && !cfg.auditPresetRegex && !cfg.auditScopedRegex) {
        box.classList.add('open');
        box.innerHTML = '<div>请先在上方勾选至少一个正则范围（全局 / 预设 / 局部）。</div>';
        return;
    }

    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
    const sampleTexts = [];
    // 取最近 40 楼作为测速样本，总字符上限约 100KB，避免极端回溯卡死手机
    let totalChars = 0;
    for (let i = chatArr.length - 1; i >= 0 && sampleTexts.length < 40 && totalChars < 100000; i--) {
        const msg = chatArr[i];
        if (!msg || typeof msg.mes !== 'string' || !msg.mes) continue;
        sampleTexts.push(msg.mes);
        totalChars += msg.mes.length;
    }

    if (sampleTexts.length === 0) {
        box.classList.add('open');
        box.innerHTML = '<div>当前未打开聊天记录或聊天为空，请先进入一个聊天再测速。</div>';
        return;
    }

    const allScripts = collectScopedRegexScripts(ctx, cfg);
    const enabledScripts = allScripts.filter((item) => item.script && !item.script.disabled);

    box.classList.add('open');
    if (enabledScripts.length === 0) {
        box.innerHTML = '<div>所选范围内当前没有已开启的正则。</div>';
        return;
    }

    const results = [];
    let grandTotalMs = 0;

    for (const item of enabledScripts) {
        const s = item.script;
        const re = parseStRegexExact(s.findRegex, ctx);
        if (!re) continue;

        let elapsed = 0;
        let hitFloors = 0;
        let aborted = false;

        for (let i = 0; i < sampleTexts.length; i++) {
            const text = sampleTexts[i];
            const t0 = performance.now();
            try {
                if (re.global) re.lastIndex = 0;
                let matched = false;
                text.replace(re, () => {
                    matched = true;
                    return '';
                });
                if (matched) hitFloors++;
            } catch (_) {}
            elapsed += (performance.now() - t0);
            // 单条正则累计超 50ms 提前熔断，防止灾难性回溯锁死页面
            if (elapsed >= 50) {
                aborted = true;
                break;
            }
        }

        grandTotalMs += elapsed;
        results.push({
            id: s.id,
            name: s.scriptName || '(未命名正则)',
            scope: item.scope,
            pattern: s.findRegex || '',
            ms: elapsed,
            hitFloors,
            aborted,
            promptOnly: Boolean(s.promptOnly && !s.markdownOnly),
        });
    }

    results.sort((a, b) => b.ms - a.ms);
    const topSlow = results.slice(0, 15);
    lastAuditUnmatchedEnabled = topSlow;

    const scopeNames = [
        cfg.auditGlobalRegex ? '全局' : null,
        cfg.auditPresetRegex ? '预设' : null,
        cfg.auditScopedRegex ? '局部' : null,
    ].filter(Boolean).join(' + ');

    const rowsHtml = topSlow.map((r, idx) => {
        const badge = r.aborted || r.ms >= 15 ? '🔴' : (r.ms >= 3 ? '🟡' : '🟢');
        const msText = r.aborted ? `>${r.ms.toFixed(1)}ms (疑似回溯)` : `${r.ms.toFixed(2)}ms`;
        const tagText = r.promptOnly ? ' · 仅提示词' : '';
        return `
            <label class="tt-pb-regex-item">
                <input type="checkbox" class="tt-pb-bench-disable-pick" data-idx="${idx}" />
                <div class="tt-pb-regex-meta">
                    <div>${badge} <b>${msText}</b> ｜ [${escapeHtml(r.scope)}] ${escapeHtml(r.name)}</div>
                    <div class="tt-pb-regex-pattern">命中 ${r.hitFloors}/${sampleTexts.length} 楼${tagText} ｜ ${escapeHtml(r.pattern)}</div>
                </div>
            </label>
        `;
    }).join('');

    box.innerHTML = [
        `<div>⏱️ 范围：<b>${scopeNames}</b> ｜ 已开 <b>${enabledScripts.length}</b> 条 ｜ 样本 <b>${sampleTexts.length}</b> 楼</div>`,
        `<div>总耗时：<b>${grandTotalMs.toFixed(2)} ms</b>（按单条耗时从慢到快 Top ${topSlow.length}）</div>`,
        `<div class="tt-pb-hint">🔴 ≥15ms 明显拖慢 ｜ 🟡 ≥3ms 偏慢 ｜ 🟢 &lt;3ms 轻量（勾选想停用的条目再点关闭）</div>`,
        `<div class="tt-pb-regex-list">${rowsHtml}</div>`,
        `<div class="tt-pb-btn-grid">
            <button id="tt_pb_bench_disable_picked" type="button" class="tt-pb-action-btn">关闭所选正则</button>
            <button id="tt_pb_bench_close_box" type="button" class="tt-pb-action-btn">收起测速</button>
        </div>`,
    ].join('');

    document.getElementById('tt_pb_bench_disable_picked')?.addEventListener('click', () => {
        const picks = Array.from(document.querySelectorAll('.tt-pb-bench-disable-pick:checked'));
        if (picks.length === 0) {
            if (window.toastr) window.toastr.info('请先勾选要关闭的慢正则。');
            return;
        }
        let changedCount = 0;
        for (const cb of picks) {
            const idx = parseInt(cb.dataset.idx, 10);
            const item = topSlow[idx];
            if (!item || !item.id) continue;
            const row = document.getElementById(item.id);
            const toggle = row ? row.querySelector('.disable_regex') : null;
            if (toggle && !toggle.checked) {
                toggle.checked = true;
                toggle.dispatchEvent(new Event('input', { bubbles: true }));
                toggle.dispatchEvent(new Event('change', { bubbles: true }));
                changedCount++;
            }
        }
        if (window.toastr) {
            if (changedCount > 0) {
                window.toastr.success(`已关闭 ${changedCount} 条慢正则并同步保存！`);
            } else {
                window.toastr.info('未找到对应的正则开关（请先点开一次原生正则面板再试）。');
            }
        }
        runRegexBenchmark();
    });

    document.getElementById('tt_pb_bench_close_box')?.addEventListener('click', () => {
        box.classList.remove('open');
    });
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
    const collapsedCount = document.querySelectorAll('#chat .tt-pb-collapsed-box').length;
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
        `<div>已挂载楼层：<b>${renderedMes}</b> 楼 ｜ 活动 iframe：<b>${activeIframes}</b> ｜ 已收起：<b>${collapsedCount}</b></div>`,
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
            if (btnEl) btnEl.textContent = '清理隐藏分支';
        }, 5000);
        return;
    }

    pendingSwipeConfirm = false;
    if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
    if (btnEl) btnEl.textContent = '清理隐藏分支';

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
// 模块 E：3 秒发热与后台空转体检（含精准调用栈溯源，仅点击时运行 3 秒，平时零开销）
// ----------------------------------------------------------------------------


function describeExactTarget(rec) {
    const node = rec.target;
    const el = node && node.nodeType === 1 ? node : node?.parentElement;
    if (!el) return null;
    if (el.closest && el.closest(`#${PANEL_ID}`)) return null;

    let what;
    if (rec.type === 'attributes') {
        const attr = rec.attributeName || '?';
        const oldV = rec.oldValue == null ? '∅' : String(rec.oldValue).slice(0, 22);
        const newV = el.getAttribute(attr);
        const newStr = newV == null ? '∅' : String(newV).slice(0, 22);
        what = oldV === newStr
            ? `[同值重写:${attr}]`
            : `[改:${attr} ${oldV}→${newStr}]`;
    } else if (rec.type === 'characterData') {
        what = '[改文字]';
    } else {
        what = '[增删节点]';
    }

    const extCard = el.closest?.('#extensions_settings > *, #extensions_settings2 > *');
    if (extCard) {
        return `拓展(${extractExtensionLabel(extCard)}) -> ${describeEl(el)} ${what}`;
    }

    const mes = el.closest?.('#chat .mes');
    if (mes) {
        const mid = mes.getAttribute('mesid') || '?';
        return `#${mid}楼 -> ${describeEl(el)} ${what}`;
    }

    let zone = '';
    if (el.closest?.('#top-settings-holder')) zone = '顶栏';
    else if (el.closest?.('#sheld')) zone = '主区';
    const selfDesc = describeEl(el);
    return zone ? `${zone} -> ${selfDesc} ${what}` : `${selfDesc} ${what}`;
}

function extractCallerFromStack(stackStr) {
    if (!stackStr || typeof stackStr !== 'string') return null;
    const lines = stackStr.split('\n');
    const frames = [];
    for (let i = 0; i < lines.length && frames.length < 2; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        // 严格跳过本助手自身文件（无论文件夹名是 tt-perf-booster 还是 tt-mobile-perf-booster）
        if (
            (SELF_SCRIPT_URL && line.includes(SELF_SCRIPT_URL))
            || line.includes('perf-booster')
            || line.includes('perf_booster')
            || line.includes('__ttPbTrace')
            || line.includes('recordNoopBlock')
            || line.includes('extractCallerFromStack')
            || line.includes('recordCaller')
        ) {
            continue;
        }
        // 跳过纯 jQuery 底层转发帧，继续往上找真正调用 jQuery 的业务脚本
        if (/jquery[^/\s]*\.js/i.test(line)) {
            continue;
        }
        const urlMatch = line.match(/(?:https?:\/\/[^/\s)]+|tauri:\/\/[^/\s)]+|capacitor:\/\/[^/\s)]+)(\/[^\s):]+:\d+)/i);
        if (urlMatch) {
            const segs = urlMatch[1].split('/').filter(Boolean);
            const shortPath = segs.length > 3 ? segs.slice(-3).join('/') : segs.join('/');
            frames.push(shortPath.slice(0, 56));
            continue;
        }
        const fnMatch = line.match(/^([^@\s]+)@/);
        if (fnMatch && fnMatch[1] && !['global code', 'eval code', 'setAttribute', 'toggleAttribute', 'add', 'remove', 'toggle', 'appendChild', 'insertBefore', 'set', 'get'].includes(fnMatch[1])) {
            frames.push(`fn:${fnMatch[1].slice(0, 38)}`);
            continue;
        }
        if (line.includes('eval') || line.includes('blob:') || line.includes('Function')) {
            frames.push(line.slice(0, 48));
        }
    }
    return frames.length > 0 ? frames.join(' ← ') : null;
}

function summarizeActiveIframes() {
    const list = Array.from(document.querySelectorAll('iframe:not(.tt-pb-iframe-collapsed)'));
    const counts = new Map();
    for (const f of list) {
        let loc = '页面外部/全局脚本';
        if (f.closest?.('#chat')) {
            const mes = f.closest('.mes');
            loc = mes ? `聊天#${mes.getAttribute('mesid') || '?'}楼` : '聊天区';
        } else if (f.closest?.('#top-settings-holder')) {
            loc = '顶栏抽屉';
        }
        const idHint = f.id ? `#${f.id.slice(0, 20)}` : (f.className && typeof f.className === 'string' && f.className.trim() ? `.${f.className.trim().split(/\s+/)[0].slice(0, 20)}` : (f.name ? `[name=${f.name.slice(0, 18)}]` : '匿名iframe'));
        const key = `${loc} (${idHint})`;
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return {
        total: list.length,
        top: Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6),
    };
}

function pauseInfiniteAnimationsOnce() {
    let paused = 0;
    try {
        if (typeof document.getAnimations === 'function') {
            for (const a of document.getAnimations()) {
                if (a.playState !== 'running') continue;
                const timing = a.effect?.getComputedTiming?.();
                if (timing && timing.iterations === Infinity) {
                    a.pause();
                    paused++;
                }
            }
        }
    } catch (_) {}
    if (window.toastr) {
        if (paused > 0) {
            window.toastr.success(`已暂停当前 ${paused} 个无限循环动画（不影响折叠栏展开）。`);
        } else {
            window.toastr.info('当前没有正在运行的无限循环动画。');
        }
    }
}

function runHeatDiagnostics(btnEl) {
    const box = document.getElementById('tt_pb_regex_audit_box');
    if (!box) return;
    if (isHeatScanning) {
        if (window.toastr) window.toastr.info('正在进行 3 秒发热体检，请稍候...');
        return;
    }

    isHeatScanning = true;
    const origBtnText = btnEl ? btnEl.textContent : '3秒发热与空转体检';
    if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = '检测中 (3s)...';
    }

    box.classList.add('open');
    box.innerHTML = '<div>🌡️ <b>正在静默体检与堆栈溯源 3 秒，请勿触碰屏幕...</b></div><div class="tt-pb-hint">正在追踪：DOM 变动前后的值变化、触发改动的具体 JS 源文件名、帧率与活动 iframe。</div>';

    const DURATION_MS = 3000;
    const startTime = performance.now();

    const blockedStart = noopBlockedTotal;
    let resStartCount = 0;
    try {
        resStartCount = performance.getEntriesByType('resource').length;
    } catch (_) {}

    // 临时 3 秒调用栈采样（最多采样 80 次，零卡顿，3 秒后立刻还原）
    const callerHits = new Map();
    let sampleCount = 0;
    let lastSampleTs = 0;
    const recordCaller = (tag) => {
        if (sampleCount >= 80) return;
        const now = performance.now();
        if (now - lastSampleTs < 18) return;
        lastSampleTs = now;
        sampleCount++;
        try {
            const caller = extractCallerFromStack(new Error().stack) || '匿名脚本/iframe沙盒';
            const k = `${caller} (${tag})`;
            callerHits.set(k, (callerHits.get(k) || 0) + 1);
        } catch (_) {}
    };

    for (const meta of trackedIntervals.values()) {
        meta.hits = 0;
        meta.totalMs = 0;
        meta.maxMs = 0;
    }
    const slowTasks = [];
    const slowRafs = [];
    const ipcHits = new Map();
    let ipcTotal = 0;
    onNoopBlockedTrace = (tag) => {
        if (isHeatScanning) recordCaller(tag);
    };

    const origSetAttrNow = Element.prototype.setAttribute;
    const origClassAddNow = DOMTokenList.prototype.add;
    const origClassRemoveNow = DOMTokenList.prototype.remove;
    const origAppendNow = Node.prototype.appendChild;
    const origSetTimeoutNow = window.setTimeout;
    const origRafNow = window.requestAnimationFrame;
    const tauriInt = window.__TAURI_INTERNALS__;
    const origTauriInvoke = tauriInt && typeof tauriInt.invoke === 'function' ? tauriInt.invoke : null;

    try {
        Element.prototype.setAttribute = function __ttPbTraceSetAttr(name, value) {
            if (isHeatScanning && (!this.closest || !this.closest(`#${PANEL_ID}`))) {
                recordCaller(`setAttr:${name}`);
            }
            return origSetAttrNow.call(this, name, value);
        };
        DOMTokenList.prototype.add = function __ttPbTraceAdd(...args) {
            if (isHeatScanning) recordCaller('classAdd');
            return origClassAddNow.apply(this, args);
        };
        DOMTokenList.prototype.remove = function __ttPbTraceRem(...args) {
            if (isHeatScanning) recordCaller('classRem');
            return origClassRemoveNow.apply(this, args);
        };
        Node.prototype.appendChild = function __ttPbTraceAppend(child) {
            if (isHeatScanning && (!this.closest || !this.closest(`#${PANEL_ID}`))) {
                recordCaller('appendChild');
            }
            return origAppendNow.call(this, child);
        };
        window.setTimeout = function __ttPbTraceTimeout(fn, delay, ...rest) {
            if (isHeatScanning && typeof fn === 'function' && slowTasks.length < 40) {
                const regCaller = extractCallerFromStack(new Error().stack) || (fn.name ? `fn:${fn.name}` : '匿名定时任务');
                const wrapped = function (...a) {
                    const t0 = performance.now();
                    try {
                        return fn.apply(this, a);
                    } finally {
                        const dt = performance.now() - t0;
                        if (dt >= 15) {
                            slowTasks.push({ src: regCaller, ms: dt, delay: Number(delay) || 0 });
                        }
                    }
                };
                return origSetTimeoutNow.call(this, wrapped, delay, ...rest);
            }
            return origSetTimeoutNow.call(this, fn, delay, ...rest);
        };
        if (typeof origRafNow === 'function') {
            window.requestAnimationFrame = function __ttPbTraceRaf(fn) {
                if (isHeatScanning && typeof fn === 'function' && slowRafs.length < 40) {
                    const regCaller = extractCallerFromStack(new Error().stack) || (fn.name ? `fn:${fn.name}` : '匿名rAF');
                    const wrapped = function (ts) {
                        const t0 = performance.now();
                        try {
                            return fn(ts);
                        } finally {
                            const dt = performance.now() - t0;
                            if (dt >= 15) {
                                slowRafs.push({ src: regCaller, ms: dt });
                            }
                        }
                    };
                    return origRafNow.call(this, wrapped);
                }
                return origRafNow.call(this, fn);
            };
        }
        if (origTauriInvoke) {
            tauriInt.invoke = function __ttPbTraceInvoke(cmd, args, options) {
                if (isHeatScanning) {
                    ipcTotal++;
                    const k = String(cmd || 'unknown');
                    ipcHits.set(k, (ipcHits.get(k) || 0) + 1);
                }
                return origTauriInvoke.call(this, cmd, args, options);
            };
        }
    } catch (_) {}

    let totalMutations = 0;
    const exactHits = new Map();
    const observer = new MutationObserver((records) => {
        for (const rec of records) {
            const label = describeExactTarget(rec);
            if (!label) continue;
            totalMutations++;
            exactHits.set(label, (exactHits.get(label) || 0) + 1);
        }
    });
    try {
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeOldValue: true,
            characterData: true,
        });
    } catch (_) {}

    let frameCount = 0;
    let longFrames = 0;
    let maxFrameGap = 0;
    let lastFrameTime = startTime;
    let rafId = null;

    const tick = (now) => {
        const gap = now - lastFrameTime;
        lastFrameTime = now;
        frameCount++;
        if (gap > maxFrameGap) maxFrameGap = gap;
        if (gap >= 50) longFrames++;
        if (now - startTime < DURATION_MS && isHeatScanning) {
            rafId = origRafNow.call(window, tick);
        }
    };
    rafId = origRafNow.call(window, tick);

    origSetTimeoutNow(() => {
        isHeatScanning = false;
        if (rafId) cancelAnimationFrame(rafId);
        try { observer.disconnect(); } catch (_) {}
        // 立刻还原临时采样钩子
        onNoopBlockedTrace = null;
        try {
            Element.prototype.setAttribute = origSetAttrNow;
            DOMTokenList.prototype.add = origClassAddNow;
            DOMTokenList.prototype.remove = origClassRemoveNow;
            Node.prototype.appendChild = origAppendNow;
            window.setTimeout = origSetTimeoutNow;
            if (typeof origRafNow === 'function') window.requestAnimationFrame = origRafNow;
            if (tauriInt && origTauriInvoke) tauriInt.invoke = origTauriInvoke;
        } catch (_) {}

        if (btnEl) {
            btnEl.disabled = false;
            btnEl.textContent = origBtnText;
        }

        const elapsedSec = Math.max(0.5, (performance.now() - startTime) / 1000);
        const avgFps = Math.round(frameCount / elapsedSec);

        const newReqs = [];
        try {
            const allRes = performance.getEntriesByType('resource');
            for (let i = resStartCount; i < allRes.length; i++) {
                const entry = allRes[i];
                if (!entry || !entry.name) continue;
                try {
                    const u = new URL(entry.name, location.href);
                    newReqs.push(u.pathname);
                } catch (_) {
                    newReqs.push(String(entry.name).slice(0, 60));
                }
            }
        } catch (_) {}

        const reqCounts = new Map();
        for (const p of newReqs) {
            reqCounts.set(p, (reqCounts.get(p) || 0) + 1);
        }
        const topReqs = Array.from(reqCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);

        let runningAnims = 0;
        let infiniteAnims = 0;
        try {
            if (typeof document.getAnimations === 'function') {
                for (const a of document.getAnimations()) {
                    if (a.playState === 'running') {
                        runningAnims++;
                        const timing = a.effect?.getComputedTiming?.();
                        if (timing && timing.iterations === Infinity) {
                            infiniteAnims++;
                        }
                    }
                }
            }
        } catch (_) {}

        const iframeInfo = summarizeActiveIframes();
        const canvases = document.querySelectorAll('canvas').length;
        const topMutators = Array.from(exactHits.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8);
        const topCallers = Array.from(callerHits.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6);

        const slowTaskMap = new Map();
        for (const t of slowTasks) {
            const cur = slowTaskMap.get(t.src) || { count: 0, maxMs: 0 };
            cur.count++;
            if (t.ms > cur.maxMs) cur.maxMs = t.ms;
            slowTaskMap.set(t.src, cur);
        }
        const topSlowTasks = Array.from(slowTaskMap.entries())
            .sort((a, b) => b[1].maxMs - a[1].maxMs)
            .slice(0, 5);

        let verdict = '';
        if (totalMutations >= 30 || newReqs.length >= 4) {
            verdict = '🔴 <b>判定：存在持续 DOM 改写空转</b>（请看下方“调用源头追踪”与“精准 DOM 异动”）。';
        } else if (longFrames >= 5) {
            if (activeIntervals.length === 0 && topSlowTasks.length === 0 && topSlowRafs.length === 0 && ipcTotal === 0) {
                verdict = '🟣 <b>实锤：所有第三方拓展定时任务与前端调用均为空，但仍稳定出现周期性长帧！</b>发热与卡顿源在 <b>TT 2.5.1 核心预启动循环或 iOS WKWebView/Rust 底层</b>（前端拓展无法拦截）。';
            } else {
                verdict = '🟠 <b>判定：DOM 已安静，但主线程存在周期性卡顿长帧</b>（已抓取到下方的 setInterval / Tauri IPC / 慢回调，请直接查看元凶）。';
            }
        } else if (infiniteAnims >= 4 || iframeInfo.total >= 2 || canvases >= 2) {
            verdict = '🟡 <b>判定：存在较高 GPU 持续渲染负载</b>（无限循环动画或活动 iframe 较多，可点下方暂停无限动画或收起旧楼）。';
        } else {
            verdict = '🔵 <b>判定：前端网页十分安静（无空转）</b>。若此时依然秒烫，发热源在 <b>TT 2.5.1 原生层/Rust 后端</b>。';
        }

        const activeIntervals = Array.from(trackedIntervals.values())
            .filter((m) => m.hits > 0)
            .sort((a, b) => (b.totalMs - a.totalMs) || (b.hits - a.hits))
            .slice(0, 6);

        const intervalHtml = activeIntervals.length > 0
            ? `<div class="tt-pb-section-title">⏰ 3秒内活跃的 setInterval (${activeIntervals.length} 个)</div><ul class="tt-pb-top-list">${activeIntervals.map((m) => `<li>${escapeHtml(m.src)} [${m.delay}ms]：<b>${m.hits} 次</b>（总 ${m.totalMs.toFixed(1)}ms / 最长 ${m.maxMs.toFixed(1)}ms）</li>`).join('')}</ul>`
            : '';

        const rafMap = new Map();
        for (const r of slowRafs) {
            const cur = rafMap.get(r.src) || { count: 0, maxMs: 0 };
            cur.count++;
            if (r.ms > cur.maxMs) cur.maxMs = r.ms;
            rafMap.set(r.src, cur);
        }
        const topSlowRafs = Array.from(rafMap.entries()).sort((a, b) => b[1].maxMs - a[1].maxMs).slice(0, 5);
        const rafHtml = topSlowRafs.length > 0
            ? `<div class="tt-pb-section-title">🎞️ 耗时帧回调 rAF (≥15ms)</div><ul class="tt-pb-top-list">${topSlowRafs.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v.count} 次</b>（最长 ${Math.round(v.maxMs)}ms）</li>`).join('')}</ul>`
            : '';

        const topIpc = Array.from(ipcHits.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);
        const ipcHtml = topIpc.length > 0
            ? `<div class="tt-pb-section-title">🦀 3秒内 Tauri Rust 后端调用 (${ipcTotal} 次)</div><ul class="tt-pb-top-list">${topIpc.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v} 次</b></li>`).join('')}</ul>`
            : '';

        const slowTaskHtml = topSlowTasks.length > 0
            ? `<div class="tt-pb-section-title">⏱️ 耗时 setTimeout (≥15ms)</div><ul class="tt-pb-top-list">${topSlowTasks.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v.count} 次</b>（最长 ${Math.round(v.maxMs)}ms）</li>`).join('')}</ul>`
            : '';

        const callerHtml = topCallers.length > 0
            ? `<div class="tt-pb-section-title">🎯 调用源头追踪 Top ${topCallers.length}</div><ul class="tt-pb-top-list">${topCallers.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v} 次</b></li>`).join('')}</ul>`
            : '';

        const mutHtml = topMutators.length > 0
            ? `<div class="tt-pb-section-title">⚡ 3秒内精准 DOM 异动 Top ${topMutators.length}</div><ul class="tt-pb-top-list">${topMutators.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v} 次</b></li>`).join('')}</ul>`
            : '';

        const iframeHtml = iframeInfo.top.length > 0
            ? `<div class="tt-pb-section-title">🪟 活动 iframe 来源 (${iframeInfo.total} 个)</div><ul class="tt-pb-top-list">${iframeInfo.top.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v} 个</b></li>`).join('')}</ul>`
            : '';

        const reqHtml = topReqs.length > 0
            ? `<div class="tt-pb-section-title">🌐 3秒内静默请求 (${newReqs.length} 次)</div><ul class="tt-pb-top-list">${topReqs.map(([k, v]) => `<li>${escapeHtml(k)}：<b>${v} 次</b></li>`).join('')}</ul>`
            : '';

        const actionBtns = [];
        if (infiniteAnims > 0) {
            actionBtns.push(`<button id="tt_pb_heat_pause_anim" type="button" class="tt-pb-action-btn">暂停无限动画 (${infiniteAnims})</button>`);
        }
        actionBtns.push(`<button id="tt_pb_heat_close_box" type="button" class="tt-pb-action-btn${infiniteAnims > 0 ? '' : ' tt-pb-span-2'}">收起体检</button>`);

        box.innerHTML = [
            `<div>🌡️ <b>3 秒静默发热体检结果</b></div>`,
            `<div>${verdict}</div>`,
            `<div class="tt-pb-section-title">📈 核心指标</div>`,
            `<div>主线程帧率：<b>${avgFps} fps</b> ｜ 卡顿长帧：<b>${longFrames}</b> 次（最长 ${Math.round(maxFrameGap)}ms）</div>`,
            `<div>DOM 后台异动：<b>${totalMutations}</b> 次 ｜ 静默请求：<b>${newReqs.length}</b> 次</div>`,
            `<div>已拦截无效空转写入：<b>${noopBlockedTotal - blockedStart}</b> 次（累计 <b>${noopBlockedTotal}</b> 次）</div>`,
            `<div>运行中动画：<b>${runningAnims}</b>（无限循环 <b>${infiniteAnims}</b>）｜ 活动 iframe：<b>${iframeInfo.total}</b> ｜ Canvas：<b>${canvases}</b></div>`,
            intervalHtml,
            ipcHtml,
            rafHtml,
            slowTaskHtml,
            callerHtml,
            mutHtml,
            iframeHtml,
            reqHtml,
            `<div class="tt-pb-btn-grid" style="margin-top:4px;">${actionBtns.join('')}</div>`,
        ].join('');

        document.getElementById('tt_pb_heat_pause_anim')?.addEventListener('click', pauseInfiniteAnimationsOnce);
        document.getElementById('tt_pb_heat_close_box')?.addEventListener('click', () => {
            box.classList.remove('open');
        });
    }, DURATION_MS);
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
    const hostLabel = env.isTauri ? 'TauriTavern' : 'Web';
    const osLabel = env.isIOS ? 'iOS' : (env.isAndroid ? 'Android' : 'Desktop');

    const toggleRow = (id, label, checked) => `
        <label class="tt-pb-item">
            <span class="tt-pb-item-label">${label}</span>
            <span class="tt-pb-switch">
                <input id="${id}" type="checkbox" ${checked ? 'checked' : ''} />
                <span class="tt-pb-slider"></span>
            </span>
        </label>`;

    const html = `
<div id="${PANEL_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>TT 性能助手</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="tt-pb-settings-group">
            <div class="tt-pb-env-bar">
                <span><span class="tt-pb-env-dot"></span><b>${hostLabel}</b> · ${osLabel}</span>
                <span class="tt-pb-env-tag">v1.6.3</span>
            </div>

            <div class="tt-pb-card">
                <div class="tt-pb-card-title">核心优化</div>
                ${toggleRow('tt_pb_enabled', '总开关', cfg.enabled)}
                ${toggleRow('tt_pb_drawer_fast', '顶栏抽屉首滑优化', cfg.drawerInstantScroll)}
                ${toggleRow('tt_pb_noop_guard', '防插件空转拦截', cfg.noopDomGuard)}
                ${toggleRow('tt_pb_gpu_cool', '温和 GPU 降温', cfg.gentleGpuCool)}
                ${toggleRow('tt_pb_collapse_iframes', '收起旧楼 iframe', cfg.collapseOldIframes)}
                ${toggleRow('tt_pb_collapse_html', '收起旧楼纯 HTML 状态栏', cfg.collapseOldHtml)}
                <div class="tt-pb-item">
                    <label class="tt-pb-item-label" for="tt_pb_keep_recent_char">保留最新角色楼层</label>
                    <input id="tt_pb_keep_recent_char" class="tt-pb-num-input" type="number" min="0" max="20" value="${cfg.keepRecentCharCount}" />
                </div>
            </div>

            <div class="tt-pb-card">
                <div class="tt-pb-card-title">正则与分支</div>
                <div class="tt-pb-scope-row">
                    <span class="tt-pb-item-label">体检范围</span>
                    <div class="tt-pb-scope-pills">
                        <label class="tt-pb-pill"><input id="tt_pb_audit_global" type="checkbox" ${cfg.auditGlobalRegex ? 'checked' : ''} /><span>全局</span></label>
                        <label class="tt-pb-pill"><input id="tt_pb_audit_preset" type="checkbox" ${cfg.auditPresetRegex ? 'checked' : ''} /><span>预设</span></label>
                        <label class="tt-pb-pill"><input id="tt_pb_audit_scoped" type="checkbox" ${cfg.auditScopedRegex ? 'checked' : ''} /><span>局部</span></label>
                    </div>
                </div>
                ${toggleRow('tt_pb_keep_last_swipe', '清理时保留最新楼分支', cfg.keepLastSwipeOnClean)}
            </div>

            <div id="tt_pb_stats_box" class="tt-pb-stats-card">点击「刷新诊断」查看当前 DOM 状态</div>
            <div id="tt_pb_regex_audit_box" class="tt-pb-regex-audit-box"></div>

            <div class="tt-pb-btn-grid">
                <button id="tt_pb_btn_heat_scan" type="button" class="tt-pb-action-btn tt-pb-span-2">3秒发热与空转体检</button>
                <button id="tt_pb_btn_refresh" type="button" class="tt-pb-action-btn">刷新诊断</button>
                <button id="tt_pb_btn_regex_audit" type="button" class="tt-pb-action-btn">体检正则</button>
                <button id="tt_pb_btn_regex_bench" type="button" class="tt-pb-action-btn">正则测速</button>
                <button id="tt_pb_btn_clean_swipes" type="button" class="tt-pb-action-btn">清理隐藏分支</button>
                <button id="tt_pb_btn_rescan" type="button" class="tt-pb-action-btn">收起旧楼</button>
                <button id="tt_pb_btn_expand_all" type="button" class="tt-pb-action-btn">全部展开</button>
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
    bindCheckbox('tt_pb_noop_guard', 'noopDomGuard', applyBodyClasses);
    bindCheckbox('tt_pb_gpu_cool', 'gentleGpuCool', applyBodyClasses);
    bindCheckbox('tt_pb_collapse_iframes', 'collapseOldIframes', () => { restoreAllCollapsed(); scheduleScan(50); });
    bindCheckbox('tt_pb_collapse_html', 'collapseOldHtml', () => { restoreAllCollapsed(); scheduleScan(50); });
    bindCheckbox('tt_pb_keep_last_swipe', 'keepLastSwipeOnClean');
    bindCheckbox('tt_pb_audit_global', 'auditGlobalRegex');
    bindCheckbox('tt_pb_audit_preset', 'auditPresetRegex');
    bindCheckbox('tt_pb_audit_scoped', 'auditScopedRegex');

    bindNumber('tt_pb_keep_recent_char', 'keepRecentCharCount', 0, 20, () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });

    const heatBtn = document.getElementById('tt_pb_btn_heat_scan');
    heatBtn?.addEventListener('click', () => runHeatDiagnostics(heatBtn));
    document.getElementById('tt_pb_btn_refresh')?.addEventListener('click', refreshStatsUI);
    document.getElementById('tt_pb_btn_regex_audit')?.addEventListener('click', runRegexAudit);
    document.getElementById('tt_pb_btn_regex_bench')?.addEventListener('click', runRegexBenchmark);
    document.getElementById('tt_pb_btn_rescan')?.addEventListener('click', () => {
        removeRecollapseBars(document.getElementById('chat') || document);
        document.querySelectorAll('#chat [data-tt-pb-expanded]').forEach((el) => {
            delete el.dataset.ttPbExpanded;
        });
        scanOldMessages();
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


    if (!env.isBoundedSurface) {
        scheduleScan(700);
    }

    console.log(`[TT-Perf-Booster] v1.6.3 已加载 (Tauri=${env.isTauri}, Bounded=${env.isBoundedSurface}, iOS=${env.isIOS})`);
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
