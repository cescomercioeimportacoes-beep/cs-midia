// Área restrita do operacional, em endereço secreto. Copiado para cs-midia/functions/_middleware.js por scripts/site_gerar.py --loja.
// O endereço vem da variável ADMIN_CAMINHO (segredo, só no Cloudflare; ex.: "op-" mais 16 letras e números sorteados). Ele NÃO aparece em nenhum arquivo
// do repositório (que é público) nem em link do site. Sem a variável, esta função não faz nada e o site funciona normal.
// Rotas (todas dentro do endereço secreto): / (painel), /api/sessao, /api/entrar, /api/sair, /api/pedidos...
import {json} from './_lib/loja.js';
import {tratar} from './_lib/admin.js';
import {PAINEL} from './_lib/painel_html.js';
import {conferirLogin, criarSessao, sessaoValida, cookieSessao, bloqueado, registrarErro, limparErros} from './_lib/sessao.js';

const CABECALHOS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow',
  'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const nega = () => new Response('Não encontrado', {status: 404, headers: {'cache-control': 'no-store'}});

export async function onRequest({request, env, next}) {
  const cam = env.ADMIN_CAMINHO;
  if (!cam || !/^[a-z0-9-]{16,64}$/.test(cam)) return next();
  const url = new URL(request.url), base = '/' + cam;
  if (url.pathname !== base && !url.pathname.startsWith(base + '/')) return next();
  const rota = url.pathname.slice(base.length).split('/').filter(Boolean);     // ex.: ['api', 'pedidos', 'CS0612-ABCDE', 'pago']
  const m = request.method;

  if (!rota.length) return m === 'GET' ? new Response(PAINEL, {headers: CABECALHOS}) : nega();
  if (rota[0] !== 'api') return nega();
  const sub = rota.slice(1);

  if (sub[0] === 'sessao' && m === 'GET') return json({logado: await sessaoValida(request, env)});
  if (sub[0] === 'sair' && m === 'POST') return new Response(JSON.stringify({ok: true}), {headers: {'content-type': 'application/json', 'set-cookie': cookieSessao('', base, 0)}});

  if (sub[0] === 'entrar' && m === 'POST') {
    if (!env.DB || !env.SESSAO_SEGREDO) return json({erro: 'Não configurado.'}, 503);
    if (!(request.headers.get('content-type') || '').includes('application/json')) return json({erro: 'Pedido inválido.'}, 400);
    const ip = request.headers.get('cf-connecting-ip') || 'desconhecido';
    if (await bloqueado(env, ip)) return json({erro: 'Muitas tentativas. Espere 15 minutos e tente de novo.'}, 429);
    let c; try { c = await request.json(); } catch { c = {}; }
    if (await conferirLogin(env, c.usuario || '', c.senha || '')) {
      await limparErros(env, ip);
      return new Response(JSON.stringify({ok: true}), {headers: {'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': cookieSessao(await criarSessao(env), base)}});
    }
    await registrarErro(env, ip);
    return json({erro: 'Usuário ou senha incorretos.'}, 401);
  }

  if (!(await sessaoValida(request, env))) return json({erro: 'Entre de novo.'}, 401);
  return tratar(request, env, sub);
}
