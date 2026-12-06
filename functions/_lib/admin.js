// Ações da área restrita do operacional. Chamado só pelo middleware (functions/_middleware.js), DEPOIS do login.
// Copiado para cs-midia/functions/_lib/admin.js por scripts/site_gerar.py --loja.
// Variáveis no Cloudflare: REMETENTE (JSON com o endereço de saída), SUPERFRETE_TOKEN (segredo), CEP_ORIGEM. Binding D1: DB.
import {avisar} from './email.js';
import {json, montarItens, cotarSuperFrete, soDigitos, limpa, CORREIOS, TODOS_SERVICOS, SEGURO_MINIMO, apiSF, cabSF} from './loja.js';

// Frete escolhido pela Frenet: não há token de parceiro, então a etiqueta é comprada à mão no painel da Frenet.
const ehFrenet = (ped) => String(ped.opcao_frete || '').startsWith('fr:');

// ---------- validações ----------
export function chaveNfValida(ch) {                              // 44 dígitos com dígito verificador (módulo 11)
  ch = soDigitos(ch);
  if (ch.length !== 44) return false;
  let soma = 0, peso = 2;
  for (let i = 42; i >= 0; i--) { soma += ch[i] * peso; peso = peso === 9 ? 2 : peso + 1; }
  const r = soma % 11, dv = r < 2 ? 0 : 11 - r;
  return Number(ch[43]) === dv;
}

const evento = (env, id, quem, acao, detalhe = null) =>
  env.DB.prepare('INSERT INTO eventos (pedido_id,quem,acao,detalhe) VALUES (?,?,?,?)').bind(id, quem, acao, detalhe).run();
const mudar = (env, id, de, sql, ...vals) =>   // só muda se o pedido ainda está no status esperado (evita clique duplo)
  env.DB.prepare(`UPDATE pedidos SET ${sql} WHERE id=? AND status IN (${de.map(() => '?').join(',')})`).bind(...vals, id, ...de).run();

async function sf(env, caminho, corpo, metodo = 'POST') {
  const r = await fetch(`${apiSF(env)}${caminho}`, {method: metodo, headers: cabSF(env), body: corpo ? JSON.stringify(corpo) : undefined});
  let d = null; try { d = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error((d && (d.message || d.error)) || `SuperFrete ${r.status}`); e.status = r.status;
    e.detalhe = d && d.errors ? Object.entries(d.errors).map(([k, v]) => `${k}: ${[].concat(v).join(', ')}`).join('; ') : '';
    throw e;
  }
  return d;
}

// ---------- ações ----------
async function gerarEtiqueta(env, request, ped, quem) {
  if (!env.SUPERFRETE_TOKEN || !env.CEP_ORIGEM || !env.REMETENTE) return json({erro: 'SuperFrete ou endereço do remetente não configurados.'}, 503);
  if (ped.status === 'etiqueta_gerada' || ped.status === 'enviado') return json({erro: 'A etiqueta já foi gerada.'}, 409);
  if (ped.status !== 'nf_emitida') return json({erro: 'Emita a NF antes de gerar a etiqueta.'}, 409);
  if (ehFrenet(ped)) return json({erro: 'Este frete é da Frenet: compre a etiqueta no painel da Frenet e registre o código de rastreio aqui.'}, 409);
  const remetente = JSON.parse(env.REMETENTE);
  let id = ped.etiqueta_id;                                          // se já existe no carrinho do SuperFrete, não cria outra
  try {
    if (!id) {
      const its = (await env.DB.prepare('SELECT produto_id,nome,qtd,unit_c FROM itens WHERE pedido_id=?').bind(ped.id).all()).results;
      const {produtos, subtotal} = await montarItens(env, request, its.map((i) => ({id: i.produto_id, qtd: i.qtd})));
      const opcoes = await cotarSuperFrete(env, ped.cep, produtos, subtotal, TODOS_SERVICOS);
      const op = ped.servico_id ? opcoes.find((o) => o.id === ped.servico_id) : opcoes.sort((a, b) => a.preco - b.preco)[0];
      if (!op || !op.caixa) return json({erro: 'O serviço de frete escolhido não está disponível agora. Veja no painel do SuperFrete.'}, 409);
      const correios = CORREIOS.includes(op.id);
      const opcoesEt = {insurance_value: subtotal >= SEGURO_MINIMO ? subtotal : 0, use_insurance_value: subtotal >= SEGURO_MINIMO, own_hand: false, receipt: false};
      const corpo = {
        from: remetente,
        to: {name: ped.nome, address: ped.rua, number: ped.numero, complement: ped.compl || '', district: ped.bairro, city: ped.cidade,
          state_abbr: ped.uf, postal_code: ped.cep, email: ped.email, phone: ped.telefone, document: ped.documento},
        service: op.id, volumes: op.caixa, options: opcoesEt,
      };
      if (correios) opcoesEt.invoice = {number: ped.nf_chave, key: ped.nf_numero};      // Correios aceitam a NF-e
      else corpo.products = its.map((i) => ({name: i.nome, quantity: i.qtd, unitary_value: i.unit_c / 100}));  // Jadlog/Loggi: declaração de conteúdo
      const c = await sf(env, '/api/v0/cart', corpo);
      id = c.id;
      await env.DB.prepare('UPDATE pedidos SET etiqueta_id=?, servico_id=? WHERE id=?').bind(id, op.id, ped.id).run();
    }
    const pago = await sf(env, '/api/v0/checkout', {orders: [id]});
    const linha = pago && pago.purchase && pago.purchase.orders && pago.purchase.orders[0];
    const imp = await sf(env, '/api/v0/tag/print', {orders: [id]});
    const rastreio = (linha && (linha.tracking || linha.self_tracking)) || null;
    const r = await mudar(env, ped.id, ['nf_emitida'], "status='etiqueta_gerada', etiqueta_url=?, rastreio=COALESCE(?,rastreio)", imp.url, rastreio);
    if (!r.meta.changes) return json({erro: 'O pedido mudou de status. Atualize a página.'}, 409);
    await evento(env, ped.id, quem, 'etiqueta gerada', id);
    return json({ok: true, etiqueta_url: imp.url});
  } catch (e) {
    await evento(env, ped.id, quem, 'erro na etiqueta', String(e.message).slice(0, 200));
    const msg = e.status === 409 ? 'Sem saldo na carteira do SuperFrete. Adicione saldo e tente de novo.' : `SuperFrete recusou: ${e.message}${e.detalhe ? ' (' + e.detalhe + ')' : ''}`;
    return json({erro: msg}, 502);
  }
}

// Pede a emissão da NF-e: o GitHub Actions (que guarda o certificado A1) emite e devolve o resultado em /api/nfe.
async function emitirNfe(env, ped, quem) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || !env.NFE_SEGREDO) return json({erro: 'Emissão automática não configurada. Registre a NF à mão.'}, 503);
  if (ped.status !== 'pago') return json({erro: 'A NF só pode ser emitida em pedido pago e sem NF.'}, 409);
  const r = await env.DB.prepare("UPDATE pedidos SET nfe_status='solicitada', nfe_erro=NULL WHERE id=? AND status='pago' AND (nfe_status IS NULL OR nfe_status IN ('erro','hom_ok','solicitada'))").bind(ped.id).run();
  if (!r.meta.changes) return json({erro: 'A emissão já está em andamento.'}, 409);
  try {
    const resp = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/nfe.yml/dispatches`, {
      method: 'POST', headers: {authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'cs-loja', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json'},
      body: JSON.stringify({ref: 'main', inputs: {pedido: ped.codigo}})});
    if (!resp.ok) throw new Error(`GitHub ${resp.status}`);
  } catch (e) {
    await env.DB.prepare("UPDATE pedidos SET nfe_status='erro', nfe_erro=? WHERE id=?").bind(`Não consegui acionar a emissão (${e.message}).`, ped.id).run();
    await evento(env, ped.id, quem, 'erro ao acionar a NF-e', String(e.message).slice(0, 200));
    return json({erro: 'Não consegui acionar a emissão. Tente de novo ou registre a NF à mão.'}, 502);
  }
  await evento(env, ped.id, quem, 'emissão da NF-e solicitada'); return json({ok: true});
}

async function acao(env, request, ped, qual, quem) {
  if (!(request.headers.get('content-type') || '').includes('application/json')) return json({erro: 'Pedido inválido.'}, 400);  // barra envio de outros sites (CSRF)
  const corpo = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
  if (qual === 'pago') {
    const r = await mudar(env, ped.id, ['aguardando_pagamento'], "status='pago', pago_em=datetime('now'), pagamento_ref=COALESCE(pagamento_ref,'manual')");
    if (!r.meta.changes) return json({erro: 'Só dá para marcar como pago um pedido aguardando pagamento.'}, 409);
    await evento(env, ped.id, quem, 'marcado como pago (manual)'); return json({ok: true});
  }
  if (qual === 'nf') {
    const numero = soDigitos(corpo.numero).replace(/^0+/, ''), chave = soDigitos(corpo.chave);
    if (!numero || numero.length > 9) return json({erro: 'Número da NF inválido.'}, 400);
    if (!chaveNfValida(chave)) return json({erro: 'A chave da NF precisa ter 44 números e ser válida. Confira e cole de novo.'}, 400);
    const r = await mudar(env, ped.id, ['pago'], "status='nf_emitida', nf_numero=?, nf_chave=?, nf_em=datetime('now')", numero, chave);
    if (!r.meta.changes) return json({erro: 'A NF só pode ser registrada em pedido pago e sem NF.'}, 409);
    await evento(env, ped.id, quem, 'NF registrada', numero); await avisar(env, ped.id, 'nf'); return json({ok: true});
  }
  if (qual === 'nfe_emitir') return emitirNfe(env, ped, quem);
  if (qual === 'etiqueta') return gerarEtiqueta(env, request, ped, quem);
  if (qual === 'etiqueta_manual') {                                // etiqueta comprada fora (Frenet): só registra o rastreio
    if (!ehFrenet(ped)) return json({erro: 'Este pedido usa a SuperFrete: use o botão Gerar etiqueta.'}, 409);
    const rastreio = limpa(corpo.rastreio, 40);
    if (rastreio.length < 8) return json({erro: 'Digite o código de rastreio da etiqueta comprada na Frenet.'}, 400);
    const r = await mudar(env, ped.id, ['nf_emitida'], "status='etiqueta_gerada', rastreio=?", rastreio);
    if (!r.meta.changes) return json({erro: 'Registre a NF antes e confira o status do pedido.'}, 409);
    await evento(env, ped.id, quem, 'etiqueta registrada (Frenet, manual)', rastreio); return json({ok: true});
  }
  if (qual === 'enviado') {
    const rastreio = limpa(corpo.rastreio, 40) || null;
    const r = await mudar(env, ped.id, ['etiqueta_gerada'], "status='enviado', enviado_em=datetime('now'), rastreio=COALESCE(?,rastreio)", rastreio);
    if (!r.meta.changes) return json({erro: 'Gere a etiqueta antes de marcar como enviado.'}, 409);
    await evento(env, ped.id, quem, 'marcado como enviado', rastreio); await avisar(env, ped.id, 'enviado'); return json({ok: true});
  }
  if (qual === 'cancelar') {
    const motivo = limpa(corpo.motivo, 100);
    if (motivo.length < 3) return json({erro: 'Escreva o motivo do cancelamento.'}, 400);
    if (ped.status === 'enviado') return json({erro: 'Pedido já enviado não pode ser cancelado aqui.'}, 409);
    if (ped.status === 'cancelado') return json({erro: 'Pedido já cancelado.'}, 409);
    if (ped.etiqueta_id) {
      try { await sf(env, '/api/v0/order/cancel', {order: {id: ped.etiqueta_id, description: motivo}}); }
      catch (e) { return json({erro: `Não consegui cancelar a etiqueta no SuperFrete: ${e.message}`}, 502); }
    }
    await env.DB.prepare("UPDATE pedidos SET status='cancelado', obs=? WHERE id=?").bind(motivo, ped.id).run();
    await evento(env, ped.id, quem, 'cancelado', motivo);
    const avisos = [];
    if (ped.pago_em) avisos.push('O pedido estava pago: faça o reembolso no gateway/banco.');
    if (ehFrenet(ped) && ped.status === 'etiqueta_gerada') avisos.push('Cancele também a etiqueta no painel da Frenet.');
    return json({ok: true, aviso: avisos.join(' ')});
  }
  return json({erro: 'Ação desconhecida.'}, 404);
}

export async function tratar(request, env, rota) {
  const quem = 'operacional';
  if (!env.DB) return json({erro: 'Banco não configurado.'}, 503);
  if (rota[0] !== 'pedidos') return json({erro: 'Não encontrado.'}, 404);
  if (rota.length === 1 && request.method === 'GET') {
    const st = new URL(request.url).searchParams.get('status');
    const q = st ? env.DB.prepare('SELECT codigo,criado_em,status,nome,total_c,servico_nome,servico_id,opcao_frete FROM pedidos WHERE status=? ORDER BY id DESC LIMIT 200').bind(st)
      : env.DB.prepare('SELECT codigo,criado_em,status,nome,total_c,servico_nome,servico_id,opcao_frete FROM pedidos ORDER BY id DESC LIMIT 200');
    return json({pedidos: (await q.all()).results});
  }
  const ped = rota[1] && await env.DB.prepare('SELECT * FROM pedidos WHERE codigo=?').bind(rota[1]).first();
  if (!ped) return json({erro: 'Pedido não encontrado.'}, 404);
  if (rota.length === 3 && request.method === 'GET' && (rota[2] === 'nfe.pdf' || rota[2] === 'nfe.xml')) {   // DANFE e XML da nota autorizada
    const dado = rota[2] === 'nfe.pdf' ? ped.nfe_pdf : ped.nfe_xml;
    if (!dado) return json({erro: 'Sem arquivo da NF-e.'}, 404);
    const bin = rota[2] === 'nfe.pdf' ? Uint8Array.from(atob(dado), (c) => c.charCodeAt(0)) : dado;
    return new Response(bin, {headers: {'content-type': rota[2] === 'nfe.pdf' ? 'application/pdf' : 'application/xml; charset=utf-8', 'content-disposition': `inline; filename="nfe-${ped.codigo}.${rota[2].slice(4)}"`, 'cache-control': 'no-store'}});
  }
  if (rota.length === 2 && request.method === 'GET') {
    ped.nfe_arquivo = !!ped.nfe_pdf; delete ped.nfe_pdf; delete ped.nfe_xml;                 // não manda os arquivos pesados para a tela
    const itens = (await env.DB.prepare('SELECT produto_id,nome,qtd,unit_c FROM itens WHERE pedido_id=?').bind(ped.id).all()).results;
    const eventos = (await env.DB.prepare('SELECT quando,quem,acao,detalhe FROM eventos WHERE pedido_id=? ORDER BY id').bind(ped.id).all()).results;
    return json({pedido: ped, itens, eventos});
  }
  if (rota.length === 3 && request.method === 'POST') return acao(env, request, ped, rota[2], quem);
  return json({erro: 'Não encontrado.'}, 404);
}
