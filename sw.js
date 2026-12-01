/* Service worker PadaniaTuning Check-in · v4
   - File dell'app: prima la rete, saltando la cache di GitHub Pages (così vedi subito l'ultima versione), cache se offline
   - Librerie e font (SOLO questi siti): prima la cache (non cambiano), così funziona anche senza campo
   - Tutto il resto (Supabase, script Google, API…) NON passa mai dalla cache: dati sempre freschi */
const CACHE = 'pt-checkin-v6-2';
// siti di librerie/font che si possono tenere in cache (i dati di Supabase MAI)
const CDN = ['cdnjs.cloudflare.com', 'unpkg.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

const CORE = [
  './', './index.html', './schermo.html', './style.css', './script.js', './sb.js', './cassa.js', './parcheggio.js', './natale.css', './natale.js', './manifest.webmanifest',
  './assets/logo.png', './assets/icon-192.png', './assets/icon-180.png',
  'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
  'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled(CORE.map(u => c.add(u)))));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !CDN.includes(url.hostname)) return;   // Supabase & co.: sempre dalla rete, niente cache

  const put = resp => {
    if (resp && (resp.ok || resp.type === 'opaque')) {
      const copy = resp.clone();
      caches.open(CACHE).then(c => c.put(req, copy));
    }
    return resp;
  };

  if (sameOrigin) {
    // network-first
    e.respondWith(fetch(req, { cache: 'no-cache' }).then(put).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html'))));
  } else {
    // cache-first (solo librerie e font)
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(put)));
  }
});
