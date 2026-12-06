// Login do operacional: um usuário e uma senha (guardada só como hash), sessão em cookie assinado, bloqueio de tentativas.
// Copiado para cs-midia/functions/_lib/sessao.js. Variáveis (segredos) no Cloudflare:
//   ADMIN_USUARIO, ADMIN_SENHA_HASH (gerado por scripts/loja_senha.py), SESSAO_SEGREDO (aleatório, idem).
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const deb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const COOKIE = 'cs_op';
export const DURACAO = 12 * 3600;            // sessão de 12 horas
const MAX_POR_IP = 5, MAX_GERAL = 30, JANELA = 15 * 60;

export async function hashSenha(senha, salt = crypto.getRandomValues(new Uint8Array(16)), it = 100000) {
  const k = await crypto.subtle.importKey('raw', enc.encode(senha), 'PBKDF2', false, ['deriveBits']);
  const h = await crypto.subtle.deriveBits({name: 'PBKDF2', hash: 'SHA-256', salt, iterations: it}, k, 256);
  return `pbkdf2$${it}$${b64u(salt)}$${b64u(h)}`;
}
const igual = async (a, b) => {                // comparação sem pistas de tempo
  const [x, y] = await Promise.all([a, b].map(async (t) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))));
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
};
export async function conferirLogin(env, usuario, senha) {
  if (!env.ADMIN_USUARIO || !env.ADMIN_SENHA_HASH) return false;
  const [tipo, it, salt, esperado] = String(env.ADMIN_SENHA_HASH).split('$');
  if (tipo !== 'pbkdf2') return false;
  const obtido = await hashSenha(String(senha).slice(0, 200), deb64u(salt), Number(it));   // sempre calcula, mesmo com usuário errado
  const okSenha = await igual(obtido, `pbkdf2$${it}$${salt}$${esperado}`);
  const okUser = await igual(String(usuario).slice(0, 100), env.ADMIN_USUARIO);
  return okSenha && okUser;
}

const chaveHmac = (env) => crypto.subtle.importKey('raw', enc.encode(env.SESSAO_SEGREDO), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']);
export async function criarSessao(env) {
  const corpo = b64u(enc.encode(JSON.stringify({exp: Math.floor(Date.now() / 1000) + DURACAO, n: b64u(crypto.getRandomValues(new Uint8Array(9)))})));
  const ass = await crypto.subtle.sign('HMAC', await chaveHmac(env), enc.encode(corpo));
  return `${corpo}.${b64u(ass)}`;
}
export async function sessaoValida(request, env) {
  if (!env.SESSAO_SEGREDO || String(env.SESSAO_SEGREDO).length < 32) return false;
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [corpo, ass] = m[1].split('.');
  if (!corpo || !ass) return false;
  try {
    if (!(await crypto.subtle.verify('HMAC', await chaveHmac(env), deb64u(ass), enc.encode(corpo)))) return false;
    return JSON.parse(new TextDecoder().decode(deb64u(corpo))).exp * 1000 > Date.now();
  } catch { return false; }
}
export const cookieSessao = (valor, base, seg = DURACAO) =>
  `${COOKIE}=${valor}; Path=${base}; Max-Age=${seg}; HttpOnly; Secure; SameSite=Strict`;

// bloqueio: 5 erros por IP ou 30 no total em 15 minutos
export async function bloqueado(env, ip) {
  const desde = Math.floor(Date.now() / 1000) - JANELA;
  const a = await env.DB.prepare('SELECT count(*) n FROM tentativas WHERE ip=? AND quando>?').bind(ip, desde).first();
  const g = await env.DB.prepare('SELECT count(*) n FROM tentativas WHERE quando>?').bind(desde).first();
  return a.n >= MAX_POR_IP || g.n >= MAX_GERAL;
}
export const registrarErro = (env, ip) => env.DB.prepare('INSERT INTO tentativas (ip,quando) VALUES (?,?)').bind(ip, Math.floor(Date.now() / 1000)).run();
export const limparErros = async (env, ip) => {
  await env.DB.prepare('DELETE FROM tentativas WHERE ip=?').bind(ip).run();
  await env.DB.prepare('DELETE FROM tentativas WHERE quando<?').bind(Math.floor(Date.now() / 1000) - 86400).run();
};
