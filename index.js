const EXTENSION_NAME = 'st-reply-notifier';
const SETTINGS_KEY = 'st_reply_notifier_settings_v1';
const SW_VERSION = '1.1.2';

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    backgroundOnly: true,
    silent: true,
    hideBody: true,
    showCharacterName: true,
    useAvatar: true,
    notifyQuiet: false,
    forceOpenOnMobile: true,
    autoCloseSeconds: 10,
});

let settings = loadSettings();
let initialized = false;
let isGenerating = false;
let generationType = '';
let generationStartFingerprint = '';
let pendingMessage = null;
let flushTimer = null;
let serviceWorkerRegistration = null;
const notifiedKeys = new Set();
const notifiedQueue = [];

function loadSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return { ...DEFAULT_SETTINGS, ...parsed };
    } catch (error) {
        console.warn(`[${EXTENSION_NAME}] 读取设置失败，将使用默认设置。`, error);
        return { ...DEFAULT_SETTINGS };
    }
}

function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (error) {
        console.warn(`[${EXTENSION_NAME}] 保存设置失败。`, error);
    }
}

function getContext() {
    return globalThis.SillyTavern?.getContext?.() ?? null;
}

function toast(message, type = 'info') {
    const toastr = globalThis.toastr;
    if (toastr && typeof toastr[type] === 'function') {
        toastr[type](message, '酒馆回复系统通知');
        return;
    }
    console[type === 'error' ? 'error' : 'log'](`[${EXTENSION_NAME}] ${message}`);
}

function isPageInBackground() {
    return document.visibilityState !== 'visible' || !document.hasFocus();
}

function isMobileDevice() {
    return navigator.userAgentData?.mobile === true
        || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}

function getCurrentPageUrl() {
    return `${location.origin}${location.pathname}${location.search}${location.hash}`;
}

function normalizeGenerationType(value) {
    if (typeof value === 'string') return value.toLowerCase();
    if (value && typeof value === 'object') {
        const candidate = value.type ?? value.generationType ?? value.mode;
        return typeof candidate === 'string' ? candidate.toLowerCase() : '';
    }
    return '';
}

function isExcludedGeneration(type) {
    const normalized = normalizeGenerationType(type);
    if (!normalized) return false;
    if (normalized === 'impersonate') return true;
    if (!settings.notifyQuiet && ['quiet', 'silent', 'background'].includes(normalized)) return true;
    return false;
}

function getLatestAssistantMessage(context = getContext()) {
    if (!context?.chat?.length) return null;
    for (let i = context.chat.length - 1; i >= 0; i -= 1) {
        const message = context.chat[i];
        if (message && !message.is_user && !message.is_system) {
            return { messageId: i, message };
        }
    }
    return null;
}

function getMessageFingerprint(messageId, message, context = getContext()) {
    if (!message) return '';
    const chatId = context?.getCurrentChatId?.()
        ?? context?.chatId
        ?? context?.characterId
        ?? context?.groupId
        ?? 'unknown-chat';
    const date = message.send_date ?? message.gen_started ?? '';
    const text = String(message.mes ?? '');
    return `${chatId}|${messageId}|${date}|${text.length}|${text.slice(-48)}`;
}

function rememberNotification(key) {
    if (!key || notifiedKeys.has(key)) return false;
    notifiedKeys.add(key);
    notifiedQueue.push(key);
    while (notifiedQueue.length > 120) {
        const oldKey = notifiedQueue.shift();
        notifiedKeys.delete(oldKey);
    }
    return true;
}

function stripMessageText(input) {
    const source = String(input ?? '');
    const container = document.createElement('div');
    container.innerHTML = source
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/```[\s\S]*?```/g, ' [代码] ')
        .replace(/<[^>]+>/g, ' ');

    const text = (container.textContent || container.innerText || source)
        .replace(/\{\{[^{}]+\}\}/g, ' ')
        .replace(/[*_~`>#|\[\]]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!text) return '回复已经生成完成。';
    return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

function toAbsoluteUrl(value) {
    if (!value) return `${location.origin}/favicon.ico`;
    try {
        return new URL(value, location.href).href;
    } catch {
        return `${location.origin}/favicon.ico`;
    }
}

function resolveAvatar(message, context) {
    if (!settings.useAvatar) return `${location.origin}/favicon.ico`;
    if (message?.force_avatar) return toAbsoluteUrl(message.force_avatar);

    const avatarName = context?.characters?.[context.characterId]?.avatar;
    if (avatarName) {
        return `${location.origin}/thumbnail?type=avatar&file=${encodeURIComponent(avatarName)}`;
    }

    return `${location.origin}/favicon.ico`;
}

function buildNotificationPayload(messageId, message, context) {
    const characterName = String(message?.name || context?.name2 || '角色').trim();
    const title = settings.showCharacterName
        ? `${characterName} · 回复完成`
        : '酒馆回复已生成完成';
    const body = settings.hideBody
        ? '点击通知返回酒馆查看回复。'
        : stripMessageText(message?.mes);

    return {
        title,
        options: {
            body,
            icon: resolveAvatar(message, context),
            badge: `${location.origin}/favicon.ico`,
            silent: Boolean(settings.silent),
            tag: `st-reply-${messageId}`,
            renotify: false,
            requireInteraction: isMobileDevice(),
            actions: isMobileDevice() ? [{ action: 'open', title: '打开酒馆' }] : undefined,
            data: {
                url: getCurrentPageUrl(),
                messageId,
                openIfMissing: Boolean(settings.forceOpenOnMobile && isMobileDevice()),
            },
        },
    };
}

function waitForActiveWorker(registration, timeoutMs = 8000) {
    if (registration?.active) return Promise.resolve(registration);

    const worker = registration?.installing || registration?.waiting;
    if (!worker) return Promise.resolve(registration);

    return new Promise(resolve => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve(registration);
        };
        const timer = setTimeout(finish, timeoutMs);
        worker.addEventListener('statechange', () => {
            if (worker.state === 'activated' || registration.active) {
                clearTimeout(timer);
                finish();
            }
        });
    });
}

async function ensureServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
    if (serviceWorkerRegistration?.active) return serviceWorkerRegistration;

    try {
        const workerUrl = new URL(`./sw.js?v=${encodeURIComponent(SW_VERSION)}`, import.meta.url);
        serviceWorkerRegistration = await navigator.serviceWorker.register(workerUrl.href, {
            updateViaCache: 'none',
        });
        serviceWorkerRegistration.update().catch(() => {});
        await waitForActiveWorker(serviceWorkerRegistration);
        return serviceWorkerRegistration;
    } catch (error) {
        console.warn(`[${EXTENSION_NAME}] Service Worker 注册失败。`, error);
        return null;
    }
}

async function showSystemNotification(title, options) {
    if (!('Notification' in globalThis)) {
        throw new Error('当前浏览器不支持系统通知。');
    }
    if (Notification.permission !== 'granted') {
        throw new Error('系统通知权限尚未允许。');
    }

    const registration = await ensureServiceWorker();
    if (registration?.active && registration?.showNotification) {
        await registration.showNotification(title, options);
        scheduleServiceWorkerNotificationClose(registration, options.tag);
        return;
    }

    if (isMobileDevice()) {
        throw new Error('移动端 Service Worker 未就绪，无法可靠显示系统通知。请刷新酒馆后重新测试。');
    }

    const notification = new Notification(title, options);
    notification.onclick = () => {
        window.focus();
        notification.close();
    };

    const seconds = Number(settings.autoCloseSeconds);
    if (Number.isFinite(seconds) && seconds > 0) {
        setTimeout(() => notification.close(), seconds * 1000);
    }
}

function scheduleServiceWorkerNotificationClose(registration, tag) {
    const seconds = Number(settings.autoCloseSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return;

    setTimeout(async () => {
        try {
            const notifications = await registration.getNotifications({ tag });
            notifications.forEach(notification => notification.close());
        } catch {
            // 某些浏览器不允许页面主动查询通知，忽略即可。
        }
    }, seconds * 1000);
}

function canNotifyMessage(message, type) {
    if (!settings.enabled) return false;
    if (!message || message.is_user || message.is_system) return false;
    const text = String(message.mes ?? '').trim();
    if (!text || text === '...') return false;
    if (isExcludedGeneration(type)) return false;
    if (settings.backgroundOnly && !isPageInBackground()) return false;
    return true;
}

function resolveMessageCandidate(messageId, type = '') {
    const context = getContext();
    if (!context) return null;

    let rawId = messageId;
    let rawType = type;

    // 兼容部分酒馆版本或第三方包装器把事件参数装进对象的情况。
    if (messageId && typeof messageId === 'object') {
        rawId = messageId.messageId ?? messageId.message_id ?? messageId.id ?? messageId.index;
        rawType = messageId.type ?? messageId.generationType ?? type;
    }

    const numericId = Number(rawId);
    if (Number.isInteger(numericId) && numericId >= 0) {
        const message = context.chat?.[numericId];
        if (message && !message.is_user && !message.is_system) {
            return {
                messageId: numericId,
                message,
                type: normalizeGenerationType(rawType) || generationType,
            };
        }
    }

    const latest = getLatestAssistantMessage(context);
    if (!latest) return null;
    return {
        ...latest,
        type: normalizeGenerationType(rawType) || generationType,
    };
}

async function notifyCandidate(candidate) {
    const context = getContext();
    if (!context || !candidate) return false;

    const messageId = Number(candidate.messageId);
    const message = context.chat?.[messageId] ?? candidate.message;
    const type = candidate.type || generationType;
    if (!canNotifyMessage(message, type)) return false;

    const key = getMessageFingerprint(messageId, message, context);
    if (!key || notifiedKeys.has(key)) return false;

    const { title, options } = buildNotificationPayload(messageId, message, context);
    try {
        // 不再额外等待 500ms。部分 Android 会在后台迅速冻结定时器，
        // 导致生成事件已经触发，但真正的通知任务永远等不到执行。
        await showSystemNotification(title, options);
        rememberNotification(key);
        return true;
    } catch (error) {
        console.warn(`[${EXTENSION_NAME}] 通知发送失败。`, error);
        updateStatusUI();
        return false;
    }
}

function flushPendingNow() {
    clearTimeout(flushTimer);
    flushTimer = null;
    const candidate = pendingMessage;
    pendingMessage = null;
    if (candidate) void notifyCandidate(candidate);
}

function scheduleFlush(delay = 120) {
    clearTimeout(flushTimer);

    // 页面已经在后台时绝不使用 setTimeout 延迟，因为移动端会冻结后台定时器。
    if (isPageInBackground()) {
        flushPendingNow();
        return;
    }

    flushTimer = setTimeout(() => {
        flushPendingNow();
    }, delay);
}

function onGenerationStarted(type) {
    isGenerating = true;
    generationType = normalizeGenerationType(type);
    generationStartFingerprint = '';
    pendingMessage = null;

    const latest = getLatestAssistantMessage();
    if (latest) {
        generationStartFingerprint = getMessageFingerprint(latest.messageId, latest.message);
    }
}

function onMessageReceived(messageId, type) {
    const candidate = resolveMessageCandidate(messageId, type);
    if (!candidate) return;

    pendingMessage = candidate;

    // 非生成状态下收到最终消息/渲染事件，后台时立即通知。
    if (!isGenerating) scheduleFlush();
}

function onCharacterMessageRendered(messageId, type) {
    onMessageReceived(messageId, type);
}

function onMessageUpdated(messageId, type) {
    const candidate = resolveMessageCandidate(messageId, type);
    if (!candidate) return;
    pendingMessage = candidate;

    // 部分版本在流式完成后只发 MESSAGE_UPDATED；生成结束后立即兜底。
    if (!isGenerating) scheduleFlush();
}

function onGenerationEnded(type) {
    isGenerating = false;
    generationType = normalizeGenerationType(type) || generationType;

    if (!pendingMessage) {
        const latest = getLatestAssistantMessage();
        if (latest) {
            const currentFingerprint = getMessageFingerprint(latest.messageId, latest.message);
            if (currentFingerprint && currentFingerprint !== generationStartFingerprint) {
                pendingMessage = {
                    ...latest,
                    type: generationType,
                };
            }
        }
    }

    // 生成结束事件触发时直接发送，不再等待 450ms + 500ms。
    // 这是 v1.1.2 的核心修复，避免 Android 后台冻结延迟任务。
    scheduleFlush(0);
}

function onGenerationStopped(type) {
    // 手动停止后，当前已经落入聊天记录的角色回复也视为完成。
    onGenerationEnded(type);
}

async function requestPermissionFromUser() {
    if (!window.isSecureContext) {
        toast('当前地址不是安全环境。请使用 HTTPS 或 localhost 打开酒馆。', 'error');
        updateStatusUI();
        return;
    }
    if (!('Notification' in globalThis)) {
        toast('当前浏览器不支持系统通知。', 'error');
        updateStatusUI();
        return;
    }

    try {
        const permission = await Notification.requestPermission();
        if (permission === 'granted') {
            await ensureServiceWorker();
            toast('通知权限已允许，可以点击“发送测试通知”。', 'success');
        } else if (permission === 'denied') {
            toast('通知权限已被拒绝，请在浏览器的网站权限中手动改为允许。', 'warning');
        } else {
            toast('尚未授予通知权限。', 'warning');
        }
    } catch (error) {
        console.error(`[${EXTENSION_NAME}] 请求通知权限失败。`, error);
        toast(`请求通知权限失败：${error.message || error}`, 'error');
    }

    updateStatusUI();
}

async function sendTestNotification() {
    try {
        const context = getContext();
        const latest = getLatestAssistantMessage(context);
        const fakeMessage = latest?.message ?? {
            name: context?.name2 || '酒馆角色',
            mes: '这是一条测试通知。以后酒馆在后台完成回复时，就会用这种方式提醒你。',
        };
        const { title, options } = buildNotificationPayload('test', fakeMessage, context);
        options.tag = `st-reply-test-${Date.now()}`;
        await showSystemNotification(title, options);
        toast('测试通知已发送。', 'success');
    } catch (error) {
        toast(error.message || String(error), 'error');
        updateStatusUI();
    }
}

function getEnvironmentStatus() {
    if (!window.isSecureContext) {
        return {
            level: 'bad',
            label: '当前地址不支持',
            detail: '请使用 HTTPS 或 localhost。普通局域网 HTTP 地址通常无法调用系统通知。',
        };
    }
    if (!('Notification' in globalThis)) {
        return {
            level: 'bad',
            label: '浏览器不支持',
            detail: '当前浏览器没有提供 Notification API。',
        };
    }
    if (Notification.permission === 'denied') {
        return {
            level: 'bad',
            label: '权限已拒绝',
            detail: '请在浏览器或系统的网站通知设置中，将酒馆地址改为允许。',
        };
    }
    if (Notification.permission !== 'granted') {
        return {
            level: 'warn',
            label: '等待授权',
            detail: '点击“申请通知权限”，允许后再发送测试通知。',
        };
    }
    if (!('serviceWorker' in navigator)) {
        return {
            level: 'warn',
            label: '可用（基础模式）',
            detail: '系统通知可用，但浏览器不支持 Service Worker；手机后台可靠性可能较低。',
        };
    }
    return {
        level: 'good',
        label: '通知已就绪',
        detail: isMobileDevice()
            ? '移动端通知已就绪；若系统冻结浏览器，前端扩展仍可能延迟到恢复后才执行。'
            : '酒馆页面仍在运行时，后台完成回复会弹出系统通知。',
    };
}

function updateStatusUI() {
    const badge = document.querySelector('#st-reply-notifier-status');
    const detail = document.querySelector('#st-reply-notifier-status-detail');
    if (!badge || !detail) return;

    const status = getEnvironmentStatus();
    badge.textContent = status.label;
    badge.dataset.level = status.level;
    detail.textContent = status.detail;
}

function bindCheckbox(id, key) {
    const input = document.querySelector(id);
    if (!input) return;
    input.checked = Boolean(settings[key]);
    input.addEventListener('change', () => {
        settings[key] = input.checked;
        saveSettings();
        updateStatusUI();
    });
}

function createSettingsPanel() {
    if (document.querySelector('#st-reply-notifier-settings')) return;

    const host = document.querySelector('#extensions_settings2')
        ?? document.querySelector('#extensions_settings');
    if (!host) {
        console.warn(`[${EXTENSION_NAME}] 找不到扩展设置容器。`);
        return;
    }

    const panel = document.createElement('div');
    panel.id = 'st-reply-notifier-settings';
    panel.className = 'inline-drawer';
    panel.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>酒馆回复系统通知</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="st-rn-status-row">
                <span id="st-reply-notifier-status" class="st-rn-status">检测中</span>
                <span id="st-reply-notifier-status-detail" class="st-rn-status-detail"></span>
            </div>

            <label class="checkbox_label" for="st-rn-enabled">
                <input id="st-rn-enabled" type="checkbox">
                <span>启用回复完成通知</span>
            </label>
            <label class="checkbox_label" for="st-rn-background-only">
                <input id="st-rn-background-only" type="checkbox">
                <span>仅在酒馆处于后台时通知</span>
            </label>
            <label class="checkbox_label" for="st-rn-silent">
                <input id="st-rn-silent" type="checkbox">
                <span>请求静音通知</span>
            </label>
            <label class="checkbox_label" for="st-rn-hide-body">
                <input id="st-rn-hide-body" type="checkbox">
                <span>隐藏回复正文，只显示完成提示</span>
            </label>
            <label class="checkbox_label" for="st-rn-show-name">
                <input id="st-rn-show-name" type="checkbox">
                <span>在通知标题中显示角色名</span>
            </label>
            <label class="checkbox_label" for="st-rn-avatar">
                <input id="st-rn-avatar" type="checkbox">
                <span>使用角色头像作为通知图标</span>
            </label>
            <label class="checkbox_label" for="st-rn-quiet">
                <input id="st-rn-quiet" type="checkbox">
                <span>安静生成/隐藏生成也通知</span>
            </label>
            <label class="checkbox_label" for="st-rn-force-open">
                <input id="st-rn-force-open" type="checkbox">
                <span>点击通知时优先唤醒原页面；找不到时才新开</span>
            </label>

            <label class="st-rn-number-row" for="st-rn-close-seconds">
                <span>自动关闭通知</span>
                <input id="st-rn-close-seconds" class="text_pole" type="number" min="0" max="120" step="1">
                <span>秒（0 为不主动关闭）</span>
            </label>

            <div class="st-rn-buttons">
                <button id="st-rn-request" type="button" class="menu_button">申请通知权限</button>
                <button id="st-rn-test" type="button" class="menu_button">发送测试通知</button>
            </div>

            <div class="st-rn-note">
                点击通知会优先聚焦已经打开的酒馆，不再主动导航或重载。若手机系统已经回收酒馆页面，只能重新打开，此时刷新无法避免。
            </div>
        </div>
    `;
    host.appendChild(panel);

    bindCheckbox('#st-rn-enabled', 'enabled');
    bindCheckbox('#st-rn-background-only', 'backgroundOnly');
    bindCheckbox('#st-rn-silent', 'silent');
    bindCheckbox('#st-rn-hide-body', 'hideBody');
    bindCheckbox('#st-rn-show-name', 'showCharacterName');
    bindCheckbox('#st-rn-avatar', 'useAvatar');
    bindCheckbox('#st-rn-quiet', 'notifyQuiet');
    bindCheckbox('#st-rn-force-open', 'forceOpenOnMobile');

    const secondsInput = document.querySelector('#st-rn-close-seconds');
    secondsInput.value = String(settings.autoCloseSeconds);
    secondsInput.addEventListener('change', () => {
        const value = Math.max(0, Math.min(120, Number(secondsInput.value) || 0));
        settings.autoCloseSeconds = value;
        secondsInput.value = String(value);
        saveSettings();
    });

    document.querySelector('#st-rn-request')?.addEventListener('click', requestPermissionFromUser);
    document.querySelector('#st-rn-test')?.addEventListener('click', sendTestNotification);

    updateStatusUI();
    window.addEventListener('focus', updateStatusUI);
    document.addEventListener('visibilitychange', updateStatusUI);
}

function registerEvents() {
    const context = getContext();
    if (!context?.eventSource || !context?.event_types) {
        throw new Error('酒馆事件系统尚未就绪。');
    }

    const { eventSource, event_types } = context;

    if (event_types.GENERATION_STARTED) {
        eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    }
    if (event_types.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    }
    if (event_types.CHARACTER_MESSAGE_RENDERED) {
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
    }
    if (event_types.MESSAGE_UPDATED) {
        eventSource.on(event_types.MESSAGE_UPDATED, onMessageUpdated);
    }
    if (event_types.GENERATION_ENDED) {
        eventSource.on(event_types.GENERATION_ENDED, onGenerationEnded);
    }
    if (event_types.GENERATION_STOPPED) {
        eventSource.on(event_types.GENERATION_STOPPED, onGenerationStopped);
    }
}

async function initialize() {
    if (initialized) return;
    const context = getContext();
    if (!context?.eventSource || !context?.event_types) return;

    initialized = true;
    createSettingsPanel();
    registerEvents();

    if (globalThis.Notification?.permission === 'granted') {
        ensureServiceWorker();
    }

    console.info(`[${EXTENSION_NAME}] v${SW_VERSION} 已加载。`);
}

function waitForSillyTavern() {
    let attempts = 0;
    const timer = setInterval(() => {
        attempts += 1;
        initialize().catch(error => console.error(`[${EXTENSION_NAME}] 初始化失败。`, error));
        if (initialized || attempts >= 80) clearInterval(timer);
    }, 250);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', waitForSillyTavern, { once: true });
} else {
    waitForSillyTavern();
}
