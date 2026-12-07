// POST /api/pagamento/webhook: aviso de pagamento da InfinitePay. Copiado para cs-midia/functions/api/pagamento/webhook.js.
// O aviso não tem assinatura: nada nele é confiado. Só usamos o order_nsu (código do pedido) para achar o pedido e
// perguntamos à InfinitePay (payment_check) se foi pago e quanto. Só marca "pago" se o valor bater com o do pedido.
import {json} from '../../_lib/loja.js';
import {conferirPagamento} from '../../_lib/pagamento.js';
import {avisar, avisarOperacional} from '../../_lib/email.js';

export async function onRequestPost({request, env}) {
  if (!env.DB || !env.INFINITEPAY_HANDLE) return json({erro: 'não configurado'}, 503);
  let w; try { w = await request.json(); } catch { return json({erro: 'inválido'}, 400); }
  const codigo = String(w.order_nsu || '').slice(0, 30);
  const ped = codigo && await env.DB.prepare('SELECT id,status,total_c FROM pedidos WHERE codigo=?').bind(codigo).first();
  if (!ped) return json({ok: true});                      // não é pedido nosso: responde 200 para não ficar reenviando
  if (ped.status !== 'aguardando_pagamento') return json({ok: true});   // já tratado (o aviso pode chegar repetido)
  let c;
  try { c = await conferirPagamento(env, {order_nsu: codigo, transaction_nsu: String(w.transaction_nsu || ''), slug: String(w.invoice_slug || '')}); }
  catch { c = null; }
  if (!c) return json({erro: 'não consegui conferir'}, 400);   // não-2xx: a InfinitePay tenta de novo
  if (!c.pago) return json({ok: true});
  if (c.valor_c !== ped.total_c || !(c.pago_c >= ped.total_c)) {
    await env.DB.prepare("INSERT INTO eventos (pedido_id,quem,acao,detalhe) VALUES (?,?,?,?)").bind(ped.id, 'sistema', 'pagamento com valor diferente', `esperado ${ped.total_c}, recebido ${c.valor_c}/${c.pago_c}`).run();
    return json({ok: true});
  }
  const r = await env.DB.prepare("UPDATE pedidos SET status='pago', pago_em=datetime('now'), pagamento=?, pagamento_ref=? WHERE id=? AND status='aguardando_pagamento'")
    .bind(c.forma === 'pix' ? 'pix' : 'cartao', String(w.transaction_nsu || '').slice(0, 60), ped.id).run();
  if (r.meta.changes) {
    await env.DB.prepare("INSERT INTO eventos (pedido_id,quem,acao,detalhe) VALUES (?,?,?,?)").bind(ped.id, 'InfinitePay', 'pagamento confirmado', c.forma).run();
    await avisar(env, ped.id, 'pago');                       // e-mail ao cliente (não derruba o fluxo se falhar)
    await avisarOperacional(env, ped.id);                    // e-mail ao operacional: pedido novo para preparar
  }
  return json({ok: true});
}
export function onRequest() { return json({erro: 'Método não permitido.'}, 405); }
