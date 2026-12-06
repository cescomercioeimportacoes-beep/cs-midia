// Pagamento pela InfinitePay (checkout hospedado: Pix + cartão até 12x). Documentação: https://www.infinitepay.io/checkout-documentacao
// Variável no Cloudflare: INFINITEPAY_HANDLE = InfiniTag da loja (sem o "$"). Não é segredo. Não usamos API Key.
// A InfinitePay NÃO assina o webhook: por isso confirmamos cada pagamento na própria API (payment_check) antes de marcar "pago".
const API = 'https://api.checkout.infinitepay.io';
const SITE = (env) => env.SITE_URL || 'https://cescomercioeimportacoes.com.br';

// Cria o link de pagamento do pedido. Devolve {url, ref} ou null se não configurado.
export async function criarCobranca(env, pedido) {
  if (!env.INFINITEPAY_HANDLE) return null;
  const itens = pedido.itens.map((i) => ({description: String(i.nome).slice(0, 100), price: i.unit_c, quantity: i.qtd}));
  if (pedido.frete_c > 0) itens.push({description: `Frete (${pedido.servico_nome || 'envio'})`, price: pedido.frete_c, quantity: 1});
  const c = pedido.cliente;
  const r = await fetch(`${API}/links`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      handle: env.INFINITEPAY_HANDLE, items: itens, order_nsu: pedido.codigo,
      redirect_url: `${SITE(env)}/obrigado/?pedido=${encodeURIComponent(pedido.codigo)}`,
      webhook_url: `${SITE(env)}/api/pagamento/webhook`,
      customer: {name: c.nome, email: c.email, phone_number: `+55${c.telefone}`},
    }),
  });
  if (!r.ok) throw new Error(`InfinitePay ${r.status}`);
  const d = await r.json();
  const url = d.url || d.link || d.checkout_url || d.checkout_link || d.payment_url || null;
  if (!url || !/^https:\/\//.test(url)) throw new Error('InfinitePay: resposta sem link');
  return {url, ref: d.slug || d.invoice_slug || pedido.codigo};
}

// Confere na InfinitePay se o pagamento é real. Devolve {pago, valor_c, forma} ou null se a consulta falhou.
export async function conferirPagamento(env, {order_nsu, transaction_nsu, slug}) {
  const r = await fetch(`${API}/payment_check`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({handle: env.INFINITEPAY_HANDLE, order_nsu, transaction_nsu, slug}),
  });
  if (!r.ok) return null;
  const d = await r.json();
  return {pago: d.success === true && d.paid === true, valor_c: Number(d.amount), pago_c: Number(d.paid_amount), forma: String(d.capture_method || '')};
}
