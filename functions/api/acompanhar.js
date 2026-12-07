// POST /api/acompanhar: o cliente confere o andamento do pedido com o código do pedido + CPF/CNPJ.
// Copiado para cs-midia/functions/api/acompanhar.js por scripts/site_gerar.py. Devolve só o andamento e o rastreio
// (nunca endereço, telefone ou e-mail). Erro único para "não achei" e "CPF não confere", e limite de tentativas por IP.
import {json, soDigitos, limpa} from '../_lib/loja.js';

const ETAPAS = ['Pagamento confirmado', 'Nota fiscal emitida', 'Etiqueta pronta', 'Enviado'];
const NIVEL = {pago: 1, nf_emitida: 2, etiqueta_gerada: 3, enviado: 4};

export async function onRequestPost({request, env}) {
  if (!env.DB) return json({erro: 'Indisponível no momento.'}, 503);
  let c; try { c = await request.json(); } catch { return json({erro: 'Pedido inválido.'}, 400); }
  const ip = request.headers.get('cf-connecting-ip') || 'desconhecido', agora = Math.floor(Date.now() / 1000), desde = agora - 900;
  const n = await env.DB.prepare('SELECT count(*) n FROM consultas WHERE ip=? AND quando>?').bind(ip, desde).first();
  if (n.n >= 10) return json({erro: 'Muitas tentativas. Espere 15 minutos e tente de novo.'}, 429);
  await env.DB.prepare('INSERT INTO consultas (ip,quando) VALUES (?,?)').bind(ip, agora).run();
  await env.DB.prepare('DELETE FROM consultas WHERE quando<?').bind(agora - 86400).run();
  const codigo = limpa(c.codigo, 30).toUpperCase(), doc = soDigitos(c.documento);
  const nao = () => json({erro: 'Não encontramos um pedido com esse código e CPF/CNPJ. Confira os dados.'}, 404);
  if (!/^CS[0-9A-Z-]{4,20}$/.test(codigo) || ![11, 14].includes(doc.length)) return nao();
  const p = await env.DB.prepare('SELECT codigo,status,documento,servico_nome,prazo,rastreio,pago_em,enviado_em FROM pedidos WHERE codigo=?').bind(codigo).first();
  if (!p || soDigitos(p.documento) !== doc) return nao();
  const nivel = NIVEL[p.status] || 0;
  return json({
    codigo: p.codigo, status: p.status, cancelado: p.status === 'cancelado', pago: nivel > 0,
    etapas: ETAPAS.map((nome, i) => ({nome, feito: i < nivel})),
    transportadora: p.servico_nome || null, prazo: p.prazo || null,
    rastreio: p.status === 'enviado' ? (p.rastreio || null) : null, enviado_em: p.enviado_em || null,
  });
}
export function onRequest() { return json({erro: 'Método não permitido.'}, 405); }
