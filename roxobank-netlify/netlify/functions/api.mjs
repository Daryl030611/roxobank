/* API do RoxoBank (Netlify Function v2) – atende /api/* */
import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import * as C from '../lib/core.mjs';
const { E, q, q1, ex, tx, moveS, cents, checkDid, byDid, overdue, pub } = C;

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const P = p => new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '/?$');
const cl = { auth: 1, gate: 1 }, ad = { auth: 1, admin: 1 }, au = { auth: 1 };
const routes = [];
const route = (m, p, o, h) => routes.push([m, P(p), o, h]);

/* Cadastro e login (nome + ID do Discord; código de acesso gerado no cadastro) */
route('POST', '/register', {}, async c => {
  await C.limit('r:' + c.ip, 10);
  const { user, code } = await C.createUser(c.body.name, checkDid(c.body.discordId));
  return { token: C.sign(user), code, webhook: await C.notifyRegister(user, 'Cadastro pelo site'), user: pub(user) };
});
route('POST', '/login', {}, async c => {
  const did = String(c.body.discordId || '').trim().slice(0, 30);
  await C.limit('l:' + c.ip, 30); await C.limit('d:' + did, 10);
  const u = await q1('SELECT * FROM users WHERE discord_id=?', [did]);
  if (!u || !bcrypt.compareSync(String(c.body.code || ''), u.code_hash)) throw E('ID ou código de acesso inválidos', 401);
  if (u.blocked) throw E('Conta suspensa. Procure a administração.', 403);
  await ex('UPDATE users SET unlocked_until=0 WHERE id=?', [u.id]); // novo login → pede a senha do banco
  return { token: C.sign(u), user: pub(u) };
});

/* Senha numérica do banco */
route('POST', '/pin/set', au, async c => {
  if (c.u.role !== 'client') throw E('Acesso restrito a clientes', 403);
  if (c.u.pin_hash) throw E('A senha já foi definida. Peça o reset à administração.', 409);
  const pin = String(c.body.pin || ''); if (!/^\d{4,6}$/.test(pin)) throw E('A senha deve ter de 4 a 6 números');
  await ex('UPDATE users SET pin_hash=?,unlocked_until=? WHERE id=?', [bcrypt.hashSync(pin, 10), Date.now() + C.IDLE, c.u.id]); return { ok: true };
});
route('POST', '/pin/verify', au, async c => {
  const u = c.u, now = Date.now();
  if (u.role !== 'client') throw E('Acesso restrito a clientes', 403);
  if (u.pin_locked_until > now) throw E(`Conta bancária bloqueada até ${C.hhmm(u.pin_locked_until)}.`, 423);
  if (!u.pin_hash) throw E('Crie a senha do banco primeiro.', 409);
  if (bcrypt.compareSync(String(c.body.pin || ''), u.pin_hash)) { await ex('UPDATE users SET pin_fails=0,unlocked_until=? WHERE id=?', [now + C.IDLE, u.id]); return { ok: true }; }
  const f = u.pin_fails + 1;
  if (f >= 3) { await ex('UPDATE users SET pin_fails=0,pin_locked_until=?,unlocked_until=0 WHERE id=?', [now + C.LOCK, u.id]);
    throw E('Senha incorreta 3 vezes. Conta bancária bloqueada por 30 minutos.', 423); }
  await ex('UPDATE users SET pin_fails=? WHERE id=?', [f, u.id]);
  throw E(`Senha incorreta. Restam ${3 - f} tentativa(s).`, 422);
});

/* Cliente */
route('GET', '/me', au, async c => {
  const u = c.u, now = Date.now(); if (u.role === 'admin') return C.full(u);
  const mini = { name: u.name, role: u.role, discordId: u.discord_id };
  if (u.pin_locked_until > now) return { user: mini, locked: true, hasPin: true, blockedUntil: u.pin_locked_until };
  if (u.unlocked_until < now) return { user: mini, locked: true, hasPin: !!u.pin_hash };
  await ex('UPDATE users SET unlocked_until=? WHERE id=?', [now + C.IDLE, u.id]); return C.full(u);
});
route('POST', '/pix', cl, async c => {
  const v = cents(c.body.amount), to = await byDid(checkDid(c.body.to));
  if ((await overdue(c.u.id)).c) throw E('Nome sujo: transferências bloqueadas. Quite suas contas em atraso.', 403);
  if (to.id === c.u.id) throw E('Você não pode enviar PIX para si mesmo');
  if (to.blocked) throw E('Conta de destino indisponível');
  await tx(async t => {
    if (v > (await q1('SELECT balance FROM users WHERE id=?', [c.u.id], t)).balance) throw E('Saldo insuficiente');
    await t.batch([...moveS(c.u.id, 'PIX enviado para ' + to.name, -v, 'pix'), ...moveS(to.id, 'PIX recebido de ' + c.u.name, v, 'pix')]);
  });
  return { ok: true };
});
route('GET', '/lookup/:did', cl, async c => { const u = await byDid(checkDid(c.params.did)); return { name: u.name, discordId: u.discord_id }; });
route('POST', '/save', cl, async c => {
  const v = cents(c.body.amount), g = c.body.dir === 'g';
  await tx(async t => {
    const u = await q1('SELECT balance,saved FROM users WHERE id=?', [c.u.id], t);
    if (g ? v > u.balance : v > u.saved) throw E(g ? 'Saldo insuficiente' : 'Valor maior que o guardado');
    await t.batch([{ sql: 'UPDATE users SET saved=saved+? WHERE id=?', args: [g ? v : -v, c.u.id] }, ...moveS(c.u.id, g ? 'Dinheiro guardado' : 'Resgate do guardado', g ? -v : v, 'save')]);
  });
  return { ok: true };
});
route('POST', '/card/invoice', cl, async c => {
  await tx(async t => {
    const u = await q1('SELECT balance,used FROM users WHERE id=?', [c.u.id], t), v = Math.min(u.balance, u.used);
    if (v <= 0) throw E(u.used ? 'Saldo insuficiente' : 'Sem fatura a pagar');
    await t.batch([{ sql: 'UPDATE users SET used=used-? WHERE id=?', args: [v, c.u.id] }, ...moveS(c.u.id, 'Pagamento de fatura do cartão', -v, 'bill')]);
  });
  return { ok: true };
});
route('POST', '/bills/new', cl, async c => {
  const n = [['Plano de celular', 5990], ['Streaming', 3990], ['Academia', 12900], ['Seguro', 21000]][randomInt(0, 4)];
  await C.addBill(c.u.id, n[0], n[1], Date.now() + 7 * C.DAY); return { ok: true };
});
route('POST', '/bills/:id/pay', cl, async c => {
  const card = c.body.method === 'card';
  if (card && (await overdue(c.u.id)).c) throw E('Nome sujo: financiamentos e cartão bloqueados. Quite suas contas em atraso.', 403);
  await tx(async t => {
    const b = await q1('SELECT * FROM bills WHERE id=? AND user_id=? AND paid=0', [Number(c.params.id), c.u.id], t);
    if (!b) throw E('Conta não encontrada', 404);
    const u = await q1('SELECT balance,used,credit_limit FROM users WHERE id=?', [c.u.id], t);
    if (card ? b.amt > u.credit_limit - u.used : b.amt > u.balance) throw E(card ? 'Limite insuficiente' : 'Saldo insuficiente');
    await t.batch([...moveS(c.u.id, 'Pagamento: ' + b.descr, -b.amt, 'bill', card ? 1 : 0), { sql: 'UPDATE bills SET paid=1 WHERE id=?', args: [b.id] }]);
  });
  await C.syncDirty(c.u.id); return { ok: true };
});
route('GET', '/docs/questions', cl, async () => C.QUESTIONS);
route('POST', '/docs/request', cl, async c => { await C.createDocRequest(c.u, String(c.body.type), c.body.answers); return { ok: true }; });

/* Administrador (Conta Master) */
route('GET', '/admin/users', ad, async c => {
  const s = '%' + (c.url.searchParams.get('q') || '').trim() + '%';
  return (await q("SELECT * FROM users WHERE role='client' AND (discord_id LIKE ? OR name LIKE ?) ORDER BY created DESC", [s, s])).map(pub);
});
route('POST', '/admin/users', ad, async c => {
  const { user, code } = await C.createUser(c.body.name, checkDid(c.body.discordId));
  const b = c.body.balance ? cents(c.body.balance) : 0; if (b) await C.move(user.id, 'Depósito inicial (ADM)', b, 'adm');
  const webhook = await C.notifyRegister(user, 'Conta criada pelo painel ADM');
  return { code, webhook, user: pub(await q1('SELECT * FROM users WHERE id=?', [user.id])) };
});
route('GET', '/admin/users/:did', ad, async c => {
  const u = await byDid(c.params.did);
  return { user: pub(u), tx: await q('SELECT descr,amt,card,date FROM tx WHERE user_id=? ORDER BY date DESC,id DESC LIMIT 15', [u.id]) };
});
route('POST', '/admin/users/:did/balance', ad, async c => {
  const u = await byDid(c.params.did), v = cents(c.body.amount), add = c.body.op === 'add';
  await tx(async t => {
    if (!add && v > (await q1('SELECT balance FROM users WHERE id=?', [u.id], t)).balance) throw E('Saldo do jogador insuficiente');
    await t.batch(moveS(u.id, add ? 'Crédito do banco (ADM)' : 'Débito do banco (ADM)', add ? v : -v, 'adm'));
  });
  return { ok: true };
});
route('POST', '/admin/users/:did/fine', ad, async c => {
  const u = await byDid(c.params.did), v = cents(c.body.amount), why = 'Multa: ' + String(c.body.reason || '').trim().slice(0, 80);
  if (why.length < 8) throw E('Informe o motivo da multa');
  if (c.body.mode === 'debit') await C.move(u.id, why, -v, 'fine'); else await C.addBill(u.id, why, v, Date.now() + 5 * C.DAY);
  return { ok: true };
});
route('POST', '/admin/users/:did/block', ad, async c => { const u = await byDid(c.params.did); await ex('UPDATE users SET blocked=? WHERE id=?', [c.body.blocked ? 1 : 0, u.id]); return { ok: true }; });
route('POST', '/admin/users/:did/resetpin', ad, async c => {
  const u = await byDid(c.params.did); await ex('UPDATE users SET pin_hash=NULL,pin_fails=0,pin_locked_until=0,unlocked_until=0 WHERE id=?', [u.id]); return { ok: true };
});
route('GET', '/admin/docs', ad, async () => (await q(
  "SELECT d.id,d.type,d.status,d.created,d.answers,u.name,u.discord_id FROM docs d JOIN users u ON u.id=d.user_id ORDER BY (d.status='review') DESC,d.id DESC LIMIT 30"))
  .map(d => ({ id: d.id, type: d.type, status: d.status, created: d.created, name: d.name, discordId: d.discord_id, answers: JSON.parse(d.answers || '[]') })));
route('POST', '/admin/docs/:id/decide', ad, async c => { const r = await C.decide(Number(c.params.id), !!c.body.approve, 'painel:' + c.u.id); if (r.error) throw E(r.error); return { ok: true }; });
route('POST', '/admin/topmoney', ad, async () => {
  if (!process.env.WH_TOP_MONEY) throw E('Defina WH_TOP_MONEY nas variáveis do Netlify', 503);
  if (!(await C.postTop())) throw E('Falha ao enviar o Top Money (confira o webhook)', 502); return { ok: true };
});

export default async (req, context) => {
  try {
    await C.init();
    const url = new URL(req.url), path = url.pathname.replace(/^\/api/, '') || '/';
    for (const [m, re, o, h] of routes) {
      if (m !== req.method) continue; const mt = re.exec(path); if (!mt) continue;
      const c = { req, url, params: mt.groups || {}, body: {}, ip: context?.ip || req.headers.get('x-nf-client-connection-ip') || '?' };
      if (m === 'POST') {
        if (Number(req.headers.get('content-length') || 0) > 10000) throw E('Requisição grande demais', 413);
        try { c.body = (await req.json()) || {}; } catch { c.body = {}; }
      }
      if (o.auth) c.u = await C.auth(req);
      if (o.admin && c.u.role !== 'admin') throw E('Acesso restrito', 403);
      if (o.gate) await C.gate(c.u);
      return json(await h(c));
    }
    return json({ error: 'Rota não encontrada' }, 404);
  } catch (e) {
    if (e.status) return json({ error: e.message }, e.status);
    console.error(e); return json({ error: 'Erro interno' }, 500);
  }
};
export const config = { path: '/api/*' };
