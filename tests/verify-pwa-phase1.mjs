import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(process.cwd());

function fileExists(relPath) {
  const clean = relPath.split('?')[0].replace(/^\.\//, '');
  return fs.existsSync(path.join(ROOT, clean));
}

// 1. Validar manifest.webmanifest
const manifestPath = path.join(ROOT, 'manifest.webmanifest');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.display, 'standalone', 'manifest.display deve ser standalone');
assert.equal(manifest.start_url, './index.html', 'start_url deve ser relativo');
assert.equal(manifest.scope, './', 'scope deve ser relativo');
assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3, 'manifest deve ter >= 3 ícones');
for (const icon of manifest.icons) {
  assert.ok(fileExists(icon.src), `Ícone do manifest ausente: ${icon.src}`);
}

// 2. Validar sw.js e STATIC_ASSETS
const swSource = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const arrayMatch = swSource.match(/const\s+STATIC_ASSETS\s*=\s*\[([\s\S]*?)\];/);
assert.ok(arrayMatch, 'STATIC_ASSETS não encontrado em sw.js');
const assets = [...arrayMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
assert.ok(assets.length >= 25, `Lista de STATIC_ASSETS muito curta (${assets.length})`);

for (const asset of assets) {
  assert.ok(!asset.startsWith('http'), `URL externa proibida no SW: ${asset}`);
  assert.ok(fileExists(asset), `Recurso listado no sw.js não existe no disco: ${asset}`);
}
assert.ok(assets.includes('./assets/libs/pdf.worker.min.js'), 'pdf.worker.min.js obrigatório no SW');
assert.ok(assets.includes('./js/modules/offline.js'), 'offline.js obrigatório no SW');
assert.ok(!swSource.includes('supabase.co'), 'sw.js não deve referenciar/cachear Supabase');

// 3. Validar scripts locais de index.html estão todos no STATIC_ASSETS
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const localScripts = [...html.matchAll(/<script\s+src="([^"]+)"/g)]
  .map((m) => m[1])
  .filter((src) => !src.startsWith('http'));
for (const src of localScripts) {
  const normalized = `./${src.replace(/^\.\//, '')}`;
  assert.ok(fileExists(src), `Script ausente no disco: ${src}`);
  assert.ok(assets.includes(normalized), `Script local de index.html não está no sw.js: ${normalized}`);
}

// 4. Garantir que arquivos iniciais não contêm dados pessoais
const initialData = fs.readFileSync(path.join(ROOT, 'data/initial-data.js'), 'utf8');
assert.ok(initialData.includes('window.INITIAL_DATA = [];'), 'initial-data.js deve iniciar vazio');
const defaultJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/default-carometro.json'), 'utf8'));
assert.deepEqual(defaultJson, [], 'default-carometro.json deve estar vazio');

console.log(`OK: Fase 1 validada (${assets.length} assets estáticos verificados, manifest e scripts consistentes).`);
