/* Núcleo do RoxoBank: banco (Turso), regras, webhooks e rotinas agendadas */
import { createClient } from '@libsql/client/web';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomInt } from 'node:crypto';

const env = process.env;
export const IDLE = 15 * 60e3, LOCK = 30 * 60e3, VALID = 72 * 3600e3, DAY = 864e5, INTEREST = 0.01;
const REMIND = (Number(env.REMIND_HOURS) || 12) * 3600e3, PUBLIC_URL = env.PUBLIC_URL || '';
export const LABEL = { porte: 'Porte de Arma', cnh: 'CNH' };
export const QUESTIONS = {
  porte: ['Nome do personagem', 'Por que precisa do porte de arma?', 'Possui ocorrências/passagens na cidade?', 'Cite 2 regras de uso de arma na cidade', 'Aceita perder o porte se descumprir regras?'],
  cnh: ['Nome do personagem', 'Categoria desejada (A, B ou AB)', 'O que fazer ao ver viatura com sirene?', 'Pode correr em alta velocidade na cidade?', 'O que é VDM (Vehicle Deathmatch)?']
};
const WH = { req: env.WH_SOLICITACAO, rev: env.WH_ANALISE, dirty: env.WH_NOME_SUJO, top: env.WH_TOP_MONEY };
export const BRL = c => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const E = (m, s = 400) => Object.assign(new Error(m), { status: s });

/* ---------- Banco (Turso / libSQL). Valores em centavos ---------- */
let _db;
export function D() {
  if (!_db) {
    if (!env.TURSO_DATABASE_URL) throw E('Banco não configurado: defina TURSO_DATABASE_URL e TURSO_AUTH_TOKEN no Netlify.', 500);
    _db = createClient({ url: env.TURSO_DATABASE_URL.replace(/^libsql:/, 'https:'), authToken: env.TURSO_AUTH_TOKEN });
  }
  return _db;
}
export const q = async (sql, args = [], x = D()) => (await x.execute({ sql, args })).rows.map(r => ({ ...r }));
export const q1 = async (...a) => (await q(...a))[0];
export const ex = (sql, args = [], x = D()) => x.execute({ sql, args });
export async function tx(fn) {
  const t = await D().transaction('write');
  try { const r = await fn(t); await t.commit(); return r; }
  catch (e) { try { await t.rollback(); } catch {} throw e; }
  finally { t.close(); }
}
const moveS = (uid, descr, amt, type, card = 0) => [
  { sql: `UPDATE users SET ${card ? 'used=used+?' : 'balance=balance+?'} WHERE id=?`, args: [card ? -amt : amt, uid] },
  { sql: 'INSERT INTO tx(user_id,descr,amt,type,card,date) VALUES(?,?,?,?,?,?)', args: [uid, descr, amt, type, card, Date.now()] }];
export const move = (uid, descr, amt, type, card = 0) => D().batch(moveS(uid, descr, amt, type, card), 'write');
export { moveS };
export const addBill = (uid, descr, amt, due) => ex('INSERT INTO bills(user_id,descr,amt,base,due) VALUES(?,?,?,?,?)', [uid, descr, amt, amt, due]);

let ready;
export const init = () => ready || (ready = (async () => {
  if (!env.JWT_SECRET || !env.ADMIN_PASSWORD) throw E('Defina JWT_SECRET e ADMIN_PASSWORD nas variáveis de ambiente do Netlify.', 500);
  await D().batch([
    `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, discord_id TEXT UNIQUE NOT NULL, code_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'client', balance INTEGER NOT NULL DEFAULT 0, saved INTEGER NOT NULL DEFAULT 0, credit_limit INTEGER NOT NULL DEFAULT 100000,
      used INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, pin_hash TEXT, pin_fails INTEGER NOT NULL DEFAULT 0,
      pin_locked_until INTEGER NOT NULL DEFAULT 0, unlocked_until INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS tx(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, descr TEXT NOT NULL, amt INTEGER NOT NULL, type TEXT, card INTEGER DEFAULT 0, date INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS bills(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, descr TEXT NOT NULL, amt INTEGER NOT NULL, base INTEGER NOT NULL,
      due INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, days_charged INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, answers TEXT, created INTEGER NOT NULL,
      decided_at INTEGER, decided_by TEXT, expires INTEGER, last_remind INTEGER DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)`,
    `CREATE TABLE IF NOT EXISTS rl(k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS i_tx ON tx(user_id,date)`, `CREATE INDEX IF NOT EXISTS i_bills ON bills(user_id,paid)`, `CREATE INDEX IF NOT EXISTS i_docs ON docs(user_id,status)`
  ], 'write');
  const a = await q1("SELECT id,code_hash FROM users WHERE discord_id='admin'");   // a senha do ADM sempre vem da variável ADMIN_PASSWORD
  if (!a) await ex("INSERT INTO users(name,discord_id,code_hash,role,created) VALUES('Administrador','admin',?,'admin',?)", [bcrypt.hashSync(env.ADMIN_PASSWORD, 10), Date.now()]);
  else if (!bcrypt.compareSync(env.ADMIN_PASSWORD, a.code_hash)) await ex("UPDATE users SET code_hash=? WHERE id=?", [bcrypt.hashSync(env.ADMIN_PASSWORD, 10), a.id]);
})().catch(e => { ready = null; throw e; }));

/* ---------- Helpers ---------- */
export const cents = v => { if (!Number.isInteger(v) || v <= 0 || v > 1e11) throw E('Valor inválido'); return v; };
export const pub = u => u && ({ id: u.id, name: u.name, discordId: u.discord_id, role: u.role, balance: u.balance, saved: u.saved,
  limit: u.credit_limit, used: u.used, blocked: !!u.blocked, dirty: !!u.dirty, created: u.created });
export const cleanName = n => String(n || '').replace(/[<>@`]/g, '').trim().slice(0, 40);
export const checkDid = d => { d = String(d || '').trim(); if (!/^\d{17,20}$/.test(d)) throw E('ID do Discord inválido (use os 17 a 20 números do seu ID)'); return d; };
export const hhmm = t => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Fortaleza' });
export const sign = u => jwt.sign({ id: u.id }, env.JWT_SECRET, { expiresIn: '8h' });
export const byDid = async did => { const u = await q1("SELECT * FROM users WHERE discord_id=? AND role='client'", [String(did)]); if (!u) throw E('Jogador não encontrado', 404); return u; };
export const overdue = uid => q1('SELECT COALESCE(SUM(amt),0) s, COUNT(*) c FROM bills WHERE user_id=? AND paid=0 AND due<?', [uid, Date.now()]);
export async function limit(key, max = 30, win = 15 * 60e3) { // limitador de tentativas guardado no banco (serverless não tem memória fixa)
  const now = Date.now(), r = await q1('SELECT n,reset FROM rl WHERE k=?', [key]);
  if (!r || r.reset < now) return ex('INSERT INTO rl(k,n,reset) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=1,reset=excluded.reset', [key, now + win]);
  if (r.n >= max) throw E('Muitas tentativas. Aguarde alguns minutos.', 429);
  return ex('UPDATE rl SET n=n+1 WHERE k=?', [key]);
}

/* ---------- Autenticação e senha do banco ---------- */
export async function auth(req) {
  try {
    const t = (req.headers.get('authorization') || '').replace('Bearer ', '');
    const u = await q1('SELECT * FROM users WHERE id=?', [jwt.verify(t, env.JWT_SECRET).id]);
    if (!u) throw 0; if (u.blocked) throw E('Conta suspensa. Procure a administração.', 403);
    return u;
  } catch (e) { throw e.status ? e : E('Sessão expirada. Entre novamente.', 401); }
}
export async function gate(u) { // senha do banco: após o login e após 15 min sem uso; 3 erros = bloqueio de 30 min
  const now = Date.now();
  if (u.role !== 'client') throw E('Acesso restrito a clientes', 403);
  if (u.pin_locked_until > now) throw E(`Conta bancária bloqueada até ${hhmm(u.pin_locked_until)}.`, 423);
  if (u.unlocked_until < now) throw E('Digite a senha do banco.', 423);
  await ex('UPDATE users SET unlocked_until=? WHERE id=?', [now + IDLE, u.id]);
}
export async function full(u) {
  const [t, bills, docs, dirty] = await Promise.all([
    q('SELECT id,descr,amt,card,date FROM tx WHERE user_id=? ORDER BY date DESC,id DESC LIMIT 200', [u.id]),
    q('SELECT id,descr,amt,due,paid FROM bills WHERE user_id=? ORDER BY paid,due', [u.id]),
    q('SELECT id,type,status,created,expires FROM docs WHERE user_id=? ORDER BY id DESC LIMIT 20', [u.id]), overdue(u.id)]);
  return { user: pub(u), tx: t, bills, docs, dirty };
}

/* ---------- Webhooks do Discord ---------- */
async function hook(url, body, wait) {
  if (!url) return null;
  try {
    const r = await fetch(url + (wait ? '?wait=true' : ''), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'RoxoBank', ...body }) });
    if (!r.ok) { console.error('Webhook respondeu', r.status); return null; }
    return wait ? await r.json() : true;
  } catch (e) { console.error('Webhook falhou:', e.message); return null; }
}
const say = (key, o) => hook(WH[key], { content: o.mention ? `<@${o.mention}>` : undefined, allowed_mentions: { users: o.mention ? [o.mention] : [] },
  embeds: [{ title: o.title, description: o.desc, color: o.color || 0x820ad1, fields: o.fields || [], timestamp: new Date().toISOString() }] });
export const notifyRegister = async (u, origem) => !!(await hook(env.WEBHOOK_URL, { allowed_mentions: { parse: [] }, embeds: [{ title: '🆕 Novo registro',
  description: 'Uma nova conta foi aberta no RoxoBank.', color: 0x820ad1, fields: [{ name: '👤 Nome', value: u.name, inline: true },
  { name: '🆔 ID do Discord', value: `\`${u.discord_id}\` (<@${u.discord_id}>)`, inline: true }, { name: 'Origem', value: origem }],
  footer: { text: 'RoxoBank • Banco digital' }, timestamp: new Date().toISOString() }] }));

/* ---------- Contas ---------- */
export async function createUser(name, did, role = 'client') {
  name = cleanName(name); if (name.length < 2) throw E('Informe o nome');
  if (await q1('SELECT 1 FROM users WHERE discord_id=?', [did])) throw E('Este ID do Discord já possui conta', 409);
  const code = String(randomInt(100000, 1000000));
  let id;
  try { id = Number((await ex('INSERT INTO users(name,discord_id,code_hash,role,created) VALUES(?,?,?,?,?)', [name, did, bcrypt.hashSync(code, 10), role, Date.now()])).lastInsertRowid); }
  catch (e) { throw /UNIQUE/i.test(e.message) ? E('Este ID do Discord já possui conta', 409) : e; }
  if (role === 'client') await D().batch([['Energia elétrica', 18750, 5], ['Internet fibra', 9990, 8], ['Água e esgoto', 6430, 12]].map(([d, a, n]) =>
    ({ sql: 'INSERT INTO bills(user_id,descr,amt,base,due) VALUES(?,?,?,?,?)', args: [id, d, a, a, Date.now() + n * DAY] })), 'write');
  return { user: await q1('SELECT * FROM users WHERE id=?', [id]), code };
}

/* ---------- Documentos (Porte / CNH) ---------- */
export async function createDocRequest(u, type, ans) {
  if (!LABEL[type]) throw E('Tipo de documento inválido');
  if (!Array.isArray(ans) || ans.length !== QUESTIONS[type].length) throw E('Responda todas as perguntas');
  const clean = ans.map((x, i) => [QUESTIONS[type][i], String(x || '').trim().slice(0, 300)]);
  if (clean.some(x => x[1].length < 2)) throw E('Responda todas as perguntas');
  if (await q1("SELECT 1 FROM docs WHERE user_id=? AND type=? AND status='review'", [u.id, type])) throw E('Você já tem uma solicitação em análise.');
  await ex('INSERT INTO docs(user_id,type,status,answers,created) VALUES(?,?,?,?,?)', [u.id, type, 'review', JSON.stringify(clean), Date.now()]);
  await say('req', { mention: u.discord_id, title: `📋 Solicitação de ${LABEL[type]} recebida`, desc: 'Suas respostas foram enviadas. Aguarde a análise do Admin Master.' });
  await say('rev', { title: `🔎 Análise: ${LABEL[type]}`, color: 0xf1c40f, desc: `Solicitante: ${u.name} (<@${u.discord_id}>)\nAprove ou reprove no **painel do Admin Master**${PUBLIC_URL ? ' → ' + PUBLIC_URL : ''}.`,
    fields: clean.map(([qq, x]) => ({ name: qq, value: x })) });
}
export async function decide(id, ok, by) {
  const d = await q1('SELECT d.*,u.discord_id,u.name FROM docs d JOIN users u ON u.id=d.user_id WHERE d.id=?', [id]), now = Date.now();
  if (!d || d.status !== 'review') return { error: 'Esta solicitação não está aguardando análise.' };
  const r = await ex("UPDATE docs SET status=?,decided_at=?,decided_by=?,expires=?,last_remind=? WHERE id=? AND status='review'", [ok ? 'approved' : 'rejected', now, by, ok ? now + VALID : null, now, id]);
  if (!r.rowsAffected) return { error: 'Esta solicitação já foi decidida.' };
  if (ok) await ex("UPDATE docs SET status='replaced' WHERE user_id=? AND type=? AND status IN('approved','expired') AND id<>?", [d.user_id, d.type, id]);
  await say('req', { mention: d.discord_id, color: ok ? 0x2ecc71 : 0xe74c3c, title: `${ok ? '✅' : '❌'} ${LABEL[d.type]} ${ok ? 'aprovado' : 'reprovado'}`,
    desc: ok ? `Validade: <t:${Math.floor((now + VALID) / 1e3)}:F> (72 horas). Renove antes de vencer!` : 'Você pode abrir uma nova solicitação quando quiser.' });
  return { ok: true };
}

/* ---------- Nome sujo ---------- */
export async function syncDirty(uid = null) {
  const now = Date.now(), f = uid ? ' AND u.id=?' : '';
  for (const u of await q(`SELECT u.id,u.name,u.discord_id,COUNT(b.id) c,SUM(b.amt) s FROM users u JOIN bills b ON b.user_id=u.id AND b.paid=0 AND b.due<?
    WHERE u.role='client' AND u.dirty=0${f} GROUP BY u.id`, uid ? [now, uid] : [now])) {
    if ((await ex('UPDATE users SET dirty=1 WHERE id=? AND dirty=0', [u.id])).rowsAffected)
      await say('dirty', { title: '🚨 NOME SUJO', color: 0xe74c3c, desc: 'Contas/multas vencidas e não pagas.', fields: [
        { name: '👤 Jogador', value: u.name, inline: true }, { name: '🆔 ID do Discord', value: `\`${u.discord_id}\` (<@${u.discord_id}>)`, inline: true },
        { name: 'Em atraso', value: `${u.c} conta(s) • ${BRL(u.s)}` }] });
  }
  for (const u of await q(`SELECT u.id,u.name,u.discord_id FROM users u WHERE u.role='client' AND u.dirty=1${f} AND NOT EXISTS
    (SELECT 1 FROM bills b WHERE b.user_id=u.id AND b.paid=0 AND b.due<?)`, uid ? [uid, now] : [now])) {
    if ((await ex('UPDATE users SET dirty=0 WHERE id=? AND dirty=1', [u.id])).rowsAffected)
      await say('dirty', { title: '✅ Nome limpo', color: 0x2ecc71, desc: 'O jogador quitou as pendências.', fields: [
        { name: '👤 Jogador', value: u.name, inline: true }, { name: '🆔 ID do Discord', value: `\`${u.discord_id}\``, inline: true }] });
  }
}

/* ---------- Top Money (apaga a mensagem anterior e envia a nova) ---------- */
export async function postTop() {
  if (!WH.top) return false;
  const old = await q1("SELECT v FROM kv WHERE k='top_msg'");
  if (old) await fetch(`${WH.top}/messages/${old.v}`, { method: 'DELETE' }).catch(() => {});
  const list = await q("SELECT name,balance+saved AS total FROM users WHERE role='client' AND blocked=0 ORDER BY total DESC LIMIT 10"), medals = ['🥇', '🥈', '🥉'];
  const m = await hook(WH.top, { embeds: [{ title: '🏆 TOP MONEY — Os 10 mais ricos da cidade', color: 0x820ad1,
    description: list.map((p, i) => `${medals[i] || `**${i + 1}º**`} **${p.name}** — ${BRL(p.total)}`).join('\n') || 'Nenhum jogador ainda.',
    footer: { text: 'Atualizado automaticamente a cada 20 minutos' }, timestamp: new Date().toISOString() }] }, true);
  if (!m || !m.id) return false;
  await ex("INSERT INTO kv(k,v) VALUES('top_msg',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [m.id]); return true;
}

/* ---------- Rotina agendada: juros, nome sujo, vencimento e lembretes ---------- */
export async function tick() {
  const now = Date.now();
  for (const d of await q("SELECT d.id,d.type,d.expires,d.last_remind,u.discord_id did FROM docs d JOIN users u ON u.id=d.user_id WHERE d.status='approved'")) {
    if (d.expires <= now) {
      if ((await ex("UPDATE docs SET status='expired' WHERE id=? AND status='approved'", [d.id])).rowsAffected)
        await say('req', { mention: d.did, color: 0xe74c3c, title: `⛔ ${LABEL[d.type]} vencido`, desc: 'Solicite a renovação pelo site.' });
    } else if (now - d.last_remind >= REMIND) {
      await ex('UPDATE docs SET last_remind=? WHERE id=?', [now, d.id]);
      await say('req', { mention: d.did, color: 0xf1c40f, title: `⏰ Atualize seu(sua) ${LABEL[d.type]}`, desc: `Vence <t:${Math.floor(d.expires / 1e3)}:R>. Peça a renovação pelo site.` });
    }
  }
  const st = []; // juros de 1% ao dia sobre o valor original
  for (const b of await q('SELECT id,base,due,days_charged FROM bills WHERE paid=0 AND due<?', [now])) {
    const days = Math.floor((now - b.due) / DAY);
    if (days > b.days_charged) st.push({ sql: 'UPDATE bills SET amt=amt+?,days_charged=? WHERE id=? AND days_charged=?', args: [Math.round(b.base * INTEREST * (days - b.days_charged)), days, b.id, b.days_charged] });
  }
  if (st.length) await D().batch(st, 'write');
  await syncDirty();
}
