// Funções comuns da loja (copiadas para cs-midia/functions/_lib/loja.js por scripts/site_gerar.py --loja).
// Preço, atacado e frete grátis são SEMPRE recalculados aqui, no servidor: o navegador só manda id, quantidade e CEP.
export const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'},
});
export const centavos = (v) => Math.round(Number(v) * 100);
export const SERVICOS = '3,31';                  // só Jadlog e Loggi (decidido em 06/12: agência dos Correios é longe do operacional). Para voltar os Correios: '1,2,17,3,31'
export const CORREIOS = [1, 2, 17];
export const TODOS_SERVICOS = '1,2,17,3,31';       // usado ao refazer a cotação de um pedido já feito (qualquer serviço escolhido)
export const SEGURO_MINIMO = 25.63;
export const FRETE_GRATIS_ACIMA = 100;
const DIAS_POSTAGEM = 1;

export const apiSF = (env) => env.SUPERFRETE_API || 'https://api.superfrete.com';
export const cabSF = (env) => ({
  'Authorization': `Bearer ${env.SUPERFRETE_TOKEN}`, 'User-Agent': 'CS-Site/1.0', 'Content-Type': 'application/json', 'Accept': 'application/json',
});

// Monta os itens do pedido com preço do servidor. Devolve {itens, subtotal (reais), atacado, produtos (para cotar)}.
export async function montarItens(env, request, lista) {
  const resp = await env.ASSETS.fetch(new URL('/frete/produtos.json', request.url));
  const mapa = Object.fromEntries((await resp.json()).produtos.map((p) => [p.id, p]));
  const itens = [], produtos = [];
  let subtotal = 0, atacado = false;
  for (const it of (Array.isArray(lista) ? lista.slice(0, 40) : [])) {
    const p = mapa[it.id];
    const qtd = Math.max(0, Math.min(500, parseInt(it.qtd, 10) || 0));
    if (!p || !qtd) continue;
    const unit = (p.atacado || []).reduce((v, f) => (qtd >= f.qtd ? f.preco : v), p.preco);
    if (unit < p.preco) atacado = true;
    subtotal += unit * qtd;
    itens.push({produto_id: p.id, nome: p.nome, qtd, unit_c: centavos(unit)});
    produtos.push({quantity: qtd, height: p.a, width: p.l, length: p.c, weight: p.kg});
  }
  return {itens, produtos, atacado, subtotal: Math.round(subtotal * 100) / 100};
}

export const MAX_OPCOES = 5;
export const apiFR = (env) => env.FRENET_API || 'https://api.frenet.com.br';

// Cota no SuperFrete. Devolve a lista de serviços (com id, a chave "opcao" e as caixas sugeridas).
export async function cotarSuperFrete(env, cep, produtos, subtotal, servicos = SERVICOS) {
  const seguro = subtotal >= SEGURO_MINIMO ? subtotal : 0;
  const r = await fetch(`${apiSF(env)}/api/v0/calculator`, {
    method: 'POST', headers: cabSF(env),
    body: JSON.stringify({
      from: {postal_code: String(env.CEP_ORIGEM).replace(/\D/g, '')}, to: {postal_code: cep}, services: servicos,
      options: {insurance_value: seguro, use_insurance_value: seguro > 0, own_hand: false, receipt: false}, products: produtos,
    }),
  });
  if (!r.ok) throw new Error('cotacao');
  return (await r.json()).filter((s) => !s.has_error && !s.error && s.price).map((s) => ({
    provedor: 'sf', opcao: `sf:${Number(s.id)}`, id: Number(s.id), servico: s.name, empresa: (s.company && s.company.name) || '', preco: Number(s.price),
    prazo: Number(s.delivery_time || 0) + DIAS_POSTAGEM, caixa: (s.packages && s.packages[0] && s.packages[0].dimensions) ? {...s.packages[0].dimensions, weight: s.packages[0].weight} : null,
  }));
}

const numero = (v) => Number(String(v).replace(',', '.'));

// Cota na Frenet (só cotação: a etiqueta da Frenet é comprada à mão no painel deles).
export async function cotarFrenet(env, cep, produtos, subtotal) {
  const r = await fetch(`${apiFR(env)}/shipping/quote`, {
    method: 'POST', headers: {'token': env.FRENET_TOKEN, 'Content-Type': 'application/json', 'Accept': 'application/json'},
    body: JSON.stringify({
      SellerCEP: String(env.CEP_ORIGEM).replace(/\D/g, ''), RecipientCEP: cep, ShipmentInvoiceValue: subtotal, RecipientCountry: 'BR',
      ShippingItemArray: produtos.map((p) => ({Weight: p.weight, Length: p.length, Height: p.height, Width: p.width, Quantity: p.quantity})),
    }),
  });
  if (!r.ok) throw new Error('cotacao frenet');
  const d = await r.json();
  return (d.ShippingSevicesArray || []).filter((s) => !s.Error && numero(s.ShippingPrice) > 0 && s.ServiceCode).map((s) => ({
    provedor: 'fr', opcao: `fr:${s.ServiceCode}`, id: null, servico: String(s.ServiceDescription || s.ServiceCode), empresa: String(s.Carrier || ''),
    preco: numero(s.ShippingPrice), prazo: Number(s.DeliveryTime || 0) + DIAS_POSTAGEM, caixa: null,
  }));
}

const norma = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Junta as cotações das duas empresas: tira repetidos (mesma transportadora e serviço, fica o mais barato) e devolve as MAX_OPCOES mais baratas.
export function unir(listas) {
  const melhor = new Map();
  for (const o of listas.flat()) {
    const k = norma(o.empresa) + '|' + norma(o.servico).replace(norma(o.empresa), '');
    const atual = melhor.get(k);
    if (!atual || o.preco < atual.preco || (o.preco === atual.preco && o.provedor === 'sf')) melhor.set(k, o);   // empate: prefere SuperFrete (etiqueta automática)
  }
  return [...melhor.values()].sort((a, b) => a.preco - b.preco).slice(0, MAX_OPCOES);
}

// Cota nas duas APIs ao mesmo tempo (a Frenet só entra se FRENET_ATIVO=sim no Cloudflare: desligada em 06/12, etiqueta dela não é automática). Se uma falhar, usa a outra; só dá erro se as duas falharem.
export async function cotar(env, cep, produtos, subtotal) {
  const tarefas = [];
  if (env.SUPERFRETE_TOKEN) tarefas.push(cotarSuperFrete(env, cep, produtos, subtotal));
  if (env.FRENET_TOKEN && env.FRENET_ATIVO === 'sim') tarefas.push(cotarFrenet(env, cep, produtos, subtotal));
  const res = await Promise.allSettled(tarefas);
  const ok = res.filter((x) => x.status === 'fulfilled');
  if (!ok.length) throw new Error('cotacao');
  const opcoes = unir(ok.map((x) => x.value));
  if (opcoes.length || !env.SUPERFRETE_TOKEN) return opcoes;
  // Jadlog e Loggi não atendem esse CEP: oferece os Correios só nesse caso
  try { return unir([await cotarSuperFrete(env, cep, produtos, subtotal, CORREIOS.join(','))]); } catch { return []; }
}

// Limite contra pedidos falsos: no máximo 6 pedidos por IP e 80 no total por hora.
export async function limitePedidos(env, ip) {
  const agora = Math.floor(Date.now() / 1000), desde = agora - 3600;
  const a = await env.DB.prepare('SELECT count(*) n FROM limite_pedidos WHERE ip=? AND quando>?').bind(ip, desde).first();
  const g = await env.DB.prepare('SELECT count(*) n FROM limite_pedidos WHERE quando>?').bind(desde).first();
  if (a.n >= 6 || g.n >= 80) return false;
  await env.DB.prepare('INSERT INTO limite_pedidos (ip,quando) VALUES (?,?)').bind(ip, agora).run();
  await env.DB.prepare('DELETE FROM limite_pedidos WHERE quando<?').bind(agora - 86400).run();
  return true;
}
export const soDigitos = (t) => String(t || '').replace(/\D/g, '');
export const limpa = (t, max) => String(t || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

// CPF/CNPJ com dígitos verificadores
export function documentoValido(d) {
  d = soDigitos(d);
  if (/^(\d)\1+$/.test(d)) return false;
  const dv = (base, pesos) => { const s = base.split('').reduce((a, c, i) => a + c * pesos[i], 0) % 11; return s < 2 ? 0 : 11 - s; };
  if (d.length === 11) {
    const a = dv(d.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]), b = dv(d.slice(0, 9) + a, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    return d.endsWith(`${a}${b}`);
  }
  if (d.length === 14) {
    const p1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], p2 = [6, ...p1];
    const a = dv(d.slice(0, 12), p1), b = dv(d.slice(0, 12) + a, p2);
    return d.endsWith(`${a}${b}`);
  }
  return false;
}
