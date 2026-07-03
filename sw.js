self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
});

function normalizeUrl(value) {
    try {
        return new URL(value, self.location.origin);
    } catch {
        return new URL(self.location.origin);
    }
}

function scoreClient(client, target) {
    try {
        const url = new URL(client.url);
        if (url.origin !== target.origin) return -1;

        let score = 0;
        if (url.href === target.href) score += 100;
        if (url.pathname === target.pathname) score += 40;
        if (url.search === target.search) score += 10;
        if (client.focused) score += 8;
        if (client.visibilityState === 'visible') score += 4;
        return score;
    } catch {
        return -1;
    }
}

async function focusExistingClient(targetUrl) {
    const target = normalizeUrl(targetUrl);
    const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
    });

    const candidates = windowClients
        .map(client => ({ client, score: scoreClient(client, target) }))
        .filter(item => item.score >= 0)
        .sort((a, b) => b.score - a.score);

    for (const { client } of candidates) {
        try {
            // 只聚焦，不调用 navigate()，避免酒馆页面被重新加载。
            const focused = await client.focus();
            return focused || client;
        } catch {
            // 已找到原页面但浏览器拒绝聚焦时，不再 openWindow，避免新开页面导致刷新。
        }
    }

    return null;
}

async function handleNotificationClick(data) {
    const targetUrl = data?.url || self.location.origin;

    const existing = await focusExistingClient(targetUrl);
    if (existing) return existing;

    // 仅在确实找不到任何已打开的同源酒馆页面时才新开。
    if (data?.openIfMissing !== false && self.clients.openWindow) {
        try {
            return await self.clients.openWindow(targetUrl);
        } catch {
            return null;
        }
    }

    return null;
}

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(handleNotificationClick(event.notification.data || {}));
});
