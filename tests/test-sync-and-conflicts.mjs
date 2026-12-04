import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// Mock de IndexedDB em memória reutilizado para testar offline.js + sync.js juntos
function createMockIndexedDB() {
  const databases = new Map();
  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try { executor(req); } catch (err) { req.error = err; if (req.onerror) req.onerror({ target: req }); }
    });
    return req;
  }
  return {
    open(name, version) {
      return makeReq((req) => {
        let dbState = databases.get(name);
        const needsUpgrade = !dbState || dbState.version < version;
        if (!dbState) {
          dbState = { version, stores: new Map() };
          databases.set(name, dbState);
        } else {
          dbState.version = version;
        }
        const db = {
          objectStoreNames: { contains: (s) => dbState.stores.has(s) },
          createObjectStore(storeName, opts = {}) {
            const storeDef = { keyPath: opts.keyPath, data: new Map(), indexes: new Map() };
            dbState.stores.set(storeName, storeDef);
            return { createIndex(idx, keyPath) { storeDef.indexes.set(idx, keyPath); } };
          },
          transaction() {
            const tx = { oncomplete: null, onerror: null, onabort: null, error: null, aborted: false };
            tx.abort = () => { tx.aborted = true; if (tx.onabort) tx.onabort({ target: tx }); };
            tx.objectStore = (storeName) => {
              const storeDef = dbState.stores.get(storeName);
              return {
                get: (k) => makeReq((r) => { const v = storeDef.data.get(k); r.result = v ? structuredClone(v) : undefined; if (r.onsuccess) r.onsuccess({ target: r }); }),
                getAll: () => makeReq((r) => { r.result = [...storeDef.data.values()].map((v) => structuredClone(v)); if (r.onsuccess) r.onsuccess({ target: r }); }),
                put: (v) => { const k = v[storeDef.keyPath]; storeDef.data.set(k, structuredClone(v)); return makeReq((r) => { r.result = k; if (r.onsuccess) r.onsuccess({ target: r }); }); },
                delete: (k) => { storeDef.data.delete(k); return makeReq((r) => { r.result = undefined; if (r.onsuccess) r.onsuccess({ target: r }); }); },
                index: (idx) => {
                  const kp = storeDef.indexes.get(idx);
                  return {
                    getAll: (mv) => makeReq((r) => {
                      r.result = [...storeDef.data.values()].filter((v) => mv === undefined || v[kp] === mv).map((v) => structuredClone(v));
                      if (r.onsuccess) r.onsuccess({ target: r });
                    })
                  };
                }
              };
            };
            setTimeout(() => { if (!tx.aborted && tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
            return tx;
          },
          close() {}
        };
        req.result = db;
        if (needsUpgrade && req.onupgradeneeded) req.onupgradeneeded({ target: req });
        if (req.onsuccess) req.onsuccess({ target: req });
      });
    }
  };
}

// Estado simulado do backend Supabase
let serverOnline = true;
let serverVersion = 1;
let serverStructure = 1;
let serverItems = [
  { id: 'autoridade-0001', order: 1, war_name: 'SILVA', full_name: 'JOÃO SILVA', present: false, checkedTime: null },
  { id: 'autoridade-0002', order: 2, war_name: 'SOUZA', full_name: 'MARIA SOUZA', present: false, checkedTime: null }
];
const toggleCalls = [];

function createMockFetch() {
  return async (_url, opts) => {
    if (!serverOnline) {
      throw new TypeError('Failed to fetch');
    }
    const body = JSON.parse(opts.body);
    const ok = (obj) => ({ ok: true, status: 200, json: async () => obj });

    if (body.action === 'login') {
      return ok({
        token: 'tok-bagl-1',
        refresh: 'ref-bagl-1',
        account: { login: 'BAGL', name: 'Base Aérea do Galeão', role: 'unit', email: 'bagl@fab.mil.br' }
      });
    }
    if (body.action === 'whoami') {
      return ok({ login: 'BAGL', name: 'Base Aérea do Galeão', role: 'unit', email: 'bagl@fab.mil.br' });
    }
    if (body.action === 'version') {
      return ok({ version: serverVersion, structure_version: serverStructure, name: 'OMA 2026', unit: 'BAGL' });
    }
    if (body.action === 'read') {
      return ok({
        name: 'OMA 2026',
        version: serverVersion,
        structure_version: serverStructure,
        items: structuredClone(serverItems),
        admin: true,
        unit: 'BAGL'
      });
    }
    if (body.action === 'presences') {
      return ok({
        version: serverVersion,
        structure_version: serverStructure,
        items: serverItems.map((it) => ({ id: it.id, present: it.present, checkedTime: it.checkedTime }))
      });
    }
    if (body.action === 'toggle') {
      toggleCalls.push({ id: body.id, present: body.present });
      const found = serverItems.find((it) => it.id === body.id);
      if (found) {
        found.present = body.present;
        found.checkedTime = body.present ? '10:10' : null;
      }
      serverVersion++;
      return ok({ version: serverVersion });
    }
    if (body.action === 'upload') {
      serverItems = structuredClone(body.items);
      serverVersion++;
      serverStructure++;
      return ok({ count: serverItems.length, version: serverVersion });
    }
    if (body.action === 'upsert_manual') {
      const idx = serverItems.findIndex((it) => it.id === body.item.id);
      if (idx >= 0) serverItems[idx] = structuredClone(body.item);
      else serverItems.push(structuredClone(body.item));
      serverVersion++;
      serverStructure++;
      return ok({ ok: true, id: body.item.id, version: serverVersion, structure_version: serverStructure });
    }
    if (body.action === 'delete_manual') {
      serverItems = serverItems.filter((it) => it.id !== body.id);
      serverVersion++;
      serverStructure++;
      return ok({ ok: true, deleted: true, version: serverVersion, structure_version: serverStructure });
    }
    return { ok: false, status: 400, json: async () => ({ error: 'unknown' }) };
  };
}

// Ambiente DOM/Window simulado
const sessionMap = new Map();
const listeners = new Map();
const sandbox = {
  window: {
    location: { hash: '' },
    addEventListener(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    showToast() {},
    CerimonialNominata: {
      getSortedAuthorities: (arr) => [...arr].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    }
  },
  document: {
    body: { appendChild() {} },
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild() {}, classList: { add() {}, remove() {} } })
  },
  navigator: { onLine: true },
  sessionStorage: {
    getItem: (k) => sessionMap.get(k) || null,
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: (k) => sessionMap.delete(k)
  },
  indexedDB: createMockIndexedDB(),
  fetch: createMockFetch(),
  AbortController,
  crypto: globalThis.crypto,
  confirm: () => true,
  alert: () => {},
  console,
  Date,
  Math,
  Promise,
  Error,
  TypeError,
  Array,
  String,
  Number,
  Object,
  Map,
  Set,
  setTimeout,
  clearTimeout,
  setInterval: () => 1,
  clearInterval: () => {}
};

vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'js/modules/offline.js'), 'utf8'), sandbox);
vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'js/modules/sync.js'), 'utf8'), sandbox);

const Sync = sandbox.window.CerimonialSync;
const appState = { authorities: [], eventName: 'EVENTO', manualCounter: 0, sourcePdfName: '' };
Sync.init(appState, () => {});

// 1. Login online e carga inicial
await Sync.login('BAGL', 'senha-teste');
assert.equal(appState.authorities.length, 2);
assert.equal(Sync.canOperate(), true);

// 2. Adicionar autoridade avulsa local e confirmar que polling/refresh NÃO a apaga
appState.authorities.push({
  id: 'avulso-1',
  order: 3,
  war_name: 'AVULSO',
  full_name: 'CONVIDADO AVULSO',
  present: true,
  isManual: true
});
await Sync.saveManualAuthorities();
await Sync.refresh(true, true);
assert.equal(appState.authorities.length, 3, 'Autoridade avulsa local deve ser preservada após refresh do servidor');
assert.ok(appState.authorities.some((a) => a.id === 'avulso-1' && a.isManual));

// 3. Queda de internet + presença offline + retorno de internet + sincronização
serverOnline = false;
sandbox.navigator.onLine = false;

const okOffline = await Sync.presence(appState.authorities[0]); // autoridade-0001 -> present: true
assert.equal(okOffline, true);
assert.equal(appState.authorities[0].present, true);
assert.equal(Sync.getPendingCount(), 1, 'Deve haver 1 presença pendente na fila');

// Volta da internet -> flushQueue envia toggle idempotente
serverOnline = true;
sandbox.navigator.onLine = true;
const resFlush = await Sync.flushQueue();
assert.equal(resFlush.synced, 1);
assert.equal(resFlush.conflicts, 0);
assert.equal(Sync.getPendingCount(), 0, 'Fila deve zerar após confirmação do servidor');
assert.equal(toggleCalls.length, 1);
assert.deepEqual(toggleCalls[0], { id: 'autoridade-0001', present: true });

// 4. Detecção de conflito estrutural (outro operador subiu PDF novo enquanto offline)
serverOnline = false;
sandbox.navigator.onLine = false;
await Sync.presence(appState.authorities[1]); // autoridade-0002 offline na structure 1
assert.equal(Sync.getPendingCount(), 1);

// Servidor recebeu novo carômetro (structure_version = 2)
serverOnline = true;
sandbox.navigator.onLine = true;
serverStructure = 2;
const conflictRes = await Sync.flushQueue();
assert.equal(conflictRes.synced, 0, 'Não pode aplicar presença da estrutura antiga no carômetro novo');
assert.equal(conflictRes.conflicts, 1, 'Deve sinalizar 1 conflito estrutural');
assert.equal(toggleCalls.length, 1, 'Nenhum toggle extra pode ter sido enviado ao servidor');

// 5. Importação de PDF offline salva localmente sem auto-publicar
serverOnline = false;
sandbox.navigator.onLine = false;
const pdfOfflineRes = await Sync.publish(
  [{ war_name: 'NOVO', full_name: 'NOVO COMANDANTE', photo: 'data:image/jpeg;base64,BBB' }],
  'CERIMÔNIA OFFLINE',
  'carometro.pdf'
);
assert.equal(pdfOfflineRes.offline, true);
assert.equal(Sync.hasPendingPublish(), true, 'PDF offline deve ficar marcado como publicação pendente');
assert.equal(appState.authorities.length, 1);
assert.equal(appState.authorities[0].war_name, 'NOVO');

// 6. Confirmar publicação do PDF pendente e testar sincronização de autoridade avulsa (online + offline)
serverOnline = true;
sandbox.navigator.onLine = true;
await Sync.login('BAGL', 'senha-teste');
await Sync.confirmPublishPendingCarometro();
assert.equal(Sync.hasPendingPublish(), false, 'Publicação pendente deve ser concluída após confirmação');

const avulsoSync = {
  id: 'avulso-sync-1',
  order: 1.5,
  war_name: 'CONVIDADO',
  full_name: 'CONVIDADO SINCRONIZADO',
  present: true,
  isManual: true
};
appState.authorities.push(avulsoSync);
await Sync.upsertManualAuthority(avulsoSync);
assert.ok(serverItems.some((it) => it.id === 'avulso-sync-1'), 'Avulso online deve ser enviado ao servidor');

// Exclusão de avulso offline -> sincroniza ao voltar online
serverOnline = false;
sandbox.navigator.onLine = false;
await Sync.deleteManualAuthority('avulso-sync-1');
assert.equal(Sync.getPendingCount(), 1, 'Exclusão offline de avulso deve entrar na fila');

serverOnline = true;
sandbox.navigator.onLine = true;
await Sync.flushQueue();
assert.ok(!serverItems.some((it) => it.id === 'avulso-sync-1'), 'Avulso excluído offline deve ser removido no servidor ao reconectar');

console.log('OK: Todos os testes de integração (offline, fila, conflito estrutural, avulsos sincronizados e PDF offline) passaram!');
