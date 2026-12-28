# CodeFlow Authenticator — Plano da Fase 1 (Cloudflare, custo zero)

Objetivo: sair do `localStorage` (dados presos a um navegador) para conta com
sincronização entre aparelhos, **sem que o servidor consiga ler os segredos
2FA**. Tudo no plano gratuito da Cloudflare.

## 1. Arquitetura

| Peça | Serviço Cloudflare (grátis) | Papel |
|---|---|---|
| Frontend React (o app atual, já blindado na Fase 0) | **Pages** | Hospeda o build estático com HTTPS |
| Backend | **Pages Functions** (Workers) | Login Google, sessão, GET/PUT do cofre |
| Banco | **D1** (SQLite) | Usuários, identidades, sessões, cofre cifrado |
| E-mail de confirmação (só p/ e-mails fora do Gmail/Workspace) | Email Service (binding `EMAIL`) | Código de 6 dígitos da vinculação |

Limites do gratuito que importam: 100 mil requisições/dia nos Workers e
5 GB no D1 — folga enorme para uso pessoal/familiar/escritório. A
criptografia pesada (PBKDF2 + AES-GCM) continua rodando **no navegador**,
então o limite de CPU do Worker gratuito não é problema: o servidor só
grava e lê texto cifrado.

## 2. Duas senhas, dois papéis (o desenho central)

1. **Login com o Google** = *quem você é*. Identidade, sincronização entre
   aparelhos, painel admin de verdade. Implementado com a skill
   `login-google-seguro` do próprio Carlos
   (https://github.com/norulex-code/login-google-seguro), cujo código de
   referência já é Cloudflare Pages Functions + D1, com testes de segurança.
2. **Senha do cofre** = *destrancar os segredos*. É a senha que o CodeFlow
   já usa hoje: deriva a chave (PBKDF2 100 mil iterações, SHA-256) e
   descriptografa as contas (AES-GCM 256) **no cliente**. Ela nunca é
   enviada ao servidor — nem no login, nem na sincronização.

Consequência: roubar a conta Google (ou uma sessão) **não** entrega os
códigos 2FA; vazar o banco D1 também não. É o modelo do 1Password/Bitwarden:
entrar na conta ≠ destrancar o cofre.

Regras da skill que valem integralmente aqui: ID Token validado no backend
(RS256/JWKS, `aud`, `iss`, `nonce`, expiração), identidade pela claim `sub`
(nunca pelo e-mail vindo do frontend), vinculação sem pré-sequestro, sessão
própria com cookie `__Host-` guardando só o hash no banco (12 h), URL de
redirecionamento exata sem coringas, escritas exigindo `Origin` oficial,
cabeçalhos `no-store`/CSP nas áreas protegidas.

## 3. Schema D1

Base: tabelas da skill (`usuarios`, `identidades`, `sessoes`,
`oauth_estados`, `vinculos_pendentes`, `auditoria`, de
`referencia/schema.sql`). Acréscimo do CodeFlow — o cofre:

```sql
CREATE TABLE cofres (
  usuario_id       INTEGER PRIMARY KEY REFERENCES usuarios(id),
  salt             TEXT NOT NULL,        -- hex, o mesmo formato de hoje
  bloco_cifrado    TEXT NOT NULL,        -- "ivHex:cipherHex" (AES-GCM), formato atual
  versao           INTEGER NOT NULL DEFAULT 1,
  atualizado_em    TEXT NOT NULL         -- ISO 8601 UTC
);

-- Histórico para backup/restauração (guardar as últimas N versões, ex.: 10)
CREATE TABLE cofres_historico (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id       INTEGER NOT NULL REFERENCES usuarios(id),
  versao           INTEGER NOT NULL,
  salt             TEXT NOT NULL,
  bloco_cifrado    TEXT NOT NULL,
  substituido_em   TEXT NOT NULL
);
CREATE INDEX idx_cofres_hist_usuario ON cofres_historico(usuario_id, versao DESC);
```

Notas:
- O servidor guarda **só** salt + bloco cifrado + versão. Não há coluna de
  senha do cofre, nem hash dela: a verificação da senha continua sendo
  "descriptografou, acertou" (AES-GCM autentica).
- Troca de senha do cofre = novo salt (recomendado) + bloco recifrado +
  `versao + 1`, tudo numa escrita só.
- O painel admin passa a ser permissão verificada no servidor (papel na
  tabela `usuarios`), aposentando a comparação de e-mail fixo no frontend.
  Admin **não** consegue ler cofre de ninguém — só gerenciar contas
  (ativar/desativar, desvincular Google).

## 4. Endpoints (Pages Functions, mesma origem)

Autenticação: os da skill, sem mudança —
`GET /api/auth/google/entrar`, `POST /api/auth/google/retorno`,
`POST /api/auth/google/confirmar`, `POST /api/auth/sair`.

Cofre (todos exigem sessão válida; escritas exigem `Origin` oficial):

- `GET /api/cofre` → `{ salt, bloco_cifrado, versao, atualizado_em }`
  ou `404` se o usuário ainda não tem cofre (primeiro acesso).
- `PUT /api/cofre` com `{ salt, bloco_cifrado, versao_base }`:
  - Se `versao_base` = versão atual no banco: grava, `versao + 1`, move a
    versão anterior para `cofres_historico` (podando além de N), responde
    `{ versao }`.
  - Se `versao_base` < versão atual (outro aparelho gravou antes):
    responde `409` com a versão atual. O cliente baixa o bloco novo,
    descriptografa com a senha do cofre, mescla as contas (por `id`) e
    tenta de novo — nunca sobrescreve em silêncio.
  - Criação inicial: `versao_base = 0` e cofre inexistente.
- `GET /api/cofre/historico` → lista de versões (número e data, sem bloco).
- `POST /api/cofre/restaurar` com `{ versao }` → promove uma versão do
  histórico a atual (gerando nova versão, sem apagar o histórico).

No frontend, a mudança é cirúrgica: `services/storageService.ts` troca o
"backend simulado" em `localStorage` por chamadas a esses endpoints.
`cryptoService.ts` e `totpService.ts` **não mudam** — o formato do bloco
cifrado já é o que o servidor vai guardar.

## 5. Migração dos dados atuais (localStorage → nuvem)

1. Usuário entra com o Google (primeira vez: vinculação conforme a skill).
2. App detecta cofre local existente (`totp-users` no `localStorage`) e
   cofre na nuvem inexistente (`GET /api/cofre` → 404).
3. Pede a senha do cofre, valida descriptografando localmente e faz
   `PUT /api/cofre` com o **mesmo salt e mesmo bloco** — nenhuma
   recifragem, nenhuma senha nova para decorar.
4. Confirmado o upload, o app passa a sincronizar e mantém o
   `localStorage` só como cache offline de leitura.
5. Se já existir cofre na nuvem e também local (dois aparelhos antigos),
   o app mostra os dois (data/quantidade de contas) e deixa o usuário
   escolher mesclar ou ficar com um — decisão explícita, nunca automática.

O backup JSON exportado hoje (criptografado, `{email, salt,
encryptedAccounts}`) continua restaurável: a restauração vira "importar
para a conta logada" com a mesma validação de senha.

## 6. Domínio próprio (obrigatório para o login Google)

A skill exige URL de redirecionamento **exata** no cliente OAuth — nada de
`*.pages.dev`. Portanto, produção precisa de domínio próprio apontado para
o Pages. **Decidido por Carlos em 29/12/2026: `codeflow.fcmadvocacia.com`** (subdomínio do escritório), e o cadastro
no Google Cloud fica só com
`https://codeflow.fcmadvocacia.com/api/auth/google/retorno`. Preview/homologação sem login
configurado, conforme a skill.

## 7. Ordem de implantação segura (a da skill)

1. Implementar backend + endpoints com testes (os da skill + testes do
   cofre: conflito de versão, histórico, restauração, sessão expirada).
2. Publicar no Pages com **`AUTH_MODO` desligado** (login Google responde
   503; nada muda para quem usa hoje).
3. Configurar `GOOGLE_CLIENT_ID` e `AUTH_ORIGEM` em produção; cadastrar a
   URL exata no Google Cloud e verificar que variações são recusadas
   (`redirect_uri_mismatch`).
4. **Com aprovação explícita do Carlos**: ligar `AUTH_MODO=google`.
5. Conferir em produção: área protegida redireciona ao login, API sem
   sessão responde 401, primeiro login vincula a conta (auditoria), cofre
   sobe e desce entre dois aparelhos, conflito de versão gera 409.
6. Só então aposentar o caminho `localStorage` como fonte principal
   (mantendo cache offline e exportação de backup).

## 8. O que depende do Carlos (manual, ninguém faz por ele)

1. **Conta Cloudflare** (grátis) e acesso para conectar o repositório ao
   Pages e criar o banco D1.
2. **Domínio**: `codeflow.fcmadvocacia.com` (decidido 29/12/2026) — apontar o DNS do subdomínio para o Pages
   o DNS para a Cloudflare.
3. **Cliente OAuth no Google Cloud Console**: criar o projeto/cliente,
   cadastrar a URL exata de retorno e fornecer o `GOOGLE_CLIENT_ID`
   (não é segredo; nenhum client secret é necessário neste fluxo).
4. Aprovar a virada do `AUTH_MODO` quando os testes passarem.

Nenhum segredo entra no repositório: variáveis no painel da Cloudflare,
`.dev.vars` local fora do Git (a skill já exclui no `.gitignore`).
