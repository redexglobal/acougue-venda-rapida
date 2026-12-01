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

// 30/11/2026: movimentação da equipe (quem fez o quê), últimas 3000
async function registrar(tok, acao, c, detalhe = ''){
  try {
    await redis('LPUSH', 'log:equipe', JSON.stringify({ ts: Date.now(), quem: tok?.quem || (tok?.papel === 'dono' ? 'dono' : 'vilson'), nivel: tok?.nivel || (tok?.papel === 'dono' ? 'dono' : 'admin'),
      acao, cliente: c ? { id: c.id, loja: c.loja, vendedor: c.vendedor || null } : null, detalhe: String(detalhe).slice(0, 200) }));
    if (Math.random() < 0.05) await redis('LTRIM', 'log:equipe', '0', '2999');
  } catch {}
}
// endereço -> latitude/longitude (OpenStreetMap). Só o endereço da loja (público) sai daqui.
async function geocodificar(endereco){
  if (!endereco || endereco.length < 8) return null;
  // tenta o endereço inteiro e depois versões mais simples (sem quadra/lote, só rua + cidade, só bairro + cidade)
  const partes = endereco.split(/\s*[,·;]\s*|\s+-\s+/).map(x => x.trim()).filter(x => x && !/^(q(d|uadra)?\.?\s*\d+|l(t|ote)?\.?\s*\d+|n[ºo°]?\s*\d+|\d+|cep.*|\d{5}-?\d{3})$/i.test(x));
  const tent = [endereco, partes.join(', '), [partes[0], partes.at(-1)].join(', '), partes.slice(-2).join(', ')].filter((x, i, l) => x && l.indexOf(x) === i);
  for (const t of tent.slice(0, 4)){
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=br&q=' + encodeURIComponent(t), { headers: { 'User-Agent': 'acougue-venda-rapida/1.0 (painel de precos)', 'Accept-Language': 'pt-BR' }, signal: AbortSignal.timeout(5000) });
      const j = await r.json(); if (j[0]) return { lat: +(+j[0].lat).toFixed(6), lng: +(+j[0].lon).toFixed(6), auto: true, aprox: t !== endereco };
    } catch {}
  }
  return null;
}
const MIDIA_MAX = 4 * 1024 * 1024;   // ~3 MB de arquivo (base64 ocupa 33% a mais)
const ehAdmin = tok => tok?.papel === 'admin' && (tok.nivel || 'admin') === 'admin';
const meuCliente = (tok, c) => ehAdmin(tok) || (c && c.vendedor && c.vendedor === tok?.quem);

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

    // ---------- 30/11/2026: fotos e vídeos das promoções (servidos para a TV) ----------
    if (acao === 'ver-midia'){
      const v = await redis('GET', 'midia:' + txt(q.id, 40)); if (!v) return responder(res, 404, { erro: 'Arquivo não encontrado.' });
      const m = String(v).match(/^data:([\w/+.-]+);base64,(.*)$/s); if (!m) return responder(res, 404, { erro: 'Arquivo inválido.' });
      const buf = Buffer.from(m[2], 'base64');
      res.statusCode = 200; res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Accept-Ranges', 'bytes');
      const rg = String(req.headers.range || '').match(/bytes=(\d*)-(\d*)/);   // vídeo no Safari/TV pede por partes
      if (rg){ const ini = rg[1] ? +rg[1] : 0, fim = rg[2] ? Math.min(+rg[2], buf.length - 1) : buf.length - 1;
        res.statusCode = 206; res.setHeader('Content-Range', `bytes ${ini}-${fim}/${buf.length}`); res.setHeader('Content-Length', fim - ini + 1); return res.end(buf.subarray(ini, fim + 1)); }
      res.setHeader('Content-Length', buf.length); return res.end(buf);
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
      if (m && confere(b.senha || '', m.senha)) quem = { usuario: m.usuario, nome: m.nome, nivel: m.nivel || 'admin' };
      else if ((!u || u === 'vilson') && ADMIN && igual(b.senha || '', ADMIN)) quem = { usuario: 'vilson', nome: 'Vilson', nivel: 'admin' };
      if (!quem) return responder(res, 403, { erro: 'Usuário ou senha incorretos.' });
      await redis('DEL', chaveT);
      if (m){ m.ultimoAcesso = Date.now(); await setJ('admins', equipe); }
      const tk = { papel: 'admin', quem: quem.usuario, nivel: quem.nivel, exp: Date.now() + 12 * H };
      await registrar(tk, 'entrou no painel');
      return responder(res, 200, { token: assinar(tk), quem });
    }
    if (acao?.startsWith('admin-')){
      if (tok?.papel !== 'admin') return responder(res, 401, { erro: 'Entre de novo no painel administrativo.' });
      const SO_ADMIN = ['admin-pagamento', 'admin-bloquear', 'admin-arquivar', 'admin-equipe-criar', 'admin-equipe-senha', 'admin-equipe-ativo', 'admin-equipe-editar'];
      if (SO_ADMIN.includes(acao) && !ehAdmin(tok)) return responder(res, 403, { erro: 'Só administrador pode fazer isso.' });
      if (acao === 'admin-eu') return responder(res, 200, { quem: tok.quem, nivel: tok.nivel || 'admin' });
      if (acao === 'admin-minha-senha'){   // cada um troca a própria senha
        const nova = String(b.nova || ''); if (nova.length < 8) return responder(res, 400, { erro: 'A senha nova precisa de pelo menos 8 caracteres.' });
        const equipe = (await getJ('admins')) || []; let a = equipe.find(x => x.usuario === tok.quem);
        const ok = a ? confere(b.atual || '', a.senha) : (tok.quem === 'vilson' && ADMIN && igual(b.atual || '', ADMIN));
        if (!ok) return responder(res, 403, { erro: 'A senha atual não confere.' });
        if (!a){ a = { usuario: tok.quem, nome: 'Vilson', nivel: 'admin', criado: Date.now(), criadoPor: 'vilson' }; equipe.unshift(a); }
        a.senha = hashSenha(nova); await setJ('admins', equipe); await registrar(tok, 'trocou a própria senha');
        return responder(res, 200, { ok: true });
      }
      if (acao === 'admin-log'){
        const l = (await redis('LRANGE', 'log:equipe', '0', '799')).map(x => { try { return typeof x === 'string' ? JSON.parse(x) : x; } catch { return null; } }).filter(Boolean);
        return responder(res, 200, { log: ehAdmin(tok) ? l : l.filter(e => e.quem === tok.quem || e.cliente?.vendedor === tok.quem) });
      }
      if (acao === 'admin-mapa'){
        const ids = await listaIds(); const contas = (await Promise.all(ids.map(id => getJ('conta:' + id)))).filter(c => c && !c.arquivada && meuCliente(tok, c));
        return responder(res, 200, { lugares: contas.map(c => ({ id: c.id, loja: c.loja, endereco: c.endereco || '', geo: c.geo || null, situacao: situacao(c), vendedor: c.vendedor || null, tvs: c.tvs || 1 })) });
      }
      if (acao === 'admin-listar'){
        const ids = await listaIds(); const contas = (await Promise.all(ids.map(id => getJ('conta:' + id)))).filter(c => c && meuCliente(tok, c)).map(publica);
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
        if (acao === 'admin-equipe-listar'){
          const lista = equipe.some(a => a.usuario === 'vilson') ? equipe : [{ usuario: 'vilson', nome: 'Vilson', nivel: 'admin', mestre: true }, ...equipe];
          const ids = await listaIds(); const contas = (await Promise.all(ids.map(id => getJ('conta:' + id)))).filter(c => c && !c.arquivada);
          const porV = u => contas.filter(c => c.vendedor === u);
          const comStats = a => { const cs = porV(a.usuario).filter(c => situacao(c).codigo !== 'suspensa'); const mrr = cs.reduce((t, c) => t + PLANOS[c.plano].porMes * (c.tvs || 1), 0);
            return { ...semSenha(a), mestre: a.mestre || a.usuario === 'vilson', nivel: a.nivel || 'admin', clientes: porV(a.usuario).length, ativos: cs.length, mrr, comissaoMes: Math.round(mrr * (a.comissao || 0)) / 100 }; };
          const vis = ehAdmin(tok) ? lista : lista.filter(a => a.usuario === tok.quem);
          return responder(res, 200, { equipe: vis.map(comStats), eu: tok.quem || 'vilson', nivel: tok.nivel || 'admin' });
        }
        if (acao === 'admin-equipe-criar'){
          const nome = txt(b.nome, 40); if (!nome) return responder(res, 400, { erro: 'Informe o nome.' });
          const usuario = usuarioDe(b.usuario || nome.split(' ')[0]); if (!usuario) return responder(res, 400, { erro: 'Usuário inválido.' });
          if (usuario === 'vilson' || equipe.some(a => a.usuario === usuario)) return responder(res, 409, { erro: 'Esse usuário já existe. Escolha outro.' });
          const senha = senhaNova();
          const nivel = b.nivel === 'vendedor' ? 'vendedor' : 'admin';
          equipe.push({ usuario, nome, nivel, contato: txt(b.contato, 40), cidade: txt(b.cidade, 60), comissao: Math.min(100, Math.max(0, +b.comissao || 0)), senha: hashSenha(senha), criado: Date.now(), criadoPor: tok.quem || 'vilson' });
          await setJ('admins', equipe); await registrar(tok, `criou ${nivel === 'vendedor' ? 'o vendedor' : 'o administrador'} ${nome} (${usuario})`);
          return responder(res, 200, { usuario, nome, senha });   // senha aparece UMA vez
        }
        const a = equipe.find(x => x.usuario === usuarioDe(b.usuario)); if (!a) return responder(res, 404, { erro: 'Administrador não encontrado.' });
        if (acao === 'admin-equipe-editar'){ if (b.nome) a.nome = txt(b.nome, 40); if (b.contato !== undefined) a.contato = txt(b.contato, 40); if (b.cidade !== undefined) a.cidade = txt(b.cidade, 60); if (b.comissao !== undefined) a.comissao = Math.min(100, Math.max(0, +b.comissao || 0)); if (['admin', 'vendedor'].includes(b.nivel) && a.usuario !== 'vilson') a.nivel = b.nivel; await setJ('admins', equipe); await registrar(tok, `editou ${a.nome}`); return responder(res, 200, { ok: true }); }
        if (acao === 'admin-equipe-senha'){ const senha = senhaNova(); a.senha = hashSenha(senha); await setJ('admins', equipe); await registrar(tok, `gerou senha nova para ${a.nome}`); return responder(res, 200, { usuario: a.usuario, nome: a.nome, senha }); }
        if (acao === 'admin-equipe-ativo'){ if (a.usuario === tok.quem) return responder(res, 400, { erro: 'Você não pode desativar a si mesmo.' }); a.inativo = !b.ativo; await setJ('admins', equipe); await registrar(tok, `${a.inativo ? 'desativou' : 'reativou'} ${a.nome}`); return responder(res, 200, { ok: true }); }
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
          vendedor: ehAdmin(tok) ? (usuarioDe(b.vendedor) || null) : tok.quem, geo: await geocodificar(txt(b.endereco, 140)),
          venc: Date.now() + (teste ? teste * D : 0), criada: Date.now(), pagamentos: [], instalacao: { quer: !!b.instalacao, data: txt(b.dataInstalacao, 20), obs: '' }, obs: txt(b.obs, 300) };
        await setJ('conta:' + id, c); await redis('SET', 'usuario:' + usuario, id);
        await setJ('contas:ids', [...await listaIds(), id]);
        await registrar(tok, 'criou o cliente', c, `${PLANOS[plano].nome} · ${tvs} TV(s)`);
        return responder(res, 200, { conta: publica(c), usuario, senha });   // a senha aparece UMA vez
      }
      const c = await getJ('conta:' + txt(b.id, 40)); if (!c || !meuCliente(tok, c)) return responder(res, 404, { erro: 'Cliente não encontrado.' });
      let feito = '', det = '';
      if (acao === 'admin-pagamento'){
        const plano = PLANOS[b.plano] ? b.plano : c.plano; const p = PLANOS[plano];
        const base = Math.max(c.venc, Date.now());   // pagou adiantado soma; pagou atrasado conta de hoje
        c.plano = plano; c.venc = c.diaVenc ? vencNoDia(c.venc, c.diaVenc, p.meses) : base + p.dias * D; c.bloqueioManual = false;
        if (c.diaVenc && c.venc < Date.now()) while (c.venc < Date.now()) c.venc = vencNoDia(c.venc, c.diaVenc, 1);   // atrasou mais de um mês: anda até o próximo dia fixo
        c.pagamentos = [...(c.pagamentos || []), { ts: Date.now(), valor: Number(b.valor) || valorPlano(plano, c.tvs), plano, forma: txt(b.forma, 20) || 'Pix', obs: txt(b.obs, 120), por: tok.quem || 'vilson' }].slice(-60);
        feito = 'registrou pagamento'; det = `${c.pagamentos.at(-1).valor.toFixed(2).replace('.', ',')} · ${p.nome} · ${c.pagamentos.at(-1).forma}`;
      } else if (acao === 'admin-editar'){
        feito = 'editou os dados';
        if (!ehAdmin(tok)){ ['tvs', 'plano', 'venc', 'diaVenc', 'vendedor'].forEach(k => delete b[k]); }
        if (b.vendedor !== undefined) c.vendedor = usuarioDe(b.vendedor) || null;
        if (b.endereco !== undefined && txt(b.endereco, 140) !== (c.endereco || '')){ const g = await geocodificar(txt(b.endereco, 140)); if (g) c.geo = g; }
        if (b.geo && isFinite(b.geo.lat) && isFinite(b.geo.lng) && Math.abs(b.geo.lat) <= 90 && Math.abs(b.geo.lng) <= 180){ c.geo = { lat: +(+b.geo.lat).toFixed(6), lng: +(+b.geo.lng).toFixed(6), auto: false }; feito = 'ajustou o ponto no mapa'; }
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
        c.bloqueioManual = !!b.bloquear; feito = b.bloquear ? 'suspendeu o cliente' : 'reativou o cliente';
      } else if (acao === 'admin-nova-senha'){
        const senha = escolhida(b.senha) || senhaNova(); c.senha = hashSenha(senha); await setJ('conta:' + c.id, c); await registrar(tok, 'trocou a senha do dono', c);
        return responder(res, 200, { conta: publica(c), usuario: c.usuario, senha });
      } else if (acao === 'admin-arquivar'){
        c.arquivada = true; c.bloqueioManual = true; feito = 'arquivou o cliente';   // nunca apaga: só tira da operação
      } else return responder(res, 400, { erro: 'Ação desconhecida.' });
      await setJ('conta:' + c.id, c);
      if (feito) await registrar(tok, feito, c, det);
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
      if (!(await redis('GET', `logdono:${c.id}:${t}`))){ await redis('SET', `logdono:${c.id}:${t}`, '1', 'EX', '600'); await registrar(tok, `mexeu no painel da TV ${t}`, c); }
      return responder(res, 200, { ok: true, tela: t, salvoEm: versaoDe(c, t) });
    }
    if (acao === 'midia'){   // 30/11/2026: foto ou vídeo curto da promoção
      if (situacao(c).codigo === 'suspensa') return responder(res, 402, { erro: 'Painel suspenso.' });
      const d = String(b.dados || ''); if (!/^data:(image\/(webp|jpeg|png)|video\/(mp4|webm|quicktime));base64,/.test(d)) return responder(res, 400, { erro: 'Envie foto (JPG, PNG, WebP) ou vídeo (MP4, WebM, MOV).' });
      if (d.length > MIDIA_MAX) return responder(res, 413, { erro: 'Arquivo grande demais. Vídeo de até 5 segundos e até 3 MB.' });
      const id = c.id + '-' + randomBytes(8).toString('base64url');
      await redis('SET', 'midia:' + id, d);
      await redis('RPUSH', 'midias:' + c.id, id);
      return responder(res, 200, { ok: true, url: '/api/conta?acao=ver-midia&id=' + id });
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
