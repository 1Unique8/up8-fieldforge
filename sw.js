// FieldForge intake service worker — Workbox is self-hosted in vendor/workbox/
importScripts('vendor/workbox/workbox-sw.js');

if (workbox) {
  workbox.setConfig({ modulePathPrefix: 'vendor/workbox/' });
  console.log('Workbox loaded');

  workbox.precaching.precacheAndRoute([
    { url: '/', revision: '18' },
    { url: '/index.html', revision: '18' },
    { url: '/autofill.js', revision: '18' },
    { url: '/manifest.json', revision: '18' },
    { url: '/favicon.ico', revision: '18' },
    { url: '/assets/icon-192.png', revision: '18' },
    { url: '/assets/icon-512.png', revision: '18' },
    { url: '/assets/apple-touch-icon.png', revision: '18' }
  ]);

  // Background-removal engine (ONNX Runtime Web + the U2-Net-P model, ~15 MB).
  // NOT precached, so installing the app stays small. It is fetched the first
  // time someone taps "Remove background", then kept here so it works offline.
  workbox.routing.registerRoute(
    ({ url }) => url.origin === self.location.origin && url.pathname.startsWith('/vendor/bgremove/'),
    new workbox.strategies.CacheFirst({
      cacheName: 'fieldforge-bgremove-v1',
      plugins: [
        new workbox.cacheableResponse.CacheableResponsePlugin({ statuses: [200] })
      ]
    })
  );

  // Navigation requests: NetworkFirst so app updates reach installed users,
  // falling back to the cached shell when offline.
  workbox.routing.registerRoute(
    ({ request }) => request.mode === 'navigate',
    new workbox.strategies.NetworkFirst({
      networkTimeoutSeconds: 4,
      cacheName: 'fieldforge-shell',
      plugins: [
        new workbox.cacheableResponse.CacheableResponsePlugin({
          statuses: [0, 200]
        })
      ]
    })
  );

  workbox.core.skipWaiting();
  workbox.core.clientsClaim();
} else {
  console.log('Workbox failed to load');
}
