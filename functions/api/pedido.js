// POST /api/pedido: cria o pedido (preço e frete calculados no servidor) e pede o link de pagamento ao gateway.
// Copiado para cs-midia/functions/api/pedido.js por scripts/site_gerar.py --loja.
import {json, centavos, montarItens, cotar, soDigitos, limpa, documentoValido, limitePedidos, FRETE_GRATIS_ACIMA} from '../_lib/loja.js';
import {criarCobranca} from '../_lib/pagamento.js';

const codigo = () => {
  const d = new Date(Date.now() - 3 * 3600 * 1000);  // horário de Brasília
  const alfa = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', b = crypto.getRandomValues(new Uint8Array(5));
  return `CS${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCMonth() + 1).padStart(2, '0')}-${Array.from(b, (x) => alfa[x % alfa.length]).join('')}`;
};

export async function onRequestPost({request, env}) {
  if (env.LOJA_ABERTA !== 'sim') return json({erro: 'A compra pelo site abre em breve. Por enquanto, chame a gente no WhatsApp.'}, 503);   // trava de abertura: só liga no Cloudflare quando tudo estiver testado
  if (!env.DB || !env.SUPERFRETE_TOKEN || !env.CEP_ORIGEM) return json({erro: 'Loja em manutenção. Chame a gente no WhatsApp.'}, 503);
  if (!(request.headers.get('content-type') || '').includes('application/json')) return json({erro: 'Pedido inválido.'}, 400);
  let c;
  try { c = await request.json(); } catch { return json({erro: 'Pedido inválido.'}, 400); }
  const cl = c.cliente || {}, en = c.entrega || {};
  const cep = soDigitos(c.cep);
  const d = {
    nome: limpa(cl.nome, 80), email: limpa(cl.email, 100).toLowerCase(), telefone: soDigitos(cl.telefone), documento: soDigitos(cl.documento),
    rua: limpa(en.rua, 60), numero: limpa(en.numero, 10), compl: limpa(en.compl, 30), bairro: limpa(en.bairro, 50),
    cidade: limpa(en.cidade, 50), uf: limpa(en.uf, 2).toUpperCase(),
  };
  if (cep.length !== 8) return json({erro: 'CEP inválido.'}, 400);
  if (d.nome.split(' ').length < 2) return json({erro: 'Digite o nome completo.'}, 400);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email)) return json({erro: 'E-mail inválido.'}, 400);
  if (![10, 11].includes(d.telefone.length)) return json({erro: 'Telefone inválido (com DDD).'}, 400);
  if (!documentoValido(d.documento)) return json({erro: 'CPF ou CNPJ inválido. Ele vai na nota fiscal.'}, 400);
  if (!d.rua || !d.numero || !d.bairro || !d.cidade || !/^[A-Z]{2}$/.test(d.uf)) return json({erro: 'Preencha o endereço completo.'}, 400);
  if (c.aceite !== true) return json({erro: 'É preciso aceitar a Política de Privacidade e as condições de troca.'}, 400);

  const {itens, produtos, atacado, subtotal} = await montarItens(env, request, c.itens);
  if (!itens.length) return json({erro: 'Escolha pelo menos um produto.'}, 400);
  if (!(await limitePedidos(env, request.headers.get('cf-connecting-ip') || 'desconhecido'))) return json({erro: 'Muitos pedidos em pouco tempo. Tente de novo mais tarde ou chame a gente no WhatsApp.'}, 429);

  let frete = 0, servico = null;
  if (subtotal > FRETE_GRATIS_ACIMA && !atacado) {
    servico = {id: null, servico: 'Frete grátis', prazo: null};
  } else {
    let opcoes;
    try { opcoes = await cotar(env, cep, produtos, subtotal); } catch { return json({erro: 'Não consegui calcular o frete agora. Tente de novo.'}, 502); }
    servico = opcoes.find((o) => o.opcao === String(c.servico));
    if (!servico) return json({erro: 'Escolha uma opção de frete válida.'}, 400);
    frete = servico.preco;
  }
  const sub_c = centavos(subtotal), fr_c = centavos(frete), cod = codigo();
  const r = await env.DB.prepare(`INSERT INTO pedidos (codigo,nome,email,telefone,documento,cep,rua,numero,compl,bairro,cidade,uf,
      subtotal_c,frete_c,total_c,atacado,servico_id,servico_nome,prazo,opcao_frete) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(cod, d.nome, d.email, d.telefone, d.documento, cep, d.rua, d.numero, d.compl, d.bairro, d.cidade, d.uf,
      sub_c, fr_c, sub_c + fr_c, atacado ? 1 : 0, servico.id, (servico.empresa && servico.provedor ? `${servico.empresa} ${servico.servico}` : servico.servico), servico.prazo, servico.opcao || null).run();
  const pid = r.meta.last_row_id;
  await env.DB.batch([
    ...itens.map((i) => env.DB.prepare('INSERT INTO itens (pedido_id,produto_id,nome,qtd,unit_c) VALUES (?,?,?,?,?)').bind(pid, i.produto_id, i.nome, i.qtd, i.unit_c)),
    env.DB.prepare("INSERT INTO eventos (pedido_id,quem,acao) VALUES (?,'cliente','pedido criado')").bind(pid),
  ]);
  let cobranca = null;
  try { cobranca = await criarCobranca(env, {codigo: cod, total_c: sub_c + fr_c, frete_c: fr_c, servico_nome: servico.servico, cliente: d, itens}); } catch { /* o pedido fica salvo; o operacional vê */ }
  if (cobranca && cobranca.ref) await env.DB.prepare('UPDATE pedidos SET pagamento_ref=? WHERE id=?').bind(String(cobranca.ref), pid).run();
  return json({codigo: cod, total: (sub_c + fr_c) / 100, pagar_url: cobranca ? cobranca.url : null});
}

export function onRequest() { return json({erro: 'Método não permitido.'}, 405); }
