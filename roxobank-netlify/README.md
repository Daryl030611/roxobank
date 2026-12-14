# RoxoBank – versão Netlify + Turso (grátis)

Site e API rodam no **Netlify** (Functions), os dados ficam no **Turso** (SQLite online), e o Discord é avisado por **Webhooks**.

## Passo a passo

### 1) Criar o banco no Turso
1. Crie uma conta em https://turso.tech e crie um banco (ex.: `roxobank`).
2. Abra o banco e copie a **URL** (começa com `libsql://`).
3. Gere um **token** de acesso (Create Token / Generate Token) e copie.
As tabelas são criadas sozinhas no primeiro acesso.

### 2) Subir o projeto no GitHub
Crie um repositório e envie estes arquivos (o `netlify.toml` precisa ficar na raiz do repositório). Não envie `node_modules` nem `.env`.

### 3) Publicar no Netlify
1. Netlify → **Add new site → Import an existing project** → escolha o repositório. Ele lê o `netlify.toml` sozinho.
2. Em **Site configuration → Environment variables**, cadastre (veja `.env.example`):
   `JWT_SECRET`, `ADMIN_PASSWORD`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`
   e os webhooks que quiser: `WEBHOOK_URL`, `WH_SOLICITACAO`, `WH_ANALISE`, `WH_NOME_SUJO`, `WH_TOP_MONEY`.
   Opcional: `PUBLIC_URL` (endereço do site) e `REMIND_HOURS` (padrão 12).
3. **Deploys → Trigger deploy → Deploy site** para aplicar as variáveis.

### 4) Usar
- Admin: ID `admin` + a senha de `ADMIN_PASSWORD` (para trocar a senha, mude a variável e faça novo deploy).
- Jogador: cadastra com Nome + ID do Discord, recebe um código de acesso (aparece uma única vez) e cria a senha do banco (4–6 dígitos).

## Webhooks
No Discord: engrenagem do canal → Integrações → Webhooks → Novo Webhook → Copiar URL (um por canal). Webhook vazio = aviso ignorado.

## Rotinas automáticas (Netlify Scheduled Functions)
- `tick` (a cada 5 min): juros de 1%/dia, nome sujo, vencimento e lembretes de Porte/CNH.
- `topmoney` (a cada 20 min): apaga a lista anterior e envia o Top 10. O botão 🏆 do painel ADM força na hora.
Funções agendadas só rodam no deploy de **produção** publicado. Veja os logs em Netlify → Logs → Functions.

## Regras
Senha do banco (após login e após 15 min sem uso; 3 erros = 30 min bloqueado) • Porte/CNH com questionário no site, aprovação no painel e validade de 72 h •
Nome sujo (juros, PIX e cartão bloqueados) • Top Money • Webhook de novos registros.

## Segurança
Hash bcrypt, JWT de 8 h, limite de tentativas guardado no banco, regras de saldo no servidor com transações. Nunca publique o `.env`.
Se uma URL de webhook ou token já foi compartilhada em algum lugar, gere uma nova.

## Limites gratuitos
Netlify e Turso têm cotas no plano grátis (execuções de função, leituras/escritas do banco). Para um servidor pequeno costuma bastar; confira as cotas atuais nos sites deles.
