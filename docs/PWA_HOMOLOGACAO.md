# Cerimonial BAGL — Arquitetura PWA Offline, Segurança e Roteiro de Homologação

**Branch:** `desenvolvimento-pwa`  
**Produção (`main`):** preservada intacta (nenhuma alteração publicada em produção).

---

## 1. Arquitetura Implementada

### 1.1 Service Worker (`sw.js`) e Manifest (`manifest.webmanifest`)
- **Cache estático versionado (`cerimonial-bagl-static-v2-20261203`):** armazena exclusivamente recursos estáticos da aplicação (HTML, CSS, fontes `.woff2`, imagens da interface, `tailwind.min.js`, `pdf.min.js`, `pdf.worker.min.js` e scripts JS).
- **Pré-cache atômico com rollback:** se qualquer recurso falhar no `install`, o cache parcial é descartado e a versão anterior permanece íntegra.
- **Consistência de versão:** navegação (`./` e `./index.html`) e assets estáticos são servidos do mesmo cache versionado; novas versões ficam em estado `waiting` e só assumem após confirmação explícita do operador ("Atualizar Agora").
- **Privacidade:** nenhuma resposta da API do Supabase, token, dado pessoal ou fotografia de cerimônia entra no cache HTTP do Service Worker.

### 1.2 Armazenamento Local Isolado (`js/modules/offline.js`)
- **IndexedDB (`cerimonial-offline-v2`):** 3 object stores separados:
  - `ceremonies`: snapshot temporário da cerimônia ativa (autoridades, fotos extraídas do PDF, avulsos locais `manualItems`, e eventual `pendingPublish`), isolado por escopo canônico de unidade (`unit:<LOGIN>:<EMAIL>`). Perfis administrativos (`master`/`manager`) são bloqueados de gravar cerimônia local.
  - `queue`: fila persistente de operações pendentes (`presence_set`) com `operationId` único, estado desejado explícito (`present: true|false`), `baseVersion`, `baseStructureVersion` e coalescência por autoridade.
  - `session_meta`: controle de janela de **6 horas de inatividade** (sem armazenar senha nem segredos).
- **Retenção temporária de fotos:** não cria banco permanente de fotografias; fotos pertencem apenas à cerimônia ativa e são substituídas/limpas ao encerrar ou importar novo carômetro (com expurgo automático após 7 dias se não houver pendências).

### 1.3 Operação Offline, Avulsos e Sincronização (`js/modules/sync.js`, `js/app.js`)
- **Login e timeout de 6 horas:** login normal online; atividade do operador renova a janela de 6h; após 6h sem uso, desloga automaticamente e exige login e senha novamente.
- **Importação de PDF offline:** usa `pdf.min.js` e `pdf.worker.min.js` locais. Quando offline, grava a cerimônia localmente e marca publicação como pendente (nunca publica automaticamente sem confirmação explícita do operador quando a internet voltar).
- **Autoridades Avulsas:** botão **"+ Adicionar Avulso"** insere a autoridade ao final da lista com **borda laranja** e alça **⋮⋮ Arrastar** (mouse e toque) para reposicionar na precedência, atualizando a Nominata automaticamente e preservando o avulso durante sincronizações de presenças.
- **Sincronização segura e conflitos:** ao reconectar, verifica `structure_version` no servidor antes de enviar a fila. Se outro operador publicou outro PDF enquanto este dispositivo estava offline, trava o envio e exibe alerta de conflito para decisão do operador.

---

## 2. Limitações Explícitas Documentadas
1. **Backend intocado (Opção A acordada):** autoridades adicionadas via **"+ Adicionar Avulso"** ficam salvas localmente no dispositivo onde foram cadastradas (e entram na Nominata daquele aparelho), mas não são replicadas para outros aparelhos pois a API atual do Supabase (`cerimonial-multi`) não possui endpoint para inclusão/edição individual sem substituir o carômetro inteiro.
2. **Identificador de escopo local:** utiliza `login + email` retornados por `whoami` até eventual inclusão de `unit_id`/`event_id` na resposta da RPC.
3. **Primeiro acesso offline:** é obrigatório ter feito pelo menos um acesso online (para pré-cache do PWA e autenticação inicial da unidade).

---

## 3. Roteiro de Homologação Manual (Desktop, Android e Tablet)

Executar em servidor local (`http://localhost:8081`) ou ambiente de homologação HTTPS antes de qualquer merge para `main`:

1. **Instalação PWA:** abrir no Chrome/Edge (Windows) e Chrome (Android) → clicar em **Instalar App** → confirmar abertura em janela standalone.
2. **Login online e preparação:** autenticar com `BAGL` → confirmar carregamento do carômetro e fotos.
3. **Operação offline (modo avião / DevTools Offline):**
   - Marcar e desmarcar presenças → verificar aviso de pendência e selo `Local` nos cartões.
   - Clicar em **+ Adicionar Avulso** → confirmar entrada no final da lista com **borda laranja** → arrastar pela alça **⋮⋮ Arrastar** para outra posição → abrir **Documento da Nominata** e confirmar a nova ordem.
   - Importar um PDF de carômetro **sem internet** → conferir extração de texto e fotos → confirmar gravação local → confirmar aviso de **"Publicar Carômetro Pendente"**.
   - Fechar e reabrir o app offline (dentro de 6h) → confirmar recuperação da cerimônia e da fila.
4. **Retorno da conexão:**
   - Religar internet → confirmar sincronização automática das presenças sem duplicação.
   - Confirmar que PDF importado offline só publica após clique explícito em **"Publicar Carômetro Pendente"**.
5. **Conflito entre operadores:**
   - Operador A fica offline e marca presenças; Operador B publica novo PDF online → Operador A reconecta → confirmar alerta de **Conflito detectado** sem sobrescrever o carômetro novo.
6. **Isolamento e segurança:**
   - Fazer logout de `BAGL` e login com `BABR` → confirmar que nenhum dado ou foto de `BAGL` aparece para `BABR`.
   - Validar que `main` / produção (`https://amaldydaniel.github.io/Cerimonial-BAGL/`) permanece intacta.
