// Carrinho da loja C&S (compartilhado por todas as páginas).
// Fica só no navegador do cliente (localStorage); se o navegador bloquear, a loja continua funcionando na mesma página.
const CS = (() => {
  const CHAVE = 'cs_carrinho';
  let memoria = {};
  const ler = () => { try { return JSON.parse(localStorage.getItem(CHAVE)) || {}; } catch (e) { return {...memoria}; } };
  const gravar = (c) => { memoria = c; try { localStorage.setItem(CHAVE, JSON.stringify(c)); } catch (e) {} contador(); };
  const total = () => Object.values(ler()).reduce((a, b) => a + b, 0);
  const contador = () => {
    const n = total();
    document.querySelectorAll('.n-carrinho').forEach((el) => { el.textContent = n; el.style.display = n ? 'inline-flex' : 'none'; });
  };
  const MAX = 500;  // quantidade máxima por produto (atacado)
  const definir = (id, q) => { const c = ler(); if (q <= 0) delete c[id]; else c[id] = Math.min(MAX, q); gravar(c); };
  // preço por unidade conforme a quantidade (faixas de atacado: [{qtd, preco}], em ordem)
  const unitario = (p, q) => (p.atacado || []).reduce((v, f) => (q >= f.qtd ? f.preco : v), p.preco);
  const add = (id, q = 1) => { const c = ler(); definir(id, (c[id] || 0) + q); aviso('Adicionado ao carrinho ✓'); };
  const fmt = (v) => v.toLocaleString('pt-BR', {style: 'currency', currency: 'BRL'});
  const aviso = (texto) => {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
    el.innerHTML = `${texto} <a href="/carrinho/">Ver carrinho</a>`;
    el.className = 'show'; clearTimeout(el._t); el._t = setTimeout(() => { el.className = ''; }, 2600);
  };
  document.addEventListener('DOMContentLoaded', contador);
  return {ler, gravar, definir, add, fmt, contador, total, unitario, MAX};
})();
