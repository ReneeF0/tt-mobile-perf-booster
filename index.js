const MODULE_NAME = 'tt_perf_booster';
const PANEL_ID = 'tt_pb_settings_panel';

const DEFAULT_SETTINGS = {
    enabled: true,
    drawerInstantScroll: true,
    noopDomGuard: true,
    gentleGpuCool: false,
    offscreenFloorCool: true,
    iosAntiOom: true,
    flushSaveOnHide: true,
    streamDraftGuard: true,
    wakeLockOnGen: true,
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
function isTtPanelRuntimeActive() {
    try {
        if (window.__TAURITAVERN_PANEL_RUNTIME__) return true;
        const p = String(window.localStorage?.getItem('tt:panelRuntimeProfile') || '').trim();
        return Boolean(p && p !== 'off');
    } catch (_) {
        return false;
    }
}

function applyBodyClasses() {
    const cfg = getSettings();
    const active = !!cfg.enabled;
    document.body.classList.toggle('tt-pb-drawer-fast', active && !!cfg.drawerInstantScroll);
    document.body.classList.toggle('tt-pb-gpu-cool', active && !!cfg.gentleGpuCool);
    // 仅在 TT 原生「后台面板自动冻结」关闭时，启用闭合顶栏抽屉隔离，避免重复接管
    const useClosedDrawerIso = active && !!cfg.iosAntiOom && !isTtPanelRuntimeActive();
    document.body.classList.toggle('tt-pb-closed-drawer-iso', useClosedDrawerIso);
    syncNoopGuardState();
    syncOffscreenFloorCool();
}

// ----------------------------------------------------------------------------
// 模块 0：通用防插件空转拦截（拦截第三方脚本重复写入相同 DOM 属性，阻断死循环）
// ----------------------------------------------------------------------------
let noopGuardInstalled = false;
let noopGuardActive = false;

const NOOP_GUARD_SKIP_ATTRS = new Set([
    'src', 'srcdoc', 'href', 'value', 'checked', 'selected', 'open', 'style',
]);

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
                        return;
                    }
                }
                return origRemove.apply(this, tokens);
            };
        }
    } catch (_) {}

    // 补强防「白写」1：拦截向单文本节点元素（如 <style>、标题、计数器、音乐卡标签）重复写入相同 textContent
    try {
        const tcDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
        if (tcDesc && tcDesc.configurable && typeof tcDesc.set === 'function') {
            Object.defineProperty(Node.prototype, 'textContent', {
                configurable: true,
                enumerable: tcDesc.enumerable,
                get: tcDesc.get,
                set(val) {
                    if (noopGuardActive && this.nodeType === 1) {
                        const tag = this.tagName;
                        if (tag !== 'TEXTAREA' && tag !== 'INPUT' && tag !== 'SCRIPT' && !this.isContentEditable) {
                            const strVal = val == null ? '' : String(val);
                            const len = this.childNodes.length;
                            if (
                                (strVal === '' && len === 0)
                                || (len === 1 && this.firstChild && this.firstChild.nodeType === 3 && this.firstChild.nodeValue === strVal)
                            ) {
                                return;
                            }
                        }
                    }
                    tcDesc.set.call(this, val);
                },
            });
        }
    } catch (_) {}

    // 补强防「白写」3：拦截向行内样式/CSS 变量重复写入相同值或移除不存在的属性
    try {
        const origSetProp = CSSStyleDeclaration.prototype.setProperty;
        if (typeof origSetProp === 'function') {
            CSSStyleDeclaration.prototype.setProperty = function (prop, value, priority) {
                if (noopGuardActive && typeof prop === 'string') {
                    const strVal = value == null ? '' : String(value).trim();
                    const prio = priority == null ? '' : String(priority).trim();
                    if (strVal !== '') {
                        try {
                            if (this.getPropertyValue(prop).trim() === strVal && this.getPropertyPriority(prop) === prio) {
                                return;
                            }
                        } catch (_) {}
                    }
                }
                return origSetProp.call(this, prop, value, priority);
            };
        }
        const origRemProp = CSSStyleDeclaration.prototype.removeProperty;
        if (typeof origRemProp === 'function') {
            CSSStyleDeclaration.prototype.removeProperty = function (prop) {
                if (noopGuardActive && typeof prop === 'string') {
                    try {
                        if (this.getPropertyValue(prop) === '') {
                            return '';
                        }
                    } catch (_) {}
                }
                return origRemProp.call(this, prop);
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
        || /(?:^|\s)stm-/.test(cls)
        || cls.includes('placeholder')
        || id.includes('cocktail')
        || id.includes('baibai')
        || id.startsWith('stm-');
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

const unloadedIframeSources = new WeakMap();

function isTtManagedIframe(iframe) {
    if (!iframe || iframe.nodeType !== 1) return false;
    return Boolean(
        iframe.dataset?.ttRuntimeManaged === '1'
        || iframe.closest?.('[data-tt-runtime-slot-id]')
    );
}

function unloadIframeMemory(iframe) {
    if (!iframe || !iframe.isConnected || isTtManagedIframe(iframe)) return;
    if (unloadedIframeSources.has(iframe)) return;
    try {
        const hasSrcdoc = iframe.hasAttribute('srcdoc');
        const srcdocVal = hasSrcdoc ? iframe.getAttribute('srcdoc') : null;
        const srcAttr = iframe.getAttribute('src');
        // 仅对可安全重建的 srcdoc 或非空 src 执行真卸载，避免丢失纯脚本动态注入且无源码的 iframe
        if (hasSrcdoc && srcdocVal && srcdocVal.length > 0) {
            unloadedIframeSources.set(iframe, { kind: 'srcdoc', value: srcdocVal });
            iframe.removeAttribute('srcdoc');
            iframe.setAttribute('src', 'about:blank');
        } else if (srcAttr && srcAttr !== 'about:blank' && !srcAttr.startsWith('blob:')) {
            unloadedIframeSources.set(iframe, { kind: 'src', value: srcAttr });
            iframe.setAttribute('src', 'about:blank');
        }
    } catch (_) {}
}

function restoreIframeMemory(iframe) {
    const saved = unloadedIframeSources.get(iframe);
    if (!saved || !iframe) return false;
    unloadedIframeSources.delete(iframe);
    try {
        if (saved.kind === 'srcdoc') {
            if (iframe.getAttribute('src') === 'about:blank') {
                iframe.removeAttribute('src');
            }
            iframe.setAttribute('srcdoc', saved.value);
            return true;
        }
        if (saved.kind === 'src') {
            iframe.setAttribute('src', saved.value);
            return true;
        }
    } catch (_) {}
    return false;
}

function collapseTargetElement(el, mode = 'iframe') {
    if (!el || !el.isConnected || !el.parentNode) return;
    if (el.dataset.ttPbHidden === '1' || el.dataset.ttPbExpanded === '1') return;

    // 关键性能优化：绝不调用 getBoundingClientRect() 或全子树节点统计，零同步回流
    const placeholder = createPlaceholder(el, mode);
    if (mode === 'iframe') {
        el.classList.add('tt-pb-iframe-collapsed');
        const cfg = getSettings();
        if (cfg.enabled && cfg.iosAntiOom) {
            unloadIframeMemory(el);
        }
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
        const reloadedFromMem = restoreIframeMemory(el);
        if (placeholder.parentNode) placeholder.remove();
        storedIframes.delete(placeholder);
        if (reloadedFromMem) {
            setTimeout(() => wakeUpIframeOnExpand(el), 180);
        } else {
            wakeUpIframeOnExpand(el);
        }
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
        restoreIframeMemory(el);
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

    syncOffscreenFloorCool();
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
                const mesEl = content?.closest?.('.mes') || null;
                try {
                    processSingleMessageBlocks(content, Number(mesid));
                    observeFloorForCool(mesEl);
                } catch (err) {
                    console.warn('[轻舟-TT] didCommitContent warning:', err);
                }
                return () => {
                    try {
                        unobserveFloorForCool(mesEl);
                        restoreAllCollapsed(content);
                    } catch (_) {}
                };
            },
        });
        console.log('[轻舟-TT] 已接入 TauriTavern Bounded ChatSurface v1 (极轻模式)');
    } catch (err) {
        console.warn('[轻舟-TT] registerChatSurface skipped:', err);
    }
}

// ----------------------------------------------------------------------------
// 模块 B：生成态防误折保护 & 流式草稿会话联动（仅延迟旧楼收起，零 CSS 干扰）
// ----------------------------------------------------------------------------
function resetGenerationState() {
    isGenerating = false;
    releaseGenWakeLock();
    if (genWatchdogTimer) {
        clearTimeout(genWatchdogTimer);
        genWatchdogTimer = null;
    }
}

function onGenerationStart(type, _options, dryRun) {
    if (dryRun === true) return;
    const genType = typeof type === 'string' ? type : 'normal';
    isGenerating = true;
    acquireGenWakeLock();
    beginStreamDraftSession(genType);
    if (genWatchdogTimer) clearTimeout(genWatchdogTimer);
    genWatchdogTimer = setTimeout(() => {
        genWatchdogTimer = null;
        isGenerating = false;
        releaseGenWakeLock();
    }, 180000);
}

function onGenerationEnd() {
    resetGenerationState();
    finalizeStreamDraftSnapshot();
    markChatDirty();
    // 生成结束后立即兜底落盘一次，并在真正存盘成功后才清除本地防丢草稿
    setTimeout(() => flushSaveIfDirty(true), 120);
    scheduleScan(750);
    setTimeout(syncOffscreenFloorCool, 800);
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

// ---------- 本地存储（localStorage / IndexedDB）只读体检与安全单条清理 ----------
const STORAGE_NON_LATIN1_RE = /[^\u0000-\u00ff]/;
const PROTECTED_STORAGE_KEY_RE = /^(?:tt:|tauritavern|chat_virtualization|qingzhou_|tt_perf_|st_mobile_perf_|st_mate|stm[_-]|sillytavern|navlock|power_user|movingui|color_scheme|chat_display|theme|language|locale|account|csrf|auth|token|secret|api[_-]|oai[_-]|preset|character|chat_|world[_-]|persona|extensions_settings|settings|ui_|sidebar|drawer|last_)/i;
const deletedStorageUndoStack = [];
let pendingDelStorageKey = null;
let pendingDelStorageTimer = null;

function formatStorageBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function isProtectedStorageKey(key) {
    if (!key) return true;
    return PROTECTED_STORAGE_KEY_RE.test(String(key));
}

function readLocalStorageSnapshot() {
    const env = detectEnv();
    const isWebKitQuota = env.isIOS || /Macintosh|Mac OS X/i.test(navigator.userAgent || '');
    const quotaBytes = isWebKitQuota ? (5 * 1024 * 1024) : (10 * 1024 * 1024);
    const charge = isWebKitQuota
        ? (text) => text.length * (STORAGE_NON_LATIN1_RE.test(text) ? 2 : 1)
        : (text) => text.length * 2;

    const entries = [];
    let usedBytes = 0;
    try {
        const storage = window.localStorage;
        if (storage) {
            for (let i = 0; i < storage.length; i++) {
                const key = storage.key(i);
                if (typeof key !== 'string') continue;
                const val = storage.getItem(key) ?? '';
                const bytes = charge(key) + charge(val);
                usedBytes += bytes;
                entries.push({
                    key,
                    bytes,
                    len: val.length,
                    protected: isProtectedStorageKey(key),
                });
            }
        }
    } catch (_) {}

    entries.sort((a, b) => (b.bytes - a.bytes) || a.key.localeCompare(b.key));
    const ratio = quotaBytes > 0 ? (usedBytes / quotaBytes) : 0;
    return { usedBytes, quotaBytes, ratio, entries };
}

async function listIndexedDbNamesSafe() {
    try {
        if (window.indexedDB && typeof window.indexedDB.databases === 'function') {
            const dbs = await window.indexedDB.databases();
            return dbs
                .map((d) => d && typeof d.name === 'string' ? d.name : '')
                .filter(Boolean)
                .sort((a, b) => a.localeCompare(b));
        }
    } catch (_) {}
    return null;
}

async function renderStorageInspectorBox(forceOpen = true, preserveScroll = false) {
    const box = document.getElementById('tt_pb_storage_box');
    if (!box) return;
    const prevScrollTop = preserveScroll ? (box.querySelector('.tt-pb-storage-list')?.scrollTop || 0) : 0;
    if (forceOpen) box.classList.add('open');

    const snap = readLocalStorageSnapshot();
    const pct = Math.min(100, (snap.ratio * 100)).toFixed(1);
    const levelBadge = snap.ratio >= 0.85 ? '🔴 接近上限' : (snap.ratio >= 0.6 ? '⚠️ 偏高' : '✅ 充裕');
    const topEntries = snap.entries.slice(0, 30);

    const rowsHtml = topEntries.length > 0
        ? topEntries.map((item, idx) => {
            const lockOrDel = item.protected
                ? '<span class="tt-pb-lock-badge" title="核心配置已锁定，防止误删">🔒 保护</span>'
                : `<button type="button" class="tt-pb-mini-btn tt-pb-st-del" data-idx="${idx}">删</button>`;
            return `
                <div class="tt-pb-storage-item" data-idx="${idx}">
                    <div class="tt-pb-storage-row">
                        <span class="tt-pb-storage-key" title="${escapeHtml(item.key)}">${escapeHtml(item.key)}</span>
                        <span class="tt-pb-storage-size">${formatStorageBytes(item.bytes)}</span>
                        <div class="tt-pb-anim-ops">
                            <button type="button" class="tt-pb-mini-btn tt-pb-st-prev" data-idx="${idx}">预览</button>
                            ${lockOrDel}
                        </div>
                    </div>
                    <div class="tt-pb-storage-preview" data-prev-idx="${idx}"></div>
                </div>
            `;
        }).join('')
        : '<div class="tt-pb-hint">当前本地存储为空。</div>';

    const undoCount = deletedStorageUndoStack.length;
    const undoBtnHtml = undoCount > 0
        ? `<button id="tt_pb_storage_undo" type="button" class="tt-pb-action-btn tt-pb-btn-active">↩ 撤销刚删 (${undoCount})</button>`
        : '';

    box.innerHTML = [
        `<div>💾 网页本地存储：<b>${formatStorageBytes(snap.usedBytes)}</b> / ${formatStorageBytes(snap.quotaBytes)}（${pct}% ${levelBadge} ｜ 共 ${snap.entries.length} 项）</div>`,
        `<div id="tt_pb_idb_line" class="tt-pb-hint">IndexedDB（仅只读查看）：读取中…</div>`,
        `<div class="tt-pb-hint">说明：聊天记录、角色卡、世界书与预设均存在应用文件中，不在此处。系统/轻舟/砚台核心键已自动上锁；非锁定项仅支持单条二次确认删除，删错可随时点「撤销」。</div>`,
        `<div class="tt-pb-storage-list">${rowsHtml}</div>`,
        `<div class="tt-pb-btn-grid">
            ${undoBtnHtml}
            <button id="tt_pb_storage_refresh" type="button" class="tt-pb-action-btn">重新读取</button>
            <button id="tt_pb_storage_close" type="button" class="tt-pb-action-btn${undoCount === 0 ? '' : ' tt-pb-span-2'}">收起存储明细</button>
        </div>`,
    ].join('');

    if (preserveScroll && prevScrollTop > 0) {
        const listEl = box.querySelector('.tt-pb-storage-list');
        if (listEl) listEl.scrollTop = prevScrollTop;
    }

    // 异步只读显示 IndexedDB 名称列表（绝不执行任何删除）
    listIndexedDbNamesSafe().then((dbNames) => {
        const idbEl = document.getElementById('tt_pb_idb_line');
        if (!idbEl) return;
        if (dbNames === null) {
            idbEl.textContent = 'IndexedDB（仅只读查看）：当前 WebView 不支持枚举数据库列表。';
        } else if (dbNames.length === 0) {
            idbEl.textContent = 'IndexedDB（仅只读查看）：当前无索引数据库。';
        } else {
            const shown = dbNames.slice(0, 8).join('、');
            const more = dbNames.length > 8 ? ` 等共 ${dbNames.length} 个` : `（共 ${dbNames.length} 个）`;
            idbEl.textContent = `IndexedDB（仅只读查看）：${shown}${more}`;
        }
    });

    // 预览单条内容（只读，最多展示前 260 字符）
    box.querySelectorAll('.tt-pb-st-prev').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            const item = topEntries[idx];
            if (!item) return;
            const prevEl = box.querySelector(`.tt-pb-storage-preview[data-prev-idx="${idx}"]`);
            if (!prevEl) return;
            if (prevEl.classList.contains('open')) {
                prevEl.classList.remove('open');
                btn.textContent = '预览';
                return;
            }
            let raw = '';
            try { raw = window.localStorage?.getItem(item.key) ?? ''; } catch (_) {}
            const clip = raw.length > 260 ? `${raw.slice(0, 260)} ……（共 ${raw.length} 字符）` : (raw || '(空)');
            prevEl.textContent = clip;
            prevEl.classList.add('open');
            btn.textContent = '收起';
        });
    });

    // 单条二次确认安全删除（自动压入内存撤销栈，绝不批量删）
    box.querySelectorAll('.tt-pb-st-del').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            const item = topEntries[idx];
            if (!item || item.protected) return;

            if (pendingDelStorageKey !== item.key) {
                // 复位其他按钮
                box.querySelectorAll('.tt-pb-st-del.danger').forEach((other) => {
                    other.classList.remove('danger');
                    other.textContent = '删';
                });
                pendingDelStorageKey = item.key;
                btn.classList.add('danger');
                btn.textContent = '确认?';
                if (pendingDelStorageTimer) clearTimeout(pendingDelStorageTimer);
                pendingDelStorageTimer = setTimeout(() => {
                    pendingDelStorageKey = null;
                    btn.classList.remove('danger');
                    btn.textContent = '删';
                }, 5000);
                return;
            }

            // 第二次点击确认：先备份原值到撤销栈，再删除单条
            pendingDelStorageKey = null;
            if (pendingDelStorageTimer) {
                clearTimeout(pendingDelStorageTimer);
                pendingDelStorageTimer = null;
            }
            try {
                const backupVal = window.localStorage?.getItem(item.key);
                if (backupVal !== null && backupVal !== undefined) {
                    deletedStorageUndoStack.push({ key: item.key, value: backupVal });
                    if (deletedStorageUndoStack.length > 15) deletedStorageUndoStack.shift();
                }
                window.localStorage?.removeItem(item.key);
                if (window.toastr) {
                    window.toastr.success(`已删除「${item.key}」（释放 ${formatStorageBytes(item.bytes)}），可随时点「撤销刚删」恢复。`);
                }
            } catch (_) {
                if (window.toastr) window.toastr.error('删除失败，该键可能受浏览器保护。');
            }
            renderStorageInspectorBox(true, true);
            refreshStatsUI();
        });
    });

    document.getElementById('tt_pb_storage_undo')?.addEventListener('click', () => {
        const last = deletedStorageUndoStack.pop();
        if (!last) return;
        try {
            window.localStorage?.setItem(last.key, last.value);
            if (window.toastr) window.toastr.success(`已无损恢复「${last.key}」！`);
        } catch (_) {
            deletedStorageUndoStack.push(last);
            if (window.toastr) window.toastr.error('恢复失败：本地存储空间不足。');
        }
        renderStorageInspectorBox(true, true);
        refreshStatsUI();
    });

    document.getElementById('tt_pb_storage_refresh')?.addEventListener('click', () => renderStorageInspectorBox(true, true));
    document.getElementById('tt_pb_storage_close')?.addEventListener('click', () => box.classList.remove('open'));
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

    const parkedTtIframes = document.querySelectorAll('#tt-embedded-runtime-iframe-parking-lot iframe').length;
    const panelRtOn = isTtPanelRuntimeActive();
    const ttStatusHtml = env.isTauri
        ? `<div class="tt-pb-hint">TT 原生防爆状态：虚拟化 <b>${env.isBoundedSurface ? '已开 ✅' : '未开 ⚠️'}</b> ｜ 后台面板冻结 <b>${panelRtOn ? '已开 ✅' : '未开（已由轻舟代为隔离）'}</b>${parkedTtIframes > 0 ? ` ｜ 驻留旧框架 <b>${parkedTtIframes}</b>` : ''}</div>`
        : '';

    const lsSnap = readLocalStorageSnapshot();
    const lsPct = Math.min(100, lsSnap.ratio * 100).toFixed(1);
    const lsBadge = lsSnap.ratio >= 0.85 ? '🔴将满' : (lsSnap.ratio >= 0.6 ? '⚠️偏高' : '✅充裕');
    const lsHtml = `<div class="tt-pb-stats-inline-row"><span>本地存储：<b>${formatStorageBytes(lsSnap.usedBytes)}</b> / ${formatStorageBytes(lsSnap.quotaBytes)}（${lsPct}% ${lsBadge}）</span><button id="tt_pb_btn_open_storage" type="button" class="tt-pb-mini-btn">查看明细</button></div>`;

    box.innerHTML = [
        `<div>页面总 DOM 节点：<b>${domNodes}</b>${domWarn}</div>`,
        `<div>已挂载楼层：<b>${renderedMes}</b> 楼 ｜ 活动 iframe：<b>${activeIframes}</b> ｜ 已收起：<b>${collapsedCount}</b></div>`,
        `<div>载入楼层${windowNote}：<b>${chatArr.length}</b> 楼 ｜ 隐藏 Swipe：<b>${hiddenSwipes}</b> 条</div>`,
        lsHtml,
        ttStatusHtml,
        extHtml ? `<div class="tt-pb-section-title">🔌 单个拓展/浮层 DOM 排行 Top 8</div><ul class="tt-pb-top-list">${extHtml}</ul>` : '',
    ].join('');

    document.getElementById('tt_pb_btn_open_storage')?.addEventListener('click', () => {
        const sbox = document.getElementById('tt_pb_storage_box');
        if (sbox && sbox.classList.contains('open')) {
            sbox.classList.remove('open');
        } else {
            renderStorageInspectorBox(true, false);
        }
    });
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
// 模块 E：按需精细动画管理（支持主页面、酒馆助手脚本、同源 iframe 的 CSS/SVG/装饰画布，
//         按区域与动画名自动合并分组，支持文字预览、闪框定位、单条暂停/恢复）
//         & 屏外楼层毛玻璃/动画自动减负（原生 IntersectionObserver，零定时器）
// ----------------------------------------------------------------------------
const SVG_SMIL_SELECTOR = 'animate, animateTransform, animateMotion, set';
const OFFSCREEN_CLASS = 'tt-pb-offscreen';
const CANVAS_PAUSED_CLASS = 'tt-pb-canvas-paused';
const LOCATE_FLASH_CLASS = 'tt-pb-locate-flash';
const OFFSCREEN_MARGIN = '350px 0px 350px 0px';
const TRANSPARENT_1PX_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

let offscreenObserver = null;
const observedCoolFloors = new WeakSet();
const offscreenPausedAnims = new WeakMap();
const offscreenPausedSvgs = new WeakMap();
const offscreenReleasedImgs = new WeakMap();

// 手动精细暂停追踪（仅记录被本助手手动暂停的实例，确保随时无损恢复）
const manuallyPausedAnims = new Set();
const manuallyPausedSvgs = new Set();
const manuallyPausedCanvases = new Set();
let lastScannedAnimGroups = [];

function hasSvgSmilAnimation(svg) {
    if (!svg || typeof svg.pauseAnimations !== 'function') return false;
    try {
        return Boolean(svg.querySelector(SVG_SMIL_SELECTOR));
    } catch (_) {
        return false;
    }
}

function getAnimTargetElement(anim) {
    const target = anim?.effect?.target;
    if (!target) return null;
    return target.nodeType === 1 ? target : (target.parentElement || null);
}

function isInsideSelfPanel(el) {
    return Boolean(el && typeof el.closest === 'function' && el.closest(`#${PANEL_ID}`));
}

function isElementInOffscreenCoolFloor(el) {
    if (!el || typeof el.closest !== 'function') return null;
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.offscreenFloorCool) return null;
    const mes = el.closest('#chat .mes');
    if (mes && mes.classList.contains(OFFSCREEN_CLASS)) {
        return mes;
    }
    return null;
}

function releaseSingleManualAnim(a) {
    const el = getAnimTargetElement(a);
    if (!el || !el.isConnected) return false;
    const offMes = isElementInOffscreenCoolFloor(el);
    if (offMes) {
        let animSet = offscreenPausedAnims.get(offMes);
        if (!animSet) {
            animSet = new Set();
            offscreenPausedAnims.set(offMes, animSet);
        }
        animSet.add(a);
        return false;
    }
    try {
        if (a.playState === 'paused') {
            a.play();
            return true;
        }
    } catch (_) {}
    return false;
}

function releaseSingleManualSvg(svg) {
    if (!svg || !svg.isConnected) return false;
    const offMes = isElementInOffscreenCoolFloor(svg);
    if (offMes) {
        let svgSet = offscreenPausedSvgs.get(offMes);
        if (!svgSet) {
            svgSet = new Set();
            offscreenPausedSvgs.set(offMes, svgSet);
        }
        svgSet.add(svg);
        return false;
    }
    try {
        if (typeof svg.unpauseAnimations === 'function') {
            svg.unpauseAnimations();
            return true;
        }
    } catch (_) {}
    return false;
}

function updateAnimButtonBadge() {
    const btn = document.getElementById('tt_pb_btn_pause_anim');
    if (!btn) return;
    const total = manuallyPausedAnims.size + manuallyPausedSvgs.size + manuallyPausedCanvases.size;
    if (total > 0) {
        btn.textContent = `动画管理 (停${total})`;
        btn.classList.add('tt-pb-btn-active');
    } else {
        btn.textContent = '动画管理';
        btn.classList.remove('tt-pb-btn-active');
    }
}

function pruneDetachedManualAnims() {
    for (const a of Array.from(manuallyPausedAnims)) {
        const el = getAnimTargetElement(a);
        if (!el || !el.isConnected || a.playState === 'idle') {
            manuallyPausedAnims.delete(a);
        }
    }
    for (const svg of Array.from(manuallyPausedSvgs)) {
        if (!svg || !svg.isConnected) {
            manuallyPausedSvgs.delete(svg);
        }
    }
    for (const cv of Array.from(manuallyPausedCanvases)) {
        if (!cv || !cv.isConnected) {
            manuallyPausedCanvases.delete(cv);
        }
    }
    updateAnimButtonBadge();
}

function coolOffscreenFloor(mes) {
    if (!mes || !mes.isConnected) return;
    const chatEl = document.getElementById('chat');
    // 始终保留最新一条消息完整渲染，避免触碰正在流式输出或底部的楼层
    if (chatEl && mes === chatEl.lastElementChild) return;

    mes.classList.add(OFFSCREEN_CLASS);

    // 若该楼层已被砚台「流畅渲染引擎」休眠（content-visibility: auto），不再重复遍历动画与 SVG
    if (mes.classList.contains('stm-mes-hibernate')) return;

    // 暂停该屏外楼层内正在运行的无限循环 CSS/Web 动画
    try {
        if (typeof mes.getAnimations === 'function') {
            let animSet = offscreenPausedAnims.get(mes);
            const anims = mes.getAnimations({ subtree: true });
            for (let i = 0; i < anims.length; i++) {
                const a = anims[i];
                if (manuallyPausedAnims.has(a)) continue;
                if (a.playState !== 'running') continue;
                const timing = a.effect?.getComputedTiming?.();
                if (timing && timing.iterations === Infinity) {
                    a.pause();
                    if (!animSet) {
                        animSet = new Set();
                        offscreenPausedAnims.set(mes, animSet);
                    }
                    animSet.add(a);
                }
            }
        }
    } catch (_) {}

    // 暂停该屏外楼层内含 SMIL 动效的 <svg>
    try {
        const svgs = mes.querySelectorAll('svg');
        if (svgs.length > 0) {
            let svgSet = offscreenPausedSvgs.get(mes);
            for (let i = 0; i < svgs.length; i++) {
                const svg = svgs[i];
                if (manuallyPausedSvgs.has(svg)) continue;
                if (!hasSvgSmilAnimation(svg)) continue;
                if (typeof svg.animationsPaused === 'function' && svg.animationsPaused()) continue;
                svg.pauseAnimations();
                if (!svgSet) {
                    svgSet = new Set();
                    offscreenPausedSvgs.set(mes, svgSet);
                }
                svgSet.add(svg);
            }
        }
    } catch (_) {}

    // iOS 抗闪退：释放屏外旧楼正文中大图的已解码 GPU 位图纹理（跳过头像与小图标，保留原高度防跳滚）
    const cfg = getSettings();
    if (cfg.enabled && cfg.iosAntiOom) {
        try {
            const imgs = mes.querySelectorAll('.mes_text img, .mes_media_wrapper img');
            if (imgs.length > 0) {
                let imgMap = offscreenReleasedImgs.get(mes);
                for (let i = 0; i < imgs.length; i++) {
                    const img = imgs[i];
                    if (imgMap && imgMap.has(img)) continue;
                    const rawSrc = img.getAttribute('src');
                    if (!rawSrc || rawSrc === TRANSPARENT_1PX_GIF || rawSrc.startsWith('blob:')) continue;
                    // 仅释放自然分辨率偏大的图片（宽或高 >= 320px，或超长 data: 大图），避免折腾小表情图标
                    const nw = img.naturalWidth || 0;
                    const nh = img.naturalHeight || 0;
                    const isHeavy = (nw >= 320 || nh >= 320) || (rawSrc.startsWith('data:image/') && rawSrc.length > 32768);
                    if (!isHeavy) continue;
                    const curW = img.clientWidth || 0;
                    const curH = img.clientHeight || 0;
                    if (!imgMap) {
                        imgMap = new Map();
                        offscreenReleasedImgs.set(mes, imgMap);
                    }
                    imgMap.set(img, {
                        src: rawSrc,
                        srcset: img.getAttribute('srcset'),
                        prevMinH: img.style.minHeight,
                        prevMinW: img.style.minWidth,
                    });
                    if (curH > 0 && !img.style.minHeight) img.style.minHeight = `${curH}px`;
                    if (curW > 0 && !img.style.minWidth) img.style.minWidth = `${curW}px`;
                    if (img.hasAttribute('srcset')) img.removeAttribute('srcset');
                    img.decoding = 'async';
                    img.setAttribute('src', TRANSPARENT_1PX_GIF);
                }
            }
        } catch (_) {}
    }
}

function wakeOnscreenFloor(mes) {
    if (!mes) return;
    mes.classList.remove(OFFSCREEN_CLASS);

    const imgMap = offscreenReleasedImgs.get(mes);
    if (imgMap) {
        for (const [img, saved] of imgMap.entries()) {
            try {
                if (img && img.isConnected) {
                    if (saved.srcset) img.setAttribute('srcset', saved.srcset);
                    img.setAttribute('src', saved.src);
                    img.style.minHeight = saved.prevMinH || '';
                    img.style.minWidth = saved.prevMinW || '';
                }
            } catch (_) {}
        }
        imgMap.clear();
        offscreenReleasedImgs.delete(mes);
    }

    const animSet = offscreenPausedAnims.get(mes);
    if (animSet) {
        for (const a of animSet) {
            if (manuallyPausedAnims.has(a)) continue;
            try {
                if (a.playState === 'paused') a.play();
            } catch (_) {}
        }
        animSet.clear();
        offscreenPausedAnims.delete(mes);
    }

    const svgSet = offscreenPausedSvgs.get(mes);
    if (svgSet) {
        for (const svg of svgSet) {
            if (manuallyPausedSvgs.has(svg)) continue;
            try {
                if (svg.isConnected && typeof svg.unpauseAnimations === 'function') {
                    svg.unpauseAnimations();
                }
            } catch (_) {}
        }
        svgSet.clear();
        offscreenPausedSvgs.delete(mes);
    }
}

function ensureOffscreenObserver() {
    if (offscreenObserver || typeof IntersectionObserver !== 'function') return offscreenObserver;
    offscreenObserver = new IntersectionObserver((entries) => {
        const cfg = getSettings();
        const active = Boolean(cfg.enabled && cfg.offscreenFloorCool);
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const mes = entry.target;
            if (!active || entry.isIntersecting) {
                wakeOnscreenFloor(mes);
            } else {
                coolOffscreenFloor(mes);
            }
        }
    }, {
        root: null,
        rootMargin: OFFSCREEN_MARGIN,
        threshold: 0,
    });
    return offscreenObserver;
}

function observeFloorForCool(mes) {
    if (!mes || mes.nodeType !== 1) return;
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.offscreenFloorCool) {
        wakeOnscreenFloor(mes);
        return;
    }
    const obs = ensureOffscreenObserver();
    if (!obs || observedCoolFloors.has(mes)) return;
    observedCoolFloors.add(mes);
    obs.observe(mes);
}

function unobserveFloorForCool(mes) {
    if (!mes) return;
    if (offscreenObserver) {
        try { offscreenObserver.unobserve(mes); } catch (_) {}
    }
    observedCoolFloors.delete(mes);
    wakeOnscreenFloor(mes);
}

function teardownOffscreenCool() {
    if (offscreenObserver) {
        try { offscreenObserver.disconnect(); } catch (_) {}
        offscreenObserver = null;
    }
    document.querySelectorAll(`#chat .mes.${OFFSCREEN_CLASS}`).forEach((mes) => {
        wakeOnscreenFloor(mes);
    });
    document.querySelectorAll('#chat .mes').forEach((mes) => {
        observedCoolFloors.delete(mes);
        wakeOnscreenFloor(mes);
    });
}

function syncOffscreenFloorCool() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.offscreenFloorCool) {
        teardownOffscreenCool();
        return;
    }
    const obs = ensureOffscreenObserver();
    if (!obs) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    const messages = chatEl.querySelectorAll('.mes');
    for (let i = 0; i < messages.length; i++) {
        const mes = messages[i];
        if (i === messages.length - 1) {
            wakeOnscreenFloor(mes);
        }
        if (!observedCoolFloors.has(mes)) {
            observedCoolFloors.add(mes);
            if (cfg.iosAntiOom) {
                mes.querySelectorAll('img:not([decoding])').forEach((img) => {
                    img.decoding = 'async';
                    if (!img.hasAttribute('loading')) img.loading = 'lazy';
                });
            }
            obs.observe(mes);
        }
    }
}

// ---------- 按需精细动画扫描、分组、定位与单条开关 ----------
const ANIM_NAME_HINTS = [
    [/snow|flake/i, '飘雪动效'],
    [/sakura|petal|blossom|flower/i, '落花动效'],
    [/rain|drop/i, '雨滴动效'],
    [/star|twinkle|sparkle|glitter/i, '星光闪烁'],
    [/particle|firefly|dust|bubble/i, '粒子漂浮'],
    [/aurora|nebula|cloud|mist|fog/i, '氛围流光'],
    [/gradient|rainbow|hue|chroma|spectrum/i, '渐变流色'],
    [/shimmer|shine|sheen|glint|sweep/i, '扫光特效'],
    [/glow|neon|aura|halo|light/i, '发光/光晕'],
    [/breath|pulse|beat|heart|throb/i, '呼吸脉动'],
    [/float|hover|levitate|drift|bob/i, '悬浮漂动'],
    [/sway|wave|swing|pendulum|ripple/i, '摇曳波纹'],
    [/spin|rotate|turn|orbit|revolve/i, '旋转动效'],
    [/bounce|jump|hop/i, '弹跳动效'],
    [/shake|wiggle|vibrate|jitter/i, '抖动动效'],
    [/fade|blink|flash|flicker/i, '闪烁/渐隐'],
    [/marquee|scroll|slide|move|pan|flow/i, '滚动/流动'],
    [/typing|caret|cursor/i, '光标闪烁'],
    [/border|frame|edge/i, '边框动效'],
];

const EL_ROLE_HINTS = [
    [/avatar|portrait/i, '头像'],
    [/title|heading|header|caption|name_text/i, '标题/名字'],
    [/badge|tag|pill|chip/i, '标签'],
    [/btn|button/i, '按钮'],
    [/icon|fa-|emoji/i, '图标'],
    [/border|frame|ring/i, '边框'],
    [/progress|bar|meter/i, '进度条'],
    [/bg|background|backdrop|wallpaper/i, '背景'],
    [/card|panel|box|status/i, '卡片/状态栏'],
];

function classifyAnimRegion(el, hostIframe = null) {
    if (hostIframe) {
        if (hostIframe.closest?.('#chat .mes_text')) return '正文框架';
        return '脚本框架';
    }
    if (!el || typeof el.closest !== 'function') return '全局界面';
    if (el.closest('#chat .mes_text')) return '正文状态栏';
    if (el.closest('#chat .mes')) return '楼层装饰';
    if (el.closest('#top-bar, #top-settings-holder')) return '顶栏/抽屉';
    if (el.closest('#bg1, #bg_custom')) return '背景层';
    if (el.closest('#sheld, #form_sheld')) return '聊天主框';
    if (el.closest('[class*="stm-"], [id^="stm-"]')) return '砚台界面';
    return '界面/脚本浮层';
}

function detectElementRole(el, anim = null) {
    if (!el) return '';
    const tag = el.tagName || '';
    const sig = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
    let role = '';
    if (el.closest?.('.mesAvatarWrapper, .avatar')) {
        role = '头像';
    } else if (/^H[1-6]$/.test(tag) || el.closest?.('.name_text')) {
        role = '标题/名字';
    } else if (tag === 'BUTTON' || tag === 'A') {
        role = '按钮';
    } else if (tag === 'IMG') {
        role = '图片';
    } else if (tag === 'SVG') {
        role = '矢量图标';
    } else {
        for (let i = 0; i < EL_ROLE_HINTS.length; i++) {
            if (EL_ROLE_HINTS[i][0].test(sig)) {
                role = EL_ROLE_HINTS[i][1];
                break;
            }
        }
    }
    const pseudo = anim?.effect?.pseudoElement;
    if (pseudo === '::before' || pseudo === '::after') {
        return role ? `${role}装饰层` : '装饰光效层';
    }
    return role;
}

function extractReadableHint(el) {
    if (!el) return '';
    try {
        const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (rawText && rawText.length <= 20) return `"${rawText}"`;
        if (rawText && rawText.length > 20) return `"${rawText.slice(0, 14)}…"`;
    } catch (_) {}
    const attrLabel = el.getAttribute?.('aria-label') || el.getAttribute?.('title') || el.getAttribute?.('alt');
    if (attrLabel && attrLabel.trim()) {
        return `"${attrLabel.trim().slice(0, 16)}"`;
    }
    if (el.id) return `#${el.id.slice(0, 24)}`;
    if (typeof el.className === 'string' && el.className.trim()) {
        const cls = el.className.trim().split(/\s+/).filter((c) => !c.startsWith('tt-pb-')).slice(0, 2).join('.');
        if (cls) return `.${cls.slice(0, 26)}`;
    }
    return el.tagName ? el.tagName.toLowerCase() : '元素';
}

function getCssAnimRawName(anim) {
    if (typeof anim.animationName === 'string' && anim.animationName) {
        return anim.animationName;
    }
    if (typeof anim.id === 'string' && anim.id) {
        return anim.id;
    }
    try {
        const kfs = anim.effect?.getKeyframes?.();
        if (Array.isArray(kfs) && kfs.length > 0) {
            const props = Object.keys(kfs[0]).filter((k) => k !== 'offset' && k !== 'computedOffset' && k !== 'easing' && k !== 'composite');
            if (props.length > 0) return `JS:${props.slice(0, 2).join('+')}`;
        }
    } catch (_) {}
    return '';
}

function buildFriendlyAnimName(rawName, el, anim) {
    const sig = `${rawName} ${el?.id || ''} ${typeof el?.className === 'string' ? el.className : ''}`;
    let effectZh = '';
    for (let i = 0; i < ANIM_NAME_HINTS.length; i++) {
        if (ANIM_NAME_HINTS[i][0].test(sig)) {
            effectZh = ANIM_NAME_HINTS[i][1];
            break;
        }
    }
    const role = detectElementRole(el, anim);
    if (role && effectZh) return `${role} · ${effectZh}`;
    if (effectZh) return effectZh;
    if (role && rawName) return `${role}动效 (${rawName})`;
    if (role) return `${role}动效`;
    return rawName || '动态效果';
}

function collectAccessibleDocuments() {
    const docs = [{ doc: document, hostIframe: null }];
    const iframes = document.querySelectorAll('iframe:not(.tt-pb-iframe-collapsed)');
    for (let i = 0; i < iframes.length; i++) {
        const iframe = iframes[i];
        if (isInsideSelfPanel(iframe)) continue;
        try {
            const idoc = iframe.contentDocument;
            if (idoc && idoc.documentElement) {
                docs.push({ doc: idoc, hostIframe: iframe });
            }
        } catch (_) {}
    }
    return docs;
}

function isDecorativeOverlayCanvas(cv) {
    if (!cv || !cv.isConnected || isInsideSelfPanel(cv)) return false;
    // 排除 Live2D / VRM / 立绘模型及砚台界面容器画布，绝不误伤
    if (cv.closest?.('[id*="live2d" i], [class*="live2d" i], [id*="vrm" i], [class*="vrm" i], #expression-holder, #visual-novel-wrapper, [id^="stm-"], [class*="stm-"]')) {
        return false;
    }
    if (manuallyPausedCanvases.has(cv)) return true;
    try {
        const cs = getComputedStyle(cv);
        if (cs.display === 'none') return false;
        const rect = cv.getBoundingClientRect();
        if (rect.width < 24 || rect.height < 24) return false;
        const isOverlay = (cs.position === 'fixed' || cs.position === 'absolute')
            && (cs.pointerEvents === 'none' || rect.width >= window.innerWidth * 0.5 || rect.height >= window.innerHeight * 0.4);
        const inEffectContainer = Boolean(
            cv.closest?.('[id*="snow" i], [class*="snow" i], [id*="particle" i], [class*="particle" i], [id*="effect" i], [class*="effect" i], [id*="petal" i], [class*="petal" i], [id*="sakura" i], [class*="sakura" i], [id*="rain" i], [class*="rain" i], [id*="star" i], [class*="star" i], #bg1, #bg_custom')
        );
        return isOverlay || inEffectContainer;
    } catch (_) {
        return false;
    }
}

function scanAnimationGroups() {
    pruneDetachedManualAnims();
    const groupsMap = new Map();
    const docs = collectAccessibleDocuments();

    const addToGroup = (key, meta, payload) => {
        let g = groupsMap.get(key);
        if (!g) {
            g = {
                key,
                kind: meta.kind,
                region: meta.region,
                name: meta.name,
                rawName: meta.rawName || '',
                hints: [],
                items: [],
                elements: [],
                hostIframe: meta.hostIframe || null,
                pausedCount: 0,
                runningCount: 0,
            };
            groupsMap.set(key, g);
        }
        g.items.push(payload.item);
        if (payload.el && g.elements.length < 12) g.elements.push(payload.el);
        if (meta.hint && g.hints.length < 2 && !g.hints.includes(meta.hint)) {
            g.hints.push(meta.hint);
        }
        if (payload.isManualPaused) g.pausedCount++;
        else g.runningCount++;
    };

    // 1. 扫描 CSS / Web 无限循环动画（含主页面、酒馆助手脚本注入、同源 iframe）
    for (const { doc, hostIframe } of docs) {
        try {
            if (typeof doc.getAnimations !== 'function') continue;
            const anims = doc.getAnimations();
            for (let i = 0; i < anims.length; i++) {
                const a = anims[i];
                const isManual = manuallyPausedAnims.has(a);
                if (!isManual && a.playState !== 'running') continue;

                const timing = a.effect?.getComputedTiming?.();
                if (!isManual && (!timing || timing.iterations !== Infinity)) continue;

                const el = getAnimTargetElement(a);
                if (!el || !el.isConnected || isInsideSelfPanel(el)) continue;

                const region = classifyAnimRegion(el, hostIframe);
                const rawName = getCssAnimRawName(a);
                const displayName = buildFriendlyAnimName(rawName, el, a);
                const hint = extractReadableHint(el);
                // 若元素自身带明确短文案（如动态装饰标题），按文案细分，避免与同区其他同类动效混在一起
                const textDistinguish = hint.startsWith('"') ? `|txt:${hint}` : '';
                const key = `css|${region}|${rawName || displayName}${textDistinguish}`;

                addToGroup(key, { kind: 'css', region, name: displayName, rawName, hint, hostIframe }, {
                    item: a,
                    el,
                    isManualPaused: isManual,
                });
            }
        } catch (_) {}

        // 2. 扫描含 SMIL 动效的 <svg>
        try {
            const svgs = doc.querySelectorAll('svg');
            for (let i = 0; i < svgs.length; i++) {
                const svg = svgs[i];
                if (!svg.isConnected || isInsideSelfPanel(svg)) continue;
                const isManual = manuallyPausedSvgs.has(svg);
                if (!isManual && !hasSvgSmilAnimation(svg)) continue;
                const isPausedNow = typeof svg.animationsPaused === 'function' && svg.animationsPaused();
                if (!isManual && isPausedNow) continue;

                const region = classifyAnimRegion(svg, hostIframe);
                const hint = extractReadableHint(svg.parentElement || svg);
                const key = `svg|${region}|${hint}`;
                addToGroup(key, { kind: 'svg', region, name: 'SVG 矢量动效', rawName: 'SVG', hint, hostIframe }, {
                    item: svg,
                    el: svg,
                    isManualPaused: isManual,
                });
            }
        } catch (_) {}

        // 3. 扫描脚本装饰画布 <canvas>（如落雪/星光/花瓣粒子等）
        try {
            const canvases = doc.querySelectorAll('canvas');
            for (let i = 0; i < canvases.length; i++) {
                const cv = canvases[i];
                if (!isDecorativeOverlayCanvas(cv)) continue;
                const isManual = manuallyPausedCanvases.has(cv);
                const region = hostIframe ? '脚本框架画布' : '脚本/背景画布';
                const hint = extractReadableHint(cv);
                const displayName = buildFriendlyAnimName('canvas', cv, null);
                const label = displayName === 'canvas' ? '装饰画布 (如落雪/粒子)' : `装饰画布 · ${displayName}`;
                const key = `canvas|${region}|${hint}|${i}`;
                addToGroup(key, { kind: 'canvas', region, name: label, rawName: 'canvas', hint, hostIframe }, {
                    item: cv,
                    el: cv,
                    isManualPaused: isManual,
                });
            }
        } catch (_) {}
    }

    const list = Array.from(groupsMap.values());
    // 仅在扫描时排一次序；之后点击单个开关原地更新，绝不重排也不回顶
    list.sort((a, b) => (b.pausedCount - a.pausedCount) || (b.items.length - a.items.length));
    lastScannedAnimGroups = list;
    return list;
}

function recountGroupState(group) {
    if (!group) return;
    let paused = 0;
    let running = 0;
    if (group.kind === 'css') {
        for (const a of group.items) {
            if (manuallyPausedAnims.has(a)) paused++;
            else running++;
        }
    } else if (group.kind === 'svg') {
        for (const svg of group.items) {
            if (manuallyPausedSvgs.has(svg)) paused++;
            else running++;
        }
    } else if (group.kind === 'canvas') {
        for (const cv of group.items) {
            if (manuallyPausedCanvases.has(cv)) paused++;
            else running++;
        }
    }
    group.pausedCount = paused;
    group.runningCount = running;
}

function setAnimGroupPaused(group, shouldPause) {
    if (!group) return 0;
    let changed = 0;

    if (group.kind === 'css') {
        for (const a of group.items) {
            if (shouldPause) {
                const el = getAnimTargetElement(a);
                const mes = el?.closest?.('#chat .mes');
                const offSet = mes ? offscreenPausedAnims.get(mes) : null;
                if (offSet) offSet.delete(a);
                try {
                    if (a.playState === 'running') {
                        a.pause();
                        changed++;
                    }
                    manuallyPausedAnims.add(a);
                } catch (_) {}
            } else {
                manuallyPausedAnims.delete(a);
                if (releaseSingleManualAnim(a)) changed++;
            }
        }
    } else if (group.kind === 'svg') {
        for (const svg of group.items) {
            if (shouldPause) {
                const mes = svg.closest?.('#chat .mes');
                const offSet = mes ? offscreenPausedSvgs.get(mes) : null;
                if (offSet) offSet.delete(svg);
                try {
                    if (!(typeof svg.animationsPaused === 'function' && svg.animationsPaused())) {
                        svg.pauseAnimations();
                        changed++;
                    }
                    manuallyPausedSvgs.add(svg);
                } catch (_) {}
            } else {
                manuallyPausedSvgs.delete(svg);
                if (releaseSingleManualSvg(svg)) changed++;
            }
        }
    } else if (group.kind === 'canvas') {
        for (const cv of group.items) {
            if (!cv || !cv.isConnected) continue;
            if (shouldPause) {
                cv.classList.add(CANVAS_PAUSED_CLASS);
                manuallyPausedCanvases.add(cv);
                changed++;
            } else {
                cv.classList.remove(CANVAS_PAUSED_CLASS);
                manuallyPausedCanvases.delete(cv);
                changed++;
            }
        }
    }

    recountGroupState(group);
    updateAnimButtonBadge();
    return changed;
}

function syncAnimRowUI(box, idx) {
    if (!box) return;
    const group = lastScannedAnimGroups[idx];
    if (!group) return;
    recountGroupState(group);

    const isPaused = group.pausedCount > 0 && group.runningCount === 0;
    const row = box.querySelector(`.tt-pb-anim-item[data-idx="${idx}"]`);
    if (row) {
        row.classList.toggle('is-paused', isPaused);
        const dot = row.querySelector('.tt-pb-anim-dot');
        if (dot) dot.textContent = isPaused ? '⏸️' : '▶️';
        const btn = row.querySelector('.tt-pb-anim-toggle');
        if (btn) {
            btn.textContent = isPaused ? '恢复' : '暂停';
            btn.classList.toggle('paused', isPaused);
        }
    }

    const totalPaused = lastScannedAnimGroups.reduce((acc, g) => acc + g.pausedCount, 0);
    const numEl = document.getElementById('tt_pb_anim_paused_num');
    if (numEl) numEl.textContent = String(totalPaused);
}

function flashLocateGroup(group) {
    if (!group) return;
    const targets = group.hostIframe ? [group.hostIframe] : group.elements;
    const valid = targets.filter((el) => el && el.isConnected);
    if (valid.length === 0) {
        if (window.toastr) window.toastr.info('该元素当前不在页面中。');
        return;
    }

    try {
        valid[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (_) {}

    for (const el of valid) {
        el.classList.add(LOCATE_FLASH_CLASS);
    }
    setTimeout(() => {
        for (const el of valid) {
            el.classList.remove(LOCATE_FLASH_CLASS);
        }
    }, 1600);

    if (window.toastr) {
        window.toastr.info(`已在屏幕上用蓝色虚线框标出 [${group.region}] ${group.name}（1.6秒）。`);
    }
}

function resumeAllManualAnimations(silent = false) {
    let resumed = 0;
    for (const a of Array.from(manuallyPausedAnims)) {
        manuallyPausedAnims.delete(a);
        if (releaseSingleManualAnim(a)) resumed++;
    }
    for (const svg of Array.from(manuallyPausedSvgs)) {
        manuallyPausedSvgs.delete(svg);
        if (releaseSingleManualSvg(svg)) resumed++;
    }
    for (const cv of Array.from(manuallyPausedCanvases)) {
        manuallyPausedCanvases.delete(cv);
        if (cv && cv.isConnected) {
            cv.classList.remove(CANVAS_PAUSED_CLASS);
            resumed++;
        }
    }
    for (let i = 0; i < lastScannedAnimGroups.length; i++) {
        recountGroupState(lastScannedAnimGroups[i]);
    }
    updateAnimButtonBadge();
    if (!silent && window.toastr) {
        window.toastr.success(resumed > 0 ? `已恢复 ${resumed} 处手动暂停的动效。` : '当前没有被手动暂停的动效。');
    }
}

function renderAnimManagerBox(forceOpen = true, preserveScroll = false) {
    const box = document.getElementById('tt_pb_anim_box');
    if (!box) return;
    const prevScrollTop = preserveScroll ? (box.querySelector('.tt-pb-anim-list')?.scrollTop || 0) : 0;
    if (forceOpen) box.classList.add('open');

    const groups = scanAnimationGroups();
    if (groups.length === 0) {
        box.innerHTML = [
            '<div>✅ 当前页面（含脚本与同源框架）没有检测到正在运行的无限循环动效或装饰画布。</div>',
            '<div class="tt-pb-btn-grid"><button id="tt_pb_anim_rescan" type="button" class="tt-pb-action-btn">重新扫描</button><button id="tt_pb_anim_close" type="button" class="tt-pb-action-btn">收起</button></div>',
        ].join('');
        document.getElementById('tt_pb_anim_rescan')?.addEventListener('click', () => renderAnimManagerBox(true, false));
        document.getElementById('tt_pb_anim_close')?.addEventListener('click', () => box.classList.remove('open'));
        return;
    }

    const totalInstances = groups.reduce((acc, g) => acc + g.items.length, 0);
    const totalPaused = groups.reduce((acc, g) => acc + g.pausedCount, 0);

    const rowsHtml = groups.map((g, idx) => {
        const isPaused = g.pausedCount > 0 && g.runningCount === 0;
        const countBadge = g.items.length > 1 ? ` ×${g.items.length}` : '';
        const subParts = [];
        if (g.hints.length > 0) subParts.push(g.hints.join(' / '));
        if (g.rawName && !g.name.includes(g.rawName) && g.rawName !== 'SVG' && g.rawName !== 'canvas') {
            subParts.push(g.rawName);
        }
        const subText = subParts.join(' · ');
        const statusDot = isPaused ? '⏸️' : '▶️';
        return `
            <div class="tt-pb-anim-item${isPaused ? ' is-paused' : ''}" data-idx="${idx}">
                <div class="tt-pb-anim-meta">
                    <div class="tt-pb-anim-title"><span class="tt-pb-anim-dot">${statusDot}</span> <b>[${escapeHtml(g.region)}]</b> ${escapeHtml(g.name)}${countBadge}</div>
                    ${subText ? `<div class="tt-pb-anim-sub">${escapeHtml(subText)}</div>` : ''}
                </div>
                <div class="tt-pb-anim-ops">
                    <button type="button" class="tt-pb-mini-btn tt-pb-anim-locate" data-idx="${idx}" title="在屏幕上闪框定位">定位</button>
                    <button type="button" class="tt-pb-mini-btn tt-pb-anim-toggle ${isPaused ? 'paused' : ''}" data-idx="${idx}">${isPaused ? '恢复' : '暂停'}</button>
                </div>
            </div>
        `;
    }).join('');

    box.innerHTML = [
        `<div>🎞️ 检测到 <b>${groups.length}</b> 组动效（共 ${totalInstances} 处 ｜ 已手动暂停 <b id="tt_pb_anim_paused_num">${totalPaused}</b> 处）</div>`,
        `<div class="tt-pb-hint">点击单条「暂停/恢复」会原地切换不回顶，方便逐条试效果；点「定位」可在界面上闪框确认位置。</div>`,
        `<div class="tt-pb-anim-list">${rowsHtml}</div>`,
        `<div class="tt-pb-btn-grid">
            <button id="tt_pb_anim_pause_all" type="button" class="tt-pb-action-btn">全部暂停</button>
            <button id="tt_pb_anim_resume_all" type="button" class="tt-pb-action-btn">全部恢复</button>
            <button id="tt_pb_anim_rescan" type="button" class="tt-pb-action-btn">重新扫描</button>
            <button id="tt_pb_anim_close" type="button" class="tt-pb-action-btn">收起</button>
        </div>`,
    ].join('');

    if (preserveScroll && prevScrollTop > 0) {
        const listEl = box.querySelector('.tt-pb-anim-list');
        if (listEl) listEl.scrollTop = prevScrollTop;
    }

    box.querySelectorAll('.tt-pb-anim-locate').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            flashLocateGroup(lastScannedAnimGroups[idx]);
        });
    });

    // 原地更新状态：不重绘整个列表、不重新排序、绝不回顶
    box.querySelectorAll('.tt-pb-anim-toggle').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            const group = lastScannedAnimGroups[idx];
            if (!group) return;
            const currentlyPaused = group.pausedCount > 0 && group.runningCount === 0;
            setAnimGroupPaused(group, !currentlyPaused);
            syncAnimRowUI(box, idx);
        });
    });

    document.getElementById('tt_pb_anim_pause_all')?.addEventListener('click', () => {
        let count = 0;
        for (let i = 0; i < lastScannedAnimGroups.length; i++) {
            count += setAnimGroupPaused(lastScannedAnimGroups[i], true);
            syncAnimRowUI(box, i);
        }
        if (window.toastr) {
            window.toastr.success(count > 0 ? `已暂停当前 ${count} 处动效（随时可单条或全部恢复）。` : '全部动效已处于暂停状态。');
        }
    });

    document.getElementById('tt_pb_anim_resume_all')?.addEventListener('click', () => {
        resumeAllManualAnimations(false);
        for (let i = 0; i < lastScannedAnimGroups.length; i++) {
            syncAnimRowUI(box, i);
        }
    });

    document.getElementById('tt_pb_anim_rescan')?.addEventListener('click', () => renderAnimManagerBox(true, true));
    document.getElementById('tt_pb_anim_close')?.addEventListener('click', () => box.classList.remove('open'));
}

function toggleAnimManagerBox() {
    const box = document.getElementById('tt_pb_anim_box');
    if (!box) return;
    if (box.classList.contains('open')) {
        box.classList.remove('open');
    } else {
        renderAnimManagerBox(true, false);
    }
}


// ----------------------------------------------------------------------------
// 模块 F：切后台秒存防丢消息（变动标记+冷却）、生成期防息屏（自动礼让砚台）
//         & 流式防丢草稿与一键补回（零定时器，1.8秒节流同步暂存）
// ----------------------------------------------------------------------------
let chatDirty = false;
let isFlushingSave = false;
let lastFlushSaveTs = 0;
let wakeLockSentinel = null;
const FLUSH_SAVE_COOLDOWN_MS = 3500;

const STREAM_DRAFT_KEY = 'qingzhou_tt_stream_draft_v1';
const STREAM_DRAFT_BAR_ID = 'tt_pb_draft_bar';
const STREAM_DRAFT_THROTTLE_MS = 1800;
const STREAM_DRAFT_MAX_CHARS = 160000;
const STREAM_DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let activeDraftSession = null;
let lastDraftWriteTs = 0;
let draftCheckTimer = null;

function isStMateKeepAliveActive() {
    const ctx = getContextSafe();
    const sm = ctx?.extensionSettings?.st_mate;
    return Boolean(sm && sm.shellEnabled && sm.keepAliveDuringGeneration);
}

function markChatDirty() {
    chatDirty = true;
}

function clearChatDirty() {
    chatDirty = false;
}

function getCurrentChatIdentity(ctx = getContextSafe()) {
    if (!ctx) return null;
    const isGroup = ctx.groupId !== undefined && ctx.groupId !== null && String(ctx.groupId) !== '';
    const hasChar = ctx.characterId !== undefined && ctx.characterId !== null && String(ctx.characterId) !== '';
    const chatId = typeof ctx.getCurrentChatId === 'function'
        ? String(ctx.getCurrentChatId() || '')
        : String(ctx.chatId || '');
    if (!isGroup && !hasChar && !chatId) return null;

    const ownerKey = isGroup ? `g:${ctx.groupId}` : `c:${ctx.characterId ?? ''}`;
    const charName = isGroup
        ? (ctx.name2 || 'AI')
        : (ctx.characters?.[ctx.characterId]?.name || ctx.name2 || 'AI');
    return {
        chatKey: `${ownerKey}::${chatId}`,
        charName: String(charName || 'AI'),
    };
}

function readStreamDraft() {
    try {
        const raw = window.localStorage?.getItem(STREAM_DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.text !== 'string' || !parsed.chatKey) return null;
        if (Date.now() - (Number(parsed.updatedAt) || 0) > STREAM_DRAFT_MAX_AGE_MS) {
            window.localStorage.removeItem(STREAM_DRAFT_KEY);
            return null;
        }
        return parsed;
    } catch (_) {
        return null;
    }
}

function writeStreamDraft(payload) {
    if (!payload || !payload.chatKey || typeof payload.text !== 'string') return;
    const trimmed = payload.text.trim();
    if (trimmed.length < 4) return;
    try {
        const safePayload = {
            chatKey: String(payload.chatKey),
            charName: String(payload.charName || 'AI'),
            genType: String(payload.genType || 'normal'),
            genStartChatLen: Number(payload.genStartChatLen) || 0,
            text: payload.text.length > STREAM_DRAFT_MAX_CHARS
                ? payload.text.slice(0, STREAM_DRAFT_MAX_CHARS)
                : payload.text,
            reasoning: typeof payload.reasoning === 'string' && payload.reasoning
                ? payload.reasoning.slice(0, 40000)
                : '',
            status: payload.status === 'completed' ? 'completed' : 'streaming',
            updatedAt: Date.now(),
        };
        window.localStorage?.setItem(STREAM_DRAFT_KEY, JSON.stringify(safePayload));
        lastDraftWriteTs = safePayload.updatedAt;
    } catch (_) {}
}

function clearStreamDraft(expectedChatKey = null) {
    try {
        if (expectedChatKey) {
            const cur = readStreamDraft();
            if (cur && cur.chatKey !== expectedChatKey) return;
        }
        window.localStorage?.removeItem(STREAM_DRAFT_KEY);
    } catch (_) {}
}

function removeStreamDraftBar() {
    document.getElementById(STREAM_DRAFT_BAR_ID)?.remove();
}

function beginStreamDraftSession(genType = 'normal') {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.streamDraftGuard) {
        activeDraftSession = null;
        return;
    }
    // 跳过后台静默摘要、替写用户输入等非角色回复任务
    if (genType === 'quiet' || genType === 'impersonate') {
        activeDraftSession = null;
        return;
    }
    const ctx = getContextSafe();
    const idInfo = getCurrentChatIdentity(ctx);
    if (!idInfo) {
        activeDraftSession = null;
        return;
    }
    removeStreamDraftBar();
    activeDraftSession = {
        chatKey: idInfo.chatKey,
        charName: idInfo.charName,
        genType,
        genStartChatLen: Array.isArray(ctx?.chat) ? ctx.chat.length : 0,
        text: '',
        reasoning: '',
        finalized: false,
    };
    lastDraftWriteTs = 0;
}

function onStreamTokenReceived(payload) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.streamDraftGuard) return;
    if (!activeDraftSession) {
        if (!isGenerating) return;
        beginStreamDraftSession('normal');
        if (!activeDraftSession) return;
    }

    let incoming = '';
    if (typeof payload === 'string') {
        incoming = payload;
    } else if (payload && typeof payload === 'object') {
        incoming = typeof payload.text === 'string'
            ? payload.text
            : (typeof payload.mes === 'string' ? payload.mes : '');
        if (typeof payload.reasoning === 'string' && payload.reasoning) {
            activeDraftSession.reasoning = payload.reasoning;
        }
    }
    if (!incoming) return;

    activeDraftSession.text = incoming;
    const now = Date.now();
    if (now - lastDraftWriteTs >= STREAM_DRAFT_THROTTLE_MS) {
        writeStreamDraft({
            ...activeDraftSession,
            status: 'streaming',
        });
    }
}

function flushActiveStreamDraftNow(status = 'streaming') {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.streamDraftGuard || !activeDraftSession) return;
    if (activeDraftSession.text && activeDraftSession.text.trim().length >= 4) {
        writeStreamDraft({
            ...activeDraftSession,
            status,
        });
    }
}

function finalizeStreamDraftSnapshot() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.streamDraftGuard) {
        activeDraftSession = null;
        return;
    }
    const ctx = getContextSafe();
    const idInfo = getCurrentChatIdentity(ctx);
    const chatArr = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const lastMsg = chatArr.length > 0 ? chatArr[chatArr.length - 1] : null;

    if (lastMsg && !lastMsg.is_user && !lastMsg.is_system && typeof lastMsg.mes === 'string' && lastMsg.mes.trim().length >= 4) {
        const base = activeDraftSession || (idInfo ? {
            chatKey: idInfo.chatKey,
            charName: lastMsg.name || idInfo.charName,
            genType: 'normal',
            genStartChatLen: Math.max(0, chatArr.length - 1),
        } : null);
        if (base) {
            writeStreamDraft({
                ...base,
                charName: lastMsg.name || base.charName,
                text: lastMsg.mes,
                reasoning: typeof lastMsg.extra?.reasoning === 'string' ? lastMsg.extra.reasoning : (activeDraftSession?.reasoning || ''),
                status: 'completed',
            });
        }
    } else if (activeDraftSession && activeDraftSession.text.trim().length >= 4) {
        writeStreamDraft({
            ...activeDraftSession,
            status: 'completed',
        });
    }
    activeDraftSession = null;
}

function isDraftAlreadyInChat(draft, chatArr) {
    if (!draft || !Array.isArray(chatArr) || chatArr.length === 0) return false;
    const target = draft.text.trim();
    if (target.length < 4) return true;
    const headLen = Math.min(80, target.length);
    const targetHead = target.slice(0, headLen);

    const startIdx = Math.max(0, chatArr.length - 3);
    for (let i = chatArr.length - 1; i >= startIdx; i--) {
        const msg = chatArr[i];
        if (!msg || msg.is_user) continue;
        const candidates = [];
        if (typeof msg.mes === 'string') candidates.push(msg.mes);
        if (Array.isArray(msg.swipes)) {
            for (const sw of msg.swipes) {
                if (typeof sw === 'string') candidates.push(sw);
            }
        }
        for (const c of candidates) {
            const ct = c.trim();
            if (!ct) continue;
            if (ct === target) return true;
            if (ct.startsWith(targetHead) && ct.length >= Math.floor(target.length * 0.9)) {
                return true;
            }
        }
    }
    return false;
}

function formatDraftAge(updatedAt) {
    const sec = Math.max(0, Math.floor((Date.now() - (Number(updatedAt) || 0)) / 1000));
    if (sec < 60) return '刚刚';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hr = Math.floor(min / 60);
    return `${hr} 小时前`;
}

async function copyTextWithFallback(text) {
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (_) {}
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (_) {
        return false;
    }
}

async function recoverStreamDraftToChat(draft) {
    const ctx = getContextSafe();
    if (!ctx || !Array.isArray(ctx.chat)) {
        if (window.toastr) window.toastr.warning('当前聊天尚未就绪，请先点「复制原文」备份。');
        return;
    }
    const curId = getCurrentChatIdentity(ctx);
    if (!curId || curId.chatKey !== draft.chatKey) {
        if (window.toastr) window.toastr.warning('当前已切换到其他聊天，请切回原聊天再补回或先复制原文。');
        return;
    }

    if (isDraftAlreadyInChat(draft, ctx.chat)) {
        clearStreamDraft(draft.chatKey);
        removeStreamDraftBar();
        if (window.toastr) window.toastr.info('该回复已在当前聊天记录中，已自动清除草稿。');
        return;
    }

    const text = draft.text;
    const lastMsg = ctx.chat.length > 0 ? ctx.chat[ctx.chat.length - 1] : null;
    let pushedNew = false;
    let newMsg = null;

    if (
        draft.genType === 'continue'
        && lastMsg && !lastMsg.is_user && !lastMsg.is_system
        && typeof lastMsg.mes === 'string'
        && text.startsWith(lastMsg.mes.trim().slice(0, Math.min(40, lastMsg.mes.trim().length)))
    ) {
        lastMsg.mes = text;
        if (Array.isArray(lastMsg.swipes) && lastMsg.swipes.length > 0) {
            const sIdx = Number.isInteger(lastMsg.swipe_id) ? lastMsg.swipe_id : 0;
            lastMsg.swipes[sIdx] = text;
        }
    } else if (
        draft.genType === 'swipe'
        && lastMsg && !lastMsg.is_user && !lastMsg.is_system
        && ctx.chat.length === draft.genStartChatLen
    ) {
        if (!Array.isArray(lastMsg.swipes)) {
            lastMsg.swipes = [lastMsg.mes || ''];
        }
        lastMsg.swipes.push(text);
        lastMsg.swipe_id = lastMsg.swipes.length - 1;
        lastMsg.mes = text;
        if (Array.isArray(lastMsg.swipe_info)) {
            lastMsg.swipe_info.push({ send_date: new Date().toISOString() });
        }
    } else {
        newMsg = {
            name: draft.charName || curId.charName || 'AI',
            is_user: false,
            is_system: false,
            send_date: new Date().toISOString(),
            mes: text,
            swipes: [text],
            swipe_id: 0,
            extra: draft.reasoning ? { reasoning: draft.reasoning } : {},
        };
        ctx.chat.push(newMsg);
        pushedNew = true;
    }

    try {
        const saveFn = typeof ctx.saveChatConditional === 'function'
            ? ctx.saveChatConditional
            : (typeof ctx.saveChat === 'function' ? ctx.saveChat : null);
        if (saveFn) {
            await saveFn.call(ctx);
        }
        const env = detectEnv();
        if (!env.isBoundedSurface && pushedNew && typeof ctx.addOneMessage === 'function') {
            ctx.addOneMessage(newMsg);
        } else if (typeof ctx.reloadCurrentChat === 'function') {
            await ctx.reloadCurrentChat();
        }
        clearStreamDraft(draft.chatKey);
        removeStreamDraftBar();
        if (window.toastr) {
            const tailTip = draft.status === 'streaming'
                ? '已补回中断内容并存盘，点原生「继续」即可接着写！'
                : '已补回未落盘的完整回复并存盘！';
            window.toastr.success(tailTip);
        }
    } catch (err) {
        console.warn('[轻舟] recoverStreamDraftToChat failed:', err);
        if (window.toastr) window.toastr.error('自动写入失败，已保留草稿，请先点「复制原文」。');
    }
}

function showStreamDraftRecoveryBar(draft) {
    removeStreamDraftBar();
    const title = draft.status === 'streaming' ? '⛵ 发现流式中断草稿' : '⛵ 发现未落盘回复';
    const cleanText = draft.text.replace(/\s+/g, ' ').trim();
    const preview = cleanText.length <= 72
        ? cleanText
        : `${cleanText.slice(0, 34)} …… ${cleanText.slice(-30)}`;

    const bar = document.createElement('div');
    bar.id = STREAM_DRAFT_BAR_ID;
    bar.className = 'tt-pb-draft-bar';
    bar.innerHTML = `
        <div class="tt-pb-draft-head">
            <span>${title}</span>
            <span class="tt-pb-draft-meta">${escapeHtml(draft.charName)} · 约 ${draft.text.length} 字 · ${formatDraftAge(draft.updatedAt)}</span>
        </div>
        <div class="tt-pb-draft-preview">${escapeHtml(preview)}</div>
        <div class="tt-pb-draft-actions">
            <button type="button" class="tt-pb-draft-btn primary" data-act="recover">一键补回楼层</button>
            <button type="button" class="tt-pb-draft-btn" data-act="copy">复制原文</button>
            <button type="button" class="tt-pb-draft-btn" data-act="discard">丢弃</button>
        </div>
    `;

    bar.querySelector('[data-act="recover"]')?.addEventListener('click', () => recoverStreamDraftToChat(draft));
    bar.querySelector('[data-act="copy"]')?.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(draft.text);
        if (window.toastr) {
            if (ok) window.toastr.success(`已复制草稿原文（约 ${draft.text.length} 字）。`);
            else window.toastr.warning('当前环境不支持自动剪贴板，请直接点「一键补回楼层」。');
        }
    });
    bar.querySelector('[data-act="discard"]')?.addEventListener('click', () => {
        clearStreamDraft(draft.chatKey);
        removeStreamDraftBar();
    });

    document.body.appendChild(bar);
}

function checkStreamDraftRecovery() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.streamDraftGuard || isGenerating) {
        removeStreamDraftBar();
        return;
    }
    const draft = readStreamDraft();
    if (!draft) {
        removeStreamDraftBar();
        return;
    }
    const ctx = getContextSafe();
    const curId = getCurrentChatIdentity(ctx);
    if (!curId || curId.chatKey !== draft.chatKey) {
        removeStreamDraftBar();
        return;
    }
    if (isDraftAlreadyInChat(draft, ctx.chat)) {
        clearStreamDraft(draft.chatKey);
        removeStreamDraftBar();
        return;
    }
    showStreamDraftRecoveryBar(draft);
}

function scheduleDraftRecoveryCheck(delay = 500) {
    if (draftCheckTimer) clearTimeout(draftCheckTimer);
    draftCheckTimer = setTimeout(() => {
        draftCheckTimer = null;
        checkStreamDraftRecovery();
    }, delay);
}

function flushSaveIfDirty(forceImmediate = false) {
    const cfg = getSettings();
    const shouldSave = Boolean(cfg.enabled && (cfg.flushSaveOnHide || cfg.streamDraftGuard));
    if (!shouldSave) return;
    if (!chatDirty || isFlushingSave) return;

    const now = Date.now();
    if (!forceImmediate && now - lastFlushSaveTs < FLUSH_SAVE_COOLDOWN_MS) return;

    const ctx = getContextSafe();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
        chatDirty = false;
        return;
    }

    const saveFn = typeof ctx.saveChatConditional === 'function'
        ? ctx.saveChatConditional
        : (typeof ctx.saveChat === 'function' ? ctx.saveChat : null);
    if (!saveFn) return;

    const savedChatKey = getCurrentChatIdentity(ctx)?.chatKey || null;
    chatDirty = false;
    isFlushingSave = true;
    lastFlushSaveTs = now;
    try {
        const res = saveFn.call(ctx);
        if (res && typeof res.then === 'function') {
            res.then(() => {
                // 仅在存盘 Promise 真正成功后清除“已完成”草稿，根治生成完立刻刷新丢失问题
                const d = readStreamDraft();
                if (d && d.status === 'completed' && (!savedChatKey || d.chatKey === savedChatKey)) {
                    clearStreamDraft(d.chatKey);
                }
            }).catch(() => {
                // 存盘失败时保留草稿并恢复 dirty 标记，供切后台/重进兜底
                chatDirty = true;
            }).finally(() => {
                isFlushingSave = false;
            });
        } else {
            const d = readStreamDraft();
            if (d && d.status === 'completed' && (!savedChatKey || d.chatKey === savedChatKey)) {
                clearStreamDraft(d.chatKey);
            }
            isFlushingSave = false;
        }
    } catch (_) {
        chatDirty = true;
        isFlushingSave = false;
    }
}

async function acquireGenWakeLock() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.wakeLockOnGen) return;
    // 若用户已在砚台内主动开启「生成中后台防断连」，礼让屏幕常亮锁避免重复申请
    if (isStMateKeepAliveActive()) return;
    if (document.visibilityState !== 'visible') return;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;

    try {
        const sentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel = sentinel;
        sentinel.addEventListener('release', () => {
            if (wakeLockSentinel === sentinel) {
                wakeLockSentinel = null;
            }
        });
    } catch (_) {}
}

function releaseGenWakeLock() {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (sentinel && !sentinel.released && typeof sentinel.release === 'function') {
        try {
            sentinel.release().catch(() => {});
        } catch (_) {}
    }
}

function onPageHideOrBackground() {
    // 正在流式吐字时立刻同步把最新文本写入本地草稿（毫秒级同步落盘）
    if (isGenerating) {
        flushActiveStreamDraftNow('streaming');
    }
    // 仅在聊天确实有未落盘变动时触发一次存盘，绝不碰任何音频/媒体播放
    flushSaveIfDirty(false);
    releaseGenWakeLock();
}

function onVisibilityChangeForSaveAndWake() {
    if (document.visibilityState === 'hidden') {
        onPageHideOrBackground();
    } else if (document.visibilityState === 'visible' && isGenerating) {
        acquireGenWakeLock();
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
    const hostLabel = env.isTauri ? 'TauriTavern' : 'Web';
    const osLabel = env.isIOS ? 'iOS' : (env.isAndroid ? 'Android' : 'Desktop');

    const toggleRow = (id, label, checked) => `
        <label class="tt-pb-item">
            <span class="tt-pb-item-label">${label}</span>
            <input id="${id}" class="tt-pb-checkbox" type="checkbox" ${checked ? 'checked' : ''} />
        </label>`;

    const chipBtn = (id, label, active) => `
        <button id="${id}" type="button" class="tt-pb-chip${active ? ' active' : ''}" aria-pressed="${active ? 'true' : 'false'}">${active ? '✓ ' : ''}${label}</button>`;

    const html = `
<div id="${PANEL_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>轻舟 · TT 性能助手</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="tt-pb-settings-group">
            <div class="tt-pb-env-bar">
                <span><span class="tt-pb-env-dot"></span><b>${hostLabel}</b> · ${osLabel}</span>
                <span class="tt-pb-env-tag">v2.3.2</span>
            </div>

            <div class="tt-pb-card">
                <div class="tt-pb-card-title">核心优化</div>
                ${toggleRow('tt_pb_enabled', '总开关', cfg.enabled)}
                ${toggleRow('tt_pb_drawer_fast', '顶栏抽屉首滑优化', cfg.drawerInstantScroll)}
                ${toggleRow('tt_pb_noop_guard', '防插件空转拦截', cfg.noopDomGuard)}
                ${toggleRow('tt_pb_gpu_cool', '温和 GPU 降温', cfg.gentleGpuCool)}
                ${toggleRow('tt_pb_offscreen_cool', '屏外楼层毛玻璃与动画减负', cfg.offscreenFloorCool)}
                ${toggleRow('tt_pb_ios_anti_oom', 'iOS 抗闪退内存释放（真卸载旧框架/大图/闭合抽屉）', cfg.iosAntiOom)}
                ${toggleRow('tt_pb_flush_save', '切后台秒存防丢消息', cfg.flushSaveOnHide)}
                ${toggleRow('tt_pb_stream_draft', '流式防丢草稿（中断一键补回）', cfg.streamDraftGuard)}
                ${toggleRow('tt_pb_wake_lock', '生成期防息屏', cfg.wakeLockOnGen)}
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
                        ${chipBtn('tt_pb_audit_global', '全局', cfg.auditGlobalRegex)}
                        ${chipBtn('tt_pb_audit_preset', '预设', cfg.auditPresetRegex)}
                        ${chipBtn('tt_pb_audit_scoped', '局部', cfg.auditScopedRegex)}
                    </div>
                </div>
                ${toggleRow('tt_pb_keep_last_swipe', '清理时保留最新楼分支', cfg.keepLastSwipeOnClean)}
            </div>

            <div id="tt_pb_stats_box" class="tt-pb-stats-card">点击「刷新诊断」查看当前 DOM 状态</div>
            <div id="tt_pb_storage_box" class="tt-pb-storage-box"></div>
            <div id="tt_pb_anim_box" class="tt-pb-anim-box"></div>
            <div id="tt_pb_regex_audit_box" class="tt-pb-regex-audit-box"></div>

            <div class="tt-pb-btn-grid">
                <button id="tt_pb_btn_refresh" type="button" class="tt-pb-action-btn">刷新诊断</button>
                <button id="tt_pb_btn_pause_anim" type="button" class="tt-pb-action-btn">动画管理</button>
                <button id="tt_pb_btn_regex_audit" type="button" class="tt-pb-action-btn">体检正则</button>
                <button id="tt_pb_btn_regex_bench" type="button" class="tt-pb-action-btn">正则测速</button>
                <button id="tt_pb_btn_rescan" type="button" class="tt-pb-action-btn">收起旧楼</button>
                <button id="tt_pb_btn_expand_all" type="button" class="tt-pb-action-btn">全部展开</button>
                <button id="tt_pb_btn_clean_swipes" type="button" class="tt-pb-action-btn tt-pb-span-2">清理隐藏分支</button>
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

    bindCheckbox('tt_pb_enabled', 'enabled', () => {
        applyBodyClasses();
        if (!getSettings().enabled) releaseGenWakeLock();
        scheduleScan(50);
    });
    bindCheckbox('tt_pb_drawer_fast', 'drawerInstantScroll', applyBodyClasses);
    bindCheckbox('tt_pb_noop_guard', 'noopDomGuard', applyBodyClasses);
    bindCheckbox('tt_pb_gpu_cool', 'gentleGpuCool', applyBodyClasses);
    bindCheckbox('tt_pb_offscreen_cool', 'offscreenFloorCool', syncOffscreenFloorCool);
    bindCheckbox('tt_pb_ios_anti_oom', 'iosAntiOom', () => {
        applyBodyClasses();
        restoreAllCollapsed();
        scheduleScan(60);
    });
    bindCheckbox('tt_pb_flush_save', 'flushSaveOnHide', () => {
        if (!getSettings().flushSaveOnHide) clearChatDirty();
    });
    bindCheckbox('tt_pb_stream_draft', 'streamDraftGuard', () => {
        if (!getSettings().streamDraftGuard) {
            activeDraftSession = null;
            clearStreamDraft();
            removeStreamDraftBar();
        } else {
            scheduleDraftRecoveryCheck(150);
        }
    });
    bindCheckbox('tt_pb_wake_lock', 'wakeLockOnGen', () => {
        if (!getSettings().wakeLockOnGen) releaseGenWakeLock();
        else if (isGenerating) acquireGenWakeLock();
    });
    bindCheckbox('tt_pb_collapse_iframes', 'collapseOldIframes', () => { restoreAllCollapsed(); scheduleScan(50); });
    bindCheckbox('tt_pb_collapse_html', 'collapseOldHtml', () => { restoreAllCollapsed(); scheduleScan(50); });
    bindCheckbox('tt_pb_keep_last_swipe', 'keepLastSwipeOnClean');
    const bindChip = (id, key, label) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('click', () => {
            const c = getSettings();
            const next = !c[key];
            c[key] = next;
            el.classList.toggle('active', next);
            el.setAttribute('aria-pressed', next ? 'true' : 'false');
            el.textContent = `${next ? '✓ ' : ''}${label}`;
            saveSettings();
        });
    };
    bindChip('tt_pb_audit_global', 'auditGlobalRegex', '全局');
    bindChip('tt_pb_audit_preset', 'auditPresetRegex', '预设');
    bindChip('tt_pb_audit_scoped', 'auditScopedRegex', '局部');

    bindNumber('tt_pb_keep_recent_char', 'keepRecentCharCount', 0, 20, () => {
        restoreAllCollapsed();
        scheduleScan(50);
    });

    document.getElementById('tt_pb_btn_pause_anim')?.addEventListener('click', toggleAnimManagerBox);
    updateAnimButtonBadge();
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
        } else {
            if (event_types.CHAT_CHANGED) {
                eventSource.on(event_types.CHAT_CHANGED, () => {
                    resetGenerationState();
                    setTimeout(syncOffscreenFloorCool, 250);
                });
            }
            if (event_types.CHAT_LOADED) {
                eventSource.on(event_types.CHAT_LOADED, () => setTimeout(syncOffscreenFloorCool, 250));
            }
        }

        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED, onGenerationStart);
        }
        const streamTokenEvent = event_types.STREAM_TOKEN_RECEIVED || 'stream_token_received';
        eventSource.on(streamTokenEvent, onStreamTokenReceived);
        if (event_types.GENERATION_ENDED) {
            eventSource.on(event_types.GENERATION_ENDED, onGenerationEnd);
        }
        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, onGenerationEnd);
        }

        // 变动标记：仅在聊天确实发生写入/编辑/切分支时标记待存
        const dirtyEvents = [
            event_types.MESSAGE_SENT,
            event_types.MESSAGE_RECEIVED,
            event_types.CHARACTER_MESSAGE_RENDERED,
            event_types.MESSAGE_EDITED,
            event_types.MESSAGE_SWIPED,
        ].filter(Boolean);
        for (const ev of dirtyEvents) {
            eventSource.on(ev, markChatDirty);
        }
        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, () => {
                clearChatDirty();
                pruneDetachedManualAnims();
                removeStreamDraftBar();
                scheduleDraftRecoveryCheck(500);
            });
        }
        if (event_types.CHAT_LOADED) {
            eventSource.on(event_types.CHAT_LOADED, () => {
                clearChatDirty();
                pruneDetachedManualAnims();
                scheduleDraftRecoveryCheck(500);
            });
        }
    }

    document.addEventListener('visibilitychange', onVisibilityChangeForSaveAndWake);
    window.addEventListener('pagehide', onPageHideOrBackground);


    if (!env.isBoundedSurface) {
        scheduleScan(700);
    } else {
        setTimeout(syncOffscreenFloorCool, 700);
    }

    scheduleDraftRecoveryCheck(900);
    console.log(`[轻舟-TT] v2.3.2 已加载 (Tauri=${env.isTauri}, Bounded=${env.isBoundedSurface}, iOS=${env.isIOS})`);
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
