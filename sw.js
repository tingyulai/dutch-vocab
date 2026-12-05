// Offline cache.
// - App files (page, script, styles, word list): network first, so an update shows up as soon as the
//   app is opened online; the cached copy is used only when offline.
// - Pictures: from the cache (fast), refreshed in the background.
// Every network fetch skips the browser's HTTP cache ("no-cache" = ask the server), so an old copy
// can't sneak back in for the 10 minutes GitHub Pages lets browsers keep files.
const CACHE = 'dutch-vocab-v38';
const ASSETS = ['./', './index.html', './styles.css', './app.js', './manifest.webmanifest', './icon.svg', './apple-touch-icon.png', './words.csv',
  ...['', 'lavender/', 'blue/'].flatMap(dir => Array.from({ length: 9 }, (_, i) => `./covers/${dir}cover-${i + 1}.jpg`))];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const fresh = req => fetch(req, { cache: 'no-cache' });
const save = (req, res) => {
  if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
  return res;
};

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Other sites (the Google Sheet, Firebase, fonts) go straight to the network.
  if (url.origin !== location.origin) return;

  if (req.destination === 'image') {
    e.respondWith(caches.match(req).then(cached => {
      const network = fresh(req).then(res => save(req, res)).catch(() => cached);
      return cached || network;
    }));
    return;
  }

  // Page, script, styles, word list, manifest: network first, cache when offline.
  // The page itself is stored under "./" so it opens offline whatever the address bar says.
  const key = req.mode === 'navigate' ? './' : req;
  e.respondWith(
    fresh(req)
      .then(res => save(key, res))
      .catch(() => caches.match(key, { ignoreSearch: true }).then(r => r || caches.match('./')))
  );
});
