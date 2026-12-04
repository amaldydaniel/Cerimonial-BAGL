/**
 * Cerimonial BAGL — Camada de Armazenamento Local Temporário, Isolamento por Unidade,
 * Fila Persistente Idempotente e Controle de Inatividade (6 horas).
 *
 * Princípios de segurança e negócio:
 * - NÃO cria acervo permanente de fotografias: armazena fotos apenas pelo período da cerimônia ativa.
 * - NÃO armazena senhas, segredos ou chaves privadas.
 * - Isola estritamente todos os registros por escopo de conta/unidade (ex: unit:BAGL:email).
 * - Recusa armazenar cerimônias para perfis administrativos (master/manager).
 * - Mantém fila persistente de operações pendentes com estado desejado explícito e operationId único.
 * - Aplica expiração de sessão local após 6 horas de inatividade.
 */
window.CerimonialOffline = (function () {
  const DB_NAME = 'cerimonial-offline-v2';
  const DB_VERSION = 1;
  const STORE_CEREMONIES = 'ceremonies';
  const STORE_QUEUE = 'queue';
  const STORE_SESSION = 'session_meta';

  const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000; // 6 horas sem uso
  const CEREMONY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias de retenção máxima temporária

  function generateId(prefix = 'op') {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID()}`;
    }
    const rand = Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
  }

  /**
   * Constrói escopo canônico e obrigatório a partir da conta validada pelo servidor.
   * Apenas contas de unidade (role === 'unit') podem ter cerimônia local.
   */
  function buildScope(account) {
    if (!account || typeof account !== 'object') {
      throw new Error('Conta autenticada obrigatória para acesso offline.');
    }
    const role = String(account.role || '').trim().toLowerCase();
    if (role !== 'unit') {
      throw new Error('Armazenamento local de cerimônia é permitido apenas para contas de unidade.');
    }
    const login = String(account.login || '').trim().toUpperCase();
    const email = String(account.email || '').trim().toLowerCase();
    const stableUnitId = account.unit_id || account.event_id || '';
    if (!login) {
      throw new Error('Identificador da unidade ausente na conta.');
    }
    return stableUnitId
      ? `unit:${login}:${String(stableUnitId).trim()}`
      : `unit:${login}:${email || 'default'}`;
  }

  function assertScope(scope) {
    if (typeof scope !== 'string' || !scope.startsWith('unit:') || scope.length < 7) {
      throw new Error('Escopo de unidade inválido.');
    }
  }

  function sanitizeAccount(account) {
    if (!account || typeof account !== 'object') return null;
    return {
      login: String(account.login || '').trim().toUpperCase(),
      name: String(account.name || '').trim(),
      role: String(account.role || '').trim().toLowerCase(),
      email: String(account.email || '').trim().toLowerCase(),
      unit_id: account.unit_id || null,
      event_id: account.event_id || null
    };
  }

  function isQuotaError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    return (
      name === 'QuotaExceededError' ||
      name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      /quota/i.test(msg)
    );
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB indisponível neste dispositivo.'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_CEREMONIES)) {
          db.createObjectStore(STORE_CEREMONIES, { keyPath: 'scope' });
        }
        if (!db.objectStoreNames.contains(STORE_QUEUE)) {
          const qStore = db.createObjectStore(STORE_QUEUE, { keyPath: 'operationId' });
          qStore.createIndex('by_scope', 'scope', { unique: false });
          qStore.createIndex('by_createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_SESSION)) {
          db.createObjectStore(STORE_SESSION, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Falha ao abrir IndexedDB offline.'));
    });
  }

  async function withStore(storeNames, mode, fn) {
    const db = await openDB();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        let output;
        tx.oncomplete = () => resolve(output);
        tx.onerror = () => {
          const err = tx.error || new Error('Erro na transação de armazenamento local.');
          if (isQuotaError(err)) {
            const qErr = new Error('Espaço insuficiente no dispositivo para salvar os dados da cerimônia.');
            qErr.code = 'QUOTA_EXCEEDED';
            reject(qErr);
            return;
          }
          reject(err);
        };
        tx.onabort = () => {
          const err = tx.error || new Error('Transação de armazenamento local abortada.');
          if (isQuotaError(err)) {
            const qErr = new Error('Espaço insuficiente no dispositivo para salvar os dados da cerimônia.');
            qErr.code = 'QUOTA_EXCEEDED';
            reject(qErr);
            return;
          }
          reject(err);
        };

        try {
          const maybePromise = fn(tx, (val) => {
            output = val;
          });
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then((val) => {
              if (typeof val !== 'undefined') output = val;
            }).catch((err) => {
              try { tx.abort(); } catch (_) {}
              reject(err);
            });
          }
        } catch (syncErr) {
          try { tx.abort(); } catch (_) {}
          reject(syncErr);
        }
      });
    } finally {
      db.close();
    }
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // =========================================================================
  // 1. CONTROLE DE SESSÃO LOCAL & INATIVIDADE DE 6 HORAS
  // =========================================================================

  async function saveActiveSession(account, now = Date.now()) {
    const clean = sanitizeAccount(account);
    if (!clean || !clean.login) throw new Error('Conta inválida para sessão local.');
    const scope = clean.role === 'unit' ? buildScope(clean) : `admin:${clean.login}`;
    const record = {
      key: 'active_session',
      scope,
      account: clean,
      lastActivityAt: now,
      expiresAt: now + INACTIVITY_TIMEOUT_MS
    };
    await withStore([STORE_SESSION], 'readwrite', (tx) => {
      tx.objectStore(STORE_SESSION).put(record);
    });
    return record;
  }

  async function touchActivity(now = Date.now()) {
    return withStore([STORE_SESSION], 'readwrite', async (tx, setOut) => {
      const store = tx.objectStore(STORE_SESSION);
      const current = await reqToPromise(store.get('active_session'));
      if (!current) {
        setOut(null);
        return;
      }
      if (now >= current.expiresAt) {
        store.delete('active_session');
        setOut(null);
        return;
      }
      current.lastActivityAt = now;
      current.expiresAt = now + INACTIVITY_TIMEOUT_MS;
      store.put(current);
      setOut(current);
    });
  }

  async function getActiveSession(now = Date.now()) {
    return withStore([STORE_SESSION], 'readwrite', async (tx, setOut) => {
      const store = tx.objectStore(STORE_SESSION);
      const current = await reqToPromise(store.get('active_session'));
      if (!current) {
        setOut(null);
        return;
      }
      if (now >= current.expiresAt) {
        store.delete('active_session');
        setOut(null);
        return;
      }
      setOut(current);
    });
  }

  async function clearActiveSession() {
    await withStore([STORE_SESSION], 'readwrite', (tx) => {
      tx.objectStore(STORE_SESSION).delete('active_session');
    });
  }

  // =========================================================================
  // 2. CERIMÔNIA ATIVA (SNAPSHOT TEMPORÁRIO ISOLADO POR UNIDADE)
  // =========================================================================

  async function readCeremony(scope) {
    assertScope(scope);
    return withStore([STORE_CEREMONIES], 'readonly', async (tx, setOut) => {
      const rec = await reqToPromise(tx.objectStore(STORE_CEREMONIES).get(scope));
      setOut(rec || null);
    });
  }

  async function saveCeremony(scope, snapshot, now = Date.now()) {
    assertScope(scope);
    if (!snapshot || !Array.isArray(snapshot.items)) {
      throw new Error('Snapshot de cerimônia inválido.');
    }
    const existing = await readCeremony(scope);
    const ceremonyId =
      snapshot.ceremonyId ||
      (existing && existing.ceremonyId) ||
      generateId('cer');

    const record = {
      scope,
      ceremonyId,
      account: sanitizeAccount(snapshot.account || (existing && existing.account) || null),
      eventName: String(snapshot.eventName || (existing && existing.eventName) || 'EVENTO CERIMONIAL').trim(),
      sourcePdfName: String(
        snapshot.sourcePdfName !== undefined
          ? snapshot.sourcePdfName
          : (existing && existing.sourcePdfName) || ''
      ).trim(),
      serverVersion:
        snapshot.serverVersion !== undefined && snapshot.serverVersion !== null
          ? String(snapshot.serverVersion)
          : existing
          ? existing.serverVersion
          : null,
      structureVersion:
        snapshot.structureVersion !== undefined && snapshot.structureVersion !== null
          ? String(snapshot.structureVersion)
          : existing
          ? existing.structureVersion
          : null,
      items: snapshot.items,
      manualItems: Array.isArray(snapshot.manualItems)
        ? snapshot.manualItems
        : (existing && Array.isArray(existing.manualItems) ? existing.manualItems : []),
      pendingPublish:
        snapshot.pendingPublish !== undefined
          ? snapshot.pendingPublish
          : existing
          ? existing.pendingPublish || null
          : null,
      savedAt: now,
      expiresAt: now + CEREMONY_RETENTION_MS
    };

    await withStore([STORE_CEREMONIES], 'readwrite', (tx) => {
      tx.objectStore(STORE_CEREMONIES).put(record);
    });
    return record;
  }

  async function saveManualItems(scope, manualItems, now = Date.now()) {
    assertScope(scope);
    const existing = await readCeremony(scope);
    if (!existing) {
      return saveCeremony(scope, { items: [], manualItems: Array.isArray(manualItems) ? manualItems : [] }, now);
    }
    return saveCeremony(
      scope,
      {
        ...existing,
        manualItems: Array.isArray(manualItems) ? manualItems : []
      },
      now
    );
  }

  async function clearCeremony(scope, options = {}) {
    assertScope(scope);
    const pending = await listQueue(scope);
    if (pending.length > 0 && !options.force) {
      const err = new Error(
        `Existem ${pending.length} operação(ões) pendente(s) de sincronização. Sincronize ou confirme o descarte antes de limpar.`
      );
      err.code = 'PENDING_OPERATIONS_EXIST';
      err.pendingCount = pending.length;
      throw err;
    }
    await withStore([STORE_CEREMONIES, STORE_QUEUE], 'readwrite', async (tx) => {
      tx.objectStore(STORE_CEREMONIES).delete(scope);
      const qStore = tx.objectStore(STORE_QUEUE);
      const idx = qStore.index('by_scope');
      const ops = await reqToPromise(idx.getAll(scope));
      for (const op of ops) {
        qStore.delete(op.operationId);
      }
    });
    return true;
  }

  async function purgeExpiredCeremonies(now = Date.now()) {
    return withStore([STORE_CEREMONIES, STORE_QUEUE], 'readwrite', async (tx, setOut) => {
      const cStore = tx.objectStore(STORE_CEREMONIES);
      const qStore = tx.objectStore(STORE_QUEUE);
      const qIndex = qStore.index('by_scope');
      const all = await reqToPromise(cStore.getAll());
      let removed = 0;
      for (const cer of all) {
        if (cer.expiresAt && now >= cer.expiresAt) {
          const ops = await reqToPromise(qIndex.getAll(cer.scope));
          // Nunca descarta silenciosamente se houver operações pendentes ou publicação pendente
          if (ops.length === 0 && !cer.pendingPublish) {
            cStore.delete(cer.scope);
            removed++;
          }
        }
      }
      setOut(removed);
    });
  }

  // =========================================================================
  // 3. FILA PERSISTENTE DE OPERAÇÕES PENDENTES (IDEMPOTENTE)
  // =========================================================================

  async function listQueue(scope) {
    assertScope(scope);
    return withStore([STORE_QUEUE], 'readonly', async (tx, setOut) => {
      const idx = tx.objectStore(STORE_QUEUE).index('by_scope');
      const all = (await reqToPromise(idx.getAll(scope))) || [];
      all.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      setOut(all);
    });
  }

  /**
   * Enfileira uma operação de presença com estado desejado explícito (present: true|false).
   * Se já existir operação pendente/falha para a mesma autoridade na mesma cerimônia,
   * consolida mantendo o último estado desejado para evitar duplicações desnecessárias.
   */
  async function enqueuePresence(scope, params, now = Date.now()) {
    assertScope(scope);
    if (!params || !params.entityId || typeof params.present !== 'boolean') {
      throw new Error('Operação de presença inválida: entityId e present (boolean) são obrigatórios.');
    }

    const entityId = String(params.entityId).trim();
    const ceremonyId = String(params.ceremonyId || '').trim();

    return withStore([STORE_QUEUE], 'readwrite', async (tx, setOut) => {
      const store = tx.objectStore(STORE_QUEUE);
      const idx = store.index('by_scope');
      const existingOps = (await reqToPromise(idx.getAll(scope))) || [];

      // Coalesce: remove operação anterior ainda não enviada para a mesma autoridade
      for (const old of existingOps) {
        if (
          old.type === 'presence_set' &&
          old.entityId === entityId &&
          old.ceremonyId === ceremonyId &&
          (old.status === 'pending' || old.status === 'failed')
        ) {
          store.delete(old.operationId);
        }
      }

      const op = {
        operationId: generateId('pres'),
        scope,
        ceremonyId,
        entityId,
        type: 'presence_set',
        payload: {
          present: params.present,
          checkedTime: params.present ? (params.checkedTime || null) : null
        },
        baseVersion: params.baseVersion !== undefined && params.baseVersion !== null ? String(params.baseVersion) : null,
        baseStructureVersion:
          params.baseStructureVersion !== undefined && params.baseStructureVersion !== null
            ? String(params.baseStructureVersion)
            : null,
        createdAt: now,
        updatedAt: now,
        status: 'pending',
        retryCount: 0,
        lastError: null
      };

      store.put(op);
      setOut(op);
    });
  }

  async function enqueueManualUpsert(scope, params, now = Date.now()) {
    assertScope(scope);
    if (!params || !params.item || !params.item.id) {
      throw new Error('Operação de autoridade avulsa inválida.');
    }
    const entityId = String(params.item.id).trim();
    const ceremonyId = String(params.ceremonyId || '').trim();

    return withStore([STORE_QUEUE], 'readwrite', async (tx, setOut) => {
      const store = tx.objectStore(STORE_QUEUE);
      const existingOps = (await reqToPromise(store.index('by_scope').getAll(scope))) || [];

      for (const old of existingOps) {
        if (
          old.entityId === entityId &&
          (old.type === 'manual_upsert' || old.type === 'manual_delete') &&
          (old.status === 'pending' || old.status === 'failed')
        ) {
          store.delete(old.operationId);
        }
      }

      const op = {
        operationId: generateId('mup'),
        scope,
        ceremonyId,
        entityId,
        type: 'manual_upsert',
        payload: { item: params.item },
        baseVersion: params.baseVersion !== undefined && params.baseVersion !== null ? String(params.baseVersion) : null,
        baseStructureVersion:
          params.baseStructureVersion !== undefined && params.baseStructureVersion !== null
            ? String(params.baseStructureVersion)
            : null,
        createdAt: now,
        updatedAt: now,
        status: 'pending',
        retryCount: 0,
        lastError: null
      };
      store.put(op);
      setOut(op);
    });
  }

  async function enqueueManualDelete(scope, params, now = Date.now()) {
    assertScope(scope);
    if (!params || !params.entityId) {
      throw new Error('ID obrigatório para exclusão de autoridade avulsa.');
    }
    const entityId = String(params.entityId).trim();
    const ceremonyId = String(params.ceremonyId || '').trim();

    return withStore([STORE_QUEUE], 'readwrite', async (tx, setOut) => {
      const store = tx.objectStore(STORE_QUEUE);
      const existingOps = (await reqToPromise(store.index('by_scope').getAll(scope))) || [];

      for (const old of existingOps) {
        if (
          old.entityId === entityId &&
          (old.type === 'manual_upsert' || old.type === 'presence_set' || old.type === 'manual_delete') &&
          (old.status === 'pending' || old.status === 'failed')
        ) {
          store.delete(old.operationId);
        }
      }

      const op = {
        operationId: generateId('mdel'),
        scope,
        ceremonyId,
        entityId,
        type: 'manual_delete',
        payload: {},
        baseVersion: params.baseVersion !== undefined && params.baseVersion !== null ? String(params.baseVersion) : null,
        baseStructureVersion:
          params.baseStructureVersion !== undefined && params.baseStructureVersion !== null
            ? String(params.baseStructureVersion)
            : null,
        createdAt: now,
        updatedAt: now,
        status: 'pending',
        retryCount: 0,
        lastError: null
      };
      store.put(op);
      setOut(op);
    });
  }

  async function updateQueueOperation(operationId, patch, now = Date.now()) {
    if (!operationId) return null;
    return withStore([STORE_QUEUE], 'readwrite', async (tx, setOut) => {
      const store = tx.objectStore(STORE_QUEUE);
      const current = await reqToPromise(store.get(operationId));
      if (!current) {
        setOut(null);
        return;
      }
      const updated = { ...current, ...patch, updatedAt: now };
      store.put(updated);
      setOut(updated);
    });
  }

  async function removeQueueOperation(operationId) {
    if (!operationId) return false;
    await withStore([STORE_QUEUE], 'readwrite', (tx) => {
      tx.objectStore(STORE_QUEUE).delete(operationId);
    });
    return true;
  }

  async function clearQueue(scope) {
    assertScope(scope);
    await withStore([STORE_QUEUE], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_QUEUE);
      const ops = (await reqToPromise(store.index('by_scope').getAll(scope))) || [];
      for (const op of ops) {
        store.delete(op.operationId);
      }
    });
    return true;
  }

  /**
   * Estima uso de armazenamento do dispositivo quando suportado pelo navegador
   */
  async function getStorageEstimate() {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
      try {
        const est = await navigator.storage.estimate();
        const usage = Number(est.usage || 0);
        const quota = Number(est.quota || 0);
        return {
          usage,
          quota,
          percentUsed: quota > 0 ? Math.round((usage / quota) * 100) : 0,
          lowSpace: quota > 0 ? usage / quota >= 0.85 : false
        };
      } catch (_) {}
    }
    return { usage: 0, quota: 0, percentUsed: 0, lowSpace: false };
  }

  return Object.freeze({
    INACTIVITY_TIMEOUT_MS,
    CEREMONY_RETENTION_MS,
    buildScope,
    saveActiveSession,
    touchActivity,
    getActiveSession,
    clearActiveSession,
    readCeremony,
    saveCeremony,
    saveManualItems,
    clearCeremony,
    purgeExpiredCeremonies,
    listQueue,
    enqueuePresence,
    enqueueManualUpsert,
    enqueueManualDelete,
    updateQueueOperation,
    removeQueueOperation,
    clearQueue,
    getStorageEstimate
  });
})();
