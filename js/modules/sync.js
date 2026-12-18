(function () {
  const URL = 'https://zjeljjgfbqalaxqamjhb.supabase.co/functions/v1/cerimonial-multi';
  // O servidor identifica a unidade pela sessão; nenhum ID fixo de carômetro no navegador.

  let session = sessionStorage.getItem('cerimonial_multi_session') || '';
  let refreshToken = sessionStorage.getItem('cerimonial_multi_refresh') || '';
  let account = null;
  let currentScope = null;
  let currentCeremonyId = null;
  let connected = false;
  let offlineAuthorized = false;
  let admin = false;
  let version = -1;
  let structureVersion = -1;
  let initialLoadDone = false;
  let busy = false;
  let flushing = false;
  let isOffline = false;
  let pendingQueueCount = 0;
  let hasConflict = false;
  let pendingPublishData = null;
  let app = null;
  let redraw = null;
  let statusEl = null;
  let syncActionBtn = null;
  let pollInterval = null;
  let inactivityInterval = null;
  let retryTimer = null;
  let lastTouchTs = 0;

  const toast = (msg, kind) => (window.showToast ? window.showToast(msg, kind || 'info') : alert(msg));
  const Offline = () => window.CerimonialOffline || null;

  function isNetworkError(err) {
    if (!err) return false;
    if (err.status && err.status >= 400 && err.status < 500) return false;
    if (err.name === 'AbortError' || err.name === 'TypeError') return true;
    const msg = String(err.message || '');
    return /failed to fetch|network|offline|load failed|aborted|timeout/i.test(msg);
  }

  function formatNowHHMM() {
    return new Date().toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'America/Sao_Paulo'
    });
  }

  // Normaliza e valida o horário de presença estritamente no padrão HH:MM
  function formatCheckedTime(val) {
    if (!val) return null;
    const str = String(val).trim();
    if (!str) return null;
    if (/^\d{2}:\d{2}$/.test(str)) return str;
    const matchHms = str.match(/^(\d{2}:\d{2}):\d{2}$/);
    if (matchHms) return matchHms[1];
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      return d.toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'America/Sao_Paulo'
      });
    }
    const matchAny = str.match(/\b\d{2}:\d{2}\b/);
    return matchAny ? matchAny[0] : null;
  }

  function canOperate() {
    return (connected || offlineAuthorized) && !!account && account.role === 'unit';
  }

  // Requisição base para a API (Edge Function)
  async function request(action, extra = {}, didRetry = false) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const body = { action, session, ...extra };
      const res = await fetch(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctl.signal,
        cache: 'no-store'
      });

      const data = await res.json().catch(() => ({}));
      if (
        !didRetry &&
        res.status === 401 &&
        session &&
        refreshToken &&
        action !== 'refresh' &&
        action !== 'login' &&
        action !== 'apply_recovery'
      ) {
        try {
          const refreshed = await request('refresh', { refresh: refreshToken });
          setAuth(refreshed);
          return await request(action, extra, true);
        } catch (_) {
          /* sessão efetivamente expirada */
        }
      }
      if (!res.ok) {
        const err = new Error(data.error || `Erro de sincronização (${res.status})`);
        err.status = res.status;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  function setAuth(data) {
    session = data.token || '';
    refreshToken = data.refresh || '';
    if (data.account) account = data.account;
    sessionStorage.setItem('cerimonial_multi_session', session);
    sessionStorage.setItem('cerimonial_multi_refresh', refreshToken);
  }

  function clearAuth() {
    session = '';
    refreshToken = '';
    account = null;
    currentScope = null;
    currentCeremonyId = null;
    connected = false;
    offlineAuthorized = false;
    admin = false;
    version = -1;
    structureVersion = -1;
    initialLoadDone = false;
    pendingQueueCount = 0;
    hasConflict = false;
    pendingPublishData = null;
    sessionStorage.removeItem('cerimonial_multi_session');
    sessionStorage.removeItem('cerimonial_multi_refresh');
  }

  // =========================================================================
  // CONTROLE DE INATIVIDADE DE 6 HORAS
  // =========================================================================

  function recordUserActivity() {
    if (!canOperate() && !(connected && account)) return;
    const now = Date.now();
    if (now - lastTouchTs < 30000) return; // throttle 30s
    lastTouchTs = now;
    Offline()?.touchActivity(now).catch(() => {});
  }

  async function checkInactivityTimeout() {
    if (!account) return;
    const off = Offline();
    if (!off) return;
    const active = await off.getActiveSession().catch(() => null);
    if (!active) {
      await forceInactivityLogout();
    }
  }

  async function forceInactivityLogout() {
    stopPolling();
    stopInactivityMonitor();
    clearAuth();
    await Offline()?.clearActiveSession().catch(() => {});
    if (app) {
      app.authorities = [];
      app.eventName = 'EVENTO CERIMONIAL';
      redraw();
    }
    updateUserHeaderBadge(false);
    updateOfflineBanners();
    showLoginModal(true);
    updateStatusBadge('disconnected', '○ Sessão encerrada após 6h sem uso');
    window.CerimonialAccounts?.hideMaster();
    toast('Sessão encerrada automaticamente após 6 horas sem uso. Faça login novamente.', 'warning');
  }

  function startInactivityMonitor() {
    stopInactivityMonitor();
    lastTouchTs = Date.now();
    inactivityInterval = setInterval(() => {
      checkInactivityTimeout();
    }, 60000);
  }

  function stopInactivityMonitor() {
    if (inactivityInterval) {
      clearInterval(inactivityInterval);
      inactivityInterval = null;
    }
  }

  // =========================================================================
  // PERSISTÊNCIA LOCAL E MESCLAGEM DE AVULSOS + FILA PENDENTE
  // =========================================================================

  function getServerItemsFromState() {
    if (!app || !Array.isArray(app.authorities)) return [];
    return app.authorities.filter((a) => !a.isManual);
  }

  function getManualItemsFromState() {
    if (!app || !Array.isArray(app.authorities)) return [];
    return app.authorities.filter((a) => !!a.isManual);
  }

  function mergeWithManualItems(serverItems, manualItems) {
    const byId = new Map();
    for (const it of Array.isArray(serverItems) ? serverItems : []) {
      if (it && it.id !== undefined) byId.set(String(it.id), it);
    }
    for (const it of Array.isArray(manualItems) ? manualItems : []) {
      if (it && it.id !== undefined && !byId.has(String(it.id))) {
        byId.set(String(it.id), it);
      }
    }
    const combined = [...byId.values()];
    return window.CerimonialNominata
      ? window.CerimonialNominata.getSortedAuthorities(combined)
      : combined;
  }

  function overlayPendingQueueOnItems(items, queueOps) {
    if (!Array.isArray(items) || !Array.isArray(queueOps) || queueOps.length === 0) return items;
    const byId = new Map();
    for (const it of items) {
      if (it && it.id !== undefined) byId.set(String(it.id), { ...it });
    }
    for (const op of queueOps) {
      if (op.status === 'conflict') continue;
      if (op.type === 'manual_upsert' && op.payload && op.payload.item) {
        byId.set(String(op.entityId), { ...op.payload.item, isManual: true, _pendingSync: true });
      } else if (op.type === 'manual_delete') {
        byId.delete(String(op.entityId));
      } else if (op.type === 'presence_set' && byId.has(String(op.entityId))) {
        const cur = byId.get(String(op.entityId));
        cur.present = !!op.payload.present;
        cur.checkedTime = cur.present ? (op.payload.checkedTime || cur.checkedTime || formatNowHHMM()) : null;
        cur._pendingSync = true;
      }
    }
    return [...byId.values()];
  }

  async function persistLocalSnapshot(overrides = {}) {
    const off = Offline();
    if (!off || !currentScope || !account || account.role !== 'unit') return;
    try {
      const saved = await off.saveCeremony(currentScope, {
        ceremonyId: currentCeremonyId || undefined,
        account,
        eventName: app ? app.eventName : 'EVENTO CERIMONIAL',
        sourcePdfName: app ? app.sourcePdfName || '' : '',
        serverVersion: version !== -1 ? String(version) : null,
        structureVersion: structureVersion !== -1 ? String(structureVersion) : null,
        items: getServerItemsFromState(),
        manualItems: getManualItemsFromState(),
        pendingPublish: pendingPublishData,
        ...overrides
      });
      currentCeremonyId = saved.ceremonyId;
      const est = await off.getStorageEstimate();
      if (est.lowSpace) {
        toast('Atenção: espaço de armazenamento do dispositivo está quase cheio.', 'warning');
      }
    } catch (err) {
      if (err && err.code === 'QUOTA_EXCEEDED') {
        toast(err.message, 'error');
      } else {
        console.warn('[CerimonialSync] Falha ao salvar snapshot local:', err);
      }
    }
  }

  async function saveManualAuthorities() {
    if (!canOperate()) return false;
    await persistLocalSnapshot();
    updateStatusDisplay();
    return true;
  }

  async function refreshPendingSummary() {
    const off = Offline();
    if (!off || !currentScope) {
      pendingQueueCount = 0;
      hasConflict = false;
      updateOfflineBanners();
      return [];
    }
    const queue = await off.listQueue(currentScope).catch(() => []);
    pendingQueueCount = queue.length;
    hasConflict = queue.some((op) => op.status === 'conflict');
    updateOfflineBanners();
    return queue;
  }

  // =========================================================================
  // UI DE STATUS, BANNERS DE PENDÊNCIAS E CONFLITOS
  // =========================================================================

  function updateStatusBadge(state, text) {
    if (!statusEl) return;
    statusEl.textContent = text;
    if (state === 'online') {
      statusEl.className = 'text-xs font-semibold text-emerald-400 flex items-center gap-1.5';
    } else if (state === 'busy') {
      statusEl.className = 'text-xs font-semibold text-sky-400 flex items-center gap-1.5';
    } else if (state === 'offline') {
      statusEl.className = 'text-xs font-semibold text-amber-400 flex items-center gap-1.5';
    } else if (state === 'conflict') {
      statusEl.className = 'text-xs font-semibold text-rose-400 flex items-center gap-1.5';
    } else {
      statusEl.className = 'text-xs font-semibold text-slate-300 flex items-center gap-1.5';
    }
  }

  function updateStatusDisplay() {
    if (!account) {
      updateStatusBadge('disconnected', '○ Aguardando login');
      return;
    }
    if (account.role === 'master' || account.role === 'manager') {
      updateStatusBadge('online', account.role === 'master' ? '● Administrador Master' : '● Gestor de Usuários');
      return;
    }
    if (hasConflict) {
      updateStatusBadge('conflict', `⚠ Conflito de sincronização (${pendingQueueCount} pendente(s))`);
    } else if (flushing) {
      updateStatusBadge('busy', `⟳ Sincronizando ${pendingQueueCount} pendência(s)...`);
    } else if (isOffline || !connected) {
      const extra = pendingPublishData
        ? ' • PDF pendente'
        : pendingQueueCount > 0
        ? ` • ${pendingQueueCount} pendente(s)`
        : '';
      updateStatusBadge('offline', `⚠ Sem conexão — salvo neste dispositivo${extra}`);
    } else if (pendingPublishData) {
      updateStatusBadge('offline', `● Online (${account.login}) • PDF aguardando publicação`);
    } else if (pendingQueueCount > 0) {
      updateStatusBadge('busy', `● Online (${account.login}) • ${pendingQueueCount} pendente(s)`);
    } else if (app && app.authorities && app.authorities.length) {
      updateStatusBadge('online', `● Sincronizado (${account.login})`);
    } else {
      updateStatusBadge('online', '● Conectado (Sem carômetro)');
    }

    if (syncActionBtn) {
      syncActionBtn.style.display = pendingQueueCount > 0 || pendingPublishData ? 'inline-flex' : 'none';
    }
    if (window.CerimonialPWA && typeof window.CerimonialPWA.updateConnectionStatusUI === 'function') {
      window.CerimonialPWA.updateConnectionStatusUI({
        offlineReady: canOperate(),
        pendingCount: pendingQueueCount,
        hasPendingPublish: !!pendingPublishData
      });
    }
  }

  function updateOfflineBanners() {
    const banner = document.getElementById('pwa-offline-sync-banner');
    const bannerText = document.getElementById('pwa-offline-sync-text');
    const btnSyncNow = document.getElementById('btn-pwa-sync-now');
    const btnPublishPending = document.getElementById('btn-pwa-publish-pending');
    const btnResolveConflict = document.getElementById('btn-pwa-resolve-conflict');

    if (!banner || !bannerText) {
      updateStatusDisplay();
      return;
    }

    if (hasConflict) {
      banner.classList.remove('hidden');
      banner.className =
        'no-print bg-rose-950 text-rose-100 px-4 sm:px-6 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2 border-t border-rose-700';
      bannerText.innerHTML = `<strong>Conflito detectado:</strong> outro operador publicou um novo carômetro no servidor enquanto este dispositivo estava offline (${pendingQueueCount} presença(s) da cerimônia anterior não foram aplicadas).`;
      if (btnSyncNow) btnSyncNow.classList.add('hidden');
      if (btnPublishPending) btnPublishPending.classList.add('hidden');
      if (btnResolveConflict) btnResolveConflict.classList.remove('hidden');
    } else if (pendingPublishData) {
      banner.classList.remove('hidden');
      banner.className =
        'no-print bg-amber-950 text-amber-100 px-4 sm:px-6 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2 border-t border-amber-700';
      bannerText.innerHTML = `<strong>Carômetro importado offline (${pendingPublishData.items.length} autoridades):</strong> salvo apenas neste dispositivo. Quando houver conexão, clique para publicar para toda a unidade.`;
      if (btnSyncNow) btnSyncNow.classList.add('hidden');
      if (btnResolveConflict) btnResolveConflict.classList.add('hidden');
      if (btnPublishPending) {
        btnPublishPending.classList.remove('hidden');
        btnPublishPending.disabled = isOffline || !connected;
      }
    } else if (pendingQueueCount > 0) {
      banner.classList.remove('hidden');
      banner.className =
        'no-print bg-sky-950 text-sky-100 px-4 sm:px-6 py-2 text-xs flex flex-wrap items-center justify-between gap-2 border-t border-sky-700';
      bannerText.innerHTML =
        isOffline || !connected
          ? `<strong>Modo Offline ativo:</strong> ${pendingQueueCount} alteração(ões) de presença salva(s) neste dispositivo. Serão sincronizadas automaticamente quando a internet voltar.`
          : `<strong>Pendências na fila:</strong> ${pendingQueueCount} alteração(ões) aguardando confirmação do servidor.`;
      if (btnPublishPending) btnPublishPending.classList.add('hidden');
      if (btnResolveConflict) btnResolveConflict.classList.add('hidden');
      if (btnSyncNow) {
        btnSyncNow.classList.remove('hidden');
        btnSyncNow.disabled = flushing;
      }
    } else {
      banner.classList.add('hidden');
    }

    updateStatusDisplay();
  }

  // =========================================================================
  // APLICAÇÃO DE DADOS DO SERVIDOR
  // =========================================================================

  async function apply(data) {
    initialLoadDone = true;
    const prevStructure = structureVersion;
    const nextStructure =
      data && data.structure_version !== undefined && data.structure_version !== null
        ? String(data.structure_version)
        : prevStructure;

    if (nextStructure !== undefined && nextStructure !== null) {
      structureVersion = String(nextStructure);
    }

    const off = Offline();
    const localSaved = off && currentScope ? await off.readCeremony(currentScope).catch(() => null) : null;
    const queue = await refreshPendingSummary();

    // Preservar avulsos locais somente se pertencem à MESMA estrutura de carômetro
    let preservedManual = [];
    if (localSaved && Array.isArray(localSaved.manualItems)) {
      if (!localSaved.structureVersion || localSaved.structureVersion === structureVersion) {
        preservedManual = localSaved.manualItems;
      }
    } else if (prevStructure === structureVersion) {
      preservedManual = getManualItemsFromState();
    }

    if (!data.items || !data.items.length) {
      app.authorities = mergeWithManualItems([], preservedManual);
      app.manualCounter = preservedManual.length;
      app.eventName = data.name || 'CERIMONIAL ' + (account ? account.login : '');
      redraw();
      setClearVisible(false);
      await persistLocalSnapshot({
        items: [],
        manualItems: preservedManual,
        serverVersion: version !== -1 ? String(version) : null,
        structureVersion: structureVersion !== -1 ? String(structureVersion) : null
      });
      updateStatusDisplay();
      return;
    }

    data.items.forEach((it) => {
      if (it) {
        it.checkedTime = it.present ? formatCheckedTime(it.checkedTime) : null;
      }
    });

    const withPendingOverlay = overlayPendingQueueOnItems(data.items, queue);
    app.authorities = mergeWithManualItems(withPendingOverlay, preservedManual);
    app.eventName = data.name || app.eventName;
    app.manualCounter = preservedManual.length;
    redraw();
    setClearVisible(true);

    await persistLocalSnapshot({
      items: withPendingOverlay,
      manualItems: preservedManual,
      serverVersion: version !== -1 ? String(version) : null,
      structureVersion: structureVersion !== -1 ? String(structureVersion) : null
    });
    updateStatusDisplay();
  }

  function applyPresences(items) {
    if (!Array.isArray(items) || !app || !Array.isArray(app.authorities)) return false;
    const syncedAuthorities = app.authorities.filter((a) => !a._pendingSync);
    if (items.length !== app.authorities.length && items.length !== syncedAuthorities.length) {
      return false;
    }

    const validatedMap = new Map();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || typeof it !== 'object') return false;
      const id = typeof it.id === 'string' ? it.id.trim() : '';
      if (!id || validatedMap.has(id)) return false;
      if (typeof it.present !== 'boolean') return false;
      const isPresent = it.present === true;
      const cleanTime = isPresent ? formatCheckedTime(it.checkedTime) : null;
      validatedMap.set(id, { present: isPresent, checkedTime: cleanTime });
    }

    for (let i = 0; i < syncedAuthorities.length; i++) {
      const auth = syncedAuthorities[i];
      if (!auth || !validatedMap.has(String(auth.id))) return false;
    }

    for (let i = 0; i < app.authorities.length; i++) {
      const a = app.authorities[i];
      if (a._pendingSync) continue;
      const validated = validatedMap.get(String(a.id));
      if (!validated) continue;
      a.present = validated.present;
      a.checkedTime = validated.checkedTime;
    }

    redraw();
    setClearVisible(app.authorities.length > 0);
    persistLocalSnapshot();
    updateStatusDisplay();
    return true;
  }

  // =========================================================================
  // SINCRONIZAÇÃO DA FILA PENDENTE + RESOLUÇÃO DE CONFLITOS
  // =========================================================================

  function scheduleQueueRetry(attempt) {
    if (retryTimer) clearTimeout(retryTimer);
    const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(attempt, 4)));
    retryTimer = setTimeout(() => {
      if (connected && !isOffline && pendingQueueCount > 0) {
        flushQueue();
      }
    }, delay);
  }

  async function flushQueue() {
    const off = Offline();
    if (!off || !currentScope || flushing) return { synced: 0, conflicts: 0 };
    if (!connected || !session) {
      await refreshPendingSummary();
      return { synced: 0, conflicts: 0 };
    }

    const queue = await off.listQueue(currentScope);
    const toProcess = queue.filter((op) => op.status === 'pending' || op.status === 'failed');
    if (toProcess.length === 0) {
      await refreshPendingSummary();
      return { synced: 0, conflicts: 0 };
    }

    // Se há PDF pendente de publicação offline, não envia presenças antigas antes da decisão do operador
    if (pendingPublishData) {
      await refreshPendingSummary();
      return { synced: 0, conflicts: 0 };
    }

    flushing = true;
    updateStatusDisplay();

    let synced = 0;
    let conflicts = 0;

    try {
      // 1. Verificar versão estrutural real do servidor antes de aplicar qualquer operação
      const serverState = await request('version');
      isOffline = false;
      const serverStructure =
        serverState && serverState.structure_version !== undefined && serverState.structure_version !== null
          ? String(serverState.structure_version)
          : null;

      for (const op of toProcess) {
        if (
          op.type === 'presence_set' &&
          serverStructure !== null &&
          op.baseStructureVersion !== null &&
          serverStructure !== String(op.baseStructureVersion)
        ) {
          await off.updateQueueOperation(op.operationId, {
            status: 'conflict',
            lastError: 'Carômetro foi substituído no servidor por outro operador.'
          });
          conflicts++;
          continue;
        }

        await off.updateQueueOperation(op.operationId, { status: 'syncing' });
        try {
          if (op.type === 'presence_set') {
            await request('toggle', {
              id: op.entityId,
              present: !!op.payload.present
            });
          } else if (op.type === 'manual_upsert' && op.payload && op.payload.item) {
            await request('upsert_manual', { item: op.payload.item });
          } else if (op.type === 'manual_delete') {
            await request('delete_manual', { id: op.entityId });
          }
          await off.removeQueueOperation(op.operationId);
          if (app && Array.isArray(app.authorities)) {
            const target = app.authorities.find((a) => String(a.id) === String(op.entityId));
            if (target) delete target._pendingSync;
          }
          synced++;
        } catch (opErr) {
          if (opErr.status === 401) {
            await off.updateQueueOperation(op.operationId, { status: 'pending', lastError: 'Sessão expirada' });
            connected = false;
            session = '';
            refreshToken = '';
            sessionStorage.removeItem('cerimonial_multi_session');
            sessionStorage.removeItem('cerimonial_multi_refresh');
            stopPolling();
            showLoginModal(true);
            toast('Sessão expirada. Faça login para enviar as alterações salvas neste dispositivo.', 'warning');
            return { synced, conflicts };
          }
          if (isNetworkError(opErr)) {
            isOffline = true;
            const nextRetry = (op.retryCount || 0) + 1;
            await off.updateQueueOperation(op.operationId, {
              status: 'failed',
              retryCount: nextRetry,
              lastError: opErr.message || 'Falha de rede'
            });
            scheduleQueueRetry(nextRetry);
            break;
          }
          // Erro de negócio (ex: autoridade não encontrada no servidor) -> marca como conflito
          await off.updateQueueOperation(op.operationId, {
            status: 'conflict',
            lastError: opErr.message || 'Operação recusada pelo servidor'
          });
          conflicts++;
        }
      }

      await refreshPendingSummary();
      if (synced > 0) {
        await refresh(true, true);
        toast(`Sincronização concluída: ${synced} alteração(ões) confirmada(s) no servidor.`, 'success');
      }
      if (conflicts > 0) {
        toast(`Atenção: ${conflicts} alteração(ões) em conflito precisam de decisão.`, 'warning');
      }
      return { synced, conflicts };
    } catch (err) {
      if (err.status === 401) {
        connected = false;
        stopPolling();
        showLoginModal(true);
        toast('Sessão expirada. Faça login novamente para sincronizar.', 'warning');
      } else if (isNetworkError(err)) {
        isOffline = true;
        scheduleQueueRetry(1);
      }
      return { synced, conflicts };
    } finally {
      flushing = false;
      await refreshPendingSummary();
    }
  }

  async function resolveConflictsByReloadingServer() {
    if (!currentScope) return;
    if (
      !confirm(
        'Descartar as alterações pendentes da cerimônia anterior e carregar o carômetro atual do servidor?'
      )
    ) {
      return;
    }
    await Offline()?.clearQueue(currentScope);
    hasConflict = false;
    pendingQueueCount = 0;
    version = -1;
    structureVersion = -1;
    initialLoadDone = false;
    await refreshPendingSummary();
    await refresh(true, true);
    toast('Carômetro atualizado com a versão atual do servidor.', 'success');
  }

  async function confirmPublishPendingCarometro() {
    if (!pendingPublishData) return false;
    if (isOffline || !connected) {
      toast('Aguarde a conexão restabelecer para publicar o carômetro.', 'warning');
      return false;
    }
    if (
      !confirm(
        `Publicar o carômetro "${pendingPublishData.name}" (${pendingPublishData.items.length} autoridades) para todos os operadores da unidade? O carômetro anterior no servidor será substituído.`
      )
    ) {
      return false;
    }
    try {
      const itemsToSend = pendingPublishData.items;
      const nameToSend = pendingPublishData.name;
      const result = await request('upload', { items: itemsToSend, name: nameToSend });
      pendingPublishData = null;

      // Se o operador já marcou presenças offline nesse novo carômetro, aplica após publicar
      const off = Offline();
      const serverRead = await request('read');
      version = String(serverRead.version);
      structureVersion =
        serverRead.structure_version !== undefined && serverRead.structure_version !== null
          ? String(serverRead.structure_version)
          : '1';

      if (off && currentScope) {
        const queued = await off.listQueue(currentScope);
        for (const op of queued) {
          await off.updateQueueOperation(op.operationId, {
            baseStructureVersion: structureVersion,
            status: 'pending'
          });
        }
      }

      await apply(serverRead);
      await flushQueue();
      toast(`Carômetro publicado com sucesso (${result.count} autoridades)!`, 'success');
      return true;
    } catch (err) {
      toast(err.message || 'Não foi possível publicar o carômetro pendente.', 'error');
      return false;
    }
  }

  // =========================================================================
  // POLLING E ATUALIZAÇÃO PERIÓDICA
  // =========================================================================

  let pendingForce = false;
  let pendingStructuralForce = false;

  async function doRefresh(force, forceStructural = false) {
    busy = true;
    try {
      const isForced = force || pendingForce;
      const isStructural = forceStructural || pendingStructuralForce;
      pendingForce = false;
      pendingStructuralForce = false;

      // Se há carômetro importado offline ainda não publicado, não sobrescreve a tela com o antigo do servidor
      if (pendingPublishData && !isStructural) {
        try {
          await request('version');
          isOffline = false;
          updateOfflineBanners();
        } catch (_) {
          isOffline = true;
          updateOfflineBanners();
        }
        return;
      }

      const v = await request('version');
      const wasOffline = isOffline;
      isOffline = false;

      if (wasOffline && pendingQueueCount > 0 && !hasConflict) {
        busy = false;
        await flushQueue();
        return;
      }

      const serverVersion = v && v.version !== undefined && v.version !== null ? String(v.version) : '-1';
      const serverStructure =
        v && v.structure_version !== undefined && v.structure_version !== null
          ? String(v.structure_version)
          : null;

      const needsFullRead =
        isStructural ||
        !initialLoadDone ||
        structureVersion === -1 ||
        structureVersion === '-1' ||
        (serverStructure !== null && serverStructure !== String(structureVersion)) ||
        (serverStructure === null && (isForced || serverVersion !== String(version)));

      if (needsFullRead) {
        // Se mudou estrutura no servidor e há pendências locais, sinaliza conflito sem apagar dados locais
        if (
          serverStructure !== null &&
          structureVersion !== -1 &&
          structureVersion !== '-1' &&
          serverStructure !== String(structureVersion) &&
          pendingQueueCount > 0
        ) {
          const off = Offline();
          if (off && currentScope) {
            const ops = await off.listQueue(currentScope);
            for (const op of ops) {
              await off.updateQueueOperation(op.operationId, {
                status: 'conflict',
                lastError: 'Carômetro substituído no servidor por outro operador.'
              });
            }
          }
          await refreshPendingSummary();
          return;
        }

        const data = await request('read');
        version = String(data.version);
        structureVersion =
          data.structure_version !== undefined && data.structure_version !== null
            ? String(data.structure_version)
            : '1';
        admin = !!data.admin;
        await apply(data);
      } else if (serverVersion !== String(version)) {
        if (!getServerItemsFromState().length) {
          version = serverVersion;
          if (serverStructure !== null) structureVersion = serverStructure;
        } else {
          try {
            const delta = await request('presences');
            const deltaVersion = String(delta.version);
            const deltaStructure =
              delta.structure_version !== undefined && delta.structure_version !== null
                ? String(delta.structure_version)
                : String(structureVersion);

            if (deltaStructure !== String(structureVersion) || !applyPresences(delta.items)) {
              const data = await request('read');
              version = String(data.version);
              structureVersion =
                data.structure_version !== undefined && data.structure_version !== null
                  ? String(data.structure_version)
                  : '1';
              admin = !!data.admin;
              await apply(data);
            } else {
              version = deltaVersion;
              structureVersion = deltaStructure;
            }
          } catch (deltaErr) {
            console.warn('[CerimonialSync] Falha na sincronização parcial, recorrendo à leitura completa:', deltaErr);
            const data = await request('read');
            version = String(data.version);
            structureVersion =
              data.structure_version !== undefined && data.structure_version !== null
                ? String(data.structure_version)
                : '1';
            admin = !!data.admin;
            await apply(data);
          }
        }
      } else {
        updateStatusDisplay();
        setClearVisible(getServerItemsFromState().length > 0);
      }
    } catch (e) {
      if (e.status === 401) {
        connected = false;
        session = '';
        refreshToken = '';
        sessionStorage.removeItem('cerimonial_multi_session');
        sessionStorage.removeItem('cerimonial_multi_refresh');
        stopPolling();
        // Preserva cerimônia e fila offline no IndexedDB; exige novo login para sincronizar
        showLoginModal(true);
        updateStatusBadge('disconnected', '○ Sessão expirada — faça login');
        return;
      }
      isOffline = true;
      updateOfflineBanners();
      console.warn('[CerimonialSync] Sem conexão com o servidor (operando offline):', e.message);
    } finally {
      busy = false;
      if (pendingForce || pendingStructuralForce) {
        await doRefresh(pendingForce, pendingStructuralForce);
      }
    }
  }

  async function refresh(force = false, forceStructural = false) {
    if (!connected) return;
    if (busy) {
      if (force) pendingForce = true;
      if (forceStructural) pendingStructuralForce = true;
      return;
    }
    return doRefresh(force, forceStructural);
  }

  // =========================================================================
  // RESTAURAÇÃO OFFLINE (DENTRO DA JANELA DE 6 HORAS) & CONEXÃO ONLINE
  // =========================================================================

  async function restoreOfflineSessionIfValid() {
    const off = Offline();
    if (!off) return false;
    await off.purgeExpiredCeremonies().catch(() => {});

    const active = await off.getActiveSession().catch(() => null);
    if (!active || !active.account || active.account.role !== 'unit') {
      return false;
    }

    account = active.account;
    currentScope = off.buildScope(account);
    offlineAuthorized = true;
    connected = false;
    isOffline = true;

    const ceremony = await off.readCeremony(currentScope).catch(() => null);
    const queue = await refreshPendingSummary();

    if (ceremony) {
      currentCeremonyId = ceremony.ceremonyId || null;
      version = ceremony.serverVersion !== null ? String(ceremony.serverVersion) : -1;
      structureVersion = ceremony.structureVersion !== null ? String(ceremony.structureVersion) : -1;
      pendingPublishData = ceremony.pendingPublish || null;
      const baseItems = overlayPendingQueueOnItems(ceremony.items || [], queue);
      const manualItems = Array.isArray(ceremony.manualItems) ? ceremony.manualItems : [];
      app.authorities = mergeWithManualItems(baseItems, manualItems);
      app.eventName = ceremony.eventName || 'CERIMONIAL ' + account.login;
      app.sourcePdfName = ceremony.sourcePdfName || '';
      app.manualCounter = manualItems.length;
    } else {
      app.authorities = [];
      app.eventName = 'CERIMONIAL ' + account.login;
      app.manualCounter = 0;
    }

    redraw();
    showLoginModal(false);
    updateUserHeaderBadge(true);
    startInactivityMonitor();
    updateOfflineBanners();
    toast(`Modo offline ativo (${account.login}). Alterações serão salvas neste dispositivo.`, 'warning');
    return true;
  }

  async function connectWithSession() {
    try {
      updateStatusBadge('busy', '⟳ Validando conta...');
      account = await request('whoami');
      const off = Offline();
      await off?.saveActiveSession(account).catch(() => {});
      await off?.purgeExpiredCeremonies().catch(() => {});
      startInactivityMonitor();

      if (account.role === 'master' || account.role === 'manager') {
        connected = true;
        offlineAuthorized = false;
        isOffline = false;
        version = -1;
        currentScope = null;
        app.authorities = [];
        redraw();
        showLoginModal(false);
        updateUserHeaderBadge(true);
        updateStatusDisplay();
        stopPolling();
        window.CerimonialAccounts?.showMaster();
        return;
      }

      currentScope = off ? off.buildScope(account) : null;
      offlineAuthorized = true;
      connected = true;
      isOffline = false;

      // Carrega estado local prévio para detectar pendências/PDF offline antes de sobrescrever
      const localSaved = off && currentScope ? await off.readCeremony(currentScope).catch(() => null) : null;
      if (localSaved) {
        currentCeremonyId = localSaved.ceremonyId || null;
        pendingPublishData = localSaved.pendingPublish || null;
      }
      const existingQueue = await refreshPendingSummary();

      if (pendingPublishData) {
        // Preserva o carômetro importado offline na tela até o operador confirmar publicação
        const baseItems = overlayPendingQueueOnItems(localSaved.items || [], existingQueue);
        const manualItems = Array.isArray(localSaved.manualItems) ? localSaved.manualItems : [];
        app.authorities = mergeWithManualItems(baseItems, manualItems);
        app.eventName = localSaved.eventName || pendingPublishData.name || 'CERIMONIAL ' + account.login;
        app.manualCounter = manualItems.length;
        initialLoadDone = true;
        redraw();
      } else {
        const data = await request('read');
        admin = !!data.admin;
        version = String(data.version);
        structureVersion =
          data.structure_version !== undefined && data.structure_version !== null
            ? String(data.structure_version)
            : '1';
        initialLoadDone = true;

        // Se havia fila pendente de antes de reconectar/relogar, valida e envia agora
        await apply(data);
        if (existingQueue.length > 0) {
          await flushQueue();
        }
      }

      showLoginModal(false);
      updateUserHeaderBadge(true);
      updateOfflineBanners();
      startPolling();
    } catch (e) {
      if (isNetworkError(e)) {
        const restored = await restoreOfflineSessionIfValid();
        if (restored) return;
      }
      console.error('[CerimonialSync] Falha na conexão com a sessão:', e);
      connected = false;
      stopPolling();
      clearAuth();
      showLoginModal(true);
      updateUserHeaderBadge(false);
      updateOfflineBanners();
      updateStatusBadge('disconnected', '○ Faça login para continuar');
      throw e;
    }
  }

  async function login(username, password) {
    if (navigator.onLine === false) {
      throw new Error('Sem conexão com a internet. Conecte-se para realizar o login.');
    }
    const res = await request('login', { username, password });
    if (res.token) {
      setAuth(res);
      await connectWithSession();
      if (!connected) throw new Error('Não foi possível carregar o carômetro do servidor.');
      toast('Acesso autorizado: ' + (account ? account.login : username), 'success');
      return true;
    }
    throw new Error('Falha ao autenticar.');
  }

  async function logout() {
    const msg =
      pendingQueueCount > 0 || pendingPublishData
        ? `Existem alterações pendentes salvas neste dispositivo (${pendingQueueCount} presença(s)${
            pendingPublishData ? ' + 1 PDF offline' : ''
          }). Deseja sair mesmo assim? (As pendências ficarão preservadas para o próximo login desta unidade.)`
        : 'Deseja realmente sair da sua conta neste dispositivo?';

    if (!confirm(msg)) return;

    stopPolling();
    stopInactivityMonitor();
    await Offline()?.clearActiveSession().catch(() => {});
    clearAuth();
    if (app) {
      app.authorities = [];
      app.eventName = 'EVENTO CERIMONIAL';
      app.manualCounter = 0;
      redraw();
    }
    updateUserHeaderBadge(false);
    updateOfflineBanners();
    showLoginModal(true);
    updateStatusBadge('disconnected', '○ Desconectado');
    window.CerimonialAccounts?.hideMaster();
    toast('Sessão encerrada.');
  }

  // =========================================================================
  // REGISTRO DE PRESENÇA (ONLINE + OFFLINE COM FILA PERSISTENTE)
  // =========================================================================

  const pendingPresenceRequests = new Set();

  async function enqueueOfflinePresence(item, desiredPresent, checkedTime) {
    const off = Offline();
    item.present = desiredPresent;
    item.checkedTime = checkedTime;
    item._pendingSync = true;
    redraw();

    if (off && currentScope) {
      await off.enqueuePresence(currentScope, {
        ceremonyId: currentCeremonyId || '',
        entityId: String(item.id),
        present: desiredPresent,
        checkedTime,
        baseVersion: version !== -1 ? String(version) : null,
        baseStructureVersion: structureVersion !== -1 ? String(structureVersion) : null
      });
      await persistLocalSnapshot();
      await refreshPendingSummary();
    }
    toast(
      desiredPresent
        ? 'Presença salva neste dispositivo (aguardando conexão).'
        : 'Ausência salva neste dispositivo (aguardando conexão).',
      'warning'
    );
    return true;
  }

  async function upsertManualAuthority(item) {
    if (!canOperate() || !item || !item.id) return false;
    recordUserActivity();
    const { _pendingSync, ...cleanItem } = item;
    cleanItem.isManual = true;

    const off = Offline();
    if (isOffline || !connected || !session || pendingPublishData || navigator.onLine === false) {
      item._pendingSync = true;
      if (off && currentScope) {
        await off.enqueueManualUpsert(currentScope, {
          ceremonyId: currentCeremonyId || '',
          item: cleanItem,
          baseVersion: version !== -1 ? String(version) : null,
          baseStructureVersion: structureVersion !== -1 ? String(structureVersion) : null
        });
      }
      await persistLocalSnapshot();
      await refreshPendingSummary();
      return true;
    }

    try {
      await request('upsert_manual', { item: cleanItem });
      delete item._pendingSync;
      await refresh(true, true);
      return true;
    } catch (err) {
      if (isNetworkError(err)) {
        isOffline = true;
        item._pendingSync = true;
        if (off && currentScope) {
          await off.enqueueManualUpsert(currentScope, {
            ceremonyId: currentCeremonyId || '',
            item: cleanItem,
            baseVersion: version !== -1 ? String(version) : null,
            baseStructureVersion: structureVersion !== -1 ? String(structureVersion) : null
          });
        }
        await persistLocalSnapshot();
        await refreshPendingSummary();
        toast('Autoridade avulsa salva neste dispositivo (aguardando conexão).', 'warning');
        return true;
      }
      // Fallback compatível caso a Edge Function ainda não tenha sido atualizada no Supabase
      await persistLocalSnapshot();
      console.warn('[CerimonialSync] upsert_manual indisponível no servidor, mantido localmente:', err.message);
      return false;
    }
  }

  async function deleteManualAuthority(entityId) {
    if (!canOperate() || !entityId) return false;
    recordUserActivity();
    const cleanId = String(entityId);
    const off = Offline();

    if (isOffline || !connected || !session || pendingPublishData || navigator.onLine === false) {
      if (off && currentScope) {
        await off.enqueueManualDelete(currentScope, {
          ceremonyId: currentCeremonyId || '',
          entityId: cleanId,
          baseVersion: version !== -1 ? String(version) : null,
          baseStructureVersion: structureVersion !== -1 ? String(structureVersion) : null
        });
      }
      await persistLocalSnapshot();
      await refreshPendingSummary();
      return true;
    }

    try {
      await request('delete_manual', { id: cleanId });
      await refresh(true, true);
      return true;
    } catch (err) {
      if (isNetworkError(err)) {
        isOffline = true;
        if (off && currentScope) {
          await off.enqueueManualDelete(currentScope, {
            ceremonyId: currentCeremonyId || '',
            entityId: cleanId,
            baseVersion: version !== -1 ? String(version) : null,
            baseStructureVersion: structureVersion !== -1 ? String(structureVersion) : null
          });
        }
        await persistLocalSnapshot();
        await refreshPendingSummary();
        return true;
      }
      await persistLocalSnapshot();
      console.warn('[CerimonialSync] delete_manual indisponível no servidor, removido localmente:', err.message);
      return false;
    }
  }

  // Edição estrutural compartilhada: exige conexão e nenhuma fila pendente.
  // O modo offline anterior continua disponível para inclusão/edição de avulsos.
  function canEditStructure() {
    return canOperate() && connected && !isOffline && !!session &&
      !pendingPublishData && pendingQueueCount === 0 && !hasConflict &&
      navigator.onLine !== false;
  }

  async function manageAuthority(action, payload) {
    if (!canEditStructure()) {
      throw new Error('Para editar, mover ou excluir autoridades compartilhadas, conecte-se e sincronize as pendências.');
    }
    const expectedStructureVersion = Number(structureVersion);
    if (!Number.isSafeInteger(expectedStructureVersion) || expectedStructureVersion < 0) {
      throw new Error('Atualize o carômetro antes de alterar autoridades.');
    }
    recordUserActivity();
    const result = await request(action, { ...payload, expectedStructureVersion });
    if (!result || result.ok !== true) {
      throw new Error(result?.error || 'Não foi possível concluir a alteração.');
    }
    // A confirmação do servidor precede qualquer alteração visual.
    const updated = await request('read');
    version = String(updated.version);
    structureVersion = String(updated.structure_version);
    await apply(updated);
    return result;
  }

  async function updateAuthority(item, orderedIds = null) {
    if (!item || !item.id) throw new Error('Autoridade inválida.');
    const edited = {
      full_name: String(item.full_name || ''),
      war_name: String(item.war_name || ''),
      rank_abbr: String(item.rank_abbr || ''),
      full_rank: String(item.full_rank || ''),
      cargo: String(item.cargo || ''),
      treatment: String(item.treatment || ''),
      photo: String(item.photo || '')
    };
    return manageAuthority('edit_authority', {
      id: String(item.id), item: edited,
      ids: orderedIds ? orderedIds.map(String) : null
    });
  }

  async function deleteAuthority(id) {
    return manageAuthority('delete_authority', { id: String(id) });
  }

  async function reorderAuthorities(orderedIds) {
    if (!Array.isArray(orderedIds) || !orderedIds.length) {
      throw new Error('Não há autoridades para movimentar.');
    }
    return manageAuthority('reorder_authorities', { ids: orderedIds.map(String) });
  }

  async function presence(item) {
    if (!canOperate()) {
      toast('Faça login para registrar presenças.', 'warning');
      return false;
    }

    recordUserActivity();

    const itemId = String(item.id);
    if (pendingPresenceRequests.has(itemId)) return false;
    pendingPresenceRequests.add(itemId);

    const desiredPresent = !item.present;
    const desiredTime = desiredPresent ? formatNowHHMM() : null;

    try {
      // Se offline, sem token de rede, ou há PDF offline pendente de publicação: salva na fila local
      if (isOffline || !connected || !session || pendingPublishData || navigator.onLine === false) {
        isOffline = navigator.onLine === false || !connected || isOffline;
        if (item.isManual) {
          item.present = desiredPresent;
          item.checkedTime = desiredTime;
          redraw();
          return await upsertManualAuthority(item);
        }
        return await enqueueOfflinePresence(item, desiredPresent, desiredTime);
      }

      try {
        await request('toggle', { id: item.id, present: desiredPresent });
        await refresh(true, false);
        return true;
      } catch (toggleErr) {
        // Se for autoridade avulsa recém-criada que ainda não existia no servidor, sincroniza via upsert_manual
        if (item.isManual && !isNetworkError(toggleErr) && toggleErr.status !== 401) {
          item.present = desiredPresent;
          item.checkedTime = desiredTime;
          redraw();
          return await upsertManualAuthority(item);
        }
        throw toggleErr;
      }
    } catch (e) {
      if (e.status === 401) {
        // Salva a alteração localmente para não perder o clique e pede login
        await enqueueOfflinePresence(item, desiredPresent, desiredTime);
        connected = false;
        stopPolling();
        showLoginModal(true);
        toast('Sessão expirada. Alteração salva localmente; faça login para sincronizar.', 'warning');
        return true;
      }
      if (isNetworkError(e)) {
        isOffline = true;
        return await enqueueOfflinePresence(item, desiredPresent, desiredTime);
      }
      toast(e.message || 'Presença não registrada. Tente novamente.', 'error');
      return false;
    } finally {
      pendingPresenceRequests.delete(itemId);
    }
  }

  // =========================================================================
  // PUBLICAÇÃO DE CARÔMETRO (ONLINE OU OFFLINE COM CONFIRMAÇÃO POSTERIOR)
  // =========================================================================

  async function publish(items, name, sourcePdfName = '') {
    if (!canOperate()) throw new Error('Faça login antes de importar o carômetro.');
    if (!Array.isArray(items) || !items.length) throw new Error('Carômetro vazio.');

    recordUserActivity();

    const normalized = items.map((item, index) => {
      const { tempId, candidatePhoto, candidateImageId, rawLines, ...data } = item;
      return {
        ...data,
        id: `autoridade-${String(index + 1).padStart(4, '0')}`,
        order: index + 1,
        present: false,
        checkedTime: null,
        isManual: false
      };
    });

    const cleanName = String(name || 'EVENTO CERIMONIAL').trim();
    const off = Offline();

    // Modo offline ou sem conexão real: grava localmente e marca publicação pendente
    if (isOffline || !connected || !session || navigator.onLine === false) {
      isOffline = true;
      if (off && currentScope) {
        await off.clearQueue(currentScope);
      }
      pendingPublishData = {
        items: normalized,
        name: cleanName,
        sourcePdfName: String(sourcePdfName || ''),
        createdAt: Date.now()
      };
      currentCeremonyId = null;
      app.authorities = window.CerimonialNominata
        ? window.CerimonialNominata.getSortedAuthorities(normalized)
        : normalized;
      app.eventName = cleanName;
      app.sourcePdfName = String(sourcePdfName || '');
      app.manualCounter = 0;
      redraw();
      await persistLocalSnapshot({
        ceremonyId: undefined,
        items: normalized,
        manualItems: [],
        eventName: cleanName,
        sourcePdfName: String(sourcePdfName || ''),
        pendingPublish: pendingPublishData
      });
      await refreshPendingSummary();
      toast(
        `Carômetro salvo offline (${normalized.length} autoridades). Confirme a publicação quando a conexão voltar.`,
        'warning'
      );
      return { count: normalized.length, offline: true };
    }

    // Modo online: envia ao servidor e confirma
    try {
      const result = await request('upload', { items: normalized, name: cleanName });
      if (off && currentScope) {
        await off.clearQueue(currentScope);
      }
      pendingPublishData = null;
      currentCeremonyId = null;
      version = -1;
      structureVersion = -1;
      initialLoadDone = false;
      app.sourcePdfName = String(sourcePdfName || '');
      await refresh(true, true);
      if (!connected || isOffline) {
        throw new Error('Carômetro salvo, mas não foi possível confirmar a atualização.');
      }
      toast(`Carômetro publicado para todos (${result.count} autoridades).`, 'success');
      return result;
    } catch (err) {
      if (isNetworkError(err)) {
        // Fallback seguro para offline se a internet caiu no momento do envio
        isOffline = true;
        return publish(items, name, sourcePdfName);
      }
      throw err;
    }
  }

  async function autoPublish() {
    return false;
  }

  async function clearCarometro() {
    if (!canOperate()) return false;
    if (pendingQueueCount > 0) {
      if (
        !confirm(
          `Atenção: há ${pendingQueueCount} alteração(ões) pendente(s) de sincronização. Deseja realmente excluir o carômetro e descartar essas pendências?`
        )
      ) {
        return false;
      }
    }
    if (isOffline || !connected) {
      if (!confirm('Sem conexão: deseja limpar o carômetro salvo localmente neste dispositivo?')) return false;
      if (currentScope) {
        await Offline()?.clearCeremony(currentScope, { force: true });
      }
      pendingPublishData = null;
      app.authorities = [];
      app.manualCounter = 0;
      redraw();
      await refreshPendingSummary();
      setClearVisible(false);
      toast('Carômetro local removido deste dispositivo.', 'warning');
      return true;
    }

    if (!confirm('Excluir o carômetro compartilhado para TODOS os operadores?')) return false;
    try {
      const result = await request('clear');
      if (currentScope) {
        await Offline()?.clearCeremony(currentScope, { force: true });
      }
      pendingPublishData = null;
      version = -1;
      structureVersion = -1;
      initialLoadDone = false;
      await refreshPendingSummary();
      await refresh(true, true);
      toast('Carômetro excluído para todos os operadores.', 'success');
      setClearVisible(false);
      return !!result;
    } catch {
      toast('Não foi possível excluir o carômetro.', 'error');
      return false;
    }
  }

  function startPolling() {
    stopPolling();
    pollInterval = setInterval(() => refresh(), 2000);
  }

  function stopPolling() {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  function showLoginModal(show) {
    const modal = document.getElementById('modal-shared-login');
    if (modal) {
      modal.style.display = show ? 'flex' : 'none';
    }
  }

  function updateUserHeaderBadge(show) {
    const badge = document.getElementById('sync-user-badge-container');
    if (badge) {
      if (show) {
        badge.classList.remove('hidden');
        const masterButton = document.getElementById('cerimonial-master-open');
        if (masterButton) {
          masterButton.style.display =
            account?.role === 'master' || account?.role === 'manager' ? 'inline-flex' : 'none';
        }
        const el = document.getElementById('sync-logged-user');
        if (el && account) el.textContent = account.login;
      } else {
        badge.classList.add('hidden');
        const masterButton = document.getElementById('cerimonial-master-open');
        if (masterButton) masterButton.style.display = 'none';
      }
      setClearVisible(show && !!(app && app.authorities && app.authorities.length));
    }
  }

  function setClearVisible(show) {
    const el = document.getElementById('btn-clear-shared-carometro');
    if (el) el.style.display = show ? 'block' : 'none';
  }

  // =========================================================================
  // INICIALIZAÇÃO E LISTENERS DE REDE / ATIVIDADE
  // =========================================================================

  function init(state, render) {
    app = state;
    redraw = render;

    // Monitorar atividade do operador para renovar janela de 6 horas
    ['click', 'keydown', 'touchstart', 'pointerdown'].forEach((evt) => {
      window.addEventListener(evt, recordUserActivity, { passive: true });
    });

    // Detectar retorno da conexão e disparar sincronização
    window.addEventListener('online', async () => {
      if (!account || account.role !== 'unit') return;
      if (connected && session) {
        isOffline = false;
        updateOfflineBanners();
        if (pendingQueueCount > 0 && !hasConflict) {
          await flushQueue();
        } else {
          await refresh(true, false);
        }
      } else if (offlineAuthorized) {
        // Estava offline após reabrir sem token em sessionStorage
        if (session) {
          await connectWithSession().catch(() => {});
        } else if (pendingQueueCount > 0 || pendingPublishData) {
          toast(
            'Conexão restabelecida! Faça login para sincronizar as alterações salvas neste dispositivo.',
            'info'
          );
          showLoginModal(true);
        }
      }
    });

    window.addEventListener('offline', () => {
      if (account && account.role === 'unit') {
        isOffline = true;
        updateOfflineBanners();
      }
    });

    // Barra discreta de status no canto inferior esquerdo
    const bar = document.createElement('div');
    bar.id = 'sync-status-bar';
    bar.style.cssText =
      'position:fixed;bottom:12px;left:12px;z-index:40;display:flex;align-items:center;gap:8px;padding:6px 12px;border-radius:20px;background:#0B1D3A;color:white;font:12px Arial,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.3);border:1px solid #1E3D6B;cursor:pointer;user-select:none;';
    bar.title = 'Clique para verificar ou sincronizar agora';
    bar.onclick = async () => {
      if (connected) {
        if (pendingQueueCount > 0 && !hasConflict) {
          toast('Sincronizando alterações pendentes...');
          await flushQueue();
        } else {
          toast('Verificando atualizações no servidor...');
          await refresh(true, false);
        }
      } else if (offlineAuthorized && navigator.onLine !== false) {
        showLoginModal(true);
        toast('Faça login para reconectar e sincronizar com o servidor.', 'info');
      }
    };

    statusEl = document.createElement('span');
    statusEl.textContent = '○ Conectando...';
    bar.appendChild(statusEl);
    document.body.appendChild(bar);

    // Botões do banner de pendências/conflito
    const btnSyncNow = document.getElementById('btn-pwa-sync-now');
    if (btnSyncNow) {
      btnSyncNow.addEventListener('click', () => {
        if (connected) {
          flushQueue();
        } else {
          showLoginModal(true);
          toast('Faça login para sincronizar as alterações pendentes.', 'info');
        }
      });
    }

    const btnPublishPending = document.getElementById('btn-pwa-publish-pending');
    if (btnPublishPending) {
      btnPublishPending.addEventListener('click', confirmPublishPendingCarometro);
    }

    const btnResolveConflict = document.getElementById('btn-pwa-resolve-conflict');
    if (btnResolveConflict) {
      btnResolveConflict.addEventListener('click', resolveConflictsByReloadingServer);
    }

    // Eventos do formulário de login
    const formLogin = document.getElementById('form-shared-login');
    const inputUser = document.getElementById('input-shared-login-user');
    const inputPass = document.getElementById('input-shared-login-pass');
    const btnSubmit = document.getElementById('btn-shared-login-submit');
    const btnSpinner = document.getElementById('btn-login-spinner');
    const btnLabel = document.getElementById('btn-login-label');
    const errContainer = document.getElementById('login-error-container');
    const errText = document.getElementById('login-error-text');
    const btnTogglePass = document.getElementById('btn-toggle-login-pass');
    const iconPassHidden = document.getElementById('icon-pass-hidden');
    const iconPassVisible = document.getElementById('icon-pass-visible');

    if (btnTogglePass && inputPass) {
      btnTogglePass.onclick = () => {
        const isPass = inputPass.type === 'password';
        inputPass.type = isPass ? 'text' : 'password';
        if (iconPassHidden && iconPassVisible) {
          iconPassHidden.classList.toggle('hidden', isPass);
          iconPassVisible.classList.toggle('hidden', !isPass);
        }
      };
    }

    if (formLogin) {
      formLogin.onsubmit = async (e) => {
        e.preventDefault();
        const user = inputUser ? inputUser.value : 'BAGL';
        const pass = inputPass ? inputPass.value : '';

        if (errContainer) errContainer.classList.add('hidden');
        if (btnSpinner) btnSpinner.classList.remove('hidden');
        if (btnLabel) btnLabel.textContent = 'Autenticando...';
        if (btnSubmit) btnSubmit.disabled = true;

        try {
          await login(user, pass);
        } catch (err) {
          if (errContainer && errText) {
            errText.textContent = err.message || 'Erro ao realizar login.';
            errContainer.classList.remove('hidden');
          }
        } finally {
          if (btnSpinner) btnSpinner.classList.add('hidden');
          if (btnLabel) btnLabel.textContent = 'Acessar Cerimonial';
          if (btnSubmit) btnSubmit.disabled = false;
        }
      };
    }

    const btnLogout = document.getElementById('btn-sync-logout');
    if (btnLogout) btnLogout.onclick = logout;

    const btnClear = document.getElementById('btn-clear-shared-carometro');
    if (btnClear) btnClear.onclick = clearCarometro;

    const btnMasterOpen = document.getElementById('cerimonial-master-open');
    if (btnMasterOpen) {
      btnMasterOpen.onclick = () => {
        if (account?.role === 'master' || account?.role === 'manager') {
          window.CerimonialAccounts?.showMaster();
        }
      };
    }

    window.CerimonialAccounts?.init();

    // Fluxo de inicialização: recovery -> sessão online -> fallback offline (janela 6h) -> login
    if (window.location.hash.includes('type=recovery')) {
      showLoginModal(true);
    } else if (session) {
      connectWithSession().catch(() => {});
    } else {
      restoreOfflineSessionIfValid().then((restored) => {
        if (!restored) {
          showLoginModal(true);
          updateStatusBadge('disconnected', '○ Aguardando login');
        }
      });
    }
  }

  window.CerimonialSync = {
    init,
    presence,
    autoPublish,
    publish,
    clearCarometro,
    login,
    logout,
    refresh,
    flushQueue,
    saveManualAuthorities,
    upsertManualAuthority,
    deleteManualAuthority,
    canEditStructure,
    updateAuthority,
    deleteAuthority,
    reorderAuthorities,
    confirmPublishPendingCarometro,
    resolveConflictsByReloadingServer,
    canOperate,
    isConnected: () => connected,
    isOffline: () => isOffline,
    getPendingCount: () => pendingQueueCount,
    hasPendingPublish: () => !!pendingPublishData,
    request,
    account: () => account,
    useRecoveryToken(token) {
      session = token;
    },
    clearRecoveryToken() {
      clearAuth();
    },
    closeLogin() {
      showLoginModal(false);
    }
  };
})();
