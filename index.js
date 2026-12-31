const MODULE_NAME = 'tt_perf_booster';
const PANEL_ID = 'tt_pb_settings_panel';
const VERSION = '2.4.1';

const DEFAULT_SETTINGS = {
    enabled: true,
    drawerInstantScroll: true,
    noopDomGuard: true,
    gentleGpuCool: false,
    offscreenFloorCool: true,
    resumeWakeRepaint: true,
    streamCoolShield: true,
    longInputOptimize: true,
    styleDedupeAndPin: true,
    iosAntiOom: true,
    bgMemorySlim: true,
    flushSaveOnHide: true,
    streamDraftGuard: true,
    wakeLockOnGen: true,
    silentNoAudioKeepAlive: true,
    collapseOldIframes: true,
    collapseOldHtml: true,
    collapseBarStyle: 'guide',
    keepRecentCharCount: 1,
    keepLastSwipeOnClean: true,
    auditGlobalRegex: true,
    auditPresetRegex: true,
    auditScopedRegex: false,
    ignoredRegexIds: [],
};

function detectEnv() {
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/i.test(ua);
    const isWebKit = isIOS || (!isAndroid && /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(ua));
    const isTauri = Boolean(window.__TAURITAVERN__ || window.__TAURITAVERN_HOST__);
    const chatSurfaceApi = window.__TAURITAVERN__?.api?.chatSurface || null;
    const isBoundedSurface = chatSurfaceApi?.isManagedOwnershipRequired?.() === true;
    const isLocalhost = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/i.test(location.hostname || '');
    const isSD = isAndroid && isLocalhost;
    return { isIOS, isAndroid, isWebKit, isTauri, isBoundedSurface, chatSurfaceApi, isSD, isLocalhost };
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
let activeToolTab = '';
let storageDetailOpen = false;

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

// ----------------------------------------------------------------------------
// 跨插件只读协同检测（柏宝箱/柏宝库、砚台、星仪）
// ----------------------------------------------------------------------------
function getBaiBaiSaveGenerateState() {
    try {
        const st = window.__baiBaiToolkitSaveGenerateFetchPatched;
        if (!st || typeof st !== 'object') return null;
        if (typeof st.isEnabled === 'function' && st.isEnabled() !== true) return null;
        return st;
    } catch (_) {
        return null;
    }
}

function getRawCurrentChatId(ctx = getContextSafe()) {
    try {
        if (!ctx) return '';
        const id = typeof ctx.getCurrentChatId === 'function'
            ? ctx.getCurrentChatId()
            : (ctx.chatId || ctx.characters?.[ctx.characterId]?.chat || '');
        return String(id || '').trim();
    } catch (_) {
        return '';
    }
}

function isBaiBaiOwningChatSave(ctx = getContextSafe()) {
    const sg = getBaiBaiSaveGenerateState();
    if (!sg || sg.backendAvailable !== true) return false;
    const chatId = getRawCurrentChatId(ctx);
    if (!chatId) return false;
    if (sg.activeGenerateChatIds?.has?.(chatId)) return true;
    if (sg.localRequestGuards?.has?.(chatId)) return true;
    if (Array.isArray(sg.pendingJobs)) {
        for (let i = 0; i < sg.pendingJobs.length; i++) {
            const job = sg.pendingJobs[i];
            if (job && !job.consumed && String(job.save?.chatId || '').trim() === chatId) {
                return true;
            }
        }
    }
    return false;
}

function isBaiBaiRecoveringChat(ctx = getContextSafe()) {
    const sg = getBaiBaiSaveGenerateState();
    if (!sg) return false;
    const chatId = getRawCurrentChatId(ctx);
    if (!chatId) return false;
    if (sg.recoveryLocks?.has?.(chatId)) return true;
    if (sg.resumeCheckPromises?.has?.(chatId)) return true;
    if (sg.resumeCheckTimer && String(sg.resumeCheckScheduledChatId || '') === chatId) return true;
    if (sg.resumeDisplays && sg.resumeDisplays.size > 0) return true;
    return false;
}

function isFloorExternallyHibernated(mes) {
    if (!mes || mes.nodeType !== 1) return false;
    const cl = mes.classList;
    if (!cl) return false;
    return Boolean(
        cl.contains('stm-mes-hibernate')
        || mes.dataset?.stmOffscreen === '1'
        || cl.contains('bai-bai-toolkit-long-chat-contained')
        || cl.contains('st-oce-tt-dormant')
        || cl.contains('st-oce-tt-deep-unloaded')
    );
}

function notifyFloorHeightChanged(el) {
    const mes = el?.closest?.('.mes');
    if (!mes || !mes.style) return;
    try {
        mes.style.removeProperty('--stm-floor-h');
        mes.style.removeProperty('--tt-pb-floor-h');
        for (let i = mes.style.length - 1; i >= 0; i--) {
            const prop = mes.style[i];
            if (prop && prop.startsWith('--bai-bai-') && prop.includes('height')) {
                mes.style.removeProperty(prop);
            }
        }
        if (mes.dataset?.ocePrewarmed === '1') {
            mes.style.containIntrinsicBlockSize = '';
            delete mes.dataset.ocePrewarmed;
        }
    } catch (_) {}
}

function applyBodyClasses() {
    const cfg = getSettings();
    const active = !!cfg.enabled;
    document.body.classList.toggle('tt-pb-drawer-fast', active && !!cfg.drawerInstantScroll);
    document.body.classList.toggle('tt-pb-gpu-cool', active && !!cfg.gentleGpuCool);
    document.body.classList.toggle('tt-pb-long-input', active && !!cfg.longInputOptimize);
    document.body.classList.toggle('tt-pb-bar-line', cfg.collapseBarStyle === 'line');
    if (!active || !cfg.streamCoolShield || !isGenerating) {
        document.body.classList.remove('tt-pb-streaming-cool');
    }
    const useClosedDrawerIso = active && !!cfg.iosAntiOom && !isTtPanelRuntimeActive() && !document.body.classList.contains('stm-turbo-active');
    document.body.classList.toggle('tt-pb-closed-drawer-iso', useClosedDrawerIso);
    document.body.classList.toggle('tt-pb-media-clamp', active && !!cfg.iosAntiOom);
    syncNoopGuardState();
    syncOffscreenFloorCool();
    syncLongInputOptimize();
    syncFloorZeroStylePin();
    if (!active || !cfg.styleDedupeAndPin) {
        restoreDedupedStyles();
    }
}

// ----------------------------------------------------------------------------
// 模块 0：通用防插件空转拦截（豁免 #custom-style 保护主题与日夜切换）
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
                        if (Boolean(force) === has) return has;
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
                            if (normalize(val) === desc.get.call(this)) return;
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
                        if (!this.contains(tokens[i])) { allHave = false; break; }
                    }
                    if (allHave) return;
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
                        if (this.contains(tokens[i])) { anyHas = true; break; }
                    }
                    if (!anyHas) return;
                }
                return origRemove.apply(this, tokens);
            };
        }
    } catch (_) {}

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
                        if (
                            tag !== 'TEXTAREA' && tag !== 'INPUT' && tag !== 'SCRIPT'
                            && this.id !== 'custom-style'
                            && !this.isContentEditable
                        ) {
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
                        if (this.getPropertyValue(prop) === '') return '';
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
// 模块 A：极轻量旧角色楼层无损收起（纯透明引线/细线融合 + 全家桶防误折）
// ----------------------------------------------------------------------------
function removeRecollapseBars(scope = document) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll('.tt-pb-recollapse-bar').forEach((bar) => bar.remove());
}

const THIRD_PARTY_PLACEHOLDER_RE = /(?:cocktail|baibai|bai[-_]bai|bby[-_]|st[-_]mate|(?:^|\s)stm-|yte[-_]|yt-ps-|yt-memory|yt-gp-|jd-bookshelf|scl-|omnic-|oce-|placeholder|zheye|huansheng|anima[-_])/i;

function isThirdPartyPlaceholder(el) {
    if (!el || el.nodeType !== 1) return false;
    const cls = typeof el.className === 'string' ? el.className : '';
    const id = el.id || '';
    if (THIRD_PARTY_PLACEHOLDER_RE.test(cls) || THIRD_PARTY_PLACEHOLDER_RE.test(id)) return true;
    if (el.dataset?.oceTfold === '1' || el.dataset?.oceTfoldBtn === '1') return true;
    return false;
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
            notifyFloorHeightChanged(iframe);
        } catch (_) {}
    }, 110);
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
    label.textContent = isIframe ? '▴ 内嵌网页已展开' : '▴ 状态栏已展开';

    const actions = document.createElement('div');
    actions.className = 'tt-pb-recollapse-actions';

    if (isIframe) {
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.className = 'tt-pb-recollapse-btn';
        reloadBtn.textContent = '重载';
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
    label.textContent = isIframe ? '▸ 内嵌网页已收起' : '▸ 状态栏已收起';

    const rule = document.createElement('span');
    rule.className = 'tt-pb-collapsed-guide-rule';
    rule.setAttribute('aria-hidden', 'true');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tt-pb-collapsed-btn';
    btn.textContent = '展开';

    box.appendChild(label);
    box.appendChild(rule);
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

function isBridgeOrManagedIframe(iframe) {
    if (!iframe || iframe.nodeType !== 1) return false;
    return Boolean(
        iframe.dataset?.ttRuntimeManaged === '1'
        || iframe.dataset?.oceUnloaded === '1'
        || iframe.hasAttribute?.('data-oce-keep-alive')
        || iframe.hasAttribute?.('data-keep-alive')
        || iframe.hasAttribute?.('data-no-unload')
        || /^TH-message--/i.test(iframe.id || '')
        || iframe.closest?.('[data-tt-runtime-slot-id], .TH-render, [data-jsr-slot], .xiaobaix-iframe-wrapper')
    );
}

function unloadIframeMemory(iframe) {
    if (!iframe || !iframe.isConnected || isBridgeOrManagedIframe(iframe)) return;
    if (unloadedIframeSources.has(iframe)) return;
    try {
        const hasSrcdoc = iframe.hasAttribute('srcdoc');
        const srcdocVal = hasSrcdoc ? iframe.getAttribute('srcdoc') : null;
        const srcAttr = iframe.getAttribute('src');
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
    notifyFloorHeightChanged(el);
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
        notifyFloorHeightChanged(el);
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
        notifyFloorHeightChanged(el);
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
        notifyFloorHeightChanged(el);
    });
    scope.querySelectorAll('.tt-pb-iframe-collapsed').forEach((el) => {
        el.classList.remove('tt-pb-iframe-collapsed');
        delete el.dataset.ttPbHidden;
        restoreIframeMemory(el);
        notifyFloorHeightChanged(el);
    });
}

function isLightweightStatusBlock(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.classList.contains('tt-pb-collapsed-box') || el.classList.contains('tt-pb-recollapse-bar')) return false;
    if (isThirdPartyPlaceholder(el)) return false;
    if (el.dataset && (el.dataset.ttPbExpanded === '1' || el.dataset.ttPbHidden === '1')) return false;

    const tag = el.tagName;
    if (tag === 'P' || tag === 'SPAN' || tag === 'BR' || tag === 'HR' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'IFRAME') {
        return false;
    }
    if (el.querySelector && el.querySelector('iframe')) return false;

    if (tag === 'TABLE' && (el.dataset?.oceTfold === '1' || el.nextElementSibling?.dataset?.oceTfoldBtn === '1')) {
        return false;
    }

    if (tag === 'DETAILS' || tag === 'TABLE') return true;
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'MAIN' || tag === 'ASIDE' || tag === 'FORM') {
        if (el.querySelector('style, table, svg, details')) return true;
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
    syncFloorZeroStylePin();

    if (!cfg.enabled) {
        restoreAllCollapsed(chatEl);
        restoreDedupedStyles();
        return;
    }
    if (isGenerating) return;

    if (cfg.styleDedupeAndPin) {
        dedupeFloorStyles();
    } else {
        restoreDedupedStyles();
    }

    if (!cfg.collapseOldIframes && !cfg.collapseOldHtml) {
        restoreAllCollapsed(chatEl);
        return;
    }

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
// TauriTavern 2.3+ / 2.5+ Bounded ChatSurface v1 官方 Hook 适配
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
        console.log('[轻舟-TT] 已接入 TauriTavern Bounded ChatSurface v1');
    } catch (err) {
        console.warn('[轻舟-TT] registerChatSurface skipped:', err);
    }
}

// ----------------------------------------------------------------------------
// 模块 G：样式净荷（重复 <style> 静默去重 + 第 0 楼全局美化守护）& 长文输入防卡手
// ----------------------------------------------------------------------------
const FLOOR0_PIN_ID = 'tt_pb_floor0_style_pin';
let cachedFloor0ChatKey = '';
let cachedFloor0Css = '';
let longInputBound = false;

function extractSafeCssFromRawMes(raw) {
    if (typeof raw !== 'string' || !/<style\b/i.test(raw)) return '';
    const stripped = raw.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    const out = [];
    const re = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
    let m;
    while ((m = re.exec(stripped)) !== null) {
        const css = String(m[1] || '').replace(/<\/style/gi, '').trim();
        if (css) out.push(css);
    }
    return out.join('\n\n');
}

function removeFloorZeroStylePin() {
    document.getElementById(FLOOR0_PIN_ID)?.remove();
}

function syncFloorZeroStylePin() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.styleDedupeAndPin) {
        removeFloorZeroStylePin();
        return;
    }
    if (document.getElementById('stm-floor0-style-anchor') || document.getElementById('omnic-core-f0-anchor')) {
        removeFloorZeroStylePin();
        return;
    }

    const chatEl = document.getElementById('chat');
    if (!chatEl) {
        removeFloorZeroStylePin();
        return;
    }

    const ctx = getContextSafe();
    const chatKey = getCurrentChatIdentity(ctx)?.chatKey || '';
    if (chatKey !== cachedFloor0ChatKey) {
        cachedFloor0ChatKey = chatKey;
        cachedFloor0Css = '';
    }

    const floorZeroDom = chatEl.querySelector(':scope > .mes[mesid="0"]');
    if (floorZeroDom) {
        const domStyles = floorZeroDom.querySelectorAll('style');
        if (domStyles.length > 0) {
            const parts = [];
            domStyles.forEach((s) => {
                const t = String(s.textContent || '').replace(/<\/style/gi, '').trim();
                if (t) parts.push(t);
            });
            if (parts.length > 0) cachedFloor0Css = parts.join('\n\n');
        }
        removeFloorZeroStylePin();
        return;
    }

    if (!chatEl.querySelector('.mes')) {
        removeFloorZeroStylePin();
        return;
    }

    if (!cachedFloor0Css && Array.isArray(ctx?.chat) && typeof ctx.chat[0]?.mes === 'string') {
        cachedFloor0Css = extractSafeCssFromRawMes(ctx.chat[0].mes);
    }
    if (!cachedFloor0Css) {
        removeFloorZeroStylePin();
        return;
    }

    let pinEl = document.getElementById(FLOOR0_PIN_ID);
    if (!pinEl) {
        pinEl = document.createElement('style');
        pinEl.id = FLOOR0_PIN_ID;
        (document.head || document.documentElement).appendChild(pinEl);
    }
    if (pinEl.textContent !== cachedFloor0Css) {
        pinEl.textContent = cachedFloor0Css;
    }
}

function dedupeFloorStyles() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    const messages = Array.from(chatEl.querySelectorAll(':scope > .mes'));
    if (messages.length < 3) return;

    const seenCss = new Set();
    for (let i = messages.length - 1; i >= 0; i--) {
        const mes = messages[i];
        if (mes.getAttribute('mesid') === '0') continue;
        const styles = mes.querySelectorAll('.mes_text style');
        if (!styles.length) continue;
        for (let j = styles.length - 1; j >= 0; j--) {
            const st = styles[j];
            const norm = String(st.textContent || '').replace(/\s+/g, ' ').trim();
            if (norm.length < 48) continue;
            if (seenCss.has(norm)) {
                if (!st.disabled) {
                    st.disabled = true;
                    st.dataset.ttPbStyleDeduped = '1';
                }
            } else {
                seenCss.add(norm);
                if (st.dataset.ttPbStyleDeduped === '1') {
                    st.disabled = false;
                    delete st.dataset.ttPbStyleDeduped;
                }
            }
        }
    }
}

function restoreDedupedStyles() {
    document.querySelectorAll('#chat style').forEach((st) => {
        if (st.dataset?.ttPbStyleDeduped === '1') {
            st.disabled = false;
            delete st.dataset.ttPbStyleDeduped;
        }
    });
}

function applySpellcheckGuardToTextarea(ta) {
    if (!ta || ta.tagName !== 'TEXTAREA') return;
    const isTarget = ta.id === 'send_textarea' || ta.classList?.contains('edit_textarea');
    if (!isTarget) return;
    const len = (ta.value || '').length;
    if (len >= 400) {
        if (!ta.hasAttribute('data-tt-pb-spell-orig')) {
            ta.setAttribute('data-tt-pb-spell-orig', JSON.stringify([
                ta.getAttribute('spellcheck'),
                ta.getAttribute('autocorrect'),
                ta.getAttribute('autocapitalize'),
            ]));
        }
        ta.spellcheck = false;
        ta.setAttribute('spellcheck', 'false');
        ta.setAttribute('autocorrect', 'off');
        ta.setAttribute('autocapitalize', 'off');
    } else if (len < 300 && ta.hasAttribute('data-tt-pb-spell-orig')) {
        restoreSpellcheckGuardOnTextarea(ta);
    }
}

function restoreSpellcheckGuardOnTextarea(ta) {
    if (!ta || !ta.hasAttribute('data-tt-pb-spell-orig')) return;
    try {
        const orig = JSON.parse(ta.getAttribute('data-tt-pb-spell-orig') || '[]');
        const keys = ['spellcheck', 'autocorrect', 'autocapitalize'];
        for (let i = 0; i < 3; i++) {
            if (orig[i] == null) ta.removeAttribute(keys[i]);
            else ta.setAttribute(keys[i], orig[i]);
        }
        ta.spellcheck = orig[0] !== 'false';
    } catch (_) {}
    ta.removeAttribute('data-tt-pb-spell-orig');
}

function onLongInputEvent(e) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.longInputOptimize) return;
    applySpellcheckGuardToTextarea(e?.target);
}

function syncLongInputOptimize() {
    const cfg = getSettings();
    const shouldRun = Boolean(cfg.enabled && cfg.longInputOptimize);
    if (shouldRun && !longInputBound) {
        longInputBound = true;
        document.addEventListener('focusin', onLongInputEvent, true);
        document.addEventListener('input', onLongInputEvent, true);
        const sendTa = document.getElementById('send_textarea');
        if (sendTa) applySpellcheckGuardToTextarea(sendTa);
    } else if (!shouldRun && longInputBound) {
        longInputBound = false;
        document.removeEventListener('focusin', onLongInputEvent, true);
        document.removeEventListener('input', onLongInputEvent, true);
        document.querySelectorAll('[data-tt-pb-spell-orig]').forEach(restoreSpellcheckGuardOnTextarea);
    }
}

// ----------------------------------------------------------------------------
// 模块 B：生成态护盾 & 无音频后台保活（Web Locks + 生成期隐身 Worker 脉冲）
// ----------------------------------------------------------------------------
let keepAliveLockRelease = null;
let keepAliveWorker = null;
let keepAliveWorkerUrl = '';
let keepAliveHiddenAt = 0;
let lastStreamTokenAt = 0;
let returnStallCheckTimer = null;

function stopBgPulseWorker() {
    if (keepAliveWorker) {
        try { keepAliveWorker.terminate(); } catch (_) {}
        keepAliveWorker = null;
    }
    if (keepAliveWorkerUrl) {
        try { URL.revokeObjectURL(keepAliveWorkerUrl); } catch (_) {}
        keepAliveWorkerUrl = '';
    }
}

function startBgPulseWorker() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.silentNoAudioKeepAlive || !isGenerating) return;
    if (keepAliveWorker || typeof Worker !== 'function' || typeof Blob !== 'function') return;
    try {
        const workerSrc = 'let t=setInterval(()=>postMessage(1),4000);onmessage=()=>{clearInterval(t);close();};';
        const blob = new Blob([workerSrc], { type: 'application/javascript' });
        keepAliveWorkerUrl = URL.createObjectURL(blob);
        keepAliveWorker = new Worker(keepAliveWorkerUrl);
        keepAliveWorker.onmessage = () => {
            if (!isGenerating || document.visibilityState === 'visible') {
                stopBgPulseWorker();
            }
        };
    } catch (_) {
        stopBgPulseWorker();
    }
}

function startNoAudioKeepAlive() {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.silentNoAudioKeepAlive) return;
    if (!keepAliveLockRelease && navigator.locks && typeof navigator.locks.request === 'function') {
        try {
            navigator.locks.request(`qingzhou_gen_${MODULE_NAME}`, { ifAvailable: true }, (lock) => {
                if (!lock) return;
                return new Promise((resolve) => {
                    keepAliveLockRelease = resolve;
                });
            }).catch(() => {});
        } catch (_) {}
    }
    if (document.visibilityState === 'hidden') {
        startBgPulseWorker();
    }
}

function stopNoAudioKeepAlive() {
    stopBgPulseWorker();
    if (returnStallCheckTimer) {
        clearTimeout(returnStallCheckTimer);
        returnStallCheckTimer = null;
    }
    keepAliveHiddenAt = 0;
    const rel = keepAliveLockRelease;
    keepAliveLockRelease = null;
    if (typeof rel === 'function') {
        try { rel(); } catch (_) {}
    }
}

function isStopButtonVisible() {
    const stopBtn = document.getElementById('mes_stop');
    if (!stopBtn || !stopBtn.isConnected || stopBtn.hidden || stopBtn.classList.contains('displayNone')) {
        return false;
    }
    try {
        const cs = getComputedStyle(stopBtn);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05;
    } catch (_) {
        return false;
    }
}

function resetGenerationState() {
    isGenerating = false;
    document.body.classList.remove('tt-pb-streaming-cool');
    releaseGenWakeLock();
    stopNoAudioKeepAlive();
    if (genWatchdogTimer) {
        clearTimeout(genWatchdogTimer);
        genWatchdogTimer = null;
    }
}

function onGenerationStart(type, _options, dryRun) {
    if (dryRun === true) return;
    const genType = typeof type === 'string' ? type : 'normal';
    if (genType === 'quiet' || genType === 'impersonate') return;
    isGenerating = true;
    lastStreamTokenAt = Date.now();
    cancelBgMemorySlim(true);

    const cfg = getSettings();
    if (cfg.enabled && cfg.streamCoolShield) {
        document.body.classList.add('tt-pb-streaming-cool');
    }
    acquireGenWakeLock();
    startNoAudioKeepAlive();
    beginStreamDraftSession(genType);

    if (genWatchdogTimer) clearTimeout(genWatchdogTimer);
    genWatchdogTimer = setTimeout(() => {
        genWatchdogTimer = null;
        resetGenerationState();
    }, 300000);
}

function onGenerationEnd() {
    resetGenerationState();
    finalizeStreamDraftSnapshot();
    markChatDirty();
    setTimeout(() => flushSaveIfDirty(true), 120);
    scheduleScan(750);
    setTimeout(syncOffscreenFloorCool, 800);
}

// ----------------------------------------------------------------------------
// 模块 C：双向正则体检、测速（含柏宝箱 Vue 正则数据层直改兜底）
// ----------------------------------------------------------------------------
function parseStRegex(findRegexStr, ctx) {
    if (!findRegexStr || typeof findRegexStr !== 'string') return null;
    let raw = findRegexStr;
    if (ctx && typeof ctx.substituteParams === 'function') {
        try { raw = ctx.substituteParams(raw); } catch (_) {}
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

async function toggleRegexItemSmart(item, targetDisabled) {
    if (!item || !item.id) return false;
    const row = document.getElementById(item.id);
    const toggle = row ? row.querySelector('.disable_regex') : null;
    if (toggle) {
        if (toggle.checked === targetDisabled) return false;
        toggle.checked = targetDisabled;
        toggle.dispatchEvent(new Event('input', { bubbles: true }));
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    const ctx = getContextSafe();
    if (!ctx) return false;
    const scopeKey = item.scopeKey || '';

    try {
        if (scopeKey === 'global' || !scopeKey) {
            const list = Array.isArray(ctx.extensionSettings?.regex) ? ctx.extensionSettings.regex : [];
            const hit = list.find((s) => s && s.id === item.id);
            if (hit && Boolean(hit.disabled) !== targetDisabled) {
                hit.disabled = targetDisabled;
                ctx.saveSettingsDebounced?.();
                return true;
            }
        }
        if (scopeKey === 'preset' || !scopeKey) {
            const pm = typeof ctx.getPresetManager === 'function' ? ctx.getPresetManager() : null;
            if (pm && typeof pm.readPresetExtensionField === 'function') {
                const presetScripts = pm.readPresetExtensionField({ path: 'regex_scripts' });
                if (Array.isArray(presetScripts)) {
                    const hit = presetScripts.find((s) => s && s.id === item.id);
                    if (hit && Boolean(hit.disabled) !== targetDisabled) {
                        hit.disabled = targetDisabled;
                        if (typeof pm.writePresetExtensionField === 'function') {
                            await pm.writePresetExtensionField({ path: 'regex_scripts', value: presetScripts });
                        } else {
                            ctx.saveSettingsDebounced?.();
                        }
                        return true;
                    }
                }
            }
        }
        if (scopeKey === 'scoped' || !scopeKey) {
            const chid = ctx.characterId;
            const charObj = (chid !== undefined && chid !== null && Array.isArray(ctx.characters))
                ? ctx.characters[chid]
                : null;
            const scopedList = Array.isArray(charObj?.data?.extensions?.regex_scripts)
                ? charObj.data.extensions.regex_scripts
                : [];
            const hit = scopedList.find((s) => s && s.id === item.id);
            if (hit && Boolean(hit.disabled) !== targetDisabled) {
                hit.disabled = targetDisabled;
                if (typeof ctx.writeExtensionField === 'function') {
                    await ctx.writeExtensionField(chid, 'regex_scripts', scopedList);
                } else {
                    ctx.saveSettingsDebounced?.();
                }
                return true;
            }
        }
    } catch (_) {}
    return false;
}

async function applyRegexToggle(selector, sourceList, targetDisabled, rerunFn) {
    const picks = Array.from(document.querySelectorAll(selector));
    if (picks.length === 0) {
        if (window.toastr) window.toastr.info('请先勾选至少一条正则');
        return;
    }

    let changedCount = 0;
    for (const cb of picks) {
        const idx = parseInt(cb.dataset.idx, 10);
        const item = sourceList[idx];
        if (!item) continue;
        const ok = await toggleRegexItemSmart(item, targetDisabled);
        if (ok) changedCount++;
    }

    if (window.toastr) {
        const actionText = targetDisabled ? '关闭' : '开启';
        if (changedCount > 0) {
            window.toastr.success(`已${actionText} ${changedCount} 条正则并保存`);
        } else {
            window.toastr.info('所选条目状态未变化');
        }
    }
    if (typeof rerunFn === 'function') rerunFn();
}

function runRegexAudit() {
    const ctx = getContextSafe();
    const cfg = getSettings();
    const out = document.getElementById('tt_pb_regex_out');
    if (!ctx || !out) return;

    if (!Array.isArray(cfg.ignoredRegexIds)) cfg.ignoredRegexIds = [];
    const ignoredSet = new Set(cfg.ignoredRegexIds);

    if (!cfg.auditGlobalRegex && !cfg.auditPresetRegex && !cfg.auditScopedRegex) {
        out.innerHTML = '<div class="tt-pb-hint">请先选择体检范围（全局 / 预设 / 局部）</div>';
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
            if (hits.length > 0) enabledSpansByDoc[i].push(...hits);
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
                    if (re.test(text)) { hit = true; break; }
                }
            }
            if (hit) {
                enabledMatched++;
            } else {
                unmatchedEnabled.push({
                    id: s.id,
                    name: s.scriptName || '(未命名)',
                    scope: item.scope,
                    scopeKey: item.scopeKey,
                    pattern: s.findRegex || '(空或无效)',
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
                    const covered = coveredSpans.some(([cStart, cEnd]) => spansOverlap(hStart, hEnd, cStart, cEnd));
                    if (!covered) { hasUncoveredHit = true; break; }
                }
                if (hasUncoveredHit) break;
            }
            if (anyHit) {
                if (!hasUncoveredHit) {
                    alternativeSkipped++;
                } else {
                    matchedDisabled.push({
                        id: s.id,
                        name: s.scriptName || '(未命名)',
                        scope: item.scope,
                        scopeKey: item.scopeKey,
                        pattern: s.findRegex || '',
                    });
                }
            }
        }
    }

    lastAuditUnmatchedEnabled = unmatchedEnabled;
    lastAuditMatchedDisabled = matchedDisabled;

    if (allScripts.length === 0) {
        out.innerHTML = '<div class="tt-pb-hint">所选范围内暂无正则脚本</div>';
        return;
    }

    const skipNotes = [];
    if (alternativeSkipped > 0) skipNotes.push(`跳过同类多选一 ${alternativeSkipped}`);
    if (manualIgnoredSkipped > 0) skipNotes.push(`已忽略 ${manualIgnoredSkipped}`);
    if (promptOnlySkipped > 0) skipNotes.push(`仅提示词 ${promptOnlySkipped}`);

    const parts = [
        `<div>扫描 <b>${allScripts.length}</b> 条 · 已开命中 <b>${enabledMatched}</b>${skipNotes.length ? ` <span class="tt-pb-hint">（${skipNotes.join(' · ')}）</span>` : ''}</div>`,
    ];

    if (matchedDisabled.length > 0) {
        const enableHtml = matchedDisabled.map((u, idx) => `
            <div class="tt-pb-list-item">
                <input type="checkbox" class="tt-pb-regex-enable-pick" data-idx="${idx}" checked />
                <div class="tt-pb-item-meta">
                    <div class="tt-pb-item-title"><b>[${escapeHtml(u.scope)}]</b> ${escapeHtml(u.name)}</div>
                    <div class="tt-pb-item-sub">${escapeHtml(u.pattern)}</div>
                </div>
                <button type="button" class="tt-pb-mini-btn tt-pb-regex-ignore-btn" data-id="${escapeHtml(u.id || '')}">忽略</button>
            </div>
        `).join('');
        parts.push(`
            <div class="tt-pb-divider">漏开可启用（${matchedDisabled.length}）</div>
            <div class="tt-pb-scroll-list">${enableHtml}</div>
            <button id="tt_pb_regex_enable_picked" type="button" class="tt-pb-btn accent">开启所选</button>
        `);
    } else {
        parts.push('<div class="tt-pb-hint">未发现遗漏未开的正则</div>');
    }

    if (unmatchedEnabled.length > 0) {
        const disableHtml = unmatchedEnabled.map((u, idx) => `
            <label class="tt-pb-list-item">
                <input type="checkbox" class="tt-pb-regex-disable-pick" data-idx="${idx}" checked />
                <div class="tt-pb-item-meta">
                    <div class="tt-pb-item-title"><b>[${escapeHtml(u.scope)}]</b> ${escapeHtml(u.name)}</div>
                    <div class="tt-pb-item-sub">${escapeHtml(u.pattern)}</div>
                </div>
            </label>
        `).join('');
        parts.push(`
            <div class="tt-pb-divider">当前未命中（${unmatchedEnabled.length}）</div>
            <div class="tt-pb-scroll-list">${disableHtml}</div>
            <button id="tt_pb_regex_disable_picked" type="button" class="tt-pb-btn">关闭所选</button>
        `);
    } else {
        parts.push('<div class="tt-pb-hint">当前没有闲置未命中的已开正则</div>');
    }

    if (cfg.ignoredRegexIds.length > 0) {
        parts.push(`<button id="tt_pb_regex_reset_ignore" type="button" class="tt-pb-btn">清空忽略（${cfg.ignoredRegexIds.length}）</button>`);
    }

    out.innerHTML = parts.join('');

    out.querySelectorAll('.tt-pb-regex-ignore-btn').forEach((btn) => {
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
            runRegexAudit();
        });
    });

    document.getElementById('tt_pb_regex_reset_ignore')?.addEventListener('click', () => {
        const c = getSettings();
        c.ignoredRegexIds = [];
        saveSettings();
        runRegexAudit();
    });
    document.getElementById('tt_pb_regex_enable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.tt-pb-regex-enable-pick:checked', lastAuditMatchedDisabled, false, runRegexAudit);
    });
    document.getElementById('tt_pb_regex_disable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.tt-pb-regex-disable-pick:checked', lastAuditUnmatchedEnabled, true, runRegexAudit);
    });
}

function parseStRegexExact(findRegexStr, ctx) {
    if (!findRegexStr || typeof findRegexStr !== 'string') return null;
    let raw = findRegexStr;
    if (ctx && typeof ctx.substituteParams === 'function') {
        try { raw = ctx.substituteParams(raw); } catch (_) {}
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
    const out = document.getElementById('tt_pb_regex_out');
    if (!ctx || !out) return;

    if (!cfg.auditGlobalRegex && !cfg.auditPresetRegex && !cfg.auditScopedRegex) {
        out.innerHTML = '<div class="tt-pb-hint">请先选择测速范围（全局 / 预设 / 局部）</div>';
        return;
    }

    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
    const sampleTexts = [];
    let totalChars = 0;
    for (let i = chatArr.length - 1; i >= 0 && sampleTexts.length < 40 && totalChars < 100000; i--) {
        const msg = chatArr[i];
        if (!msg || typeof msg.mes !== 'string' || !msg.mes) continue;
        sampleTexts.push(msg.mes);
        totalChars += msg.mes.length;
    }

    if (sampleTexts.length === 0) {
        out.innerHTML = '<div class="tt-pb-hint">请先进入一个聊天后再测速</div>';
        return;
    }

    const enabledScripts = collectScopedRegexScripts(ctx, cfg).filter((item) => item.script && !item.script.disabled);
    if (enabledScripts.length === 0) {
        out.innerHTML = '<div class="tt-pb-hint">所选范围内没有已开启的正则</div>';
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
                text.replace(re, () => { matched = true; return ''; });
                if (matched) hitFloors++;
            } catch (_) {}
            elapsed += (performance.now() - t0);
            if (elapsed >= 50) {
                aborted = true;
                break;
            }
        }

        grandTotalMs += elapsed;
        results.push({
            id: s.id,
            name: s.scriptName || '(未命名)',
            scope: item.scope,
            scopeKey: item.scopeKey,
            pattern: s.findRegex || '',
            ms: elapsed,
            hitFloors,
            aborted,
            promptOnly: Boolean(s.promptOnly && !s.markdownOnly),
        });
    }

    results.sort((a, b) => b.ms - a.ms);
    const topSlow = results.slice(0, 15);
    const maxMs = Math.max(1, topSlow[0]?.ms || 1);

    const rowsHtml = topSlow.map((r, idx) => {
        const msText = r.aborted ? `>${r.ms.toFixed(1)}ms` : `${r.ms.toFixed(2)}ms`;
        const pct = Math.min(100, Math.max(4, Math.round((r.ms / maxMs) * 100)));
        const cls = (r.aborted || r.ms >= 15) ? 'high' : (r.ms >= 3 ? 'warn' : '');
        const tagText = r.promptOnly ? ' · 仅提示词' : '';
        return `
            <label class="tt-pb-list-item col">
                <div class="tt-pb-inline-row">
                    <span class="tt-pb-item-title"><input type="checkbox" class="tt-pb-bench-disable-pick" data-idx="${idx}" style="margin-right:6px;vertical-align:middle;" /><b>[${escapeHtml(r.scope)}]</b> ${escapeHtml(r.name)}</span>
                    <span class="tt-pb-hint"><b>${msText}</b></span>
                </div>
                <div class="tt-pb-meter"><div class="tt-pb-meter-fill ${cls}" style="width:${pct}%"></div></div>
                <div class="tt-pb-item-sub">命中 ${r.hitFloors}/${sampleTexts.length} 楼${tagText} · ${escapeHtml(r.pattern)}</div>
            </label>
        `;
    }).join('');

    out.innerHTML = [
        `<div>样本 <b>${sampleTexts.length}</b> 楼 · 已开 <b>${enabledScripts.length}</b> 条 · 总耗时 <b>${grandTotalMs.toFixed(2)} ms</b></div>`,
        `<div class="tt-pb-scroll-list">${rowsHtml}</div>`,
        `<button id="tt_pb_bench_disable_picked" type="button" class="tt-pb-btn">关闭所选慢正则</button>`,
    ].join('');

    document.getElementById('tt_pb_bench_disable_picked')?.addEventListener('click', () => {
        applyRegexToggle('.tt-pb-bench-disable-pick:checked', topSlow, true, runRegexBenchmark);
    });
}

// ----------------------------------------------------------------------------
// 模块 D：诊断、本地存储只读体检与防误删查看器 & 隐藏分支清理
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
    if (el.id === 'secrets_datalists') return '酒馆自带密钥表';
    let s = el.tagName.toLowerCase();
    if (el.id) {
        s += `#${el.id}`;
    } else if (el.className && typeof el.className === 'string' && el.className.trim()) {
        const cls = el.className.trim().split(/\s+/).slice(0, 2).join('.');
        s += `.${cls}`;
    } else {
        const innerIdEl = el.querySelector('[id]');
        if (innerIdEl && innerIdEl.id) s += ` (#${innerIdEl.id.slice(0, 22)})`;
    }
    return s;
}

function extractExtensionLabel(el) {
    const header = el.querySelector('.inline-drawer-header b, .inline-drawer-header span, .inline-drawer-header, h3, h4');
    if (header && header.textContent) {
        const txt = header.textContent.replace(/\s+/g, ' ').trim();
        if (txt) return txt.slice(0, 28);
    }
    if (el.id) return `#${el.id}`;
    return describeEl(el);
}

const STORAGE_NON_LATIN1_RE = /[^\u0000-\u00ff]/;
const PROTECTED_STORAGE_KEY_RE = /^(?:tt:|tauritavern|chat_virtualization|qingzhou_|tt_perf_|st_mobile_perf_|st_mate|stm[_-]|yantai|jingdu_|st_context_lens|yte[_-]|omnic-core|st-oce-tt|omnic-lab|bai_bai_toolkit|baiBaiToolkit|baibai|baibaoku|bby[_-]|tavern_helper|js_slash_runner|anima|zheye|huansheng|ring_player|sillytavern|navlock|power_user|movingui|color_scheme|chat_display|theme|language|locale|account|csrf|auth|token|secret|api[_-]|oai[_-]|preset|character|chat_|world[_-]|persona|extensions_settings|settings|ui_|sidebar|drawer|last_)/i;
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
    const isWebKitQuota = env.isIOS || env.isWebKit || /Macintosh|Mac OS X/i.test(navigator.userAgent || '');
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
                .map((d) => (d && typeof d.name === 'string' ? d.name : ''))
                .filter(Boolean)
                .sort((a, b) => a.localeCompare(b));
        }
    } catch (_) {}
    return null;
}

function updateHeroSummaryStrip() {
    const strip = document.getElementById('tt_pb_summary_strip');
    if (!strip) return;
    const domNodes = document.getElementsByTagName('*').length;
    const domK = domNodes >= 1000 ? `${(domNodes / 1000).toFixed(1)}k` : String(domNodes);
    const activeIframes = document.querySelectorAll('#chat iframe:not(.tt-pb-iframe-collapsed)').length;
    const lsSnap = readLocalStorageSnapshot();
    const lsPct = Math.min(100, lsSnap.ratio * 100).toFixed(0);
    strip.innerHTML = `<span>DOM <b>${domK}</b></span><span>活动框架 <b>${activeIframes}</b></span><span>本地存储 <b>${lsPct}%</b></span>`;
}

function renderDiagPane(preserveStorageScroll = false) {
    const pane = document.getElementById('tt_pb_pane_diag');
    if (!pane) return;
    const prevScroll = preserveStorageScroll ? (pane.querySelector('.tt-pb-storage-scroll')?.scrollTop || 0) : 0;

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
            extItems.push({ name: isSelf ? `${name}（本助手）` : name, count });
        }
    }
    for (const child of Array.from(document.body.children)) {
        if (!child || child.nodeType !== 1) continue;
        if (child.id && KNOWN_HOST_TOP_IDS.has(child.id)) continue;
        const count = child.getElementsByTagName('*').length + 1;
        if (count >= 180) {
            extItems.push({ name: describeEl(child), count });
        }
    }
    extItems.sort((a, b) => b.count - a.count);

    const topExt = extItems.slice(0, 6);
    const maxExt = Math.max(1, topExt[0]?.count || 1);
    const extHtml = topExt.map((x) => {
        const pct = Math.min(100, Math.max(5, Math.round((x.count / maxExt) * 100)));
        const fillCls = x.count >= 1500 ? 'high' : (x.count >= 500 ? 'warn' : '');
        return `
            <div class="tt-pb-list-item col">
                <div class="tt-pb-inline-row">
                    <span class="tt-pb-item-title">${escapeHtml(x.name)}</span>
                    <span class="tt-pb-hint"><b>${x.count}</b></span>
                </div>
                <div class="tt-pb-meter"><div class="tt-pb-meter-fill ${fillCls}" style="width:${pct}%"></div></div>
            </div>
        `;
    }).join('');

    const lsSnap = readLocalStorageSnapshot();
    const lsPct = Math.min(100, lsSnap.ratio * 100).toFixed(1);
    const lsCls = lsSnap.ratio >= 0.85 ? 'high' : (lsSnap.ratio >= 0.6 ? 'warn' : '');
    const domTag = domNodes > 15000 ? '偏高' : (domNodes > 8000 ? '中等' : '健康');
    const parkedTtIframes = document.querySelectorAll('#tt-embedded-runtime-iframe-parking-lot iframe').length;
    const panelRtOn = isTtPanelRuntimeActive();
    const stmIsoOn = document.body.classList.contains('stm-turbo-active');
    const panelLabel = panelRtOn ? '原生冻结' : (stmIsoOn ? '砚台协同' : '轻舟隔离');
    const extraStatusHtml = env.isTauri
        ? `<div class="tt-pb-hint">TT 防爆：虚拟化 <b>${env.isBoundedSurface ? '已开' : '未开'}</b> · 抽屉隔离 <b>${panelLabel}</b>${parkedTtIframes > 0 ? ` · 驻留框架 <b>${parkedTtIframes}</b>` : ''}</div>`
        : '';
    let storageDetailHtml = '';
    const topEntries = lsSnap.entries.slice(0, 30);
    if (storageDetailOpen) {
        const rows = topEntries.length > 0
            ? topEntries.map((item, idx) => {
                const lockOrDel = item.protected
                    ? '<span class="tt-pb-lock-tag">保护</span>'
                    : `<button type="button" class="tt-pb-mini-btn tt-pb-st-del" data-idx="${idx}">删</button>`;
                return `
                    <div class="tt-pb-list-item col">
                        <div class="tt-pb-inline-row">
                            <span class="tt-pb-item-title" title="${escapeHtml(item.key)}">${escapeHtml(item.key)}</span>
                            <div class="tt-pb-item-ops">
                                <span class="tt-pb-hint">${formatStorageBytes(item.bytes)}</span>
                                <button type="button" class="tt-pb-mini-btn tt-pb-st-prev" data-idx="${idx}">预览</button>
                                ${lockOrDel}
                            </div>
                        </div>
                        <div class="tt-pb-storage-preview" data-prev-idx="${idx}"></div>
                    </div>
                `;
            }).join('')
            : '<div class="tt-pb-hint">本地存储为空</div>';

        const undoCount = deletedStorageUndoStack.length;
        storageDetailHtml = `
            <div class="tt-pb-divider">网页本地存储明细（Top ${topEntries.length}）</div>
            <div id="tt_pb_idb_line" class="tt-pb-hint">IndexedDB（只读）：读取中…</div>
            <div class="tt-pb-scroll-list tt-pb-storage-scroll">${rows}</div>
            ${undoCount > 0 ? `<button id="tt_pb_storage_undo" type="button" class="tt-pb-btn accent">撤销刚删（${undoCount}）</button>` : ''}
        `;
    }

    pane.innerHTML = [
        `<div class="tt-pb-inline-row"><span>总 DOM <b>${domNodes}</b>（${domTag}） · 挂载 <b>${renderedMes}</b> 楼</span><button id="tt_pb_diag_refresh" type="button" class="tt-pb-mini-btn">刷新</button></div>`,
        `<div class="tt-pb-hint">活动 iframe <b>${activeIframes}</b> · 已收起 <b>${collapsedCount}</b> · 载入 <b>${chatArr.length}</b> 楼 · 隐藏分支 <b>${hiddenSwipes}</b></div>`,
        extraStatusHtml,
        `<div class="tt-pb-inline-row"><span>本地存储 <b>${formatStorageBytes(lsSnap.usedBytes)}</b> / ${formatStorageBytes(lsSnap.quotaBytes)}（${lsPct}%）</span><button id="tt_pb_toggle_storage" type="button" class="tt-pb-mini-btn">${storageDetailOpen ? '收起明细' : '查看明细'}</button></div>`,
        `<div class="tt-pb-meter"><div class="tt-pb-meter-fill ${lsCls}" style="width:${lsPct}%"></div></div>`,
        storageDetailHtml,
        extHtml ? `<div class="tt-pb-divider">拓展与浮层占用 Top ${topExt.length}</div><div class="tt-pb-scroll-list">${extHtml}</div>` : '',
    ].join('');

    updateHeroSummaryStrip();

    if (preserveStorageScroll && prevScroll > 0) {
        const listEl = pane.querySelector('.tt-pb-storage-scroll');
        if (listEl) listEl.scrollTop = prevScroll;
    }

    document.getElementById('tt_pb_diag_refresh')?.addEventListener('click', () => renderDiagPane(true));
    document.getElementById('tt_pb_toggle_storage')?.addEventListener('click', () => {
        storageDetailOpen = !storageDetailOpen;
        renderDiagPane(false);
    });

    if (storageDetailOpen) {
        listIndexedDbNamesSafe().then((dbNames) => {
            const idbEl = document.getElementById('tt_pb_idb_line');
            if (!idbEl) return;
            if (dbNames === null) idbEl.textContent = 'IndexedDB（只读）：当前内核不支持列举';
            else if (dbNames.length === 0) idbEl.textContent = 'IndexedDB（只读）：无';
            else {
                const shown = dbNames.slice(0, 6).join('、');
                idbEl.textContent = `IndexedDB（只读）：${shown}${dbNames.length > 6 ? ` 等 ${dbNames.length} 个` : ''}`;
            }
        });

        pane.querySelectorAll('.tt-pb-st-prev').forEach((btn) => {
            btn.addEventListener('click', () => {
                const idx = parseInt(btn.dataset.idx, 10);
                const item = topEntries[idx];
                if (!item) return;
                const prevEl = pane.querySelector(`.tt-pb-storage-preview[data-prev-idx="${idx}"]`);
                if (!prevEl) return;
                if (prevEl.classList.contains('open')) {
                    prevEl.classList.remove('open');
                    btn.textContent = '预览';
                    return;
                }
                let raw = '';
                try { raw = window.localStorage?.getItem(item.key) ?? ''; } catch (_) {}
                prevEl.textContent = raw.length > 240 ? `${raw.slice(0, 240)} ……（${raw.length} 字）` : (raw || '(空)');
                prevEl.classList.add('open');
                btn.textContent = '收起';
            });
        });

        pane.querySelectorAll('.tt-pb-st-del').forEach((btn) => {
            btn.addEventListener('click', () => {
                const idx = parseInt(btn.dataset.idx, 10);
                const item = topEntries[idx];
                if (!item || item.protected) return;

                if (pendingDelStorageKey !== item.key) {
                    pane.querySelectorAll('.tt-pb-st-del.danger').forEach((other) => {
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
                    if (window.toastr) window.toastr.success(`已删除「${item.key}」，可点撤销还原`);
                } catch (_) {
                    if (window.toastr) window.toastr.error('删除失败');
                }
                renderDiagPane(true);
            });
        });

        document.getElementById('tt_pb_storage_undo')?.addEventListener('click', () => {
            const last = deletedStorageUndoStack.pop();
            if (!last) return;
            try {
                window.localStorage?.setItem(last.key, last.value);
                if (window.toastr) window.toastr.success(`已还原「${last.key}」`);
            } catch (_) {
                deletedStorageUndoStack.push(last);
                if (window.toastr) window.toastr.error('还原失败：存储空间不足');
            }
            renderDiagPane(true);
        });
    }
}

async function cleanHiddenSwipes(btnEl) {
    const ctx = getContextSafe();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
        if (window.toastr) window.toastr.info('当前没有可清理的聊天记录');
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
        if (window.toastr) window.toastr.info('当前没有多余的隐藏分支');
        return;
    }

    if (!pendingSwipeConfirm) {
        pendingSwipeConfirm = true;
        if (btnEl) {
            btnEl.classList.add('danger');
            btnEl.textContent = `再次点击确认清理（${count} 条）`;
        }
        if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
        pendingSwipeTimer = setTimeout(() => {
            pendingSwipeConfirm = false;
            if (btnEl) {
                btnEl.classList.remove('danger');
                btnEl.textContent = '清理隐藏分支';
            }
        }, 5000);
        return;
    }

    pendingSwipeConfirm = false;
    if (pendingSwipeTimer) clearTimeout(pendingSwipeTimer);
    if (btnEl) {
        btnEl.classList.remove('danger');
        btnEl.textContent = '清理隐藏分支';
    }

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
    updateHeroSummaryStrip();
    if (activeToolTab === 'diag') renderDiagPane(true);
    if (window.toastr) window.toastr.success(`已清理 ${count} 条隐藏分支并保存`);
}

// ----------------------------------------------------------------------------
// 模块 E：屏外楼层减负、精细动画管理 & 专属内存/长聊休眠
// ----------------------------------------------------------------------------
const SVG_SMIL_SELECTOR = 'animate, animateTransform, animateMotion, set';
const OFFSCREEN_CLASS = 'tt-pb-offscreen';
const CANVAS_PAUSED_CLASS = 'tt-pb-canvas-paused';
const LOCATE_FLASH_CLASS = 'tt-pb-locate-flash';
const OFFSCREEN_MARGIN = '350px 0px 350px 0px';

let offscreenObserver = null;
const observedCoolFloors = new WeakSet();
const offscreenPausedAnims = new WeakMap();
const offscreenPausedSvgs = new WeakMap();

const manuallyPausedAnims = new Set();
const manuallyPausedSvgs = new Set();
const manuallyPausedCanvases = new Set();
let lastScannedAnimGroups = [];

const TRANSPARENT_1PX_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const offscreenReleasedImgs = new WeakMap();
const bgReleasedImgs = new Map();
let bgSlimTimer = null;

function isImageProtectedFromRelease(img) {
    if (!img || img.nodeType !== 1) return true;
    const rawSrc = img.getAttribute('src');
    if (!rawSrc || rawSrc === TRANSPARENT_1PX_GIF || rawSrc.startsWith('blob:')) return true;
    if (
        img.dataset?.oceImgUnloaded === '1'
        || img.dataset?.oceDeadImg === '1'
        || img.dataset?.oceEnterLazy === '1'
        || img.hasAttribute?.('data-keep-alive')
        || img.hasAttribute?.('data-no-unload')
    ) return true;
    if (img.closest?.('.avatar, .mesAvatarWrapper, .st-chatu8-image-container, .st-chatu8-image-span, .st-chatu8-popup-image-preview')) {
        return true;
    }
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    const isHeavy = (nw >= 320 || nh >= 320) || (rawSrc.startsWith('data:image/') && rawSrc.length > 32768);
    return !isHeavy;
}

function releaseSingleImageBitmap(img) {
    if (isImageProtectedFromRelease(img)) return null;
    const rawSrc = img.getAttribute('src');
    const curW = img.clientWidth || 0;
    const curH = img.clientHeight || 0;
    const saved = {
        src: rawSrc,
        srcset: img.getAttribute('srcset'),
        prevMinH: img.style.minHeight,
        prevMinW: img.style.minWidth,
    };
    if (curH > 0 && !img.style.minHeight) img.style.minHeight = `${curH}px`;
    if (curW > 0 && !img.style.minWidth) img.style.minWidth = `${curW}px`;
    if (img.hasAttribute('srcset')) img.removeAttribute('srcset');
    img.decoding = 'async';
    img.setAttribute('src', TRANSPARENT_1PX_GIF);
    return saved;
}

function restoreSingleImageBitmap(img, saved) {
    if (!img || !saved) return;
    try {
        if (img.isConnected) {
            if (saved.srcset) img.setAttribute('srcset', saved.srcset);
            img.setAttribute('src', saved.src);
            img.style.minHeight = saved.prevMinH || '';
            img.style.minWidth = saved.prevMinW || '';
        }
    } catch (_) {}
}

function releaseImagesInFloor(mes, storeMap) {
    try {
        const imgs = mes.querySelectorAll('.mes_text img, .mes_media_wrapper img');
        if (!imgs.length) return;
        let imgMap = storeMap.get(mes);
        for (let i = 0; i < imgs.length; i++) {
            const img = imgs[i];
            if ((imgMap && imgMap.has(img)) || bgReleasedImgs.has(img)) continue;
            const saved = releaseSingleImageBitmap(img);
            if (!saved) continue;
            if (!imgMap) {
                imgMap = new Map();
                storeMap.set(mes, imgMap);
            }
            imgMap.set(img, saved);
        }
    } catch (_) {}
}

function restoreImagesInFloor(mes, storeMap) {
    const imgMap = storeMap.get(mes);
    if (!imgMap) return;
    for (const [img, saved] of imgMap.entries()) {
        restoreSingleImageBitmap(img, saved);
    }
    imgMap.clear();
    storeMap.delete(mes);
}

function scheduleBgMemorySlim() {
    cancelBgMemorySlim(false);
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.bgMemorySlim || isGenerating) return;
    bgSlimTimer = setTimeout(() => {
        bgSlimTimer = null;
        if (document.visibilityState !== 'hidden' || isGenerating) return;
        const c = getSettings();
        if (!c.enabled || !c.bgMemorySlim) return;
        document.body.classList.add('tt-pb-bg-slim');
        try {
            const imgs = document.querySelectorAll('#chat .mes_text img, #chat .mes_media_wrapper img');
            for (let i = 0; i < imgs.length; i++) {
                const img = imgs[i];
                if (bgReleasedImgs.has(img)) continue;
                const saved = releaseSingleImageBitmap(img);
                if (saved) bgReleasedImgs.set(img, saved);
            }
        } catch (_) {}
    }, 3000);
}

function cancelBgMemorySlim(restoreNow = true) {
    if (bgSlimTimer) {
        clearTimeout(bgSlimTimer);
        bgSlimTimer = null;
    }
    document.body.classList.remove('tt-pb-bg-slim');
    if (restoreNow && bgReleasedImgs.size > 0) {
        for (const [img, saved] of bgReleasedImgs.entries()) {
            restoreSingleImageBitmap(img, saved);
        }
        bgReleasedImgs.clear();
    }
}

function hasSvgSmilAnimation(svg) {
    if (!svg || typeof svg.pauseAnimations !== 'function') return false;
    try { return Boolean(svg.querySelector(SVG_SMIL_SELECTOR)); } catch (_) { return false; }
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
    if (mes && mes.classList.contains(OFFSCREEN_CLASS)) return mes;
    return null;
}

function releaseSingleManualAnim(a) {
    const el = getAnimTargetElement(a);
    if (!el || !el.isConnected) return false;
    const offMes = isElementInOffscreenCoolFloor(el);
    if (offMes) {
        let animSet = offscreenPausedAnims.get(offMes);
        if (!animSet) { animSet = new Set(); offscreenPausedAnims.set(offMes, animSet); }
        animSet.add(a);
        return false;
    }
    try {
        if (a.playState === 'paused') { a.play(); return true; }
    } catch (_) {}
    return false;
}

function releaseSingleManualSvg(svg) {
    if (!svg || !svg.isConnected) return false;
    const offMes = isElementInOffscreenCoolFloor(svg);
    if (offMes) {
        let svgSet = offscreenPausedSvgs.get(offMes);
        if (!svgSet) { svgSet = new Set(); offscreenPausedSvgs.set(offMes, svgSet); }
        svgSet.add(svg);
        return false;
    }
    try {
        if (typeof svg.unpauseAnimations === 'function') { svg.unpauseAnimations(); return true; }
    } catch (_) {}
    return false;
}

function updateAnimTabBadge() {
    const tab = document.getElementById('tt_pb_tab_anim');
    if (!tab) return;
    const total = manuallyPausedAnims.size + manuallyPausedSvgs.size + manuallyPausedCanvases.size;
    tab.classList.toggle('has-badge', total > 0);
    tab.textContent = total > 0 ? `动效(${total})` : '动效';
}

function pruneDetachedManualAnims() {
    for (const a of Array.from(manuallyPausedAnims)) {
        const el = getAnimTargetElement(a);
        if (!el || !el.isConnected || a.playState === 'idle') manuallyPausedAnims.delete(a);
    }
    for (const svg of Array.from(manuallyPausedSvgs)) {
        if (!svg || !svg.isConnected) manuallyPausedSvgs.delete(svg);
    }
    for (const cv of Array.from(manuallyPausedCanvases)) {
        if (!cv || !cv.isConnected) manuallyPausedCanvases.delete(cv);
    }
    updateAnimTabBadge();
}

function coolOffscreenFloor(mes) {
    if (!mes || !mes.isConnected) return;
    const chatEl = document.getElementById('chat');
    if (chatEl && mes === chatEl.lastElementChild) return;

    mes.classList.add(OFFSCREEN_CLASS);

    if (isFloorExternallyHibernated(mes)) {
    const cfg = getSettings();
    if (cfg.enabled && cfg.iosAntiOom) {
        releaseImagesInFloor(mes, offscreenReleasedImgs);
    }
        return;
    }

    try {
        if (typeof mes.getAnimations === 'function') {
            let animSet = offscreenPausedAnims.get(mes);
            const anims = mes.getAnimations({ subtree: true });
            for (let i = 0; i < anims.length; i++) {
                const a = anims[i];
                if (manuallyPausedAnims.has(a) || a.playState !== 'running') continue;
                const timing = a.effect?.getComputedTiming?.();
                if (timing && timing.iterations === Infinity) {
                    a.pause();
                    if (!animSet) { animSet = new Set(); offscreenPausedAnims.set(mes, animSet); }
                    animSet.add(a);
                }
            }
        }
    } catch (_) {}

    try {
        const svgs = mes.querySelectorAll('svg');
        if (svgs.length > 0) {
            let svgSet = offscreenPausedSvgs.get(mes);
            for (let i = 0; i < svgs.length; i++) {
                const svg = svgs[i];
                if (manuallyPausedSvgs.has(svg) || !hasSvgSmilAnimation(svg)) continue;
                if (typeof svg.animationsPaused === 'function' && svg.animationsPaused()) continue;
                svg.pauseAnimations();
                if (!svgSet) { svgSet = new Set(); offscreenPausedSvgs.set(mes, svgSet); }
                svgSet.add(svg);
            }
        }
    } catch (_) {}
    const cfg = getSettings();
    if (cfg.enabled && cfg.iosAntiOom) {
        releaseImagesInFloor(mes, offscreenReleasedImgs);
    }
}

function wakeOnscreenFloor(mes) {
    if (!mes) return;
    mes.classList.remove(OFFSCREEN_CLASS);
    restoreImagesInFloor(mes, offscreenReleasedImgs);
    const animSet = offscreenPausedAnims.get(mes);
    if (animSet) {
        for (const a of animSet) {
            if (manuallyPausedAnims.has(a)) continue;
            try { if (a.playState === 'paused') a.play(); } catch (_) {}
        }
        animSet.clear();
        offscreenPausedAnims.delete(mes);
    }

    const svgSet = offscreenPausedSvgs.get(mes);
    if (svgSet) {
        for (const svg of svgSet) {
            if (manuallyPausedSvgs.has(svg)) continue;
            try { if (svg.isConnected && typeof svg.unpauseAnimations === 'function') svg.unpauseAnimations(); } catch (_) {}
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
            if (!active || entry.isIntersecting) wakeOnscreenFloor(mes);
            else coolOffscreenFloor(mes);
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
        if (i === messages.length - 1) wakeOnscreenFloor(mes);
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

// ---------- 精细动画管理 ----------
const ANIM_NAME_HINTS = [
    [/snow|flake/i, '飘雪动效'],
    [/sakura|petal|blossom|flower/i, '落花动效'],
    [/rain|drop/i, '雨滴动效'],
    [/star|twinkle|sparkle|glitter/i, '星光闪烁'],
    [/particle|firefly|dust|bubble/i, '粒子漂浮'],
    [/aurora|nebula|cloud|mist|fog/i, '氛围流光'],
    [/gradient|rainbow|hue|chroma|spectrum/i, '渐变流色'],
    [/shimmer|shine|sheen|glint|sweep/i, '扫光特效'],
    [/glow|neon|aura|halo|light/i, '光晕发光'],
    [/breath|pulse|beat|heart|throb/i, '呼吸脉动'],
    [/float|hover|levitate|drift|bob/i, '悬浮漂动'],
    [/sway|wave|swing|pendulum|ripple/i, '摇曳波纹'],
    [/spin|rotate|turn|orbit|revolve/i, '旋转动效'],
    [/bounce|jump|hop/i, '弹跳动效'],
    [/shake|wiggle|vibrate|jitter/i, '抖动动效'],
    [/fade|blink|flash|flicker/i, '闪烁渐隐'],
    [/marquee|scroll|slide|move|pan|flow/i, '滚动流动'],
    [/typing|caret|cursor/i, '光标闪烁'],
    [/border|frame|edge/i, '边框动效'],
];

const EL_ROLE_HINTS = [
    [/avatar|portrait/i, '头像'],
    [/title|heading|header|caption|name_text/i, '标题'],
    [/badge|tag|pill|chip/i, '标签'],
    [/btn|button/i, '按钮'],
    [/icon|fa-|emoji/i, '图标'],
    [/border|frame|ring/i, '边框'],
    [/progress|bar|meter/i, '进度条'],
    [/bg|background|backdrop|wallpaper/i, '背景'],
    [/card|panel|box|status/i, '卡片'],
];

function classifyAnimRegion(el, hostIframe = null) {
    if (hostIframe) return hostIframe.closest?.('#chat .mes_text') ? '正文框架' : '脚本框架';
    if (!el || typeof el.closest !== 'function') return '全局';
    if (el.closest('#chat .mes_text')) return '正文状态栏';
    if (el.closest('#chat .mes')) return '楼层装饰';
    if (el.closest('#left-nav-panel, #right-nav-panel')) return '侧边面板';
    if (el.closest('#top-bar, #top-settings-holder')) return '顶栏抽屉';
    if (el.closest('#bg1, #bg_custom')) return '背景层';
    if (el.closest('#sheld, #form_sheld')) return '聊天主框';
    if (el.closest('[class*="stm-"], [id^="stm-"]')) return '砚台界面';
    return '界面浮层';
}

function detectElementRole(el, anim = null) {
    if (!el) return '';
    const tag = el.tagName || '';
    const sig = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
    let role = '';
    if (el.closest?.('.mesAvatarWrapper, .avatar')) role = '头像';
    else if (/^H[1-6]$/.test(tag) || el.closest?.('.name_text')) role = '标题';
    else if (tag === 'BUTTON' || tag === 'A') role = '按钮';
    else if (tag === 'IMG') role = '图片';
    else if (tag === 'SVG') role = '图标';
    else {
        for (let i = 0; i < EL_ROLE_HINTS.length; i++) {
            if (EL_ROLE_HINTS[i][0].test(sig)) { role = EL_ROLE_HINTS[i][1]; break; }
        }
    }
    const pseudo = anim?.effect?.pseudoElement;
    if (pseudo === '::before' || pseudo === '::after') return role ? `${role}光效` : '装饰光效';
    return role;
}

function extractReadableHint(el) {
    if (!el) return '';
    try {
        const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (rawText && rawText.length <= 18) return `"${rawText}"`;
        if (rawText && rawText.length > 18) return `"${rawText.slice(0, 14)}…"`;
    } catch (_) {}
    const attrLabel = el.getAttribute?.('aria-label') || el.getAttribute?.('title') || el.getAttribute?.('alt');
    if (attrLabel && attrLabel.trim()) return `"${attrLabel.trim().slice(0, 16)}"`;
    if (el.id) return `#${el.id.slice(0, 22)}`;
    if (typeof el.className === 'string' && el.className.trim()) {
        const cls = el.className.trim().split(/\s+/).filter((c) => !c.startsWith('tt-pb-')).slice(0, 2).join('.');
        if (cls) return `.${cls.slice(0, 24)}`;
    }
    return el.tagName ? el.tagName.toLowerCase() : '元素';
}

function getCssAnimRawName(anim) {
    if (typeof anim.animationName === 'string' && anim.animationName) return anim.animationName;
    if (typeof anim.id === 'string' && anim.id) return anim.id;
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
        if (ANIM_NAME_HINTS[i][0].test(sig)) { effectZh = ANIM_NAME_HINTS[i][1]; break; }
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
            if (idoc && idoc.documentElement) docs.push({ doc: idoc, hostIframe: iframe });
        } catch (_) {}
    }
    return docs;
}

function isDecorativeOverlayCanvas(cv) {
    if (!cv || !cv.isConnected || isInsideSelfPanel(cv)) return false;
    if (cv.closest?.('[id*="live2d" i], [class*="live2d" i], [id*="vrm" i], [class*="vrm" i], #expression-holder, #visual-novel-wrapper, [id^="stm-"], [class*="stm-"], .st-chatu8-fab, .st-chatu8-fab-video-canvas, .st-chatu8-opening-video-container, [id^="omnic-"], [class*="bai-bai-"]')) {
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
        if (meta.hint && g.hints.length < 2 && !g.hints.includes(meta.hint)) g.hints.push(meta.hint);
        if (payload.isManualPaused) g.pausedCount++;
        else g.runningCount++;
    };

    for (const { doc, hostIframe } of docs) {
        try {
            if (typeof doc.getAnimations === 'function') {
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
                    const textDistinguish = hint.startsWith('"') ? `|txt:${hint}` : '';
                    const key = `css|${region}|${rawName || displayName}${textDistinguish}`;
                    addToGroup(key, { kind: 'css', region, name: displayName, rawName, hint, hostIframe }, { item: a, el, isManualPaused: isManual });
                }
            }
        } catch (_) {}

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
                addToGroup(`svg|${region}|${hint}`, { kind: 'svg', region, name: 'SVG 矢量动效', rawName: 'SVG', hint, hostIframe }, { item: svg, el: svg, isManualPaused: isManual });
            }
        } catch (_) {}

        try {
            const canvases = doc.querySelectorAll('canvas');
            for (let i = 0; i < canvases.length; i++) {
                const cv = canvases[i];
                if (!isDecorativeOverlayCanvas(cv)) continue;
                const isManual = manuallyPausedCanvases.has(cv);
                const region = hostIframe ? '框架画布' : '背景画布';
                const hint = extractReadableHint(cv);
                const displayName = buildFriendlyAnimName('canvas', cv, null);
                const label = displayName === 'canvas' ? '装饰画布' : `装饰画布 · ${displayName}`;
                addToGroup(`canvas|${region}|${hint}|${i}`, { kind: 'canvas', region, name: label, rawName: 'canvas', hint, hostIframe }, { item: cv, el: cv, isManualPaused: isManual });
            }
        } catch (_) {}
    }

    const list = Array.from(groupsMap.values());
    list.sort((a, b) => (b.pausedCount - a.pausedCount) || (b.items.length - a.items.length));
    lastScannedAnimGroups = list;
    return list;
}

function recountGroupState(group) {
    if (!group) return;
    let paused = 0;
    let running = 0;
    const set = group.kind === 'css' ? manuallyPausedAnims : (group.kind === 'svg' ? manuallyPausedSvgs : manuallyPausedCanvases);
    for (const item of group.items) {
        if (set.has(item)) paused++;
        else running++;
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
                offscreenPausedAnims.get(mes)?.delete(a);
                try {
                    if (a.playState === 'running') { a.pause(); changed++; }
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
                offscreenPausedSvgs.get(mes)?.delete(svg);
                try {
                    if (!(typeof svg.animationsPaused === 'function' && svg.animationsPaused())) { svg.pauseAnimations(); changed++; }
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
    updateAnimTabBadge();
    return changed;
}

function syncAnimRowUI(pane, idx) {
    if (!pane) return;
    const group = lastScannedAnimGroups[idx];
    if (!group) return;
    recountGroupState(group);
    const isPaused = group.pausedCount > 0 && group.runningCount === 0;
    const row = pane.querySelector(`.tt-pb-list-item[data-idx="${idx}"]`);
    if (row) {
        row.classList.toggle('is-paused', isPaused);
        const btn = row.querySelector('.tt-pb-anim-toggle');
        if (btn) {
            btn.textContent = isPaused ? '恢复' : '暂停';
            btn.classList.toggle('active', isPaused);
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
        if (window.toastr) window.toastr.info('该元素当前不在页面中');
        return;
    }
    try { valid[0].scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
    for (const el of valid) el.classList.add(LOCATE_FLASH_CLASS);
    setTimeout(() => {
        for (const el of valid) el.classList.remove(LOCATE_FLASH_CLASS);
    }, 1600);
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
        if (cv && cv.isConnected) { cv.classList.remove(CANVAS_PAUSED_CLASS); resumed++; }
    }
    for (let i = 0; i < lastScannedAnimGroups.length; i++) recountGroupState(lastScannedAnimGroups[i]);
    updateAnimTabBadge();
    if (!silent && window.toastr) {
        window.toastr.success(resumed > 0 ? `已恢复 ${resumed} 处动效` : '没有被暂停的动效');
    }
}

function renderAnimPane(preserveScroll = false) {
    const pane = document.getElementById('tt_pb_pane_anim');
    if (!pane) return;
    const prevScroll = preserveScroll ? (pane.querySelector('.tt-pb-scroll-list')?.scrollTop || 0) : 0;
    const groups = scanAnimationGroups();

    if (groups.length === 0) {
        pane.innerHTML = [
            '<div class="tt-pb-inline-row"><span class="tt-pb-hint">当前未检测到无限循环动效</span><button id="tt_pb_anim_rescan" type="button" class="tt-pb-mini-btn">重新扫描</button></div>',
        ].join('');
        document.getElementById('tt_pb_anim_rescan')?.addEventListener('click', () => renderAnimPane(false));
        return;
    }

    const totalInstances = groups.reduce((acc, g) => acc + g.items.length, 0);
    const totalPaused = groups.reduce((acc, g) => acc + g.pausedCount, 0);

    const rowsHtml = groups.map((g, idx) => {
        const isPaused = g.pausedCount > 0 && g.runningCount === 0;
        const countBadge = g.items.length > 1 ? ` ×${g.items.length}` : '';
        const subParts = [];
        if (g.hints.length > 0) subParts.push(g.hints.join(' / '));
        if (g.rawName && !g.name.includes(g.rawName) && g.rawName !== 'SVG' && g.rawName !== 'canvas') subParts.push(g.rawName);
        const subText = subParts.join(' · ');
        return `
            <div class="tt-pb-list-item${isPaused ? ' is-paused' : ''}" data-idx="${idx}">
                <div class="tt-pb-item-meta">
                    <div class="tt-pb-item-title"><b>[${escapeHtml(g.region)}]</b> ${escapeHtml(g.name)}${countBadge}</div>
                    ${subText ? `<div class="tt-pb-item-sub">${escapeHtml(subText)}</div>` : ''}
                </div>
                <div class="tt-pb-item-ops">
                    <button type="button" class="tt-pb-mini-btn tt-pb-anim-locate" data-idx="${idx}">定位</button>
                    <button type="button" class="tt-pb-mini-btn tt-pb-anim-toggle${isPaused ? ' active' : ''}" data-idx="${idx}">${isPaused ? '恢复' : '暂停'}</button>
                </div>
            </div>
        `;
    }).join('');

    pane.innerHTML = [
        `<div class="tt-pb-inline-row"><span>共 <b>${groups.length}</b> 组（${totalInstances} 处 · 停 <b id="tt_pb_anim_paused_num">${totalPaused}</b>）</span><button id="tt_pb_anim_rescan" type="button" class="tt-pb-mini-btn">扫描</button></div>`,
        `<div class="tt-pb-scroll-list">${rowsHtml}</div>`,
        `<div class="tt-pb-btn-row"><button id="tt_pb_anim_pause_all" type="button" class="tt-pb-btn">全部暂停</button><button id="tt_pb_anim_resume_all" type="button" class="tt-pb-btn">全部恢复</button></div>`,
    ].join('');

    if (preserveScroll && prevScroll > 0) {
        const listEl = pane.querySelector('.tt-pb-scroll-list');
        if (listEl) listEl.scrollTop = prevScroll;
    }

    pane.querySelectorAll('.tt-pb-anim-locate').forEach((btn) => {
        btn.addEventListener('click', () => flashLocateGroup(lastScannedAnimGroups[parseInt(btn.dataset.idx, 10)]));
    });

    pane.querySelectorAll('.tt-pb-anim-toggle').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            const group = lastScannedAnimGroups[idx];
            if (!group) return;
            const currentlyPaused = group.pausedCount > 0 && group.runningCount === 0;
            setAnimGroupPaused(group, !currentlyPaused);
            syncAnimRowUI(pane, idx);
        });
    });

    document.getElementById('tt_pb_anim_pause_all')?.addEventListener('click', () => {
        for (let i = 0; i < lastScannedAnimGroups.length; i++) {
            setAnimGroupPaused(lastScannedAnimGroups[i], true);
            syncAnimRowUI(pane, i);
        }
    });
    document.getElementById('tt_pb_anim_resume_all')?.addEventListener('click', () => {
        resumeAllManualAnimations(false);
        for (let i = 0; i < lastScannedAnimGroups.length; i++) syncAnimRowUI(pane, i);
    });
    document.getElementById('tt_pb_anim_rescan')?.addEventListener('click', () => renderAnimPane(true));
}

// ----------------------------------------------------------------------------
// 模块 F：切后台秒存、生成期防息屏（礼让砚台/星仪）& 流式防丢草稿（礼让柏宝库）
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
let draftBaiBaiDeferCount = 0;

function isExternalKeepAliveActive() {
    const ctx = getContextSafe();
    const sm = ctx?.extensionSettings?.st_mate;
    if (sm && sm.shellEnabled && sm.keepAliveDuringGeneration && document.body?.classList?.contains('stm-shell-active')) {
        return true;
    }
    const omnicCfg = window.__ST_OCE_TT_INSTANCE__?.config;
    if (omnicCfg && omnicCfg.enabled && omnicCfg.bgWakeLock) {
        return true;
    }
    return false;
}

function markChatDirty() { chatDirty = true; }
function clearChatDirty() { chatDirty = false; }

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
    if (payload.text.trim().length < 4) return;
    try {
        const safePayload = {
            chatKey: String(payload.chatKey),
            charName: String(payload.charName || 'AI'),
            genType: String(payload.genType || 'normal'),
            genStartChatLen: Number(payload.genStartChatLen) || 0,
            text: payload.text.length > STREAM_DRAFT_MAX_CHARS ? payload.text.slice(0, STREAM_DRAFT_MAX_CHARS) : payload.text,
            reasoning: typeof payload.reasoning === 'string' && payload.reasoning ? payload.reasoning.slice(0, 40000) : '',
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
    if (!cfg.enabled || !cfg.streamDraftGuard || genType === 'quiet' || genType === 'impersonate') {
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
    };
    lastDraftWriteTs = 0;
}

function onStreamTokenReceived(payload) {
    lastStreamTokenAt = Date.now();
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
        writeStreamDraft({ ...activeDraftSession, status: 'streaming' });
    }
}

function flushActiveStreamDraftNow(status = 'streaming') {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.streamDraftGuard || !activeDraftSession) return;
    if (activeDraftSession.text && activeDraftSession.text.trim().length >= 4) {
        writeStreamDraft({ ...activeDraftSession, status });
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
        writeStreamDraft({ ...activeDraftSession, status: 'completed' });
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
            for (const sw of msg.swipes) if (typeof sw === 'string') candidates.push(sw);
        }
        for (const c of candidates) {
            const ct = c.trim();
            if (!ct) continue;
            if (ct === target) return true;
            if (ct.startsWith(targetHead) && ct.length >= Math.floor(target.length * 0.9)) return true;
        }
    }
    return false;
}

function formatDraftAge(updatedAt) {
    const sec = Math.max(0, Math.floor((Date.now() - (Number(updatedAt) || 0)) / 1000));
    if (sec < 60) return '刚刚';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    return `${Math.floor(min / 60)} 小时前`;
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
        if (window.toastr) window.toastr.warning('当前聊天尚未就绪，请先复制原文');
        return;
    }
    const curId = getCurrentChatIdentity(ctx);
    if (!curId || curId.chatKey !== draft.chatKey) {
        if (window.toastr) window.toastr.warning('请切回原聊天再补回或先复制原文');
        return;
    }

    if (isDraftAlreadyInChat(draft, ctx.chat)) {
        clearStreamDraft(draft.chatKey);
        removeStreamDraftBar();
        if (window.toastr) window.toastr.info('该回复已在当前聊天记录中');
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
        if (!Array.isArray(lastMsg.swipes)) lastMsg.swipes = [lastMsg.mes || ''];
        lastMsg.swipes.push(text);
        lastMsg.swipe_id = lastMsg.swipes.length - 1;
        lastMsg.mes = text;
        if (Array.isArray(lastMsg.swipe_info)) lastMsg.swipe_info.push({ send_date: new Date().toISOString() });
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
        if (saveFn) await saveFn.call(ctx);
        const env = detectEnv();
        if (!env.isBoundedSurface && pushedNew && typeof ctx.addOneMessage === 'function') {
            ctx.addOneMessage(newMsg);
        } else if (typeof ctx.reloadCurrentChat === 'function') {
            await ctx.reloadCurrentChat();
        }
        clearStreamDraft(draft.chatKey);
        removeStreamDraftBar();
        if (window.toastr) {
            window.toastr.success(draft.status === 'streaming' ? '已补回中断内容，点原生「继续」即可续写' : '已补回未落盘回复并存盘');
        }
    } catch (err) {
        console.warn('[轻舟-TT] recoverStreamDraftToChat failed:', err);
        if (window.toastr) window.toastr.error('写入失败，已保留草稿，请先点复制原文');
    }
}

function showStreamDraftRecoveryBar(draft) {
    removeStreamDraftBar();
    const title = draft.status === 'streaming' ? '发现流式中断草稿' : '发现未落盘回复';
    const cleanText = draft.text.replace(/\s+/g, ' ').trim();
    const preview = cleanText.length <= 72 ? cleanText : `${cleanText.slice(0, 34)} …… ${cleanText.slice(-30)}`;

    const bar = document.createElement('div');
    bar.id = STREAM_DRAFT_BAR_ID;
    bar.className = 'tt-pb-draft-bar';
    bar.innerHTML = `
        <div class="tt-pb-draft-head">
            <span>${title}</span>
            <span class="tt-pb-draft-meta">${escapeHtml(draft.charName)} · ${draft.text.length} 字 · ${formatDraftAge(draft.updatedAt)}</span>
        </div>
        <div class="tt-pb-draft-preview">${escapeHtml(preview)}</div>
        <div class="tt-pb-draft-actions">
            <button type="button" class="tt-pb-draft-btn primary" data-act="recover">一键补回</button>
            <button type="button" class="tt-pb-draft-btn" data-act="copy">复制原文</button>
            <button type="button" class="tt-pb-draft-btn" data-act="discard">丢弃</button>
        </div>
    `;

    bar.querySelector('[data-act="recover"]')?.addEventListener('click', () => recoverStreamDraftToChat(draft));
    bar.querySelector('[data-act="copy"]')?.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(draft.text);
        if (window.toastr) {
            if (ok) window.toastr.success(`已复制草稿原文（${draft.text.length} 字）`);
            else window.toastr.warning('当前环境不支持自动剪贴板，请直接点一键补回');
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
        draftBaiBaiDeferCount = 0;
        return;
    }
    if (isBaiBaiRecoveringChat(ctx) && draftBaiBaiDeferCount < 6) {
        draftBaiBaiDeferCount++;
        scheduleDraftRecoveryCheck(1500);
        return;
    }
    draftBaiBaiDeferCount = 0;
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
    if (!shouldSave || !chatDirty || isFlushingSave) return;

    const ctx = getContextSafe();
    if (isBaiBaiOwningChatSave(ctx)) return;

    const now = Date.now();
    if (!forceImmediate && now - lastFlushSaveTs < FLUSH_SAVE_COOLDOWN_MS) return;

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
                const d = readStreamDraft();
                if (d && d.status === 'completed' && (!savedChatKey || d.chatKey === savedChatKey)) {
                    clearStreamDraft(d.chatKey);
                }
            }).catch(() => {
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
    if (isExternalKeepAliveActive()) return;
    if (document.visibilityState !== 'visible') return;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;

    try {
        const sentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel = sentinel;
        sentinel.addEventListener('release', () => {
            if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
        });
    } catch (_) {}
}

function releaseGenWakeLock() {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (sentinel && !sentinel.released && typeof sentinel.release === 'function') {
        try { sentinel.release().catch(() => {}); } catch (_) {}
    }
}

// ----------------------------------------------------------------------------
// 模块 H：切回前台自动唤醒防白屏（全通路捕获 + 三拍补帧 + 1帧脏区强刷 + 跨帧滚动唤醒）
// ----------------------------------------------------------------------------
const RESUME_WAKE_OVERLAY_ID = 'tt_pb_wake_repaint_layer';
const RESUME_AWAY_MIN_MS = 1200;
const RESUME_WAKE_COOLDOWN_MS = 650;

let lastAwayTs = 0;
let lastWakeRunTs = 0;
let wakeTimers = [];
let wakeRafId = 0;
let wakeScrollRafId = 0;
let wakeOverlayRafId = 0;
let wakeOverlayFallbackTimer = 0;
let wakeUserAbortBound = false;
let isUserTouchingWake = false;

function removeWakeOverlay() {
    if (wakeOverlayRafId) {
        cancelAnimationFrame(wakeOverlayRafId);
        wakeOverlayRafId = 0;
    }
    if (wakeOverlayFallbackTimer) {
        clearTimeout(wakeOverlayFallbackTimer);
        wakeOverlayFallbackTimer = 0;
    }
    document.getElementById(RESUME_WAKE_OVERLAY_ID)?.remove();
}

function onWakeUserTouch() {
    isUserTouchingWake = true;
    cancelResumeWakeSequence();
}

function bindWakeUserAbort() {
    if (wakeUserAbortBound) return;
    wakeUserAbortBound = true;
    window.addEventListener('pointerdown', onWakeUserTouch, { capture: true, passive: true });
    window.addEventListener('touchstart', onWakeUserTouch, { capture: true, passive: true });
}

function unbindWakeUserAbort() {
    if (!wakeUserAbortBound) return;
    wakeUserAbortBound = false;
    window.removeEventListener('pointerdown', onWakeUserTouch, { capture: true });
    window.removeEventListener('touchstart', onWakeUserTouch, { capture: true });
}

function cancelResumeWakeSequence() {
    for (let i = 0; i < wakeTimers.length; i++) {
        clearTimeout(wakeTimers[i]);
    }
    wakeTimers = [];
    if (wakeRafId) {
        cancelAnimationFrame(wakeRafId);
        wakeRafId = 0;
    }
    if (wakeScrollRafId) {
        cancelAnimationFrame(wakeScrollRafId);
        wakeScrollRafId = 0;
    }
    removeWakeOverlay();
    unbindWakeUserAbort();
}

function markPageAway() {
    if (!lastAwayTs) lastAwayTs = Date.now();
    cancelResumeWakeSequence();
}

function flashInvisibleDirtyOverlay() {
    removeWakeOverlay();
    if (document.visibilityState === 'hidden') return;
    try {
        const host = document.documentElement || document.body;
        if (!host) return;
        const overlay = document.createElement('div');
        overlay.id = RESUME_WAKE_OVERLAY_ID;
        overlay.setAttribute('aria-hidden', 'true');
        overlay.style.cssText = 'position:fixed;inset:0;width:100vw;height:100dvh;pointer-events:none;z-index:2147483640;background:rgba(128,128,128,0.004);contain:strict;';
        host.appendChild(overlay);
        if (typeof requestAnimationFrame === 'function') {
            wakeOverlayRafId = requestAnimationFrame(() => {
                wakeOverlayRafId = requestAnimationFrame(() => {
                    wakeOverlayRafId = 0;
                    removeWakeOverlay();
                });
            });
        }
        wakeOverlayFallbackTimer = setTimeout(() => {
            wakeOverlayFallbackTimer = 0;
            removeWakeOverlay();
        }, 64);
    } catch (_) {
        removeWakeOverlay();
    }
}

function isEditableFocusedNow() {
    const ae = document.activeElement;
    if (!ae || ae === document.body) return false;
    const tag = ae.tagName;
    return tag === 'TEXTAREA' || tag === 'INPUT' || Boolean(ae.isContentEditable);
}

function nudgeChatScrollOnce() {
    if (isGenerating || isUserTouchingWake || document.visibilityState === 'hidden' || isEditableFocusedNow()) return;
    const chat = document.getElementById('chat');
    if (!chat) return;
    try {
        const maxScroll = Math.max(0, (chat.scrollHeight || 0) - (chat.clientHeight || 0));
        if (maxScroll >= 2) {
            const origTop = chat.scrollTop || 0;
            const delta = origTop >= 1 ? -1 : 1;
            const nudgedTop = Math.max(0, Math.min(maxScroll, origTop + delta));
            if (nudgedTop !== origTop) {
                const prevBehavior = chat.style.scrollBehavior;
                const prevAnchor = chat.style.overflowAnchor;
                chat.style.scrollBehavior = 'auto';
                chat.style.overflowAnchor = 'none';
                chat.scrollTop = nudgedTop;
                const restore = () => {
                    wakeScrollRafId = 0;
                    try {
                        if (!isUserTouchingWake && Math.abs((chat.scrollTop || 0) - nudgedTop) <= 1.5) {
                            chat.scrollTop = origTop;
                        }
                        chat.style.scrollBehavior = prevBehavior;
                        chat.style.overflowAnchor = prevAnchor;
                        chat.dispatchEvent(new Event('scroll'));
                    } catch (_) {}
                };
                if (typeof requestAnimationFrame === 'function') {
                    wakeScrollRafId = requestAnimationFrame(restore);
                } else {
                    setTimeout(restore, 16);
                }
                return;
            }
        }
        chat.dispatchEvent(new Event('scroll'));
    } catch (_) {}
}

function reconcileHostRuntimes() {
    try { window.__TAURITAVERN_EMBEDDED_RUNTIME__?.reconcile?.(); } catch (_) {}
    try { window.__TAURITAVERN_PANEL_RUNTIME__?.reconcile?.(); } catch (_) {}
}

function triggerResumeWakeRepaint(force = false) {
    const cfg = getSettings();
    if (!cfg.enabled || !cfg.resumeWakeRepaint) return;
    if (document.visibilityState === 'hidden') return;

    const now = Date.now();
    const awayMs = lastAwayTs > 0 ? (now - lastAwayTs) : 0;
    if (!force && awayMs < RESUME_AWAY_MIN_MS) return;
    if (now - lastWakeRunTs < RESUME_WAKE_COOLDOWN_MS) return;

    lastAwayTs = 0;
    lastWakeRunTs = now;
    isUserTouchingWake = false;
    cancelResumeWakeSequence();
    bindWakeUserAbort();

    const beat0 = () => {
        wakeRafId = 0;
        if (document.visibilityState === 'hidden' || isUserTouchingWake) return;
        flashInvisibleDirtyOverlay();
        reconcileHostRuntimes();
    };
    if (typeof requestAnimationFrame === 'function') {
        wakeRafId = requestAnimationFrame(beat0);
    } else {
        wakeTimers.push(setTimeout(beat0, 16));
    }

    wakeTimers.push(setTimeout(() => {
        if (document.visibilityState === 'hidden' || isUserTouchingWake) return;
        flashInvisibleDirtyOverlay();
        nudgeChatScrollOnce();
        reconcileHostRuntimes();
        syncOffscreenFloorCool();
    }, 160));

    wakeTimers.push(setTimeout(() => {
        if (document.visibilityState === 'hidden' || isUserTouchingWake) return;
        flashInvisibleDirtyOverlay();
        unbindWakeUserAbort();
    }, 380));
}

function onWindowBlurForWake() {
    setTimeout(() => {
        if (document.activeElement && document.activeElement.tagName === 'IFRAME') return;
        markPageAway();
    }, 0);
}

function onWindowFocusForWake() {
    if (document.visibilityState === 'hidden') return;
    cancelBgMemorySlim(true);
    triggerResumeWakeRepaint(false);
}

function onPageShowForWake(e) {
    if (document.visibilityState === 'hidden') return;
    cancelBgMemorySlim(true);
    triggerResumeWakeRepaint(Boolean(e && e.persisted));
}

function onLifecycleResumeForWake() {
    if (document.visibilityState === 'hidden') return;
    cancelBgMemorySlim(true);
    triggerResumeWakeRepaint(true);
}

function onPageHideOrBackground() {
    markPageAway();
    if (isGenerating) {
        keepAliveHiddenAt = Date.now();
        flushActiveStreamDraftNow('streaming');
        startBgPulseWorker();
    } else {
        scheduleBgMemorySlim();
    }
    flushSaveIfDirty(false);
    releaseGenWakeLock();
}

function onVisibilityChangeForSaveAndWake() {
    if (document.visibilityState === 'hidden') {
        onPageHideOrBackground();
    } else if (document.visibilityState === 'visible') {
        cancelBgMemorySlim(true);
        stopBgPulseWorker();
        triggerResumeWakeRepaint(false);
        if (isGenerating) {
            acquireGenWakeLock();
            const hiddenDur = keepAliveHiddenAt > 0 ? (Date.now() - keepAliveHiddenAt) : 0;
            keepAliveHiddenAt = 0;
            if (hiddenDur >= 8000) {
                const snapshotTokenTs = lastStreamTokenAt;
                if (returnStallCheckTimer) clearTimeout(returnStallCheckTimer);
                returnStallCheckTimer = setTimeout(() => {
                    returnStallCheckTimer = null;
                    if (!isGenerating) return;
                    if (lastStreamTokenAt === snapshotTokenTs && !isStopButtonVisible()) {
                        resetGenerationState();
                        flushActiveStreamDraftNow('streaming');
                        activeDraftSession = null;
                        scheduleDraftRecoveryCheck(200);
                    }
                }, 6000);
            }
        }
    }
}

// ----------------------------------------------------------------------------
// 设置面板 UI 构建（素笺流光 · 三段折叠卡 + 四段胶囊工具箱）
// ----------------------------------------------------------------------------
function setToolTab(tabKey) {
    const next = activeToolTab === tabKey ? '' : tabKey;
    activeToolTab = next;

    const tabs = ['diag', 'anim', 'regex', 'floors'];
    for (const k of tabs) {
        const tabBtn = document.getElementById(`tt_pb_tab_${k}`);
        const pane = document.getElementById(`tt_pb_pane_${k}`);
        const isOpen = next === k;
        tabBtn?.classList.toggle('active', isOpen);
        tabBtn?.setAttribute('aria-selected', isOpen ? 'true' : 'false');
        pane?.classList.toggle('open', isOpen);
    }

    if (next === 'diag') renderDiagPane(false);
    else if (next === 'anim') renderAnimPane(false);
}

function buildSettingsPanel() {
    if (document.getElementById(PANEL_ID)) return;

    const container = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings');
    if (!container) return;

    const cfg = getSettings();
    const env = detectEnv();
    const hostLabel = env.isTauri ? 'TauriTavern' : 'Web';
    const osLabel = env.isIOS ? 'iOS' : (env.isAndroid ? 'Android' : 'Desktop');

    const switchBtn = (id, checked) =>
        `<button id="${id}" type="button" role="switch" class="tt-pb-switch" aria-checked="${checked ? 'true' : 'false'}"><span class="tt-pb-switch-knob"></span></button>`;

    const switchRow = (id, label, checked) => `
        <div class="tt-pb-row">
            <span class="tt-pb-row-label" data-for="${id}">${label}</span>
            ${switchBtn(id, checked)}
        </div>`;

    const chipBtn = (id, label, active) =>
        `<button id="${id}" type="button" class="tt-pb-chip${active ? ' active' : ''}" aria-pressed="${active ? 'true' : 'false'}">${label}</button>`;

    const html = `
<div id="${PANEL_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>轻舟 · TT 性能助手</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="tt-pb-root">
            <div class="tt-pb-hero">
                <div class="tt-pb-hero-top">
                    <div class="tt-pb-brand">
                        <span id="tt_pb_status_dot" class="tt-pb-dot${cfg.enabled ? '' : ' off'}"></span>
                        <span class="tt-pb-brand-name">轻舟 · TT</span>
                        <span class="tt-pb-badge">${hostLabel} · ${osLabel}</span>
                        <span class="tt-pb-badge">v${VERSION}</span>
                    </div>
                    ${switchBtn('tt_pb_enabled', cfg.enabled)}
                </div>
                <div id="tt_pb_summary_strip" class="tt-pb-summary-strip">
                    <span>DOM <b>—</b></span>
                    <span>活动框架 <b>—</b></span>
                    <span>本地存储 <b>—</b></span>
                </div>
            </div>

            <div class="tt-pb-card" data-card="smooth">
                <button type="button" class="tt-pb-card-head">
                    <span class="tt-pb-card-head-title">流畅与降温</span>
                    <span class="tt-pb-card-chev">▾</span>
                </button>
                <div class="tt-pb-card-body">
                    ${switchRow('tt_pb_drawer_fast', '顶栏抽屉首滑优化', cfg.drawerInstantScroll)}
                    ${switchRow('tt_pb_noop_guard', '防插件空转拦截', cfg.noopDomGuard)}
                    ${switchRow('tt_pb_offscreen_cool', '屏外楼层减负', cfg.offscreenFloorCool)}
                    ${switchRow('tt_pb_resume_wake', '切回自动唤醒防白屏', cfg.resumeWakeRepaint)}
                    ${switchRow('tt_pb_stream_cool', '流式吐字期降温护盾', cfg.streamCoolShield)}
                    ${switchRow('tt_pb_long_input', '长文输入防卡手', cfg.longInputOptimize)}
                    ${switchRow('tt_pb_style_pin', '重复样式净荷与首楼守护', cfg.styleDedupeAndPin)}
                    ${switchRow('tt_pb_gpu_cool', '温和 GPU 降温', cfg.gentleGpuCool)}
                </div>
            </div>

            <div class="tt-pb-card" data-card="floors">
                <button type="button" class="tt-pb-card-head">
                    <span class="tt-pb-card-head-title">旧楼与防闪退</span>
                    <span class="tt-pb-card-chev">▾</span>
                </button>
                <div class="tt-pb-card-body">
                    ${switchRow('tt_pb_ios_anti_oom', 'iOS 抗闪退内存释放', cfg.iosAntiOom)}
                    ${switchRow('tt_pb_bg_slim', '切后台显存瘦身', cfg.bgMemorySlim)}
                    ${switchRow('tt_pb_collapse_iframes', '收起旧楼 iframe', cfg.collapseOldIframes)}
                    ${switchRow('tt_pb_collapse_html', '收起旧楼状态栏', cfg.collapseOldHtml)}
                    <div class="tt-pb-row">
                        <span class="tt-pb-row-label">保留最新角色楼层</span>
                        <div class="tt-pb-stepper">
                            <button id="tt_pb_keep_dec" type="button" class="tt-pb-step-btn" aria-label="减少">−</button>
                            <span id="tt_pb_keep_val" class="tt-pb-step-val">${cfg.keepRecentCharCount}</span>
                            <button id="tt_pb_keep_inc" type="button" class="tt-pb-step-btn" aria-label="增加">+</button>
                        </div>
                    </div>
                    <div class="tt-pb-row">
                        <span class="tt-pb-row-label">楼内折叠样式</span>
                        <div class="tt-pb-seg-mini">
                            <button id="tt_pb_style_guide" type="button" class="tt-pb-seg-opt${cfg.collapseBarStyle !== 'line' ? ' active' : ''}">引线</button>
                            <button id="tt_pb_style_line" type="button" class="tt-pb-seg-opt${cfg.collapseBarStyle === 'line' ? ' active' : ''}">细线</button>
                        </div>
                    </div>
                </div>
            </div>

            <div class="tt-pb-card" data-card="guard">
                <button type="button" class="tt-pb-card-head">
                    <span class="tt-pb-card-head-title">防丢与后台护航</span>
                    <span class="tt-pb-card-chev">▾</span>
                </button>
                <div class="tt-pb-card-body">
                    ${switchRow('tt_pb_stream_draft', '流式防丢草稿', cfg.streamDraftGuard)}
                    ${switchRow('tt_pb_flush_save', '切后台秒存', cfg.flushSaveOnHide)}
                    ${switchRow('tt_pb_wake_lock', '生成期防息屏', cfg.wakeLockOnGen)}
                    ${switchRow('tt_pb_noaudio_ka', '无音频后台保活', cfg.silentNoAudioKeepAlive)}
                </div>
            </div>

            <div class="tt-pb-tool-track" role="tablist">
                <button id="tt_pb_tab_diag" type="button" role="tab" class="tt-pb-tool-tab" aria-selected="false">诊断</button>
                <button id="tt_pb_tab_anim" type="button" role="tab" class="tt-pb-tool-tab" aria-selected="false">动效</button>
                <button id="tt_pb_tab_regex" type="button" role="tab" class="tt-pb-tool-tab" aria-selected="false">正则</button>
                <button id="tt_pb_tab_floors" type="button" role="tab" class="tt-pb-tool-tab" aria-selected="false">旧楼</button>
            </div>

            <div id="tt_pb_pane_diag" class="tt-pb-tool-pane"></div>
            <div id="tt_pb_pane_anim" class="tt-pb-tool-pane"></div>
            <div id="tt_pb_pane_regex" class="tt-pb-tool-pane">
                <div class="tt-pb-chip-group">
                    <span class="tt-pb-hint">范围</span>
                    <div class="tt-pb-chips">
                        ${chipBtn('tt_pb_audit_global', '全局', cfg.auditGlobalRegex)}
                        ${chipBtn('tt_pb_audit_preset', '预设', cfg.auditPresetRegex)}
                        ${chipBtn('tt_pb_audit_scoped', '局部', cfg.auditScopedRegex)}
                    </div>
                </div>
                <div class="tt-pb-btn-row">
                    <button id="tt_pb_btn_regex_audit" type="button" class="tt-pb-btn accent">双向体检</button>
                    <button id="tt_pb_btn_regex_bench" type="button" class="tt-pb-btn">正则测速</button>
                </div>
                <div id="tt_pb_regex_out" style="display:flex;flex-direction:column;gap:7px;"></div>
            </div>
            <div id="tt_pb_pane_floors" class="tt-pb-tool-pane">
                <div class="tt-pb-btn-row">
                    <button id="tt_pb_btn_rescan" type="button" class="tt-pb-btn">收起旧楼</button>
                    <button id="tt_pb_btn_expand_all" type="button" class="tt-pb-btn">全部展开</button>
                </div>
                <div class="tt-pb-row" style="padding:6px 2px 2px 2px;">
                    <span class="tt-pb-row-label" data-for="tt_pb_keep_last_swipe">清理时保留最新楼分支</span>
                    ${switchBtn('tt_pb_keep_last_swipe', cfg.keepLastSwipeOnClean)}
                </div>
                <button id="tt_pb_btn_clean_swipes" type="button" class="tt-pb-btn">清理隐藏分支</button>
            </div>
        </div>
    </div>
</div>`;

    container.insertAdjacentHTML('beforeend', html);

    const panelRoot = document.getElementById(PANEL_ID);
    panelRoot?.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => {
        setTimeout(updateHeroSummaryStrip, 80);
    });

    panelRoot?.querySelectorAll('.tt-pb-card-head').forEach((headBtn) => {
        headBtn.addEventListener('click', () => {
            headBtn.closest('.tt-pb-card')?.classList.toggle('collapsed');
        });
    });

    const bindSwitch = (id, key, afterFn) => {
        const btn = document.getElementById(id);
        if (!btn) return;
        const toggle = () => {
            const c = getSettings();
            const next = !c[key];
            c[key] = next;
            btn.setAttribute('aria-checked', next ? 'true' : 'false');
            saveSettings();
            if (afterFn) afterFn(next);
        };
        btn.addEventListener('click', toggle);
        const label = panelRoot?.querySelector(`.tt-pb-row-label[data-for="${id}"]`);
        label?.addEventListener('click', toggle);
    };

    bindSwitch('tt_pb_enabled', 'enabled', (next) => {
        document.getElementById('tt_pb_status_dot')?.classList.toggle('off', !next);
        applyBodyClasses();
        if (!next) {
            releaseGenWakeLock();
            stopNoAudioKeepAlive();
            cancelBgMemorySlim(true);
            cancelResumeWakeSequence();
        }
        scheduleScan(50);
    });
    bindSwitch('tt_pb_drawer_fast', 'drawerInstantScroll', applyBodyClasses);
    bindSwitch('tt_pb_noop_guard', 'noopDomGuard', applyBodyClasses);
    bindSwitch('tt_pb_offscreen_cool', 'offscreenFloorCool', syncOffscreenFloorCool);
    bindSwitch('tt_pb_resume_wake', 'resumeWakeRepaint', (next) => {
        if (!next) cancelResumeWakeSequence();
    });
    bindSwitch('tt_pb_stream_cool', 'streamCoolShield', () => {
        const c = getSettings();
        document.body.classList.toggle('tt-pb-streaming-cool', Boolean(c.enabled && c.streamCoolShield && isGenerating));
    });
    bindSwitch('tt_pb_long_input', 'longInputOptimize', applyBodyClasses);
    bindSwitch('tt_pb_style_pin', 'styleDedupeAndPin', () => {
        applyBodyClasses();
        if (getSettings().enabled && getSettings().styleDedupeAndPin) dedupeFloorStyles();
    });
    bindSwitch('tt_pb_gpu_cool', 'gentleGpuCool', applyBodyClasses);
    bindSwitch('tt_pb_ios_anti_oom', 'iosAntiOom', () => {
        applyBodyClasses();
        restoreAllCollapsed();
        scheduleScan(60);
    });
    bindSwitch('tt_pb_bg_slim', 'bgMemorySlim', () => {
        if (!getSettings().bgMemorySlim) cancelBgMemorySlim(true);
    });
    bindSwitch('tt_pb_collapse_iframes', 'collapseOldIframes', () => { restoreAllCollapsed(); scheduleScan(50); });
    bindSwitch('tt_pb_collapse_html', 'collapseOldHtml', () => { restoreAllCollapsed(); scheduleScan(50); });
    bindSwitch('tt_pb_stream_draft', 'streamDraftGuard', (next) => {
        if (!next) {
            activeDraftSession = null;
            clearStreamDraft();
            removeStreamDraftBar();
        } else {
            scheduleDraftRecoveryCheck(150);
        }
    });
    bindSwitch('tt_pb_flush_save', 'flushSaveOnHide', (next) => {
        if (!next) clearChatDirty();
    });
    bindSwitch('tt_pb_wake_lock', 'wakeLockOnGen', (next) => {
        if (!next) releaseGenWakeLock();
        else if (isGenerating) acquireGenWakeLock();
    });
    bindSwitch('tt_pb_noaudio_ka', 'silentNoAudioKeepAlive', (next) => {
        if (!next) stopNoAudioKeepAlive();
        else if (isGenerating) startNoAudioKeepAlive();
    });
    bindSwitch('tt_pb_keep_last_swipe', 'keepLastSwipeOnClean');

    const updateKeepCount = (delta) => {
        const c = getSettings();
        const next = Math.min(20, Math.max(0, (Number(c.keepRecentCharCount) || 0) + delta));
        c.keepRecentCharCount = next;
        const valEl = document.getElementById('tt_pb_keep_val');
        if (valEl) valEl.textContent = String(next);
        saveSettings();
        restoreAllCollapsed();
        scheduleScan(50);
    };
    document.getElementById('tt_pb_keep_dec')?.addEventListener('click', () => updateKeepCount(-1));
    document.getElementById('tt_pb_keep_inc')?.addEventListener('click', () => updateKeepCount(1));

    const setBarStyle = (styleKey) => {
        const c = getSettings();
        c.collapseBarStyle = styleKey;
        document.getElementById('tt_pb_style_guide')?.classList.toggle('active', styleKey !== 'line');
        document.getElementById('tt_pb_style_line')?.classList.toggle('active', styleKey === 'line');
        saveSettings();
        applyBodyClasses();
    };
    document.getElementById('tt_pb_style_guide')?.addEventListener('click', () => setBarStyle('guide'));
    document.getElementById('tt_pb_style_line')?.addEventListener('click', () => setBarStyle('line'));

    ['diag', 'anim', 'regex', 'floors'].forEach((k) => {
        document.getElementById(`tt_pb_tab_${k}`)?.addEventListener('click', () => setToolTab(k));
    });

    const bindChip = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('click', () => {
            const c = getSettings();
            const next = !c[key];
            c[key] = next;
            el.classList.toggle('active', next);
            el.setAttribute('aria-pressed', next ? 'true' : 'false');
            saveSettings();
        });
    };
    bindChip('tt_pb_audit_global', 'auditGlobalRegex');
    bindChip('tt_pb_audit_preset', 'auditPresetRegex');
    bindChip('tt_pb_audit_scoped', 'auditScopedRegex');

    document.getElementById('tt_pb_btn_regex_audit')?.addEventListener('click', runRegexAudit);
    document.getElementById('tt_pb_btn_regex_bench')?.addEventListener('click', runRegexBenchmark);
    document.getElementById('tt_pb_btn_rescan')?.addEventListener('click', () => {
        removeRecollapseBars(document.getElementById('chat') || document);
        document.querySelectorAll('#chat [data-tt-pb-expanded]').forEach((el) => {
            delete el.dataset.ttPbExpanded;
        });
        scanOldMessages();
        updateHeroSummaryStrip();
    });
    document.getElementById('tt_pb_btn_expand_all')?.addEventListener('click', () => {
        restoreAllCollapsed();
        updateHeroSummaryStrip();
    });
    const cleanBtn = document.getElementById('tt_pb_btn_clean_swipes');
    cleanBtn?.addEventListener('click', () => cleanHiddenSwipes(cleanBtn));

    updateAnimTabBadge();
}

// ----------------------------------------------------------------------------
// 初始化入口
// ----------------------------------------------------------------------------
async function init() {
    if (isInitialized) return;
    const ttReady = window.__TAURITAVERN__?.ready || window.__TAURITAVERN_MAIN_READY__;
    if (ttReady && typeof ttReady.then === 'function') {
        try { await ttReady; } catch (_) {}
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
                    setTimeout(() => {
                        syncOffscreenFloorCool();
                        syncFloorZeroStylePin();
                    }, 250);
                });
            }
            if (event_types.CHAT_LOADED) {
                eventSource.on(event_types.CHAT_LOADED, () => setTimeout(() => {
                    syncOffscreenFloorCool();
                    syncFloorZeroStylePin();
                }, 250));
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
                draftBaiBaiDeferCount = 0;
                scheduleDraftRecoveryCheck(500);
            });
        }
        if (event_types.CHAT_LOADED) {
            eventSource.on(event_types.CHAT_LOADED, () => {
                clearChatDirty();
                pruneDetachedManualAnims();
                draftBaiBaiDeferCount = 0;
                scheduleDraftRecoveryCheck(500);
            });
        }
    }

    document.addEventListener('visibilitychange', onVisibilityChangeForSaveAndWake);
    window.addEventListener('pagehide', onPageHideOrBackground);
    window.addEventListener('blur', onWindowBlurForWake);
    window.addEventListener('focus', onWindowFocusForWake);
    window.addEventListener('pageshow', onPageShowForWake);
    document.addEventListener('resume', onLifecycleResumeForWake);

    if (!env.isBoundedSurface) {
        scheduleScan(700);
    } else {
        setTimeout(() => {
            syncOffscreenFloorCool();
            syncFloorZeroStylePin();
        }, 700);
    }

    scheduleDraftRecoveryCheck(900);
    setTimeout(updateHeroSummaryStrip, 1200);
    console.log(`[轻舟-TT] v${VERSION} 已加载`);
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
