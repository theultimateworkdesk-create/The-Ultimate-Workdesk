'use strict';

const CACHE_NAME = 'tuw-pwa-shell-v1';
const APP_SHELL = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './manifest.webmanifest',
  './icons/workdesk.svg',
  './icons/workdesk-192.png',
  './icons/workdesk-512.png',
  '../shared/workspace-transfer.js',
  '../shared/workdesk-theme.css',
];

async function cacheResponse(key, response) {
  try {
    await caches.open(CACHE_NAME).then(cache => cache.put(key, response.clone()));
  } catch (error) {
    console.error('Could not cache a Workdesk app resource:', error);
  }
}

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith('tuw-pwa-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(async response => {
      if (response.ok) await cacheResponse('./index.html', response);
      return response;
    }).catch(() => caches.match('./index.html')));
    return;
  }

  event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(async response => {
    if (response.ok) await cacheResponse(request, response);
    return response;
  })));
});
