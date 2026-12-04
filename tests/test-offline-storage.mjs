import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// Mock minimalista e fiel de IndexedDB em memória para testar offline.js em Node
function createMockIndexedDB() {
  const databases = new Map();

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        executor(req);
      } catch (err) {
        req.error = err;
        if (req.onerror) req.onerror({ target: req });
      }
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
          objectStoreNames: {
            contains: (s) => dbState.stores.has(s)
          },
          createObjectStore(storeName, opts = {}) {
            const storeDef = { keyPath: opts.keyPath, data: new Map(), indexes: new Map() };
            dbState.stores.set(storeName, storeDef);
            return {
              createIndex(indexName, keyPath) {
                storeDef.indexes.set(indexName, keyPath);
              }
            };
          },
          transaction(storeNames) {
            const tx = { oncomplete: null, onerror: null, onabort: null, error: null, aborted: false };
            tx.abort = () => {
              tx.aborted = true;
              if (tx.onabort) tx.onabort({ target: tx });
            };
            tx.objectStore = (storeName) => {
              const storeDef = dbState.stores.get(storeName);
              if (!storeDef) throw new Error(`Store não encontrada: ${storeName}`);
              return {
                get(key) {
                  return makeReq((r) => {
                    const val = storeDef.data.get(key);
                    r.result = val ? structuredClone(val) : undefined;
                    if (r.onsuccess) r.onsuccess({ target: r });
                  });
                },
                getAll() {
                  return makeReq((r) => {
                    r.result = [...storeDef.data.values()].map((v) => structuredClone(v));
                    if (r.onsuccess) r.onsuccess({ target: r });
                  });
                },
                put(val) {
                  const key = val[storeDef.keyPath];
                  storeDef.data.set(key, structuredClone(val));
                  return makeReq((r) => {
                    r.result = key;
                    if (r.onsuccess) r.onsuccess({ target: r });
                  });
                },
                delete(key) {
                  storeDef.data.delete(key);
                  return makeReq((r) => {
                    r.result = undefined;
                    if (r.onsuccess) r.onsuccess({ target: r });
                  });
                },
                index(indexName) {
                  const idxKeyPath = storeDef.indexes.get(indexName);
                  return {
                    getAll(matchVal) {
                      return makeReq((r) => {
                        const list = [...storeDef.data.values()]
                          .filter((v) => matchVal === undefined || v[idxKeyPath] === matchVal)
                          .map((v) => structuredClone(v));
                        r.result = list;
                        if (r.onsuccess) r.onsuccess({ target: r });
                      });
                    }
                  };
                }
              };
            };
            // Completa a transação após os microtasks das operações
            setTimeout(() => {
              if (!tx.aborted && tx.oncomplete) tx.oncomplete({ target: tx });
            }, 0);
            return tx;
          },
          close() {}
        };

        req.result = db;
        if (needsUpgrade && req.onupgradeneeded) {
          req.onupgradeneeded({ target: req });
        }
        if (req.onsuccess) req.onsuccess({ target: req });
      });
    }
  };
}

const sandbox = {
  window: {},
  indexedDB: createMockIndexedDB(),
  crypto: globalThis.crypto,
  console,
  Date,
  Math,
  Promise,
  Error,
  Array,
  String,
  Number,
  Object,
  setTimeout
};

const code = fs.readFileSync(path.resolve(process.cwd(), 'js/modules/offline.js'), 'utf8');
vm.runInNewContext(code, sandbox);
const Offline = sandbox.window.CerimonialOffline;
assert.ok(Offline, 'CerimonialOffline deve ser exposto em window');

// Teste 1: Bloqueio de perfis administrativos
assert.throws(
  () => Offline.buildScope({ login: 'AMALDY', role: 'master', email: 'm@fab.mil.br' }),
  /apenas para contas de unidade/
);
assert.throws(
  () => Offline.buildScope({ login: 'BAGL-AC', role: 'manager', email: 'g@fab.mil.br' }),
  /apenas para contas de unidade/
);

// Teste 2: Isolamento entre BAGL e BABR
const baglAccount = { login: 'BAGL', name: 'Base Aérea do Galeão', role: 'unit', email: 'bagl@fab.mil.br' };
const babrAccount = { login: 'BABR', name: 'Base Aérea de Brasília', role: 'unit', email: 'babr@fab.mil.br' };
const scopeBagl = Offline.buildScope(baglAccount);
const scopeBabr = Offline.buildScope(babrAccount);
assert.notEqual(scopeBagl, scopeBabr);

await Offline.saveCeremony(scopeBagl, {
  account: baglAccount,
  eventName: 'OMA 2026 BAGL',
  serverVersion: '3',
  structureVersion: '1',
  items: [{ id: 'autoridade-0001', war_name: 'SILVA', present: false, photo: 'data:image/jpeg;base64,AAA' }]
});

const readBabr = await Offline.readCeremony(scopeBabr);
assert.equal(readBabr, null, 'BABR não pode ler cerimônia da BAGL');

const readBagl = await Offline.readCeremony(scopeBagl);
assert.equal(readBagl.eventName, 'OMA 2026 BAGL');
assert.equal(readBagl.items.length, 1);

// Teste 3: Timeout de inatividade de 6 horas
const t0 = 1_700_000_000_000;
await Offline.saveActiveSession(baglAccount, t0);
const almostExpired = await Offline.getActiveSession(t0 + Offline.INACTIVITY_TIMEOUT_MS - 1000);
assert.ok(almostExpired, 'Sessão deve permanecer ativa antes de 6 horas');
assert.equal(almostExpired.account.login, 'BAGL');

// Touch renova a janela por mais 6 horas
await Offline.touchActivity(t0 + 3 * 60 * 60 * 1000);
const afterTouch = await Offline.getActiveSession(t0 + 8 * 60 * 60 * 1000);
assert.ok(afterTouch, 'Atividade deve renovar a janela de 6 horas');

// Após 6h desde o último touch (t0 + 9h), expira e limpa automaticamente
const expired = await Offline.getActiveSession(t0 + 9 * 60 * 60 * 1000 + 1);
assert.equal(expired, null, 'Sessão deve expirar após 6 horas sem uso');

// Teste 4: Fila idempotente com coalescência
await Offline.enqueuePresence(scopeBagl, {
  ceremonyId: readBagl.ceremonyId,
  entityId: 'autoridade-0001',
  present: true,
  checkedTime: '10:05',
  baseVersion: '3',
  baseStructureVersion: '1'
}, t0 + 100);

await Offline.enqueuePresence(scopeBagl, {
  ceremonyId: readBagl.ceremonyId,
  entityId: 'autoridade-0001',
  present: false,
  checkedTime: null,
  baseVersion: '3',
  baseStructureVersion: '1'
}, t0 + 200);

const queueBagl = await Offline.listQueue(scopeBagl);
const queueBabr = await Offline.listQueue(scopeBabr);
assert.equal(queueBagl.length, 1, 'Coalescência deve manter apenas a última intenção por autoridade');
assert.equal(queueBagl[0].payload.present, false);
assert.equal(queueBabr.length, 0, 'Fila da BAGL não pode vazar para BABR');

// Teste 5: Proteção contra descarte silencioso com pendências
await assert.rejects(
  () => Offline.clearCeremony(scopeBagl),
  (err) => err.code === 'PENDING_OPERATIONS_EXIST' && err.pendingCount === 1
);

// Retenção não apaga cerimônia expirada se ainda houver fila pendente
const purgedWithQueue = await Offline.purgeExpiredCeremonies(Date.now() + Offline.CEREMONY_RETENTION_MS + 1000);
assert.equal(purgedWithQueue, 0, 'Cerimônia com pendências nunca pode ser purgada automaticamente');

// Limpeza forçada funciona após confirmação explícita
await Offline.clearCeremony(scopeBagl, { force: true });
assert.equal(await Offline.readCeremony(scopeBagl), null);
assert.equal((await Offline.listQueue(scopeBagl)).length, 0);

console.log('OK: Todos os testes da Fase 2 (isolamento, timeout 6h, fila idempotente, retenção) passaram!');
