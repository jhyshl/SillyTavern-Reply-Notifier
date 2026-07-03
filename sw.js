self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
});

async function focusClient(client, targetUrl) {
    try {
        if (client.url !== targetUrl && 'navigate' in client) {
            await client.navigate(targetUrl);
        }
    } catch {
        // 某些移动浏览器不允许对未受本 worker 控制的页面执行 navigate。
    }

    try {
        if ('focus' in client) {
            return await client.focus();
        }
    } catch {
        // 继续尝试 openWindow。
    }

    return null;
}

async function openTarget(targetUrl, forceOpen) {
    const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
    });

    // 手机端优先从 notificationclick 直接打开页面。
    // Chrome for Android 可能复用已安装的独立网页应用，也可能新开标签页。
    if (forceOpen && self.clients.openWindow) {
        try {
            const opened = await self.clients.openWindow(targetUrl);
            if (opened) {
                try {
                    return await opened.focus();
                } catch {
                    return opened;
                }
            }
        } catch {
            // 失败后继续寻找已存在的同源页面。
        }
    }

    const exactClient = windowClients.find(client => client.url === targetUrl);
    if (exactClient) {
        const focused = await focusClient(exactClient, targetUrl);
        if (focused) return focused;
    }

    for (const client of windowClients) {
        try {
            if (new URL(client.url).origin !== self.location.origin) continue;
            const focused = await focusClient(client, targetUrl);
            if (focused) return focused;
        } catch {
            // 忽略无效客户端，继续查找。
        }
    }

    if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
    }

    return null;
}

self.addEventListener('notificationclick', event => {
    event.notification.close();

    const data = event.notification.data || {};
    const targetUrl = data.url || self.location.origin;
    const forceOpen = Boolean(data.forceOpen);

    event.waitUntil(openTarget(targetUrl, forceOpen));
});
