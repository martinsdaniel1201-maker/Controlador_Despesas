// ═══════════════════════════════════════════════
// ESTADO POR PESSOA EM CONTAS LANÇADAS POR OUTROS (GRUPO)
// ═══════════════════════════════════════════════
// Problema que isso resolve: o app só grava na tabela `despesas` as contas
// que são SUAS. Marcar como "pago" uma conta lançada por outra pessoa mudava
// só a memória do app e sumia ao recarregar.
//
// Solução (aditiva): o "pago" de contas dos outros fica numa tabela própria,
// `despesas_estado_usuario` (supabase/migracao_v3_estado_usuario.sql), uma
// linha por (você, conta). Cada pessoa decide o seu "pago" — o de quem
// lançou a conta continua intacto na tabela `despesas`.
let _estadoUsuarioOk = false;           // true quando a tabela existe e foi lida
const _estadoPendentes = new Set();
let _estadoTimer = null;

function _ehDeOutro(e) {
  return !!e.user_id && e.user_id !== (currentUser && currentUser.id);
}

// Chamada após carregar as despesas: aplica o MEU "pago" e esconde o que eu tirei do grupo
async function aplicarEstadoUsuario() {
  if (!supabaseClient || !currentUser) return;
  try {
    const { data, error } = await supabaseClient
      .from('despesas_estado_usuario')
      .select('despesa_id, pagamentos, oculta')
      .eq('user_id', currentUser.id);
    if (error) throw error;
    _estadoUsuarioOk = true;
    const mapa = {};
    (data || []).forEach(r => { mapa[String(r.despesa_id)] = r; });
    expenses = expenses.filter(e => !(_ehDeOutro(e) && mapa[String(e.id)] && mapa[String(e.id)].oculta));
    expenses.forEach(e => {
      if (_ehDeOutro(e)) {
        const r = mapa[String(e.id)];
        e.pagamentos = (r && r.pagamentos) || {};
      }
    });
  } catch (err) {
    // Tabela ainda não criada (ou sem rede): mantém o comportamento antigo, sem perder nada
    _estadoUsuarioOk = false;
    console.warn('Estado por pessoa indisponível:', err && err.message);
  }
}

// Agenda a gravação do meu "pago" para as contas de outros (junta toques rápidos)
function agendarSalvarEstado(id) {
  _estadoPendentes.add(String(id));
  clearTimeout(_estadoTimer);
  _estadoTimer = setTimeout(_salvarEstadoPendente, 400);
}

async function _salvarEstadoPendente() {
  const ids = [..._estadoPendentes];
  _estadoPendentes.clear();
  if (!ids.length || !supabaseClient || !currentUser) return;
  if (!_estadoUsuarioOk) {
    showToast('⚠️ Para salvar o "pago" de contas do grupo, rode supabase/migracao_v3_estado_usuario.sql');
    return;
  }
  const agora = new Date().toISOString();
  const rows = ids.map(id => {
    const e = expenses.find(x => String(x.id) === id);
    return e ? { user_id: currentUser.id, despesa_id: id, pagamentos: e.pagamentos || {}, updated_at: agora } : null;
  }).filter(Boolean);
  if (!rows.length) return;
  const { error } = await supabaseClient
    .from('despesas_estado_usuario')
    .upsert(rows, { onConflict: 'user_id,despesa_id' });
  if (error) {
    console.error('Erro ao salvar estado por pessoa:', error);
    showToast('⚠️ Não foi possível salvar o "pago" na nuvem agora');
  }
}

// Tira uma conta lançada por outra pessoa do grupo e deixa só pra mim:
//  - cria uma CÓPIA minha (só a minha parte, sem grupo) que eu posso editar à vontade;
//  - esconde a original só da MINHA tela;
//  - a original não é alterada: a outra pessoa continua com a conta inteira dela.
// Devolve a cópia criada (ou null se cancelou/falhou — nesse caso nada muda).
async function tirarDoGrupoSoPraMim(id) {
  const exp = expenses.find(e => String(e.id) === String(id));
  if (!exp || !_ehDeOutro(exp)) return null;
  if (!_estadoUsuarioOk) {
    showToast('⚠️ Rode supabase/migracao_v3_estado_usuario.sql no Supabase para usar isso');
    return null;
  }

  const pct = exp.rateio ? getMinhaPercentual(exp, exp.rateio) : 100;
  const minhaParteMes = minhaParte(getDisplayExpense(exp, currentYear, currentMonth).valorBruto, exp, exp.rateio);
  const nome = (typeof getNomeDoMembro === 'function' ? getNomeDoMembro(exp.user_id) : 'a outra pessoa');

  const ok = await mostrarPopup({
    emoji: '✂️',
    titulo: 'Tirar do grupo e deixar só pra você?',
    texto: `Vai criar uma cópia só sua (sua parte: ${formatBRL(minhaParteMes)}) e esconder esta conta da sua tela. ` +
           `Para ${nome} nada muda: a conta continua inteira com ela.`,
    botoes: [
      { texto: 'Tirar do grupo', classe: 'confirm-btn-primary',   valor: true  },
      { texto: 'Cancelar',       classe: 'confirm-btn-secondary', valor: false }
    ]
  });
  if (!ok) return null;

  const escala = v => round2(Number(v) * pct / 100);
  const overrides = {};
  Object.entries(exp.overrides || {}).forEach(([k, ov]) => {
    const c = { ...ov };
    delete c.rateio;
    if (c.valor !== undefined) c.valor = escala(c.valor);
    overrides[k] = c;
  });

  const copia = {
    id: String(Date.now()) + Math.random().toString(36).slice(2, 7),
    user_id: currentUser.id,
    descricao: exp.descricao,
    valor: escala(exp.valor),
    dataOriginal: exp.dataOriginal,
    categoria: exp.categoria,
    tipo: exp.tipo,
    totalParcelas: exp.totalParcelas,
    monthKey: exp.monthKey,
    pagamentos: { ...(exp.pagamentos || {}) },   // o meu "pago" acompanha
    nota: exp.nota || '',
    rateio: null,
    grupoId: null,
    ignorarMeses: [...(exp.ignorarMeses || [])],
    overrides,
    valorTotal: exp.valorTotal != null ? escala(exp.valorTotal) : null
  };

  // 1) Cria a cópia. Se falhar, para aqui — nada foi alterado.
  const r1 = await supabaseClient.from('despesas').upsert([_toDbRow(copia, currentUser.id)], { onConflict: 'id' });
  if (r1.error) {
    console.error('Erro ao criar cópia:', r1.error);
    showToast('⚠️ Não foi possível criar sua cópia. Nada foi alterado.');
    return null;
  }
  // 2) Esconde a original só pra mim. Se falhar, desfaz a cópia (evita conta duplicada).
  const r2 = await supabaseClient.from('despesas_estado_usuario').upsert(
    [{ user_id: currentUser.id, despesa_id: String(exp.id), oculta: true,
       pagamentos: exp.pagamentos || {}, updated_at: new Date().toISOString() }],
    { onConflict: 'user_id,despesa_id' });
  if (r2.error) {
    console.error('Erro ao ocultar original:', r2.error);
    await deleteFromSupabase(copia.id);
    showToast('⚠️ Não foi possível concluir. Nada foi alterado.');
    return null;
  }

  expenses = expenses.filter(e => e !== exp);
  expenses.push(copia);
  if (typeof invalidateMonthTotalsCache === 'function') invalidateMonthTotalsCache();
  renderAll();
  showToast('✂️ Conta agora é só sua');
  return copia;
}
