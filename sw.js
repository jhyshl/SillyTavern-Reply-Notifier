self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const targetUrl = event.notification.data?.url || self.location.origin;

    event.waitUntil((async () => {
        const windowClients = await self.clients.matchAll({
            type: 'window',
            includeUncontrolled: true,
        });

        for (const client of windowClients) {
            try {
                const clientUrl = new URL(client.url);
                if (clientUrl.origin !== self.location.origin) continue;

                if ('navigate' in client && client.url !== targetUrl) {
                    await client.navigate(targetUrl).catch(() => {});
                }
                return client.focus();
            } catch {
                // 忽略无效客户端地址，继续查找。
            }
        }

        return self.clients.openWindow(targetUrl);
    })());
});
