/* Native Web Push for the base application. This file does not handle fetches. */
(() => {
  'use strict';

  const NAMESPACE = 'PUNISH_BASE_PUSH_V1';
  const ADMIN_PATH = '/punish-gestion-evenements/admin.html';
  const ADMIN_URL = new URL(ADMIN_PATH, self.location.origin).href;
  const DB_NAME = 'punish-base-push-v1';
  const STORE = 'notifications';
  const MAX_RECORDS = 1000;
  const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
  const recent = new Map();
  let databasePromise;

  function parsePayload(event) {
    try {
      const text = event.data && event.data.text();
      if (typeof text !== 'string' || text.length > 4096) return null;
      const value = JSON.parse(text);
      if (!value || Array.isArray(value) || typeof value !== 'object') return null;
      if (typeof value.id !== 'string' || !value.id.trim() || value.id.length > 160) return null;
      if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 120) return null;
      if (typeof value.body !== 'string' || value.body.length > 500) return null;
      if (value.tag !== undefined && (typeof value.tag !== 'string' || value.tag.length > 160)) return null;
      if (value.url !== undefined && (typeof value.url !== 'string' || value.url.length > 512)) return null;
      const title = value.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      if (!title) return null;
      return {
        id: value.id,
        title,
        body: value.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''),
        tag: value.tag || value.id
      };
    } catch (_) {
      return null;
    }
  }

  function stableTag(value) {
    let first = 2166136261;
    let second = 5381;
    for (let index = 0; index < value.length; index += 1) {
      const character = value.charCodeAt(index);
      first = Math.imul(first ^ character, 16777619);
      second = Math.imul(second, 33) ^ character;
    }
    return 'punish-base-' + (first >>> 0).toString(16) + '-' + (second >>> 0).toString(16);
  }

  function openDatabase() {
    if (!self.indexedDB) return Promise.resolve(null);
    if (databasePromise) return databasePromise;
    databasePromise = new Promise(resolve => {
      let settled = false;
      const finish = database => {
        if (settled) {
          if (database) database.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(database);
      };
      const timer = setTimeout(() => finish(null), 1500);
      try {
        const request = self.indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const database = request.result;
          const store = database.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('seenAt', 'seenAt');
        };
        request.onsuccess = () => {
          const database = request.result;
          database.onversionchange = () => {
            database.close();
            databasePromise = undefined;
          };
          finish(database);
        };
        request.onerror = () => finish(null);
        request.onblocked = () => finish(null);
      } catch (_) {
        finish(null);
      }
    });
    return databasePromise;
  }

  async function reserve(id) {
    if (recent.has(id)) return false;
    const now = Date.now();
    recent.set(id, now);
    for (const [key, seenAt] of recent) {
      if (now - seenAt > MAX_AGE || recent.size > MAX_RECORDS) recent.delete(key);
      else break;
    }
    const database = await openDatabase();
    if (!database) return true;
    return new Promise(resolve => {
      try {
        const transaction = database.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        let isNew = false;
        const request = store.get(id);
        request.onsuccess = () => {
          if (!request.result) {
            isNew = true;
            store.put({ id, seenAt: now });
          }
        };
        transaction.oncomplete = () => resolve(isNew);
        transaction.onerror = transaction.onabort = () => resolve(true);
      } catch (_) {
        resolve(true);
      }
    });
  }

  async function forget(id) {
    recent.delete(id);
    const database = await openDatabase();
    if (!database) return;
    await new Promise(resolve => {
      try {
        const transaction = database.transaction(STORE, 'readwrite');
        transaction.objectStore(STORE).delete(id);
        transaction.oncomplete = transaction.onerror = transaction.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  async function prune() {
    const database = await openDatabase();
    if (!database) return;
    await new Promise(resolve => {
      try {
        const transaction = database.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        const count = store.count();
        count.onsuccess = () => {
          let remaining = count.result;
          const request = store.index('seenAt').openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (cursor && (remaining > MAX_RECORDS || cursor.value.seenAt < Date.now() - MAX_AGE)) {
              cursor.delete();
              remaining -= 1;
              cursor.continue();
            }
          };
        };
        transaction.oncomplete = transaction.onerror = transaction.onabort = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  self.addEventListener('push', event => {
    const payload = parsePayload(event);
    if (!payload) return;
    event.waitUntil((async () => {
      if (!await reserve(payload.id)) return;
      try {
        await self.registration.showNotification(payload.title, {
          body: payload.body,
          tag: stableTag(payload.tag),
          renotify: false,
          icon: new URL('./icon-192.png', ADMIN_URL).href,
          badge: new URL('./icon-192.png', ADMIN_URL).href,
          data: { namespace: NAMESPACE, id: payload.id, url: ADMIN_PATH }
        });
      } catch (_) {
        await forget(payload.id);
      }
      await prune();
    })());
  });

  async function openAdmin() {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const eligible = windows.filter(client => {
      try {
        const url = new URL(client.url);
        return url.origin === self.location.origin && url.pathname.startsWith('/punish-gestion-evenements/');
      } catch (_) {
        return false;
      }
    });
    const client = eligible.find(candidate => new URL(candidate.url).pathname === ADMIN_PATH) || eligible[0];
    if (client && typeof client.navigate === 'function') {
      try {
        const navigated = await client.navigate(ADMIN_URL);
        if (navigated && typeof navigated.focus === 'function') return navigated.focus();
      } catch (_) {
        // A window can disappear between matchAll and navigate.
      }
    }
    if (client && client.url === ADMIN_URL && typeof client.focus === 'function') return client.focus();
    return self.clients.openWindow(ADMIN_URL);
  }

  self.addEventListener('notificationclick', event => {
    const data = event.notification && event.notification.data;
    if (!data || data.namespace !== NAMESPACE) return;
    event.notification.close();
    event.waitUntil(openAdmin());
  });
})();
