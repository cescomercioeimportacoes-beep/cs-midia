// Ponte da emissão automática de NF-e. Copiado para cs-midia/functions/api/nfe.js por scripts/site_gerar.py --loja.
// Quem chama é o GitHub Actions (scripts/nfe_emitir_pedido.py), com "Authorization: Bearer <NFE_SEGREDO>". NÃO é a área do operacional.
// Variáveis no Cloudflare: NFE_SEGREDO (segredo), NFE_AMBIENTE ('prod' emite valendo; qualquer outra coisa = homologação). Binding D1: DB.
import {json, soDigitos} from '../_lib/loja.js';
import {avisar} from '../_lib/email.js';

function igual(a, b) {                                   // comparação em tempo constante
  a = String(a); b = String(b); let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}
const evento = (env, id, acao, detalhe = null) =>
  env.DB.prepare('INSERT INTO eventos (pedido_id,quem,acao,detalhe) VALUES (?,?,?,?)').bind(id, 'emissor NF-e', acao, detalhe).run();

// A SEFAZ rejeita (897) código numérico igual ao nº da nota, com todos os dígitos iguais ou em sequência (12345678)
const cnfRuim = (c, numero) => { const t = String(c); return c === numero || /^(\d)\1+$/.test(t) || '0123456789012345678901234567890'.includes(t) || '9876543210987654321098765432109'.includes(t); };
function sortearCnf(numero) { let c; do { c = 10000000 + Math.floor(Math.random() * 89999999); } while (cnfRuim(c, numero)); return c; }

// Série própria da loja online (a série 1 é do emissor do Mercado Livre): evita colidir numeração
const SERIE = 2;

export const ambiente = (env) => (env.NFE_AMBIENTE === 'prod' ? 'prod' : 'hom');

async function reservar(env, ped) {
  const amb = ambiente(env);
  if (ped.status !== 'pago') return json({erro: 'O pedido não está pago.'}, 409);
  if (!['solicitada', 'emitindo', 'erro'].includes(ped.nfe_status || '')) return json({erro: 'A emissão não foi solicitada.'}, 409);
  let numero = ped.nfe_numero_res, cnf = ped.nfe_cnf;
  if (!numero) {                                         // número reservado uma vez só por pedido (nota rejeitada não gasta número)
    if (amb === 'hom') await env.DB.prepare("INSERT OR IGNORE INTO nfe_numeracao (amb, ultimo) VALUES ('hom', 0)").run();
    const row = await env.DB.prepare('UPDATE nfe_numeracao SET ultimo = ultimo + 1 WHERE amb = ? RETURNING ultimo').bind(amb).first();
    if (!row) return json({erro: 'Numeração de produção não cadastrada (informe o último número usado).'}, 409);
    numero = row.ultimo; cnf = sortearCnf(numero);
    await env.DB.prepare('UPDATE pedidos SET nfe_numero_res=?, nfe_cnf=? WHERE id=?').bind(numero, cnf, ped.id).run();
  }
  await env.DB.prepare("UPDATE pedidos SET nfe_status='emitindo', nfe_erro=NULL WHERE id=?").bind(ped.id).run();
  const itens = (await env.DB.prepare('SELECT produto_id,nome,qtd,unit_c FROM itens WHERE pedido_id=?').bind(ped.id).all()).results;
  const {codigo, nome, documento, rua, numero: nro, compl, bairro, cidade, uf, cep, email, subtotal_c, frete_c, total_c} = ped;
  return json({ambiente: amb, numero, cnf, serie: SERIE, pedido: {codigo, nome, documento, rua, numero: nro, compl, bairro, cidade, uf, cep, email, subtotal_c, frete_c, total_c}, itens});
}

async function resultado(env, ped, c) {
  const amb = ambiente(env);
  if (ped.nfe_status !== 'emitindo') return json({erro: 'Este pedido não está em emissão.'}, 409);
  if (!c.ok) {
    const msg = String(c.erro || 'erro desconhecido').slice(0, 300);
    await env.DB.prepare("UPDATE pedidos SET nfe_status='erro', nfe_erro=? WHERE id=?").bind(msg, ped.id).run();
    await evento(env, ped.id, 'erro na NF-e', msg); return json({ok: true});
  }
  const chave = soDigitos(c.chave);
  if (chave.length !== 44 || !c.protocolo) return json({erro: 'Resposta incompleta.'}, 400);
  if (amb !== 'prod') {                                  // homologação NÃO mexe no pedido real: só registra que o teste funcionou
    await env.DB.prepare("UPDATE pedidos SET nfe_status='hom_ok', nfe_erro=NULL, nfe_xml=?, nfe_pdf=?, nfe_protocolo=? WHERE id=?")
      .bind(String(c.xml || ''), String(c.pdf || ''), String(c.protocolo), ped.id).run();
    await evento(env, ped.id, 'NF-e de teste autorizada (homologação)', chave); return json({ok: true, ambiente: 'hom'});
  }
  const r = await env.DB.prepare("UPDATE pedidos SET status='nf_emitida', nf_numero=?, nf_chave=?, nf_em=datetime('now'), nfe_status='autorizada', nfe_erro=NULL, nfe_xml=?, nfe_pdf=?, nfe_protocolo=? WHERE id=? AND status='pago'")
    .bind(String(ped.nfe_numero_res), chave, String(c.xml || ''), String(c.pdf || ''), String(c.protocolo), ped.id).run();
  if (!r.meta.changes) return json({erro: 'O pedido mudou de status.'}, 409);
  await evento(env, ped.id, 'NF-e autorizada', `nº ${ped.nfe_numero_res} · protocolo ${c.protocolo}`);
  await avisar(env, ped.id, 'nf');
  return json({ok: true, ambiente: 'prod'});
}

// Cancelamento: o GitHub Actions pede a chave/protocolo da nota e depois devolve o resultado do evento 110111.
async function cancelarReservar(env, ped) {
  if (ped.nfe_status !== 'cancelando') return json({erro: 'O cancelamento não foi solicitado.'}, 409);
  const chave = soDigitos(ped.nf_chave || (String(ped.nfe_xml || '').match(/<chNFe>(\d{44})<\/chNFe>/) || [])[1]);
  if (chave.length !== 44 || !ped.nfe_protocolo) return json({erro: 'Pedido sem NF-e autorizada.'}, 409);
  return json({ambiente: ambiente(env), chave, protocolo: ped.nfe_protocolo});
}

async function cancelarResultado(env, ped, c) {
  if (ped.nfe_status !== 'cancelando') return json({erro: 'Este pedido não está em cancelamento.'}, 409);
  const prod = ambiente(env) === 'prod';
  if (!c.ok) {
    const msg = String(c.erro || 'erro desconhecido').slice(0, 300);
    await env.DB.prepare("UPDATE pedidos SET nfe_status=?, nfe_erro=? WHERE id=?").bind(prod ? 'autorizada' : 'hom_ok', msg, ped.id).run();
    await evento(env, ped.id, 'erro ao cancelar a NF-e', msg); return json({ok: true});
  }
  // Em produção o pedido volta para "pago" (sem NF) e libera um novo número: dá para emitir outra nota corrigida
  await env.DB.prepare(prod
    ? "UPDATE pedidos SET nfe_status='cancelada', nfe_erro=NULL, nfe_cancel_prot=?, nfe_cancel_just=?, status=CASE WHEN status='nf_emitida' THEN 'pago' ELSE status END, nf_numero=NULL, nf_chave=NULL, nf_em=NULL, nfe_numero_res=NULL, nfe_cnf=NULL WHERE id=?"
    : "UPDATE pedidos SET nfe_status='hom_cancelada', nfe_erro=NULL, nfe_cancel_prot=?, nfe_cancel_just=?, nfe_numero_res=NULL, nfe_cnf=NULL WHERE id=?")
    .bind(String(c.protocolo || ''), String(c.justificativa || '').slice(0, 255), ped.id).run();
  await evento(env, ped.id, prod ? 'NF-e cancelada' : 'NF-e de teste cancelada (homologação)', String(c.protocolo || ''));
  return json({ok: true, ambiente: prod ? 'prod' : 'hom'});
}

// Devolução (arrependimento depois do prazo de cancelamento): NF-e de ENTRADA que referencia a nota de venda.
async function devolverReservar(env, ped) {
  const amb = ambiente(env);
  if (!['solicitada', 'emitindo', 'erro'].includes(ped.dev_status || '')) return json({erro: 'A devolução não foi solicitada.'}, 409);
  const chaveOrig = soDigitos(ped.nf_chave || (String(ped.nfe_xml || '').match(/<chNFe>(\d{44})<\/chNFe>/) || [])[1]);
  if (chaveOrig.length !== 44) return json({erro: 'Pedido sem NF-e de venda autorizada.'}, 409);
  let numero = ped.dev_numero_res, cnf = ped.dev_cnf;
  if (!numero) {
    if (amb === 'hom') await env.DB.prepare("INSERT OR IGNORE INTO nfe_numeracao (amb, ultimo) VALUES ('hom', 0)").run();
    const row = await env.DB.prepare('UPDATE nfe_numeracao SET ultimo = ultimo + 1 WHERE amb = ? RETURNING ultimo').bind(amb).first();
    if (!row) return json({erro: 'Numeração de produção não cadastrada.'}, 409);
    numero = row.ultimo; cnf = sortearCnf(numero);
    await env.DB.prepare('UPDATE pedidos SET dev_numero_res=?, dev_cnf=? WHERE id=?').bind(numero, cnf, ped.id).run();
  }
  await env.DB.prepare("UPDATE pedidos SET dev_status='emitindo', dev_erro=NULL WHERE id=?").bind(ped.id).run();
  const itens = (await env.DB.prepare('SELECT produto_id,nome,qtd,unit_c FROM itens WHERE pedido_id=?').bind(ped.id).all()).results;
  const {codigo, nome, documento, rua, numero: nro, compl, bairro, cidade, uf, cep, email, subtotal_c, frete_c, total_c} = ped;
  return json({ambiente: amb, numero, cnf, serie: SERIE, chave_original: chaveOrig, pedido: {codigo, nome, documento, rua, numero: nro, compl, bairro, cidade, uf, cep, email, subtotal_c, frete_c, total_c}, itens});
}

async function devolverResultado(env, ped, c) {
  if (ped.dev_status !== 'emitindo') return json({erro: 'Este pedido não está em devolução.'}, 409);
  const prod = ambiente(env) === 'prod';
  if (!c.ok) {
    const msg = String(c.erro || 'erro desconhecido').slice(0, 300);
    await env.DB.prepare("UPDATE pedidos SET dev_status='erro', dev_erro=? WHERE id=?").bind(msg, ped.id).run();
    await evento(env, ped.id, 'erro na NF-e de devolução', msg); return json({ok: true});
  }
  const chave = soDigitos(c.chave);
  if (chave.length !== 44 || !c.protocolo) return json({erro: 'Resposta incompleta.'}, 400);
  await env.DB.prepare(`UPDATE pedidos SET dev_status=?, dev_erro=NULL, dev_chave=?, dev_protocolo=?, dev_xml=?, dev_pdf=?${prod ? ", status='cancelado', obs=COALESCE(dev_motivo,'Devolução')" : ''} WHERE id=?`)
    .bind(prod ? 'autorizada' : 'hom_ok', chave, String(c.protocolo), String(c.xml || ''), String(c.pdf || ''), ped.id).run();
  await evento(env, ped.id, prod ? 'NF-e de devolução autorizada' : 'NF-e de devolução de teste autorizada (homologação)', `nº ${ped.dev_numero_res} · ${chave}`);
  return json({ok: true, ambiente: prod ? 'prod' : 'hom'});
}

export async function onRequestPost({request, env}) {
  if (!env.NFE_SEGREDO || !env.DB) return json({erro: 'Não configurado.'}, 503);
  const auth = request.headers.get('authorization') || '';
  if (!igual(auth, 'Bearer ' + env.NFE_SEGREDO)) return json({erro: 'Não autorizado.'}, 401);
  let c; try { c = await request.json(); } catch { c = {}; }
  const ped = await env.DB.prepare('SELECT * FROM pedidos WHERE codigo=?').bind(String(c.codigo || '')).first();
  if (!ped) return json({erro: 'Pedido não encontrado.'}, 404);
  if (c.acao === 'reservar') return reservar(env, ped);
  if (c.acao === 'resultado') return resultado(env, ped, c);
  if (c.acao === 'cancelar_reservar') return cancelarReservar(env, ped);
  if (c.acao === 'devolver_reservar') return devolverReservar(env, ped);
  if (c.acao === 'devolver_resultado') return devolverResultado(env, ped, c);
  if (c.acao === 'cancelar_resultado') return cancelarResultado(env, ped, c);
  return json({erro: 'Ação desconhecida.'}, 400);
}
