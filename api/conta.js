// Contas dos clientes, cobrança e liberação da TV (24/11/2026).
//
// Planos (por TV): mensal R$ 150 · semestral R$ 120/mês (R$ 720) · anual R$ 100/mês (R$ 1.200).
// Situação da conta, calculada sempre na hora (nada de tarefa agendada):
//   em dia      -> antes do vencimento (aviso a partir de 7 dias antes)
//   carência    -> até 48 h depois do vencimento: a TV funciona com aviso "pague em X h"
//   suspensa    -> passou das 48 h: a TV mostra "painel suspenso" e o editor não salva até pagar
// O pagamento por enquanto é registrado à mão no painel administrativo (Pix/boleto conferido pelo dono).
//
// Segurança: senhas com scrypt + sal por conta; sessão em token assinado (HMAC com PIN_SAL);
// senha do admin só no ambiente (ADMIN_SENHA), nunca no código.
import { scryptSync, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { redis, getJ, setJ, corpo, responder, semNuvemNaVercel } from './_kv.js';

const SAL = process.env.PIN_SAL || 'sal-de-teste-local';
const ADMIN = process.env.ADMIN_SENHA || (process.env.VERCEL ? '' : 'admin-local');
const H = 3600 * 1000, D = 24 * H;
export const PLANOS = {
  mensal:    { nome: 'Mensal',    meses: 1,  porMes: 150, dias: 30 },
  semestral: { nome: 'Semestral', meses: 6,  porMes: 120, dias: 182 },
  anual:     { nome: 'Anual',     meses: 12, porMes: 100, dias: 365 },
};
export const CARENCIA_H = 48, AVISO_DIAS = 7, LIMITE_CFG = 900 * 1024;

// ---------- utilidades ----------
const igual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const hashSenha = (senha, sal = randomBytes(16).toString('hex')) => sal + ':' + scryptSync(String(senha), sal, 32).toString('hex');
const confere = (senha, guardado) => { const [sal] = String(guardado || '').split(':'); return !!sal && igual(hashSenha(senha, sal), guardado); };
const assinar = dados => { const p = Buffer.from(JSON.stringify(dados)).toString('base64url'); return p + '.' + createHmac('sha256', SAL).update(p).digest('base64url'); };
function lerToken(t){
  const [p, s] = String(t || '').split('.'); if (!p || !s) return null;
  if (!igual(createHmac('sha256', SAL).update(p).digest('base64url'), s)) return null;
  const d = JSON.parse(Buffer.from(p, 'base64url').toString()); return d.exp > Date.now() ? d : null;
}
const senhaNova = () => { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; return Array.from(randomBytes(10), b => a[b % a.length]).join('').replace(/(.{5})/, '$1-'); };
const escolhida = v => { const t = String(v || '').trim(); return t.length >= 6 ? t.slice(0, 64) : ''; };   // 30/11: senha digitada pela equipe
const usuarioDe = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '').slice(0, 24);
const txt = (s, n = 60) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, n);

export function situacao(c, agora = Date.now()){
  if (c.bloqueioManual) return { codigo: 'suspensa', texto: 'Suspensa pelo administrador', horas: 0 };
  const falta = c.venc - agora;
  if (falta >= 0){
    const dias = Math.ceil(falta / D);
    return dias <= AVISO_DIAS ? { codigo: 'vencendo', texto: `Vence em ${dias} dia${dias > 1 ? 's' : ''}`, dias } : { codigo: 'em_dia', texto: 'Em dia', dias };
  }
  const resta = c.venc + CARENCIA_H * H - agora;
  if (resta > 0){ const horas = Math.ceil(resta / H); return { codigo: 'carencia', texto: `Vencida: ${horas} h para pagar antes de desligar`, horas }; }
  return { codigo: 'suspensa', texto: 'Suspensa por falta de pagamento', horas: 0 };
}
// 26/11/2026: dia fixo de renovação (ex.: todo dia 26). Vence às 23:59 de Brasília desse dia.
const fimDoDia = (ano, mes, dia) => Date.UTC(ano, mes, dia, 26, 59, 0);   // 23:59 em Brasília (UTC-3)
function vencNoDia(base, dia, meses){
  const d = new Date(base - 3 * H); return fimDoDia(d.getUTCFullYear(), d.getUTCMonth() + meses, dia);
}
const valorPlano = (plano, tvs) => PLANOS[plano].porMes * PLANOS[plano].meses * Math.max(1, tvs);
function publica(c){
  const { senha, ...resto } = c;
  return { ...resto, situacao: situacao(c), valorPeriodo: valorPlano(c.plano, c.tvs), plano_nome: PLANOS[c.plano]?.nome, diaVenc: c.diaVenc || null };
}
// 26/11/2026: uma conta pode ter várias TVs (c.tvs). TV 1 fica em cfg:<id> (como sempre); TV 2 em diante em cfg:<id>:<n>.
const chaveCfg = (id, t) => t > 1 ? `cfg:${id}:${t}` : 'cfg:' + id;
const nTelas = c => Math.min(50, Math.max(1, c.tvs || 1));
const telaDe = (v, c) => { const n = parseInt(v, 10) || 1; return n >= 1 && n <= nTelas(c) ? n : 0; };
const versaoDe = (c, t) => t > 1 ? (c.cfgEmT?.[t] || 0) : (c.cfgEm || 0);

async function listaIds(){ return (await getJ('contas:ids')) || []; }

export default async function handler(req, res){
  try {
    if (semNuvemNaVercel()) return responder(res, 503, { semNuvem: true, erro: 'O banco de dados ainda não foi ligado na Vercel (Upstash). As contas funcionam assim que ele for conectado.' });
    const url = new URL(req.url, 'http://x'), q = Object.fromEntries(url.searchParams);
    const b = req.method === 'POST' ? await corpo(req) : {};
    const acao = q.acao || b.acao;
    const tok = lerToken(b.token || q.token || (req.headers.authorization || '').replace(/^Bearer /, ''));

    // ---------- TV: pública, pelo id da conta ----------
    if (acao === 'tv'){
      const c = await getJ('conta:' + txt(q.id, 40)); if (!c) return responder(res, 404, { erro: 'Painel não encontrado.' });
      const s = situacao(c);
      if (s.codigo === 'suspensa') return responder(res, 200, { situacao: s, loja: c.loja });
      // 26/11/2026: tempo real. Com o dono mexendo no editor (sinal "vivo" nos últimos 10 min) a TV confere a cada 2,5 s;
      // fora disso, a cada 20 s. Se nada mudou desde a versão que a TV já tem, não manda o painel de novo (economiza banco).
      const rapido = !!(await redis('GET', 'vivo:' + c.id));
      const t = telaDe(q.tela, c); if (!t) return responder(res, 404, { erro: `A TV ${txt(q.tela, 3)} não está no plano desta loja. Fale com a Kairós.` });
      const v = versaoDe(c, t);
      if (q.desde && Number(q.desde) === v) return responder(res, 200, { igual: true, situacao: s, loja: c.loja, cfgEm: v, rapido, tela: t });
      return responder(res, 200, { situacao: s, loja: c.loja, cfg: (await getJ(chaveCfg(c.id, t))) || (t > 1 ? await getJ(chaveCfg(c.id, 1)) : null), cfgEm: v, rapido, tela: t });
    }

    // ---------- admin ----------
    if (acao === 'admin-entrar'){
      // 30/11/2026: equipe com usuário próprio (sócio etc.); usuário "vilson" (ou vazio) usa a senha mestra do ambiente.
      const u = usuarioDe(b.usuario), chaveT = 'admin:tentativas:' + (u || 'mestre');
      const tent = await redis('INCR', chaveT); if (tent === 1) await redis('EXPIRE', chaveT, '900');
      if (tent > 8) return responder(res, 429, { erro: 'Muitas tentativas. Espere 15 minutos.' });
      const equipe = (await getJ('admins')) || [];
      const m = u && equipe.find(a => a.usuario === u && !a.inativo);
      let quem = null;
      if (m && confere(b.senha || '', m.senha)) quem = { usuario: m.usuario, nome: m.nome };
      else if ((!u || u === 'vilson') && ADMIN && igual(b.senha || '', ADMIN)) quem = { usuario: 'vilson', nome: 'Vilson' };
      if (!quem) return responder(res, 403, { erro: 'Usuário ou senha incorretos.' });
      await redis('DEL', chaveT);
      if (m){ m.ultimoAcesso = Date.now(); await setJ('admins', equipe); }
      return responder(res, 200, { token: assinar({ papel: 'admin', quem: quem.usuario, exp: Date.now() + 12 * H }), quem });
    }
    if (acao?.startsWith('admin-')){
      if (tok?.papel !== 'admin') return responder(res, 401, { erro: 'Entre de novo no painel administrativo.' });
      if (acao === 'admin-listar'){
        const ids = await listaIds(); const contas = (await Promise.all(ids.map(id => getJ('conta:' + id)))).filter(Boolean).map(publica);
        const ativas = contas.filter(c => c.situacao.codigo !== 'suspensa');
        return responder(res, 200, { contas, planos: PLANOS, resumo: {
          total: contas.length, ativas: ativas.length, tvs: ativas.reduce((s, c) => s + (c.tvs || 1), 0),
          mrr: ativas.reduce((s, c) => s + PLANOS[c.plano].porMes * (c.tvs || 1), 0),
          atrasadas: contas.filter(c => ['carencia', 'suspensa'].includes(c.situacao.codigo)).length } });
      }
      // ---------- 30/11/2026: equipe (administradores) ----------
      if (acao.startsWith('admin-equipe')){
        const equipe = (await getJ('admins')) || [];
        const semSenha = a => { const { senha, ...r } = a; return r; };
        if (acao === 'admin-equipe-listar') return responder(res, 200, { equipe: [{ usuario: 'vilson', nome: 'Vilson', mestre: true }, ...equipe.map(semSenha)], eu: tok.quem || 'vilson' });
        if (acao === 'admin-equipe-criar'){
          const nome = txt(b.nome, 40); if (!nome) return responder(res, 400, { erro: 'Informe o nome.' });
          const usuario = usuarioDe(b.usuario || nome.split(' ')[0]); if (!usuario) return responder(res, 400, { erro: 'Usuário inválido.' });
          if (usuario === 'vilson' || equipe.some(a => a.usuario === usuario)) return responder(res, 409, { erro: 'Esse usuário já existe. Escolha outro.' });
          const senha = senhaNova();
          equipe.push({ usuario, nome, contato: txt(b.contato, 40), senha: hashSenha(senha), criado: Date.now(), criadoPor: tok.quem || 'vilson' });
          await setJ('admins', equipe);
          return responder(res, 200, { usuario, nome, senha });   // senha aparece UMA vez
        }
        const a = equipe.find(x => x.usuario === usuarioDe(b.usuario)); if (!a) return responder(res, 404, { erro: 'Administrador não encontrado.' });
        if (acao === 'admin-equipe-senha'){ const senha = senhaNova(); a.senha = hashSenha(senha); await setJ('admins', equipe); return responder(res, 200, { usuario: a.usuario, nome: a.nome, senha }); }
        if (acao === 'admin-equipe-ativo'){ if (a.usuario === tok.quem) return responder(res, 400, { erro: 'Você não pode desativar a si mesmo.' }); a.inativo = !b.ativo; await setJ('admins', equipe); return responder(res, 200, { ok: true }); }
        return responder(res, 400, { erro: 'Ação desconhecida.' });
      }
      if (acao === 'admin-criar'){
        const plano = PLANOS[b.plano] ? b.plano : 'mensal', tvs = Math.min(50, Math.max(1, parseInt(b.tvs, 10) || 1));
        const nome = txt(b.nome), loja = txt(b.loja) || nome; if (!loja) return responder(res, 400, { erro: 'Informe o nome da loja.' });
        let usuario = usuarioDe(b.usuario || loja) || 'loja';
        if (await redis('GET', 'usuario:' + usuario)) usuario += '.' + randomBytes(2).toString('hex');
        const senha = escolhida(b.senha) || senhaNova(), id = randomBytes(6).toString('base64url');
        const teste = Math.min(30, Math.max(0, parseInt(b.diasTeste, 10) || 0));
        const c = { id, nome, loja, contato: txt(b.contato, 40), usuario, senha: hashSenha(senha), plano, tvs, endereco: txt(b.endereco, 140), instagram: txt(b.instagram, 40), email: txt(b.email, 80), criadoPor: tok.quem || 'vilson',
          venc: Date.now() + (teste ? teste * D : 0), criada: Date.now(), pagamentos: [], instalacao: { quer: !!b.instalacao, data: txt(b.dataInstalacao, 20), obs: '' }, obs: txt(b.obs, 300) };
        await setJ('conta:' + id, c); await redis('SET', 'usuario:' + usuario, id);
        await setJ('contas:ids', [...await listaIds(), id]);
        return responder(res, 200, { conta: publica(c), usuario, senha });   // a senha aparece UMA vez
      }
      const c = await getJ('conta:' + txt(b.id, 40)); if (!c) return responder(res, 404, { erro: 'Cliente não encontrado.' });
      if (acao === 'admin-pagamento'){
        const plano = PLANOS[b.plano] ? b.plano : c.plano; const p = PLANOS[plano];
        const base = Math.max(c.venc, Date.now());   // pagou adiantado soma; pagou atrasado conta de hoje
        c.plano = plano; c.venc = c.diaVenc ? vencNoDia(c.venc, c.diaVenc, p.meses) : base + p.dias * D; c.bloqueioManual = false;
        if (c.diaVenc && c.venc < Date.now()) while (c.venc < Date.now()) c.venc = vencNoDia(c.venc, c.diaVenc, 1);   // atrasou mais de um mês: anda até o próximo dia fixo
        c.pagamentos = [...(c.pagamentos || []), { ts: Date.now(), valor: Number(b.valor) || valorPlano(plano, c.tvs), plano, forma: txt(b.forma, 20) || 'Pix', obs: txt(b.obs, 120) }].slice(-60);
      } else if (acao === 'admin-editar'){
        if (b.loja !== undefined) c.loja = txt(b.loja); if (b.nome !== undefined) c.nome = txt(b.nome);
        if (b.contato !== undefined) c.contato = txt(b.contato, 40); if (b.obs !== undefined) c.obs = txt(b.obs, 300);
        ['endereco', 'instagram', 'email'].forEach(k => { if (b[k] !== undefined) c[k] = txt(b[k], k === 'endereco' ? 140 : 80); });
        if (b.links !== undefined) c.links = String(b.links || '').split(/\s+/).filter(l => /^https:\/\/[\w.-]+\.[a-z]{2,}(\/[\w\/?=&.-]*)?$/i.test(l)).slice(0, 50);
        if (b.tvs !== undefined) c.tvs = Math.min(50, Math.max(1, parseInt(b.tvs, 10) || 1));
        if (PLANOS[b.plano]) c.plano = b.plano;
        if (b.venc) { const t = Date.parse(b.venc + 'T23:59:00-03:00'); if (t) c.venc = t; }
        if (b.diaVenc !== undefined){ const d = parseInt(b.diaVenc, 10); c.diaVenc = d >= 1 && d <= 28 ? d : null; }
        if (b.instalacao) c.instalacao = { quer: !!b.instalacao.quer, data: txt(b.instalacao.data, 20), obs: txt(b.instalacao.obs, 200) };
      } else if (acao === 'admin-bloquear'){
        c.bloqueioManual = !!b.bloquear;
      } else if (acao === 'admin-nova-senha'){
        const senha = escolhida(b.senha) || senhaNova(); c.senha = hashSenha(senha); await setJ('conta:' + c.id, c);
        return responder(res, 200, { conta: publica(c), usuario: c.usuario, senha });
      } else if (acao === 'admin-arquivar'){
        c.arquivada = true; c.bloqueioManual = true;   // nunca apaga: só tira da operação
      } else return responder(res, 400, { erro: 'Ação desconhecida.' });
      await setJ('conta:' + c.id, c);
      return responder(res, 200, { conta: publica(c) });
    }

    // ---------- dono do açougue ----------
    if (acao === 'entrar'){
      const usuario = usuarioDe(b.usuario), chave = 'login:' + usuario;
      const tent = await redis('INCR', chave); if (tent === 1) await redis('EXPIRE', chave, '900');
      if (tent > 10) return responder(res, 429, { erro: 'Muitas tentativas. Espere 15 minutos.' });
      const id = await redis('GET', 'usuario:' + usuario); const c = id && await getJ('conta:' + id);
      if (!c || !confere(b.senha || '', c.senha) || c.arquivada) return responder(res, 403, { erro: 'Usuário ou senha incorretos.' });
      await redis('DEL', chave);
      return responder(res, 200, { token: assinar({ papel: 'dono', id: c.id, exp: Date.now() + 30 * D }), conta: publica(c), cfg: await getJ('cfg:' + c.id) });
    }
    if (tok?.papel !== 'dono') return responder(res, 401, { erro: 'Entre de novo com seu usuário e senha.' });
    const c = await getJ('conta:' + tok.id); if (!c) return responder(res, 404, { erro: 'Conta não encontrada.' });
    if (acao === 'minha') return responder(res, 200, { conta: publica(c), planos: PLANOS });
    if (acao === 'painel'){   // o dono escolheu qual TV editar
      const t = telaDe(b.tela, c); if (!t) return responder(res, 404, { erro: 'Essa TV não está no seu plano.' });
      const cfg = await getJ(chaveCfg(c.id, t));
      return responder(res, 200, { tela: t, telas: nTelas(c), cfg: cfg || (t > 1 ? await getJ(chaveCfg(c.id, 1)) : null), copia: !cfg && t > 1 });
    }
    if (acao === 'salvar'){
      if (situacao(c).codigo === 'suspensa') return responder(res, 402, { erro: 'Painel suspenso por falta de pagamento. Fale com a Kairós para reativar.' });
      if (!b.cfg || !Array.isArray(b.cfg.itens) || !b.cfg.itens.length) return responder(res, 400, { erro: 'O painel precisa de pelo menos um corte com preço.' });
      const json = JSON.stringify(b.cfg); if (json.length > LIMITE_CFG) return responder(res, 413, { erro: 'O painel ficou grande demais (fotos). Use fotos menores ou menos fotos.' });
      const t = telaDe(b.tela, c); if (!t) return responder(res, 404, { erro: 'Essa TV não está no seu plano.' });
      await redis('SET', chaveCfg(c.id, t), json);
      if (t > 1) c.cfgEmT = { ...(c.cfgEmT || {}), [t]: Date.now() }; else c.cfgEm = Date.now();
      await setJ('conta:' + c.id, c);
      await redis('SET', 'vivo:' + c.id, '1', 'EX', '600');
      return responder(res, 200, { ok: true, tela: t, salvoEm: versaoDe(c, t) });
    }
    if (acao === 'vivo'){ await redis('SET', 'vivo:' + c.id, '1', 'EX', '600'); return responder(res, 200, { ok: true }); }   // editor aberto: TV fica no modo rápido
    if (acao === 'agendar'){
      c.instalacao = { quer: true, data: txt(b.data, 20), obs: txt(b.obs, 200), pedidoEm: Date.now() }; await setJ('conta:' + c.id, c);
      return responder(res, 200, { ok: true });
    }
    return responder(res, 400, { erro: 'Ação desconhecida.' });
  } catch (e){
    return responder(res, 500, { erro: 'O sistema não respondeu agora. Tente de novo em instantes.', detalhe: String(e.message || e).slice(0, 120) });
  }
}
