/* Téléphone uniquement : le jeton d'accès reste dans le pont Apps Script. */
(() => {
  'use strict';
  const NAMESPACE = 'PUNISH_BASE_PUSH_V1';
  const DEVICE_KEY = 'punish_base_push_device_v1';
  const REQUEST_TIMEOUT = 30000;
  const frame = document.querySelector('#app iframe, iframe#app');
  if (!frame) return;

  let session = null;
  let generation = 0;
  let handshakeTimer;
  const pending = new Map();
  let deviceId = readDeviceId();
  let subscription = null;
  let busy = false;
  let uncertain = false;
  let removalPending = false;
  let panelHistory = null;
  let ui;

  function readDeviceId() {
    try { return validDeviceId(localStorage.getItem(DEVICE_KEY)) || ''; }
    catch (_) { return ''; }
  }
  function validDeviceId(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value) ? value : '';
  }
  function saveDeviceId(value) {
    deviceId = value;
    try {
      if (value) localStorage.setItem(DEVICE_KEY, value);
      else localStorage.removeItem(DEVICE_KEY);
      return true;
    } catch (_) { return false; }
  }
  function trustedOrigin(origin) {
    return typeof origin === 'string' && /^https:\/\/(?:script\.googleusercontent\.com|[a-z0-9-]+-script\.googleusercontent\.com)$/.test(origin);
  }
  function trustedSource(event) {
    try {
      const wrapper = new URL(frame.src);
      return wrapper.origin === 'https://script.google.com' && trustedOrigin(event.origin) &&
        event.source && event.source !== window && event.source.top === window;
    } catch (_) { return false; }
  }
  function nonce() {
    return crypto.randomUUID();
  }
  function sameSession(event, message) {
    return session && event.source === session.source && event.origin === session.origin &&
      message.peer === session.peer && message.channel === session.channel;
  }
  function rejectPending(reason) {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(reason));
    }
    pending.clear();
  }
  function invalidate(reason) {
    generation++;
    clearTimeout(handshakeTimer);
    session = null;
    busy = false;
    rejectPending(reason || 'La connexion à l’application a changé.');
    if (ui) {
      ui.launcher.hidden = true;
      closePanel();
    }
  }
  function post(target, message) {
    target.source.postMessage(Object.assign({ namespace: NAMESPACE, peer: target.peer, channel: target.channel }, message), target.origin);
  }
  function assertSession(expected) {
    if (!session || !session.connected || generation !== expected) throw new Error('L’accès administrateur doit être vérifié à nouveau.');
  }
  function request(action, args, expected) {
    try { assertSession(expected); } catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const id = nonce();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Le serveur ne répond pas. Réessayez dans quelques instants.'));
      }, REQUEST_TIMEOUT);
      pending.set(id, { resolve, reject, timer, generation: expected });
      try { post(session, { type: 'request', id, action, args: args || {} }); }
      catch (_) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('La connexion à l’application est interrompue.'));
      }
    });
  }
  function errorText(error) {
    const text = typeof error === 'string' ? error : error && error.message;
    return typeof text === 'string' && text.trim() ? text.slice(0, 280) : 'L’opération a échoué. Réessayez.';
  }
  function successful(result) {
    if (!result || result.success !== true) throw new Error(errorText(result && (result.error || result.message)));
    return result;
  }
  function beginHandshake(source, origin, peer, configured, channel) {
    session = { source, origin, peer, channel: channel || nonce(), configured, connected: false };
    post(session, { type: 'hello' });
    handshakeTimer = setTimeout(() => { if (session && !session.connected) invalidate(); }, REQUEST_TIMEOUT);
  }

  window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.namespace !== NAMESPACE || !trustedSource(event)) return;
    if (message.type === 'ready') {
      if (!message.status || message.status.admin !== true || typeof message.status.configured !== 'boolean' ||
          typeof message.peer !== 'string' || message.peer.length < 8 || message.peer.length > 160) return;
      if (session && event.source === session.source && event.origin === session.origin && message.peer === session.peer &&
          message.status.configured === session.configured) {
        try { post(session, { type: 'hello' }); } catch (_) { invalidate(); }
        return;
      }
      invalidate();
      try {
        beginHandshake(event.source, event.origin, message.peer, message.status.configured);
      } catch (_) { invalidate(); }
      return;
    }
    if (!sameSession(event, message)) return;
    if (message.type === 'revoked') {
      invalidate('Cet accès administrateur a été retiré.');
      return;
    }
    if (message.type === 'connected') {
      clearTimeout(handshakeTimer);
      session.connected = true;
      createUI();
      ui.launcher.hidden = false;
      return;
    }
    if (message.type !== 'response' || !session.connected || typeof message.id !== 'string') return;
    const waiting = pending.get(message.id);
    if (!waiting || waiting.generation !== generation) return;
    clearTimeout(waiting.timer);
    pending.delete(message.id);
    if (Object.prototype.hasOwnProperty.call(message, 'error')) waiting.reject(new Error(errorText(message.error)));
    else waiting.resolve(message.result);
  });
  frame.addEventListener('load', () => {
    const previous = session;
    invalidate();
    // Le bridge peut être prêt avant la fin de chargement des ressources Google.
    // Revalider le pair vivant sans réutiliser ses requêtes en cours.
    if (!previous || !trustedSource({ source: previous.source, origin: previous.origin })) return;
    try { beginHandshake(previous.source, previous.origin, previous.peer, previous.configured, previous.channel); }
    catch (_) { invalidate(); }
  });

  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function installed() {
    return navigator.standalone === true || (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);
  }
  function supportProblem() {
    if (isIOS() && !installed()) return 'Sur iPhone ou iPad, ouvrez ce lien dans Safari, touchez Partager, puis « Sur l’écran d’accueil ». Ouvrez ensuite l’icône créée pour activer les notifications.';
    if (!window.isSecureContext || !('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) return 'Ce navigateur ne permet pas les notifications sur ce téléphone. Utilisez un navigateur compatible avec les notifications web.';
    return '';
  }
  function paint() {
    if (!ui || !session || !session.connected) return;
    const problem = supportProblem();
    const permission = 'Notification' in window ? Notification.permission : 'default';
    const active = Boolean(deviceId && subscription && permission === 'granted' && !uncertain && !removalPending);
    ui.state.textContent = busy ? 'Opération en cours…' : active ? 'Notifications actives sur ce téléphone.' :
      removalPending ? 'Retrait confirmé par le serveur ; la désactivation du navigateur reste à terminer.' :
        uncertain ? 'L’activation sur ce téléphone reste à confirmer.' : deviceId ? 'Ce téléphone est inscrit, mais son abonnement doit être rétabli.' : 'Notifications désactivées sur ce téléphone.';
    ui.hint.textContent = !session.configured ? 'Le service de notifications n’est pas encore configuré. Contactez l’administrateur de l’application.' :
      problem || (permission === 'denied' ? 'Les notifications sont bloquées dans les réglages de ce navigateur. Autorisez-les dans les réglages du téléphone, puis revenez ici.' :
        'Les alertes sont destinées à ce téléphone. Le bouton Tester envoie une notification de test.');
    ui.enable.disabled = busy || active || !session.configured || Boolean(problem) || permission === 'denied';
    ui.disable.disabled = busy || !deviceId || Boolean(problem);
    ui.test.disabled = busy || !active || !session.configured || Boolean(problem);
    ui.dialog.setAttribute('aria-busy', busy ? 'true' : 'false');
  }
  function setResult(text, error) {
    ui.result.textContent = text || '';
    ui.result.setAttribute('role', error ? 'alert' : 'status');
    ui.result.dataset.error = error ? 'true' : 'false';
  }
  async function localRegistration() {
    return navigator.serviceWorker.getRegistration(new URL('./', location.href).href);
  }
  async function refreshState() {
    const expected = generation;
    if (supportProblem() || !session || !session.connected || busy) { paint(); return; }
    busy = true;
    paint();
    try {
      const registration = await localRegistration();
      const current = registration ? await registration.pushManager.getSubscription() : null;
      assertSession(expected);
      subscription = current;
    } catch (error) {
      if (generation === expected) setResult(errorText(error), true);
    } finally {
      if (generation === expected) { busy = false; paint(); }
    }
  }
  function withTimeout(promise, duration, message) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), duration); })])
      .finally(() => clearTimeout(timer));
  }
  async function activeRegistration(expected) {
    const registration = await withTimeout(navigator.serviceWorker.register('./service-worker.js'), 20000, 'Le service du téléphone n’est pas prêt. Réessayez.');
    assertSession(expected);
    if (registration.active) return registration;
    const ready = await withTimeout(navigator.serviceWorker.ready, 20000, 'Le service du téléphone n’est pas prêt. Réessayez.');
    assertSession(expected);
    if (ready.scope !== registration.scope) throw new Error('Le service de notifications n’est pas disponible sur cette page.');
    return ready;
  }
  function publicKey(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86,90}$/.test(value)) throw new Error('La configuration des notifications est invalide.');
    const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
    const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
    if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('La clé publique des notifications est invalide.');
    return bytes;
  }
  function matchingKey(current, key) {
    const existing = current.options && current.options.applicationServerKey;
    if (!existing) return true;
    const bytes = new Uint8Array(existing);
    return bytes.length === key.length && bytes.every((value, index) => value === key[index]);
  }
  async function enable() {
    if (busy || !session || !session.connected || !session.configured || supportProblem()) return;
    const expected = generation;
    setResult('');
    busy = true;
    paint();
    try {
      // Aucun await avant cette demande : elle appartient au clic de l’utilisateur.
      const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      assertSession(expected);
      if (permission !== 'granted') { setResult('L’autorisation de notifications n’a pas été accordée.', true); return; }
      const configuration = successful(await request('configuration', {}, expected));
      assertSession(expected);
      const key = publicKey(configuration.publicKey);
      const registration = await activeRegistration(expected);
      let current = await registration.pushManager.getSubscription();
      assertSession(expected);
      if (current && !matchingKey(current, key)) throw new Error('Cette inscription utilise une ancienne configuration. Désactivez-la, puis activez-la à nouveau.');
      if (!current) current = await withTimeout(registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }), 30000, 'Le navigateur n’a pas confirmé son abonnement. Réessayez.');
      assertSession(expected);
      subscription = current;
      uncertain = true;
      const result = successful(await request('inscrire', { subscription: current.toJSON() }, expected));
      assertSession(expected);
      const id = validDeviceId(result.deviceId);
      if (!id) throw new Error('Le serveur n’a pas confirmé l’identifiant de ce téléphone.');
      const persisted = saveDeviceId(id);
      uncertain = false;
      removalPending = false;
      setResult(persisted ? 'Notifications activées sur ce téléphone.' : 'Notifications activées pour cette session. Le navigateur empêche de mémoriser ce téléphone.');
    } catch (error) {
      if (generation === expected) setResult(errorText(error), true);
    } finally {
      if (generation === expected) { busy = false; paint(); }
    }
  }
  async function disable() {
    if (busy || !deviceId || !session || !session.connected) return;
    const expected = generation;
    busy = true;
    setResult('');
    paint();
    try {
      successful(await request('retirer', { deviceId }, expected));
      assertSession(expected);
      removalPending = true;
      const registration = await localRegistration();
      assertSession(expected);
      const current = registration ? await registration.pushManager.getSubscription() : null;
      assertSession(expected);
      if (current) await current.unsubscribe();
      assertSession(expected);
      const remaining = registration ? await registration.pushManager.getSubscription() : null;
      assertSession(expected);
      subscription = remaining;
      if (remaining) {
        uncertain = true;
        throw new Error('Le serveur a retiré ce téléphone, mais le navigateur n’a pas fermé son abonnement. Réessayez la désactivation.');
      }
      saveDeviceId('');
      uncertain = false;
      removalPending = false;
      setResult('Notifications désactivées sur ce téléphone.');
    } catch (error) {
      if (generation === expected) setResult(errorText(error), true);
    } finally {
      if (generation === expected) { busy = false; paint(); }
    }
  }
  async function test() {
    if (busy || !deviceId || !subscription || !session || !session.connected) return;
    const expected = generation;
    busy = true;
    setResult('');
    paint();
    try {
      successful(await request('tester', { deviceId }, expected));
      assertSession(expected);
      setResult('Le service a accepté la notification de test. Sa réception peut prendre quelques instants.');
    } catch (error) {
      if (generation === expected) setResult(errorText(error), true);
    } finally {
      if (generation === expected) { busy = false; paint(); }
    }
  }
  function closePanel() {
    if (!ui || !ui.dialog.open) return;
    if (typeof ui.dialog.close === 'function') ui.dialog.close();
    else ui.dialog.removeAttribute('open');
    if (panelHistory && history.state && history.state.punishBaseNotifications === panelHistory) history.back();
    panelHistory = null;
    if (!ui.launcher.hidden) ui.launcher.focus();
  }
  function openPanel() {
    if (!session || !session.connected || ui.dialog.open) return;
    setResult('');
    paint();
    if (typeof ui.dialog.showModal === 'function') ui.dialog.showModal();
    else ui.dialog.setAttribute('open', '');
    try {
      panelHistory = nonce();
      history.pushState({ punishBaseNotifications: panelHistory }, '', location.href);
    } catch (_) { panelHistory = null; }
    ui.close.focus();
    refreshState();
  }
  function createUI() {
    if (ui) return;
    const style = document.createElement('style');
    style.textContent = '.pb-push-launcher{position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));z-index:10000;border:1px solid #676767;border-radius:20px;background:#171717;color:#fff;padding:9px 14px;font:13px Arial,sans-serif;cursor:pointer;box-shadow:0 2px 12px #0006}.pb-push-launcher[hidden]{display:none}.pb-push-dialog{color:#fff;background:#151515;border:1px solid #666;border-radius:16px;padding:22px;width:min(420px,calc(100vw - 48px));max-height:calc(100dvh - 60px);box-sizing:border-box;overflow:auto;font:15px/1.5 Arial,sans-serif}.pb-push-dialog::backdrop{background:#0009}.pb-push-dialog h2{margin:0 36px 18px 0;font-size:21px}.pb-push-dialog p{margin:12px 0;overflow-wrap:anywhere}.pb-push-dialog .pb-push-hint{color:#ccc;font-size:14px}.pb-push-dialog button{font:inherit;cursor:pointer;border:1px solid #777;border-radius:8px;padding:10px 12px;color:#fff;background:#303030}.pb-push-dialog button:disabled{opacity:.5;cursor:default}.pb-push-dialog button:focus-visible,.pb-push-launcher:focus-visible{outline:3px solid #fff;outline-offset:3px}.pb-push-close{position:absolute;right:13px;top:12px;min-width:36px}.pb-push-actions{display:flex;flex-direction:column;gap:10px;margin-top:18px}.pb-push-result{min-height:1.5em;color:#d4ecd4}.pb-push-result[data-error=true]{color:#ffbaba}';
    document.head.appendChild(style);
    const launcher = document.createElement('button');
    launcher.type = 'button';
    launcher.className = 'pb-push-launcher';
    launcher.textContent = 'Notifications';
    launcher.hidden = true;
    launcher.setAttribute('aria-haspopup', 'dialog');
    launcher.setAttribute('aria-controls', 'pb-push-dialog');
    const dialog = document.createElement('dialog');
    dialog.id = 'pb-push-dialog';
    dialog.className = 'pb-push-dialog';
    dialog.setAttribute('aria-labelledby', 'pb-push-title');
    dialog.setAttribute('aria-modal', 'true');
    dialog.innerHTML = '<button type="button" class="pb-push-close" aria-label="Fermer">×</button><h2 id="pb-push-title">Notifications téléphone</h2><p class="pb-push-state" role="status" aria-live="polite"></p><p class="pb-push-hint"></p><div class="pb-push-actions"><button type="button" data-action="enable">Activer sur ce téléphone</button><button type="button" data-action="disable">Désactiver sur ce téléphone</button><button type="button" data-action="test">Tester</button></div><p class="pb-push-result" role="status" aria-live="polite"></p>';
    document.body.appendChild(launcher);
    document.body.appendChild(dialog);
    ui = { launcher, dialog, close: dialog.querySelector('.pb-push-close'), state: dialog.querySelector('.pb-push-state'), hint: dialog.querySelector('.pb-push-hint'), result: dialog.querySelector('.pb-push-result'), enable: dialog.querySelector('[data-action="enable"]'), disable: dialog.querySelector('[data-action="disable"]'), test: dialog.querySelector('[data-action="test"]') };
    launcher.addEventListener('click', openPanel);
    ui.close.addEventListener('click', closePanel);
    ui.enable.addEventListener('click', enable);
    ui.disable.addEventListener('click', disable);
    ui.test.addEventListener('click', test);
    dialog.addEventListener('cancel', event => { event.preventDefault(); closePanel(); });
    window.addEventListener('popstate', () => {
      if (ui.dialog.open && (!history.state || history.state.punishBaseNotifications !== panelHistory)) {
        panelHistory = null;
        closePanel();
      }
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && ui.dialog.open) refreshState(); });
  }
})();
