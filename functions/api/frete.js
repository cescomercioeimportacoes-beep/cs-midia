// Calculadora de frete do site da C&S (Cloudflare Pages Function: /api/frete).
// Copiada para cs-midia/functions/api/frete.js por scripts/site_gerar.py.
// Variáveis no Cloudflare (Settings > Variables and Secrets do projeto cs-site):
//   SUPERFRETE_TOKEN (secreta) e CEP_ORIGEM (CEP de onde sai o pacote).
// O preço e as medidas vêm do produtos.json do próprio site (o cliente só manda id e quantidade).
// Não guarda nada do cliente: o CEP só é usado para cotar.

const SERVICOS = '1,2,17,3,31'; // PAC, SEDEX, Mini Envios, Jadlog, Loggi
const SEGURO_MINIMO = 25.63;
const DIAS_POSTAGEM = 1; // prazo da transportadora + 1 dia útil para postar

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'},
});

export async function onRequestPost({request, env}) {
  let corpo;
  try { corpo = await request.json(); } catch { return json({erro: 'Pedido inválido.'}, 400); }
  const cep = String(corpo.cep || '').replace(/\D/g, '');
  if (cep.length !== 8) return json({erro: 'CEP inválido. Digite os 8 números do CEP.'}, 400);

  const resp = await env.ASSETS.fetch(new URL('/frete/produtos.json', request.url));
  const mapa = Object.fromEntries((await resp.json()).produtos.map((p) => [p.id, p]));
  let subtotal = 0, atacado = false;
  const produtos = [];
  for (const it of (Array.isArray(corpo.itens) ? corpo.itens.slice(0, 40) : [])) {
    const p = mapa[it.id];
    const qtd = Math.max(0, Math.min(500, parseInt(it.qtd, 10) || 0));
    if (!p || !qtd) continue;
    const unit = (p.atacado || []).reduce((v, f) => (qtd >= f.qtd ? f.preco : v), p.preco);  // preço de atacado
    if (unit < p.preco) atacado = true;  // pedido com preço de atacado: frete pago pelo cliente
    subtotal += unit * qtd;
    produtos.push({quantity: qtd, height: p.a, width: p.l, length: p.c, weight: p.kg});
  }
  if (!produtos.length) return json({erro: 'Escolha pelo menos um produto.'}, 400);
  subtotal = Math.round(subtotal * 100) / 100;

  const prefixo = parseInt(cep.slice(0, 5), 10);
  const sp = prefixo >= 1000 && prefixo <= 19999; // CEPs do estado de SP: 01000-000 a 19999-999
  const minimo = 100;  // frete grátis acima de R$ 100 para todo o Brasil (só varejo; decidido em 30/11/2026)
  if (subtotal > minimo && !atacado) return json({gratis: true, subtotal, sp, minimo, atacado});

  if (!env.SUPERFRETE_TOKEN || !env.CEP_ORIGEM) return json({erro: 'Calculadora em manutenção. Chame a gente no direct!'}, 503);
  const seguro = subtotal >= SEGURO_MINIMO ? subtotal : 0;
  const r = await fetch('https://api.superfrete.com/api/v0/calculator', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.SUPERFRETE_TOKEN}`, 'User-Agent': 'CS-Site/1.0',
      'Content-Type': 'application/json', 'Accept': 'application/json',
    },
    body: JSON.stringify({
      from: {postal_code: String(env.CEP_ORIGEM).replace(/\D/g, '')}, to: {postal_code: cep}, services: SERVICOS,
      options: {insurance_value: seguro, use_insurance_value: seguro > 0, own_hand: false, receipt: false},
      products: produtos,
    }),
  });
  if (!r.ok) return json({erro: 'Não consegui calcular agora. Confira o CEP ou chame a gente no direct.'}, 502);
  const opcoes = (await r.json())
    .filter((s) => !s.has_error && !s.error && s.price)
    .map((s) => ({id: Number(s.id), servico: s.name, empresa: (s.company && s.company.name) || '', preco: Number(s.price),
      prazo: Number(s.delivery_time || 0) + DIAS_POSTAGEM}))
    .sort((a, b) => a.preco - b.preco)
    .slice(0, 4);
  if (!opcoes.length) return json({erro: 'Nenhuma transportadora atende esse CEP com esses produtos. Chame a gente no direct.'}, 404);
  return json({gratis: false, subtotal, sp, minimo, atacado, falta: Math.round((minimo - subtotal + 0.01) * 100) / 100, opcoes});
}

export function onRequest() {
  return json({erro: 'Use o formulário da página /frete.'}, 405);
}
