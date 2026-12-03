/* Temporary ceremony storage. No credentials or permanent photo archive.
 * Integration must supply a server-validated account/unit scope.
 */
window.CerimonialOffline = (() => {
  const DB = 'cerimonial-offline-v1';
  function open() {
    return new Promise((resolve,reject) => {
      const req = indexedDB.open(DB,1);
      req.onupgradeneeded = () => req.result.createObjectStore('ceremonies',{keyPath:'scope'});
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function validate(scope) {
    if (typeof scope !== 'string' || !scope.trim()) throw new Error('Escopo de conta obrigatório');
  }
  async function transaction(scope,mode,operation) {
    validate(scope);
    const db = await open();
    try {
      return await new Promise((resolve,reject) => {
        const tx = db.transaction('ceremonies',mode);
        let result;
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('Falha no armazenamento local'));
        const req = operation(tx.objectStore('ceremonies'));
        req.onsuccess = () => { result = req.result; };
      });
    } finally { db.close(); }
  }
  return Object.freeze({
    read: scope => transaction(scope,'readonly',store => store.get(scope)),
    save: (scope, snapshot) => {
      validate(scope);
      if (!snapshot || !Array.isArray(snapshot.items) || !Array.isArray(snapshot.pending)) throw new Error('Cerimônia inválida');
      return transaction(scope,'readwrite',store => store.put({
        scope, items:snapshot.items, name:String(snapshot.name || ''),
        structureVersion:snapshot.structureVersion ?? null,
        version:snapshot.version ?? null, pending:snapshot.pending,
        savedAt:Date.now()
      }));
    },
    remove: scope => transaction(scope,'readwrite',store => store.delete(scope))
  });
})();
