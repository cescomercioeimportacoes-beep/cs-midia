// E-mails do pedido (Resend). Copiado para cs-midia/functions/_lib/email.js por scripts/site_gerar.py.
// Três avisos: 'pago' (pagamento confirmado), 'nf' (nota registrada pelo operacional) e 'enviado' (com o rastreio).
// Variáveis no Cloudflare: RESEND_API_KEY (segredo), EMAIL_DE (opcional), EMAIL_RESPOSTA (opcional).
// Nunca derruba o fluxo do pedido: se o e-mail falhar, o pedido segue e o histórico mostra "falha no e-mail".
const DE_PADRAO = 'C&S Ferramentas <pedidos@avisos.cescomercioeimportacoes.com.br>';
const ZAP = '(11) 5296-0325', ZAP_LINK = 'https://wa.me/551152960325';
const R = (c) => (c / 100).toLocaleString('pt-BR', {style: 'currency', currency: 'BRL'});
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

export function montar(tipo, p, itens) {
  const nome = esc(String(p.nome || '').split(' ')[0]);
  const lista = itens.map((i) => `${i.qtd} x ${i.nome} (${R(i.unit_c)})`);
  const resumo = `${lista.join('\n')}\nFrete: ${p.frete_c ? R(p.frete_c) : 'grátis'}\nTotal: ${R(p.total_c)}`;
  const rodape = `Dúvidas? Fale com a gente no WhatsApp ${ZAP}.\nC&S Comércio e Importações Ltda · CNPJ 67.944.970/0001-16`;
  let assunto, miolo;
  if (tipo === 'pago') {
    assunto = `Pagamento confirmado – pedido ${p.codigo}`;
    miolo = `Recebemos o pagamento do seu pedido ${p.codigo}. Já vamos preparar tudo: emitimos a nota fiscal e postamos em até 1 dia útil. Quando sair, avisamos com o código de rastreio.\n\n${resumo}`;
  } else if (tipo === 'nf') {
    assunto = `Nota fiscal emitida – pedido ${p.codigo}`;
    miolo = `A nota fiscal do seu pedido ${p.codigo} foi emitida.\n\nNúmero: ${p.nf_numero}\nChave de acesso: ${p.nf_chave}\n\nO DANFE (PDF) e o XML da nota seguem em anexo neste e-mail, e a nota impressa vai dentro do pacote. Para consultar no site da Receita (nfe.fazenda.gov.br), use a chave de acesso acima.`;
  } else {
    assunto = `Seu pedido foi enviado – ${p.codigo}`;
    miolo = `O pedido ${p.codigo} foi postado${p.servico_nome ? ` (${p.servico_nome})` : ''}${p.prazo ? `, com prazo de até ${p.prazo} dias úteis` : ''}.\n\n${p.rastreio ? `Código de rastreio: ${p.rastreio}\nAcompanhe no site da transportadora.` : 'O código de rastreio vai por aqui assim que estiver disponível.'}`;
  }
  const texto = `Olá, ${String(p.nome || '').split(' ')[0]}!\n\n${miolo}\n\n${rodape}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#222"><h2 style="color:#0b7a3b">${esc(assunto)}</h2><p>Olá, ${nome}!</p>`
    + `<p style="white-space:pre-line">${esc(miolo)}</p><p>Dúvidas? Fale com a gente no <a href="${ZAP_LINK}">WhatsApp ${ZAP}</a>.</p>`
    + `<p style="color:#777;font-size:12px">C&amp;S Comércio e Importações Ltda · CNPJ 67.944.970/0001-16</p></div>`;
  return {assunto, texto, html};
}

export async function avisar(env, pedidoId, tipo) {
  try {
    if (!env.RESEND_API_KEY) return false;
    const p = await env.DB.prepare('SELECT * FROM pedidos WHERE id=?').bind(pedidoId).first();
    if (!p || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email || '')) return false;
    const itens = (await env.DB.prepare('SELECT nome,qtd,unit_c FROM itens WHERE pedido_id=?').bind(pedidoId).all()).results;
    const {assunto, texto, html} = montar(tipo, p, itens);
    const corpo = {from: env.EMAIL_DE || DE_PADRAO, to: [p.email], subject: assunto, text: texto, html};
    if (tipo === 'nf' && p.nfe_pdf && p.nfe_status === 'autorizada') {          // nota emitida pelo sistema: manda DANFE e XML
      corpo.attachments = [{filename: `DANFE-${p.nf_numero}.pdf`, content: p.nfe_pdf}];
      if (p.nfe_xml) corpo.attachments.push({filename: `NFe-${p.nf_chave}.xml`, content: btoa(String.fromCharCode(...new TextEncoder().encode(p.nfe_xml)))});
    }
    if (env.EMAIL_RESPOSTA) corpo.reply_to = env.EMAIL_RESPOSTA;
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: {'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `${p.codigo}-${tipo}`},
      body: JSON.stringify(corpo),
    });
    await env.DB.prepare('INSERT INTO eventos (pedido_id,quem,acao,detalhe) VALUES (?,?,?,?)')
      .bind(pedidoId, 'sistema', r.ok ? 'e-mail enviado' : 'falha no e-mail', r.ok ? tipo : `${tipo} (erro ${r.status})`).run();
    return r.ok;
  } catch { return false; }
}

// Aviso de pedido novo (pago) para o operacional. Variável no Cloudflare: EMAIL_OPERACIONAL (um ou mais e-mails separados por vírgula).
// Sem dados do comprador: só código, itens e valor. Nunca derruba o fluxo.
export async function avisarOperacional(env, pedidoId) {
  try {
    if (!env.RESEND_API_KEY || !env.EMAIL_OPERACIONAL) return false;
    const para = String(env.EMAIL_OPERACIONAL).split(',').map((e) => e.trim()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (!para.length) return false;
    const p = await env.DB.prepare('SELECT codigo,total_c,servico_nome FROM pedidos WHERE id=?').bind(pedidoId).first();
    if (!p) return false;
    const itens = (await env.DB.prepare('SELECT nome,qtd FROM itens WHERE pedido_id=?').bind(pedidoId).all()).results;
    const texto = ['Novo pedido pago: ' + p.codigo, '', ...itens.map((i) => `${i.qtd} x ${i.nome}`), '', `Total: ${R(p.total_c)}` + (p.servico_nome ? ` · Envio: ${p.servico_nome}` : ''), '', 'Abra o painel de pedidos, emita a NF-e e gere a etiqueta.'].join('\n');
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: {'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `${p.codigo}-operacional`},
      body: JSON.stringify({from: env.EMAIL_DE || DE_PADRAO, to: para, subject: `Novo pedido pago – ${p.codigo}`, text: texto}),
    });
    await env.DB.prepare('INSERT INTO eventos (pedido_id,quem,acao,detalhe) VALUES (?,?,?,?)')
      .bind(pedidoId, 'sistema', r.ok ? 'aviso ao operacional enviado' : 'falha no aviso ao operacional', r.ok ? 'e-mail' : `erro ${r.status}`).run();
    return r.ok;
  } catch { return false; }
}
