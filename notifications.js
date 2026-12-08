/* Téléphone uniquement : le jeton d'accès reste dans le pont Apps Script. */
(() => {
  'use strict';
  const NAMESPACE = 'PUNISH_BASE_PUSH_V1';
  const DEVICE_KEY = 'punish_base_push_device_v1';
  const REQUEST_TIMEOUT = 30000;
  const ALERTS = [
    ['packNouveau', 'Nouveau pack créé'],
    ['packModifie', 'Pack modifié'],
    ['packPaiement', 'Paiement d’un pack mis à jour'],
    ['packRemise', 'Remise d’un pack'],
    ['packSupprime', 'Pack supprimé'],
    ['encaissements', 'Encaissements'],
    ['depenses', 'Dépenses'],
    ['psp', 'Paiements PSP'],
    ['reglements', 'Règlements'],
    ['avances', 'Avances'],
    ['repartition', 'Répartition'],
    ['fondsTiers', 'Fonds de tiers'],
    ['evenements', 'Événements'],
    ['preparation', 'Préparation'],
    ['stocks', 'Stocks'],
    ['catalogue', 'Catalogue'],
    ['organisateurs', 'Organisateurs'],
    ['entreprise', 'Entreprise'],
    ['liensClients', 'Liens clients'],
    ['partages', 'Partages'],
    ['consultations', 'Consultations']
  ];
  const ALERT_GROUPS = [
    ['Packs perso', ALERTS.slice(0, 5)],
    ['Comptes', ALERTS.slice(5, 12)],
    ['Organisation', ALERTS.slice(12, 18)],
    ['Partage', ALERTS.slice(18, 21)]
  ];
  const UPDATE_PREFERENCES = 'Mettez à jour le menu de l’application et le relais de notifications pour gérer les choix de ce téléphone.';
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
  let panelSession = null;
  let closingHistory = null;
  let reopenSession = null;
  let savedPreferences = defaultPreferences();
  let draftPreferences = defaultPreferences();
  let preferencesDevice = '';
  let preferencesPhase = 'idle';
  let preferencesDirty = false;
  let preferencesOperation = 0;
  let ui;

  function defaultPreferences() {
    return Object.fromEntries(ALERTS.map(([key]) => [key, key === 'packNouveau' || !key.startsWith('pack')]));
  }
  function samePreferences(left, right) {
    return ALERTS.every(([key]) => left[key] === right[key]);
  }
  function confirmedPreferences(result, expectedDevice) {
    if (!result || result.success !== true || result.deviceId !== expectedDevice || !result.preferences ||
        typeof result.preferences !== 'object' || Array.isArray(result.preferences) ||
        !ALERTS.every(([key]) => Object.prototype.hasOwnProperty.call(result.preferences, key) && typeof result.preferences[key] === 'boolean')) {
      throw new Error(UPDATE_PREFERENCES);
    }
    return Object.fromEntries(ALERTS.map(([key]) => [key, result.preferences[key]]));
  }
  function setPreferencesResult(text, error) {
    if (!ui) return;
    ui.preferencesResult.textContent = text;
    ui.preferencesResult.setAttribute('role', error ? 'alert' : 'status');
    ui.preferencesResult.dataset.error = error ? 'true' : 'false';
  }
  function preferencesErrorText(error) {
    const text = errorText(error);
    return /(?:action|commande|fonction).*(?:inconn|non autoris|non prise en charge)/i.test(text) ? text + ' ' + UPDATE_PREFERENCES : text;
  }
  function resetPreferences() {
    preferencesOperation++;
    savedPreferences = defaultPreferences();
    draftPreferences = defaultPreferences();
    preferencesDevice = '';
    preferencesPhase = 'idle';
    preferencesDirty = false;
    if (ui) {
      ui.unsaved.hidden = true;
      setPreferencesResult('Choisissez les alertes, puis activez les notifications pour enregistrer vos choix sur ce téléphone.');
    }
  }
  function adoptPreferences(preferences, id) {
    savedPreferences = Object.assign({}, preferences);
    draftPreferences = Object.assign({}, preferences);
    preferencesDevice = id;
    preferencesPhase = 'ready';
    preferencesDirty = false;
    if (ui) ui.unsaved.hidden = true;
  }
  function currentPreferencesOperation(expected, operation, id) {
    return generation === expected && session && session.connected && preferencesOperation === operation && deviceId === id;
  }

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
    reopenSession = null;
    busy = false;
    rejectPending(reason || 'La connexion à l’application a changé.');
    resetPreferences();
    if (ui) closePanel(true);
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
      try { post(session, { type: 'available' }); } catch (_) { invalidate(); }
      return;
    }
    if (message.type === 'open-panel') {
      if (session.connected) openPanel();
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
    const preferencesBusy = preferencesPhase === 'loading' || preferencesPhase === 'saving';
    const canEdit = !busy && !preferencesBusy && session.configured && !removalPending && (!deviceId || preferencesDevice === deviceId);
    ui.state.textContent = busy ? 'Opération en cours…' : active ? 'Notifications actives sur ce téléphone.' :
      removalPending ? 'Retrait confirmé par le serveur ; la désactivation du navigateur reste à terminer.' :
        uncertain ? 'L’activation sur ce téléphone reste à confirmer.' : deviceId ? 'Ce téléphone est inscrit, mais son abonnement doit être rétabli.' : 'Notifications désactivées sur ce téléphone.';
    ui.hint.textContent = !session.configured ? 'Le service de notifications n’est pas encore configuré. Contactez l’administrateur de l’application.' :
      problem || (permission === 'denied' ? 'Les notifications sont bloquées dans les réglages de ce navigateur. Autorisez-les dans les réglages du téléphone, puis revenez ici.' :
        'Les alertes sont destinées à ce téléphone. Le bouton Tester envoie une notification de test.');
    ui.enable.disabled = busy || preferencesBusy || active || !session.configured || Boolean(problem) || permission === 'denied';
    ui.disable.disabled = busy || !deviceId || Boolean(problem);
    ui.test.disabled = busy || !active || !session.configured || Boolean(problem);
    for (const [key] of ALERTS) {
      ui.preferences[key].checked = draftPreferences[key];
      ui.preferences[key].disabled = !canEdit;
    }
    ui.selectAll.disabled = !canEdit;
    ui.selectNone.disabled = !canEdit;
    ui.savePreferences.disabled = !canEdit || !deviceId || !preferencesDirty;
    ui.cancelPreferences.hidden = !preferencesDirty;
    ui.cancelPreferences.disabled = busy || preferencesBusy;
    ui.retryPreferences.hidden = !deviceId || preferencesDevice === deviceId || preferencesPhase === 'loading' || removalPending;
    ui.retryPreferences.disabled = busy || preferencesBusy || !session.configured;
    ui.discard.disabled = busy || preferencesBusy;
    ui.dialog.setAttribute('aria-busy', busy || preferencesBusy ? 'true' : 'false');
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
  async function loadPreferences() {
    if (!deviceId || !session || !session.connected || !session.configured || preferencesPhase === 'loading' || preferencesPhase === 'saving' || removalPending) return;
    const expected = generation;
    const id = deviceId;
    const operation = ++preferencesOperation;
    const changed = Object.fromEntries(ALERTS.filter(([key]) => savedPreferences[key] !== draftPreferences[key]).map(([key]) => [key, draftPreferences[key]]));
    preferencesPhase = 'loading';
    setResult('');
    setPreferencesResult('Chargement des choix de ce téléphone…');
    paint();
    try {
      const result = await request('lirePreferences', { deviceId: id }, expected);
      if (!currentPreferencesOperation(expected, operation, id)) return;
      const preferences = confirmedPreferences(result, id);
      adoptPreferences(preferences, id);
      // Une reprise explicite recharge le serveur sans perdre les choix déjà modifiés.
      Object.assign(draftPreferences, changed);
      preferencesDirty = !samePreferences(savedPreferences, draftPreferences);
      setPreferencesResult(preferencesDirty ? 'Choix modifiés, pas encore enregistrés sur ce téléphone.' : 'Choix enregistrés sur ce téléphone.');
    } catch (error) {
      if (!currentPreferencesOperation(expected, operation, id)) return;
      preferencesDevice = '';
      preferencesPhase = 'error';
      setPreferencesResult('Impossible de charger les choix. ' + preferencesErrorText(error), true);
    } finally {
      if (currentPreferencesOperation(expected, operation, id)) paint();
    }
  }
  async function savePreferences() {
    if (busy || !preferencesDirty || !deviceId || preferencesDevice !== deviceId || preferencesPhase !== 'ready' || !session || !session.connected || !session.configured) return;
    const expected = generation;
    const id = deviceId;
    const chosen = Object.assign({}, draftPreferences);
    const operation = ++preferencesOperation;
    preferencesPhase = 'saving';
    setResult('');
    setPreferencesResult('Enregistrement des choix sur ce téléphone…');
    paint();
    try {
      const result = await request('enregistrerPreferences', { deviceId: id, preferences: chosen }, expected);
      if (!currentPreferencesOperation(expected, operation, id)) return;
      const preferences = confirmedPreferences(result, id);
      if (!samePreferences(preferences, chosen)) throw new Error(UPDATE_PREFERENCES);
      adoptPreferences(preferences, id);
      setPreferencesResult('Vos choix sont enregistrés sur ce téléphone.');
    } catch (error) {
      if (!currentPreferencesOperation(expected, operation, id)) return;
      preferencesPhase = 'ready';
      setPreferencesResult('Choix non enregistrés. ' + preferencesErrorText(error), true);
    } finally {
      if (currentPreferencesOperation(expected, operation, id)) paint();
    }
  }
  function editPreferences(key, checked) {
    if (ui.preferences[key].disabled) return;
    draftPreferences[key] = checked;
    updateDraftState();
  }
  function editAllPreferences(checked) {
    if (ui.selectAll.disabled || ui.selectNone.disabled) return;
    for (const [key] of ALERTS) draftPreferences[key] = checked;
    updateDraftState();
  }
  function updateDraftState() {
    preferencesDirty = !samePreferences(savedPreferences, draftPreferences);
    ui.unsaved.hidden = true;
    setPreferencesResult(preferencesDirty ? (deviceId ? 'Choix modifiés, pas encore enregistrés sur ce téléphone.' : 'Choix prêts. Activez les notifications pour les enregistrer sur ce téléphone.') : 'Vos choix sont inchangés.');
    paint();
  }
  function cancelPreferences() {
    if (preferencesPhase === 'saving' || preferencesPhase === 'loading' || busy) return;
    draftPreferences = Object.assign({}, savedPreferences);
    preferencesDirty = false;
    ui.unsaved.hidden = true;
    setPreferencesResult('Modifications annulées.');
    paint();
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
    if (busy || preferencesPhase === 'loading' || preferencesPhase === 'saving' || !session || !session.connected || !session.configured || supportProblem()) return;
    const expected = generation;
    const chosen = preferencesDirty ? Object.assign({}, draftPreferences) : null;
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
      const args = { subscription: current.toJSON() };
      if (chosen) args.preferences = chosen;
      const result = successful(await request('inscrire', args, expected));
      assertSession(expected);
      const id = validDeviceId(result.deviceId);
      if (!id) throw new Error('Le serveur n’a pas confirmé l’identifiant de ce téléphone.');
      const persisted = saveDeviceId(id);
      uncertain = false;
      removalPending = false;
      const operation = ++preferencesOperation;
      try {
        let confirmation = result;
        if (!Object.prototype.hasOwnProperty.call(result, 'preferences')) {
          // L’inscription sans choix explicites peut omettre les préférences enregistrées.
          preferencesDevice = '';
          preferencesPhase = 'loading';
          setPreferencesResult('Chargement des choix de ce téléphone…');
          paint();
          confirmation = successful(await request('lirePreferences', { deviceId: id }, expected));
        }
        if (!currentPreferencesOperation(expected, operation, id)) return;
        const preferences = confirmedPreferences(confirmation, id);
        if (chosen && !samePreferences(preferences, chosen)) throw new Error(UPDATE_PREFERENCES);
        adoptPreferences(preferences, id);
        setPreferencesResult('Vos choix sont enregistrés sur ce téléphone.');
      } catch (error) {
        if (!currentPreferencesOperation(expected, operation, id)) return;
        preferencesDevice = '';
        preferencesPhase = 'error';
        const message = preferencesErrorText(error);
        setPreferencesResult('Choix non confirmés. ' + message, true);
        throw new Error('Ce téléphone est inscrit, mais ses choix d’alertes n’ont pas été confirmés. ' + message);
      }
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
      resetPreferences();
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
  function closePanel(force) {
    if (!ui || !ui.dialog.open) return;
    // Fermer/Échap/Retour préservent le brouillon : abandon explicite dans le panneau.
    if (!force && preferencesDirty) {
      ui.unsaved.hidden = false;
      ui.keep.focus();
      return;
    }
    ui.unsaved.hidden = true;
    const owner = panelSession;
    panelSession = null;
    const previousHistory = panelHistory;
    panelHistory = null;
    if (typeof ui.dialog.close === 'function') ui.dialog.close();
    else ui.dialog.removeAttribute('open');
    if (previousHistory && history.state && history.state.punishBaseNotifications === previousHistory) {
      closingHistory = previousHistory;
      try { history.back(); } catch (_) { closingHistory = null; }
    }
    if (owner && owner === session && session.connected) {
      try { post(owner, { type: 'panel-closed' }); } catch (_) { invalidate(); }
    }
  }
  function openPanel() {
    if (!session || !session.connected || !ui || ui.dialog.open) return;
    // Un Retour demandé par la fermeture peut encore être dans la file du navigateur.
    if (closingHistory) { reopenSession = session; return; }
    panelSession = session;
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
    loadPreferences();
  }
  function createUI() {
    if (ui) return;
    const style = document.createElement('style');
    style.textContent = '.pb-push-dialog{color:#fff;background:#151515;border:1px solid #666;border-radius:16px;padding:22px;width:min(420px,calc(100vw - 48px));max-height:calc(100dvh - 60px);box-sizing:border-box;overflow:auto;font:15px/1.5 Arial,sans-serif}.pb-push-dialog::backdrop{background:#0009}.pb-push-dialog h2{margin:0 36px 18px 0;font-size:21px}.pb-push-dialog p{margin:12px 0;overflow-wrap:anywhere}.pb-push-dialog .pb-push-hint{color:#ccc;font-size:14px}.pb-push-dialog button{font:inherit;cursor:pointer;border:1px solid #777;border-radius:8px;padding:10px 12px;min-height:44px;color:#fff;background:#303030}.pb-push-dialog button:disabled{opacity:.5;cursor:default}.pb-push-dialog button:focus-visible,.pb-push-dialog input:focus-visible,.pb-push-dialog summary:focus-visible{outline:3px solid #fff;outline-offset:3px}.pb-push-close{position:absolute;right:13px;top:12px;min-width:44px}.pb-push-actions{display:flex;flex-direction:column;gap:10px;margin-top:18px}.pb-push-dialog [hidden]{display:none}.pb-push-selection-actions{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.pb-push-selection-actions button{flex:1;min-width:130px}.pb-push-group{margin:10px 0;border:1px solid #777;border-radius:10px}.pb-push-group summary{padding:12px;min-height:44px;box-sizing:border-box;font-weight:bold;cursor:pointer}.pb-push-group summary span{float:right;font-weight:normal;font-size:13px;color:#ccc}.pb-push-dialog fieldset{margin:0;padding:0 12px 8px;border:0;min-width:0}.pb-push-choice{display:flex;align-items:center;gap:12px;min-height:44px;padding:4px 0;cursor:pointer}.pb-push-choice input{width:24px;height:24px;flex-shrink:0;accent-color:#b9e8ba}.pb-push-unsaved{border:1px solid #efcc89;border-radius:8px;padding:12px;margin:16px 0}.pb-push-result{min-height:1.5em;color:#d4ecd4}.pb-push-result[data-error=true]{color:#ffbaba}';
    document.head.appendChild(style);
    const dialog = document.createElement('dialog');
    dialog.id = 'pb-push-dialog';
    dialog.className = 'pb-push-dialog';
    dialog.setAttribute('aria-labelledby', 'pb-push-title');
    dialog.setAttribute('aria-modal', 'true');
    const choices = entries => entries.map(([key, label]) => '<label class="pb-push-choice" for="pb-push-' + key + '"><input type="checkbox" id="pb-push-' + key + '" data-preference="' + key + '"><span>' + label + '</span></label>').join('');
    const groups = ALERT_GROUPS.map(([label, entries], index) => '<details class="pb-push-group"' + (index === 0 ? ' open' : '') + '><summary>' + label + '<span>' + entries.length + ' types</span></summary><fieldset aria-label="' + label + '">' + choices(entries) + '</fieldset></details>').join('');
    dialog.innerHTML = '<button type="button" class="pb-push-close" aria-label="Fermer">×</button><h2 id="pb-push-title">Notifications téléphone</h2><p class="pb-push-state" role="status" aria-live="polite"></p><p class="pb-push-hint"></p><p id="pb-push-choices-hint">Ces choix s’appliquent uniquement à ce téléphone, pour les actions des autres personnes. Les consultations sont regroupées sur 30 minutes. Les notifications ne contiennent ni montants ni coordonnées de contact.</p><div class="pb-push-selection-actions"><button type="button" data-action="select-all">Tout activer</button><button type="button" data-action="select-none">Tout désactiver</button></div><div aria-describedby="pb-push-choices-hint">' + groups + '</div><p class="pb-push-preferences-result pb-push-result" role="status" aria-live="polite"></p><div class="pb-push-actions"><button type="button" data-action="save-preferences">Enregistrer mes choix</button><button type="button" data-action="cancel-preferences" hidden>Annuler mes modifications</button><button type="button" data-action="retry-preferences" hidden>Réessayer le chargement</button></div><div class="pb-push-unsaved" hidden><p>Vos choix ne sont pas encore enregistrés sur ce téléphone. Vous pouvez les conserver pour continuer, ou fermer sans enregistrer.</p><div class="pb-push-actions"><button type="button" data-action="keep-draft">Continuer mes choix</button><button type="button" data-action="discard-draft">Fermer sans enregistrer</button></div></div><div class="pb-push-actions"><button type="button" data-action="enable">Activer sur ce téléphone</button><button type="button" data-action="disable">Désactiver sur ce téléphone</button><button type="button" data-action="test">Tester</button></div><p class="pb-push-result pb-push-operation-result" role="status" aria-live="polite"></p>';
    document.body.appendChild(dialog);
    ui = { dialog, selectAll: dialog.querySelector('[data-action="select-all"]'), selectNone: dialog.querySelector('[data-action="select-none"]'), close: dialog.querySelector('.pb-push-close'), state: dialog.querySelector('.pb-push-state'), hint: dialog.querySelector('.pb-push-hint'), result: dialog.querySelector('.pb-push-operation-result'), enable: dialog.querySelector('[data-action="enable"]'), disable: dialog.querySelector('[data-action="disable"]'), test: dialog.querySelector('[data-action="test"]'), preferencesResult: dialog.querySelector('.pb-push-preferences-result'), savePreferences: dialog.querySelector('[data-action="save-preferences"]'), cancelPreferences: dialog.querySelector('[data-action="cancel-preferences"]'), retryPreferences: dialog.querySelector('[data-action="retry-preferences"]'), unsaved: dialog.querySelector('.pb-push-unsaved'), keep: dialog.querySelector('[data-action="keep-draft"]'), discard: dialog.querySelector('[data-action="discard-draft"]'), preferences: Object.fromEntries(ALERTS.map(([key]) => [key, dialog.querySelector('[data-preference="' + key + '"]')])) };
    resetPreferences();
    ui.close.addEventListener('click', () => closePanel());
    ui.enable.addEventListener('click', enable);
    ui.disable.addEventListener('click', disable);
    ui.test.addEventListener('click', test);
    ui.selectAll.addEventListener('click', () => editAllPreferences(true));
    ui.selectNone.addEventListener('click', () => editAllPreferences(false));
    ui.savePreferences.addEventListener('click', savePreferences);
    ui.cancelPreferences.addEventListener('click', cancelPreferences);
    ui.retryPreferences.addEventListener('click', loadPreferences);
    ui.keep.addEventListener('click', () => { ui.unsaved.hidden = true; ui.savePreferences.focus(); });
    ui.discard.addEventListener('click', () => { cancelPreferences(); closePanel(true); });
    for (const [key] of ALERTS) ui.preferences[key].addEventListener('change', () => editPreferences(key, ui.preferences[key].checked));
    dialog.addEventListener('cancel', event => { event.preventDefault(); closePanel(); });
    window.addEventListener('popstate', () => {
      if (closingHistory) {
        closingHistory = null;
        const requested = reopenSession;
        reopenSession = null;
        if (requested && requested === session && session.connected) openPanel();
        return;
      }
      if (ui.dialog.open && (!history.state || history.state.punishBaseNotifications !== panelHistory)) {
        if (preferencesDirty) {
          try { history.pushState({ punishBaseNotifications: panelHistory }, '', location.href); }
          catch (_) { panelHistory = null; }
          closePanel();
        } else {
          panelHistory = null;
          closePanel(true);
        }
      }
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && ui.dialog.open) refreshState(); });
  }
})();
