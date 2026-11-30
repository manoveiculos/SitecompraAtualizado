// ===========================================================================
// MÓDULO DE INTELIGÊNCIA DE TRÁFEGO, COMPORTAMENTO E ROI DE ANÚNCIOS
// ===========================================================================
//
// Permite ao administrador acompanhar em tempo real:
// 1. Quantos visitantes entram por cada origem:
//    - Google Ads (gclid, gbraid, wbraid, utm_source=google pago)
//    - Facebook / Instagram Ads (fbclid, utm_source=facebook/instagram/meta pago)
//    - OpenAI Ads / ChatGPT Ads (oppref, __oppref, utm_source=openai/chatgpt pago)
//    - Visitas Orgânicas & Diretas (Busca orgânica, acesso direto, IA orgânica, etc.)
// 2. O que cada visitante faz dentro do site: carros vistos (com TEMPO ATIVO em
//    cada um), fotos, simulações, consultas de placa, WhatsApp e leads.
// 3. De onde é (cidade/UF), em que aparelho está e, quando se identifica, quem é
//    no Manos CRM.
// 4. Se a verba gasta em cada plataforma está trazendo o resultado esperado.
//
// Armazenamento: cache quente em memória + data/trafego-store.json (debounce) e,
// quando SUPABASE_SERVICE_ROLE_KEY existe, espelho durável em trafego_eventos
// (ver supabase/trafego_inteligencia.sql).
// ===========================================================================

import type { Express, Request, Response } from 'express';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { lerScores } from './leadStats';
import { parseUserAgent, resolverGeo } from './trafegoGeo';
import { contextoMeta, metaAdsConfigurado, type PedidoMeta } from './trafegoMeta';
import {
  buscarLeadPorTelefone,
  crmAtivo,
  espelharEventos,
  espelharVisitante,
  gravarResumoNoLead,
  montarResumo,
  normalizarTelefone,
  rest,
} from './trafegoCrm';
import {
  codigosPendentes,
  completarVeiculoDoCodigo,
  espelharCodigo,
  linhaParaEvento,
  novoRegistroCodigo,
  vincularCodigo,
  type CodigoRef,
} from './trafegoVinculo';
import {
  ACOES_VALIDAS,
  alvoDemografiaMeta,
  codigoRefValido,
  faixaEtariaDeIdade,
  type FunilWhatsApp,
  type LinhaFunil,
  type EventoJornadaVisitante,
  type OrigemTrafegoMacro,
  type TipoAcaoVisitante,
  type VisitanteIdentificado,
} from '../src/lib/trafegoInteligencia';

export type { EventoJornadaVisitante, OrigemTrafegoMacro, TipoAcaoVisitante };

export interface VerbaCanaisConfig {
  periodo_referencia: string;
  verba_google_ads: number;
  verba_facebook_ads: number;
  verba_openai_ads: number;
  meta_cpl_desejado: number; // Custo máximo desejado por Lead/WhatsApp (ex: R$ 35)
  ticket_medio_lucro: number; // Margem/comissão média por venda para estimativa de ROAS
  vendas_google_ads: number;
  vendas_facebook_ads: number;
  vendas_openai_ads: number;
  vendas_organico: number;
  updated_at: string;
}

interface TrafegoStoreData {
  eventos: EventoJornadaVisitante[];
  verba: VerbaCanaisConfig;
  visitantes: Record<string, VisitanteIdentificado>;
  /** Códigos "ref" dos cliques de WhatsApp (14 dias). Espelho durável: trafego_codigos. */
  codigos: Record<string, CodigoRef>;
}

const DATA_DIR = path.join(process.cwd(), 'data');
const TRAFEGO_FILE = path.join(DATA_DIR, 'trafego-store.json');
const OFERTAS_FILE = path.join(DATA_DIR, 'ofertas-store.json');
const MAX_EVENTOS = 8000;
const FLUSH_MS = 5000;

const DEFAULT_VERBA: VerbaCanaisConfig = {
  periodo_referencia: 'Mês Atual',
  verba_google_ads: 0,
  verba_facebook_ads: 0,
  verba_openai_ads: 0,
  meta_cpl_desejado: 40,
  ticket_medio_lucro: 4500,
  vendas_google_ads: 0,
  vendas_facebook_ads: 0,
  vendas_openai_ads: 0,
  vendas_organico: 0,
  // Data zero: a verba salva no Supabase sempre vence o padrão depois de um deploy.
  updated_at: '1970-01-01T00:00:00.000Z',
};

// ---------------------------------------------------------------------------
// Store em memória (um evento de dwell chega a cada ~20s por visitante ativo;
// reler e regravar o JSON inteiro a cada um não escala).
// ---------------------------------------------------------------------------

let memoria: TrafegoStoreData | null = null;
const indicePorId = new Map<string, EventoJornadaVisitante>();
const sujosParaEspelho = new Set<string>();
let timerFlush: NodeJS.Timeout | null = null;

function carregarDoDisco(): TrafegoStoreData {
  try {
    if (existsSync(TRAFEGO_FILE)) {
      const parsed = JSON.parse(readFileSync(TRAFEGO_FILE, 'utf8'));
      return {
        eventos: Array.isArray(parsed.eventos) ? parsed.eventos : [],
        verba: { ...DEFAULT_VERBA, ...(parsed.verba || {}) },
        visitantes: parsed.visitantes && typeof parsed.visitantes === 'object' ? parsed.visitantes : {},
        codigos: parsed.codigos && typeof parsed.codigos === 'object' ? parsed.codigos : {},
      };
    }
  } catch (err) {
    console.warn('[trafego] falha ao ler store:', err);
  }
  return { eventos: [], verba: { ...DEFAULT_VERBA }, visitantes: {}, codigos: {} };
}

/** Remove do arquivo os códigos vencidos (o Supabase guarda o histórico). */
function podarCodigos(s: TrafegoStoreData): void {
  const agora = Date.now();
  for (const [k, c] of Object.entries(s.codigos)) {
    if (new Date(c.expira_em).getTime() < agora) delete s.codigos[k];
  }
}

function store(): TrafegoStoreData {
  if (!memoria) {
    memoria = carregarDoDisco();
    for (const e of memoria.eventos) indicePorId.set(e.id, e);
  }
  return memoria;
}

function gravarNoDisco(): void {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    podarCodigos(store());
    writeFileSync(TRAFEGO_FILE, JSON.stringify(store()), 'utf8');
  } catch (err) {
    console.warn('[trafego] falha ao gravar store:', err);
  }
}

function agendarFlush(): void {
  if (timerFlush) return;
  timerFlush = setTimeout(() => {
    timerFlush = null;
    gravarNoDisco();
    if (sujosParaEspelho.size > 0) {
      const lote = Array.from(sujosParaEspelho)
        .map((id) => indicePorId.get(id))
        .filter((e): e is EventoJornadaVisitante => Boolean(e));
      sujosParaEspelho.clear();
      void espelharEventos(lote);
    }
  }, FLUSH_MS);
  timerFlush.unref?.();
}

/** Insere ou ATUALIZA por id: o dwell time reaproveita o mesmo evento a cada ping. */
export function registrarEventoTrafegoInterno(evento: EventoJornadaVisitante): EventoJornadaVisitante {
  const s = store();
  const existente = indicePorId.get(evento.id);

  if (existente) {
    existente.atualizado_em = new Date().toISOString();
    existente.tempo_segundos = Math.max(Number(existente.tempo_segundos) || 0, Number(evento.tempo_segundos) || 0);
    existente.fotos_vistas = Math.max(Number(existente.fotos_vistas) || 0, Number(evento.fotos_vistas) || 0);
    existente.scroll_max = Math.max(Number(existente.scroll_max) || 0, Number(evento.scroll_max) || 0);
    existente.abriu_galeria = Boolean(existente.abriu_galeria || evento.abriu_galeria);
    const merged: Record<string, number> = { ...(existente.interacoes || {}) };
    for (const [k, v] of Object.entries(evento.interacoes || {})) merged[k] = Math.max(merged[k] || 0, v);
    existente.interacoes = merged;
    if (!existente.veiculo_nome && evento.veiculo_nome) existente.veiculo_nome = evento.veiculo_nome;
    if (!existente.cidade && evento.cidade) {
      existente.cidade = evento.cidade;
      existente.uf = evento.uf ?? existente.uf ?? null;
    }
    sujosParaEspelho.add(existente.id);
    agendarFlush();
    return existente;
  }

  s.eventos.unshift(evento);
  indicePorId.set(evento.id, evento);
  if (s.eventos.length > MAX_EVENTOS) {
    for (const removido of s.eventos.splice(MAX_EVENTOS)) indicePorId.delete(removido.id);
  }
  sujosParaEspelho.add(evento.id);
  agendarFlush();
  return evento;
}

// ---------------------------------------------------------------------------
// Classificação de origem
// ---------------------------------------------------------------------------

/**
 * Classifica com precisão cirúrgica em qual dos 4 grandes grupos o acesso se encaixa:
 * - `google_ads`
 * - `facebook_ads`
 * - `openai_ads`
 * - `organico`
 */
export function classificarOrigemMacro(dados: {
  canal?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  gclid?: string | null;
  gbraid?: string | null;
  wbraid?: string | null;
  fbclid?: string | null;
  oppref?: string | null;
  referrer?: string | null;
}): { macro: OrigemTrafegoMacro; subOrigem: string } {
  const src = (dados.utm_source || '').toLowerCase().trim();
  const med = (dados.utm_medium || '').toLowerCase().trim();
  const canal = (dados.canal || '').toLowerCase().trim();
  const ref = (dados.referrer || '').toLowerCase().trim();
  const midiaPaga =
    /cpc|ppc|paid|paid_social|pmax|display|ads|sponsored|trafego_pago|campanha|remarketing|catalogo/i.test(
      med,
    ) || Boolean(dados.utm_campaign);

  // 1. OpenAI Ads (ChatGPT Ads)
  if (
    dados.oppref ||
    canal === 'openai_ads' ||
    src === 'openai_ads' ||
    ((src.includes('openai') || src.includes('chatgpt')) && midiaPaga)
  ) {
    return {
      macro: 'openai_ads',
      subOrigem: dados.oppref ? 'OpenAI Ads (Clique oppref)' : `OpenAI Ads (${src || 'campanha'})`,
    };
  }

  // 2. Facebook / Instagram / Meta Ads
  if (
    dados.fbclid ||
    canal === 'meta_ads' ||
    src === 'meta_ads' ||
    src === 'facebook_ads' ||
    src === 'instagram_ads' ||
    src === 'fb' ||
    src === 'ig' ||
    ((src.includes('facebook') || src.includes('instagram') || src.includes('meta')) &&
      (midiaPaga || !med || med !== 'organico'))
  ) {
    const rede = src.includes('ig') || src.includes('instagram') ? 'Instagram Ads' : 'Facebook / Meta Ads';
    return {
      macro: 'facebook_ads',
      subOrigem: dados.fbclid ? `${rede} (fbclid)` : rede,
    };
  }

  // 3. Google Ads
  if (
    dados.gclid ||
    dados.gbraid ||
    dados.wbraid ||
    canal === 'google_ads' ||
    src === 'google_ads' ||
    src === 'adwords' ||
    ((src.includes('google') || src.includes('youtube')) && midiaPaga)
  ) {
    return {
      macro: 'google_ads',
      subOrigem: dados.gclid ? 'Google Ads (gclid)' : 'Google Ads (UTM)',
    };
  }

  // 4. Visitas Orgânicas & Diretas
  if (src.includes('chatgpt') || ref.includes('chatgpt.com') || ref.includes('openai.com') || canal === 'chatgpt') {
    return { macro: 'organico', subOrigem: 'ChatGPT (Orgânico)' };
  }
  if (ref.includes('google.') || canal === 'google_organico' || src === 'google') {
    return { macro: 'organico', subOrigem: 'Google (Busca Orgânica)' };
  }
  if (ref.includes('instagram.com') || canal === 'instagram_organico') {
    return { macro: 'organico', subOrigem: 'Instagram (Perfil / Orgânico)' };
  }
  if (ref.includes('facebook.com') || canal === 'facebook_organico') {
    return { macro: 'organico', subOrigem: 'Facebook (Orgânico)' };
  }
  if (ref.includes('perplexity.ai') || canal === 'perplexity') {
    return { macro: 'organico', subOrigem: 'Perplexity AI (Orgânico)' };
  }
  if (ref.includes('bing.com') || canal === 'bing_organico') {
    return { macro: 'organico', subOrigem: 'Bing (Orgânico)' };
  }
  if (ref.includes('manosveiculos.com.br') || canal === 'site_principal') {
    return { macro: 'organico', subOrigem: 'Site Principal Manos' };
  }
  return { macro: 'organico', subOrigem: 'Acesso Direto / Orgânico' };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getExpectedAdminPasswords(): string[] {
  const candidates = [
    process.env.OFERTAS_ADMIN_PASSWORD,
    process.env.VITE_OFERTAS_ADMIN_PASSWORD,
    process.env.REPASSE_ADMIN_PASSWORD,
    process.env.VITE_REPASSE_ADMIN_PASSWORD,
    process.env.VITE_ADMIN_PASSWORD,
    process.env.PANEL_PASSWORD,
    'manos2026',
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean);
  return Array.from(new Set(candidates));
}

function verificarSenhaAdmin(req: Request): boolean {
  const headerKey = String(req.headers['x-ofertas-admin-key'] || '').trim();
  const queryKey = typeof req.query.key === 'string' ? req.query.key.trim() : '';
  const bodyKey = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  const candidate = headerKey || queryKey || bodyKey;
  if (!candidate) return false;
  return getExpectedAdminPasswords().includes(candidate);
}

const texto = (v: unknown, max: number): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

const idMeta = (v: unknown): string | null => (/^\d{8,20}$/.test(String(v ?? '')) ? String(v) : null);

function semQuery(pagina: string): string {
  return pagina.split(/[?#]/)[0] || '/';
}

/**
 * Recupera o veículo a partir da URL (/estoque/<slug>-<id>) quando o evento não
 * trouxe o nome. Antes disso o card caía no fallback `pagina` e mostrava
 * "Viu Veículo: /".
 */
export function veiculoDoPath(pagina: string): { id: string | null; nome: string } | null {
  const m = semQuery(pagina).match(/^\/(?:estoque|veiculo|ofertas)\/([^/]+)/);
  if (!m) return null;
  let slug = m[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    /* mantém o slug cru */
  }
  const id = slug.match(/-(\d{5,})$/)?.[1] ?? null;
  const nome = slug
    .replace(/-\d{5,}$/, '')
    .split('-')
    .filter(Boolean)
    .map((p) => (p.length <= 3 && /\d/.test(p) ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1)))
    .join(' ');
  return nome ? { id, nome } : null;
}

/**
 * Também importa eventos já gravados em `ofertas-store.json` (caso não estejam
 * no store de tráfego ainda) para que o painel já nasça povoado com os acessos
 * existentes de `/ofertas` e `/consultor`.
 */
function mesclarEventosExistentes(eventosAtuais: EventoJornadaVisitante[]): EventoJornadaVisitante[] {
  const ids = new Set(eventosAtuais.map((e) => e.id));
  const extras: EventoJornadaVisitante[] = [];

  try {
    if (existsSync(OFERTAS_FILE)) {
      const raw = readFileSync(OFERTAS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      const metricas = Array.isArray(parsed.metricas) ? parsed.metricas : [];
      for (const m of metricas) {
        const eid = String(m.event_id || m.id || '');
        if (!eid || ids.has(eid)) continue;
        ids.add(eid);

        const classif = classificarOrigemMacro({
          canal: m.canal,
          utm_source: m.utm_source,
          utm_medium: m.utm_medium,
          utm_campaign: m.utm_campaign,
          gclid: m.gclid,
          fbclid: m.fbclid,
          oppref: m.oppref,
          referrer: m.referrer,
        });

        let acao: TipoAcaoVisitante = 'page_view';
        if (m.evento === 'ViewContent') acao = 'view_vehicle';
        else if (m.evento === 'WhatsAppClick' || m.evento === 'Contact') acao = 'whatsapp_click';

        let pathname = '/ofertas';
        if (m.page_url) {
          try {
            pathname = new URL(m.page_url).pathname;
          } catch {
            pathname = String(m.page_url);
          }
        } else if (m.veiculo_slug) {
          pathname = `/ofertas/${m.veiculo_slug}`;
        }

        const doPath = !m.veiculo_nome ? veiculoDoPath(pathname) : null;
        const ap = parseUserAgent(String(m.user_agent || ''));

        extras.push({
          id: eid,
          timestamp: m.created_at || new Date().toISOString(),
          visitor_id: `of_${eid.slice(0, 10)}`,
          session_id: `sess_${eid.slice(0, 10)}`,
          origem_macro: classif.macro,
          sub_origem: classif.subOrigem,
          utm_source: m.utm_source || null,
          utm_medium: m.utm_medium || null,
          utm_campaign: m.utm_campaign || null,
          utm_content: m.utm_content || null,
          utm_term: m.utm_term || null,
          gclid: m.gclid || null,
          fbclid: m.fbclid || null,
          oppref: m.oppref || null,
          referrer: m.referrer || null,
          acao,
          pagina: pathname,
          veiculo_id: m.veiculo_id ? String(m.veiculo_id) : doPath?.id ?? null,
          veiculo_nome: m.veiculo_nome ? String(m.veiculo_nome) : doPath?.nome ?? null,
          valor_veiculo: m.valor_veiculo ? Number(m.valor_veiculo) : null,
          detalhe: m.veiculo_nome ? `Oferta: ${m.veiculo_nome}` : null,
          dispositivo: ap.dispositivo,
          dispositivo_detalhe: ap.dispositivo_detalhe,
          navegador: ap.navegador,
        });
      }
    }
  } catch {
    /* silencioso */
  }

  return [...eventosAtuais, ...extras].sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  );
}

// ---------------------------------------------------------------------------
// Visitantes identificados + sincronização com o CRM
// ---------------------------------------------------------------------------

const geoPorVisitante = new Map<string, { cidade: string | null; uf: string | null; pais: string | null }>();
const timersSync = new Map<string, NodeJS.Timeout>();
const tentativasSync = new Map<string, number>();
const ultimaChecagemCrm = new Map<string, number>();

const ACOES_QUE_DISPARAM_SYNC: TipoAcaoVisitante[] = [
  'whatsapp_click',
  'phone_click',
  'lead_parcial',
  'lead_completo',
  'simulacao',
];

function eventosDoVisitante(visitorId: string): EventoJornadaVisitante[] {
  return store().eventos.filter((e) => e.visitor_id === visitorId);
}

function nomeCampanhaCacheado(passos: EventoJornadaVisitante[]): string | null {
  const id = passos.map((p) => p.campanha_id).find(Boolean);
  if (!id) return null;
  return contextoMeta([{ id, demografia: false }])[id]?.nome ?? null;
}

async function executarSyncCrm(visitorId: string): Promise<void> {
  const v = store().visitantes[visitorId];
  if (!crmAtivo() || !v?.telefone) return;

  const lead = await buscarLeadPorTelefone(v.telefone);
  if (!lead) {
    // O n8n cria o lead de forma assíncrona: tenta de novo em 1 min, até 5 vezes.
    const n = (tentativasSync.get(visitorId) || 0) + 1;
    tentativasSync.set(visitorId, n);
    if (n < 5) agendarSyncCrm(visitorId, 60_000);
    return;
  }
  tentativasSync.delete(visitorId);

  v.crm_lead_id = lead.id;
  v.crm_status = lead.status;
  v.crm_sincronizado_em = new Date().toISOString();
  if (!v.nome && lead.nome) v.nome = lead.nome;

  const passos = eventosDoVisitante(visitorId);
  await gravarResumoNoLead(lead, visitorId, montarResumo(passos, nomeCampanhaCacheado(passos)));

  agendarFlush();
  const geo = geoPorVisitante.get(visitorId);
  void espelharVisitante(v, geo?.cidade, geo?.uf);
}

function agendarSyncCrm(visitorId: string, atrasoMs = 15_000): void {
  if (!crmAtivo()) return;
  const anterior = timersSync.get(visitorId);
  if (anterior) clearTimeout(anterior);
  const t = setTimeout(() => {
    timersSync.delete(visitorId);
    void executarSyncCrm(visitorId).catch((err) => console.warn('[trafego] sync CRM:', err?.message || err));
  }, atrasoMs);
  t.unref?.();
  timersSync.set(visitorId, t);
}

/** Atualiza só o status do funil (leitura) para o painel — sem escrever no CRM. */
function refrescarStatusCrm(visitorId: string): void {
  const v = store().visitantes[visitorId];
  if (!crmAtivo() || !v?.telefone) return;
  const agora = Date.now();
  if (agora - (ultimaChecagemCrm.get(visitorId) || 0) < 60_000) return;
  ultimaChecagemCrm.set(visitorId, agora);
  void buscarLeadPorTelefone(v.telefone).then((lead) => {
    if (!lead) return;
    v.crm_lead_id = lead.id;
    v.crm_status = lead.status;
    v.crm_sincronizado_em = new Date().toISOString();
    if (lead.nome) v.nome = v.nome || lead.nome;
    agendarFlush();
  });
}

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------

async function processarEvento(req: Request): Promise<void> {
  const body = req.body ?? {};
  const ua = String(req.headers['user-agent'] || '');

  const atribuicao = (body.atribuicao ?? {}) as Record<string, any>;
  const firstTouch = (atribuicao.first_touch ?? {}) as Record<string, any>;

  // Usa os sinais da visita atual ou, se não houver na URL atual, do first_touch
  const gclid = body.gclid || atribuicao.gclid || firstTouch.gclid || null;
  const gbraid = body.gbraid || atribuicao.gbraid || null;
  const wbraid = body.wbraid || atribuicao.wbraid || null;
  const fbclid = body.fbclid || atribuicao.fbclid || firstTouch.fbclid || null;
  const oppref = body.oppref || atribuicao.oppref || firstTouch.oppref || null;
  const utm_source = body.utm_source || atribuicao.utm_source || firstTouch.utm_source || null;
  const utm_medium = body.utm_medium || atribuicao.utm_medium || null;
  const utm_campaign = body.utm_campaign || atribuicao.utm_campaign || firstTouch.utm_campaign || null;
  const utm_content = body.utm_content || atribuicao.utm_content || null;
  const utm_term = body.utm_term || atribuicao.utm_term || null;
  const utm_id = body.utm_id || atribuicao.utm_id || null;
  const canal = body.canal || atribuicao.canal || firstTouch.canal || null;
  const referrer = body.referrer || atribuicao.referrer || String(req.headers.referer || '') || null;

  const classif = classificarOrigemMacro({
    canal, utm_source, utm_medium, utm_campaign, gclid, gbraid, wbraid, fbclid, oppref, referrer,
  });

  // IDs da Meta. O gerenciador costuma mandar {{campaign.id}} no utm_campaign;
  // adset/ad vêm em params explícitos ou nos demais UTMs (ambíguo, por isso o
  // resolvedor da Meta aceita qualquer nó).
  const ehMeta = classif.macro === 'facebook_ads';
  const campanha_id = ehMeta ? idMeta(body.campaign_id ?? atribuicao.campaign_id) || idMeta(utm_campaign) : null;
  const conjunto_id = ehMeta ? idMeta(body.adset_id ?? atribuicao.adset_id) || idMeta(utm_term) : null;
  const anuncio_id = ehMeta ? idMeta(body.ad_id ?? atribuicao.ad_id) || idMeta(utm_content) : null;

  const acao: TipoAcaoVisitante = (ACOES_VALIDAS as string[]).includes(body.acao) ? body.acao : 'page_view';

  // Aliases: o script SSR do catálogo (server/catalog.ts) manda vehicle_*,
  // pathname, valor e action_label — e a ingestão antiga só lia os nomes em
  // português, então o nome do carro se perdia.
  let pagina = semQuery(String(body.pagina ?? body.pathname ?? '/').slice(0, 240));
  let veiculo_id = texto(body.veiculo_id ?? body.vehicle_id, 80);
  let veiculo_nome = texto(body.veiculo_nome ?? body.vehicle_name, 160);
  const valorBruto = Number(body.valor_veiculo ?? body.valor);
  const valor_veiculo = Number.isFinite(valorBruto) && valorBruto > 0 ? valorBruto : null;
  const detalhe = texto(body.detalhe ?? body.action_label, 240);

  // A navegação para /estoque/<slug> já vira view_vehicle: o page_view duplicaria o passo.
  if (acao === 'page_view' && /^\/(estoque|veiculo)\/[^/]+/.test(pagina)) return;

  if ((acao === 'view_vehicle' || acao === 'select_vehicle') && (!veiculo_nome || !veiculo_id)) {
    const doPath = veiculoDoPath(pagina);
    if (doPath) {
      veiculo_nome = veiculo_nome || doPath.nome;
      veiculo_id = veiculo_id || doPath.id;
    }
  }

  const visitorId = String(body.visitor_id || body.external_id || 'anon').slice(0, 80);

  // Geo uma vez por visitante (headers do CDN, depois GeoIP).
  let geo = geoPorVisitante.get(visitorId);
  if (!geo || (!geo.cidade && !geo.uf)) {
    geo = await resolverGeo(req);
    if (geoPorVisitante.size > 5000) geoPorVisitante.delete(geoPorVisitante.keys().next().value as string);
    geoPorVisitante.set(visitorId, geo);
  }
  const ap = parseUserAgent(ua);

  const interacoes: Record<string, number> = {};
  if (body.interacoes && typeof body.interacoes === 'object') {
    for (const [k, v] of Object.entries(body.interacoes as Record<string, unknown>).slice(0, 12)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) interacoes[k.slice(0, 24)] = Math.min(9999, Math.round(n));
    }
  }

  const agora = new Date().toISOString();
  const registro: EventoJornadaVisitante = {
    id: texto(body.event_id, 120) || `trf_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    timestamp: agora,
    atualizado_em: agora,
    visitor_id: visitorId,
    session_id: String(body.session_id || body.visitor_id || 'sess').slice(0, 80),
    origem_macro: classif.macro,
    sub_origem: classif.subOrigem,
    utm_source: texto(utm_source, 120),
    utm_medium: texto(utm_medium, 120),
    utm_campaign: texto(utm_campaign, 160),
    utm_content: texto(utm_content, 160),
    utm_term: texto(utm_term, 160),
    utm_id: texto(utm_id, 160),
    gclid: texto(gclid, 200),
    fbclid: texto(fbclid, 200),
    oppref: texto(oppref, 200),
    referrer: texto(referrer, 300),
    campanha_id,
    conjunto_id,
    anuncio_id,
    acao,
    pagina,
    veiculo_id,
    veiculo_nome,
    valor_veiculo,
    detalhe,
    dispositivo: ap.dispositivo,
    dispositivo_detalhe: ap.dispositivo_detalhe,
    navegador: ap.navegador,
    cidade: geo.cidade,
    uf: geo.uf,
    pais: geo.pais,
    tempo_segundos: Math.min(4 * 3600, Math.max(0, Math.round(Number(body.tempo_segundos) || 0))),
    fotos_vistas: Math.min(500, Math.max(0, Math.round(Number(body.fotos_vistas) || 0))),
    abriu_galeria: Boolean(body.abriu_galeria),
    scroll_max: Math.min(100, Math.max(0, Math.round(Number(body.scroll_max) || 0))),
    interacoes,
  };

  if (acao === 'whatsapp_click') {
    processarCliqueWhatsApp(req, body, registro);
  } else {
    registrarEventoTrafegoInterno(registro);
  }

  if (ACOES_QUE_DISPARAM_SYNC.includes(acao) && store().visitantes[visitorId]?.telefone) {
    agendarSyncCrm(visitorId);
  }
}

// ---------------------------------------------------------------------------
// Clique de WhatsApp: código "ref" + deduplicação
// ---------------------------------------------------------------------------

const JANELA_DEDUP_WHATSAPP_MS = 5000;

function cookieDaRequisicao(req: Request, nome: string): string | null {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${nome}=([^;]*)`));
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

/** Nome/preço do carro: do próprio evento, da URL ou da última visão do mesmo carro. */
function completarVeiculo(r: EventoJornadaVisitante): void {
  if (!r.veiculo_id || !r.veiculo_nome) {
    const doPath = veiculoDoPath(r.pagina);
    if (doPath) {
      r.veiculo_id = r.veiculo_id || doPath.id;
      if (!r.veiculo_nome && !store().eventos.some((e) => e.veiculo_id === r.veiculo_id && e.veiculo_nome)) {
        r.veiculo_nome = doPath.nome;
      }
    }
  }
  if (r.veiculo_id && (!r.veiculo_nome || !r.valor_veiculo)) {
    // Nome e preço são do carro, não da pessoa: serve a última visão de qualquer visitante.
    const visto = store().eventos.find(
      (e) => e !== r && e.veiculo_id === r.veiculo_id && Boolean(e.veiculo_nome) && Boolean(e.valor_veiculo),
    );
    if (visto) {
      r.veiculo_nome = r.veiculo_nome || visto.veiculo_nome;
      r.valor_veiculo = r.valor_veiculo || visto.valor_veiculo;
    }
  }
}

/**
 * Outro whatsapp_click do mesmo visitante nos últimos 5s que representa o
 * MESMO clique. O site manda até 3 sinais por clique (script de medição, pixel,
 * código ref): um só fica. Dois cliques com código, em carros diferentes, são
 * dois contatos de verdade.
 */
function cliqueWhatsAppRecente(r: EventoJornadaVisitante): EventoJornadaVisitante | null {
  const limite = Date.now() - JANELA_DEDUP_WHATSAPP_MS;
  for (const e of store().eventos) {
    if (new Date(e.timestamp).getTime() < limite) break;
    if (e.visitor_id !== r.visitor_id || e.acao !== 'whatsapp_click' || e.id === r.id) continue;
    if (e.codigo_ref && r.codigo_ref) {
      if (!e.veiculo_id || !r.veiculo_id || e.veiculo_id === r.veiculo_id) return e;
      continue;
    }
    return e;
  }
  return null;
}

function processarCliqueWhatsApp(req: Request, body: Record<string, any>, r: EventoJornadaVisitante): void {
  const bruto = typeof body.codigo_ref === 'string' ? body.codigo_ref.trim().toUpperCase() : '';
  const codigo = codigoRefValido(bruto) ? bruto : null;
  r.codigo_ref = codigo;
  completarVeiculo(r);

  let evento: EventoJornadaVisitante;
  const recente = cliqueWhatsAppRecente(r);
  if (recente) {
    // Funde no clique que já existe, sem criar outro.
    let mudou = false;
    if (codigo && !recente.codigo_ref) {
      recente.codigo_ref = codigo;
      recente.detalhe = r.detalhe || recente.detalhe;
      mudou = true;
    }
    for (const k of ['veiculo_id', 'veiculo_nome', 'valor_veiculo'] as const) {
      if (!recente[k] && r[k]) {
        (recente as any)[k] = r[k];
        mudou = true;
      }
    }
    if (mudou) {
      completarVeiculo(recente);
      recente.atualizado_em = new Date().toISOString();
      sujosParaEspelho.add(recente.id);
      agendarFlush();
      // O código já gravado ganha o carro que só veio neste segundo sinal.
      const registrado = recente.codigo_ref ? store().codigos[recente.codigo_ref] : null;
      if (registrado && !registrado.veiculo_id && recente.veiculo_id) {
        registrado.veiculo_id = recente.veiculo_id;
        registrado.veiculo_nome = recente.veiculo_nome;
        registrado.valor_veiculo = recente.valor_veiculo;
        void completarVeiculoDoCodigo(registrado);
      }
    }
    evento = recente;
  } else {
    evento = registrarEventoTrafegoInterno(r);
  }

  // O código vai para a mensagem de qualquer jeito: guarda mesmo quando o evento foi fundido.
  if (codigo && !store().codigos[codigo]) {
    const fonte = r;
    const c = novoRegistroCodigo({
      codigo,
      visitor_id: fonte.visitor_id,
      session_id: fonte.session_id,
      evento_id: evento.id,
      origem_macro: fonte.origem_macro,
      sub_origem: fonte.sub_origem,
      campanha_id: fonte.campanha_id ?? null,
      conjunto_id: fonte.conjunto_id ?? null,
      anuncio_id: fonte.anuncio_id ?? null,
      utm: {
        utm_source: fonte.utm_source,
        utm_medium: fonte.utm_medium,
        utm_campaign: fonte.utm_campaign,
        utm_content: fonte.utm_content,
        utm_term: fonte.utm_term,
        utm_id: fonte.utm_id ?? null,
        gclid: fonte.gclid,
        oppref: fonte.oppref,
      },
      fbclid: fonte.fbclid,
      fbc: texto(body.fbc, 300) || cookieDaRequisicao(req, '_fbc'),
      fbp: texto(body.fbp, 120) || cookieDaRequisicao(req, '_fbp'),
      veiculo_id: evento.veiculo_id,
      veiculo_nome: evento.veiculo_nome,
      valor_veiculo: evento.valor_veiculo,
      pagina: fonte.pagina,
      numero_destino: texto(String(body.numero_destino ?? '').replace(/\D/g, ''), 20),
    });
    store().codigos[codigo] = c;
    agendarFlush();
    void espelharCodigo(c);
  }
}

export function mountTrafegoRoutes(app: Express): void {
  // 1. Endpoint público leve para receber telemetria de jornada do visitante.
  // Responde 204 na hora e processa depois (o GeoIP pode levar até 2,5s).
  app.post('/api/trafego/evento', (req: Request, res: Response) => {
    const ua = String(req.headers['user-agent'] || '');
    res.status(204).end();

    // Ignora robôs/crawlers conhecidos para não inflar contagem de visitantes humanos
    if (/bot|crawler|spider|gptbot|claudebot|perplexitybot|facebookexternalhit|whatsapp/i.test(ua)) return;

    void processarEvento(req).catch((err) => console.error('[trafego] erro ao registrar evento:', err));
  });

  // 2. Identificação do visitante (deanonymization). O front chama quando a
  // pessoa informa nome + telefone. Só a IDADE é guardada, nunca a data de nascimento.
  app.post('/api/trafego/identificar', (req: Request, res: Response) => {
    res.status(204).end();
    try {
      const b = req.body ?? {};
      const visitorId = texto(b.visitor_id, 80);
      if (!visitorId) return;

      const telefone = normalizarTelefone(b.telefone);
      const nome = texto(b.nome, 80);
      if (!telefone && !nome) return;

      const idadeBruta = Math.round(Number(b.idade));
      const idade = idadeBruta >= 18 && idadeBruta <= 100 ? idadeBruta : null;

      const s = store();
      const atual = s.visitantes[visitorId];
      const v: VisitanteIdentificado = {
        visitor_id: visitorId,
        nome: nome || atual?.nome || null,
        telefone: telefone || atual?.telefone || null,
        idade: idade ?? atual?.idade ?? null,
        faixa_etaria: faixaEtariaDeIdade(idade ?? atual?.idade ?? null),
        identificado_em: atual?.identificado_em || new Date().toISOString(),
        crm_lead_id: atual?.crm_lead_id ?? null,
        crm_status: atual?.crm_status ?? null,
        crm_sincronizado_em: atual?.crm_sincronizado_em ?? null,
      };
      s.visitantes[visitorId] = v;
      agendarFlush();

      const geo = geoPorVisitante.get(visitorId);
      void espelharVisitante(v, geo?.cidade, geo?.uf);
      if (v.telefone) {
        tentativasSync.delete(visitorId);
        agendarSyncCrm(visitorId, 8_000);
      }
    } catch (err) {
      console.error('[trafego] erro ao identificar visitante:', err);
    }
  });

  // 3. Endpoint administrativo para consultar o relatório completo de Tráfego, Comportamento e ROI
  app.get('/api/trafego/resumo', async (req: Request, res: Response) => {
    if (!verificarSenhaAdmin(req)) {
      return res.status(401).json({ ok: false, error: 'Não autorizado.' });
    }

    try {
      const s = store();
      // Memória/arquivo somem a cada deploy na Hostinger: o histórico vem do espelho no Supabase.
      const todosEventos = mesclarEventosExistentes(await eventosComHistorico(s.eventos));

      // Também busca os leads qualificados do banco (`lead_scores`) para enriquecer a visão
      const leadScores = await lerScores(500).catch(() => []);
      for (const ls of leadScores) {
        const lid = `ls_${ls.lead_id || ls.created_at}`;
        if (!todosEventos.some((e) => e.id === lid)) {
          const classif = classificarOrigemMacro({
            canal: ls.canal,
            utm_source: ls.utm_source,
            utm_campaign: ls.utm_campaign,
          });
          todosEventos.push({
            id: lid,
            timestamp: ls.created_at,
            visitor_id: ls.lead_id || lid,
            session_id: ls.lead_id || lid,
            origem_macro: classif.macro,
            sub_origem: classif.subOrigem,
            utm_source: ls.utm_source,
            utm_medium: null,
            utm_campaign: ls.utm_campaign,
            utm_content: ls.utm_content,
            utm_term: null,
            gclid: null,
            fbclid: null,
            oppref: null,
            referrer: null,
            acao: ls.stage === 'completo' ? 'lead_completo' : 'lead_parcial',
            pagina: '/funil',
            veiculo_id: null,
            veiculo_nome: null,
            valor_veiculo: null,
            detalhe: `Lead ${ls.lead_type} (${ls.stage}) • Nota ${ls.score} (${ls.faixa})${ls.cidade ? ` • ${ls.cidade}` : ''}`,
            dispositivo: 'Mobile',
            cidade: ls.cidade || null,
          });
        }
      }

      todosEventos.sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      );
      const eventos = todosEventos.slice(0, 3000);

      // Nome real da campanha + faixa etária do anúncio (cache; resolve em segundo plano).
      const pedidos: PedidoMeta[] = [];
      for (const e of eventos) {
        if (pedidos.length >= 80) break;
        if (e.origem_macro !== 'facebook_ads') continue;
        const alvo = alvoDemografiaMeta(e);
        for (const id of [e.campanha_id, e.conjunto_id, e.anuncio_id]) {
          if (id) pedidos.push({ id, demografia: id === alvo });
        }
      }
      const campanhas = contextoMeta(pedidos);

      // Visitantes identificados: devolve só os que aparecem nos eventos enviados.
      const idsNoPainel = new Set(eventos.map((e) => e.visitor_id));
      const visitantes: Record<string, VisitanteIdentificado> = {};
      for (const [id, v] of Object.entries(s.visitantes)) {
        if (!idsNoPainel.has(id)) continue;
        visitantes[id] = v;
        refrescarStatusCrm(id);
      }
      // Os identificados antes do último deploy (e os casados pelo código ref) vêm do Supabase.
      for (const v of await visitantesDoSupabase([...idsNoPainel].filter((id) => !visitantes[id]))) {
        visitantes[v.visitor_id] = v;
      }

      const dias = Math.min(90, Math.max(1, Math.round(Number(req.query.dias) || 30)));
      const funil = await funilWhatsApp(dias).catch((err) => {
        console.warn('[trafego] funil WhatsApp:', err?.message || err);
        return null;
      });
      if (funil) {
        const ids = new Set(funil.linhas.map((l) => l.campanha_id).filter(Boolean) as string[]);
        Object.assign(campanhas, contextoMeta([...ids].map((id) => ({ id, demografia: false }))));
      }

      return res.set('Cache-Control', 'no-store').json({
        ok: true,
        verba: s.verba,
        eventos,
        visitantes,
        campanhas,
        funil,
        integracoes: { crm: crmAtivo(), meta_ads: metaAdsConfigurado() },
      });
    } catch (err) {
      console.error('[trafego] erro em GET /api/trafego/resumo:', err);
      return res.status(500).json({ ok: false, error: 'Erro ao carregar dados de tráfego.' });
    }
  });

  // 4. Endpoint administrativo para salvar a verba investida e metas de ROI
  app.post('/api/trafego/verba', (req: Request, res: Response) => {
    if (!verificarSenhaAdmin(req)) {
      return res.status(401).json({ ok: false, error: 'Não autorizado.' });
    }

    try {
      const s = store();
      const b = req.body ?? {};
      s.verba = {
        periodo_referencia: String(b.periodo_referencia || s.verba.periodo_referencia || 'Mês Atual').slice(0, 60),
        verba_google_ads: Math.max(0, Number(b.verba_google_ads) || 0),
        verba_facebook_ads: Math.max(0, Number(b.verba_facebook_ads) || 0),
        verba_openai_ads: Math.max(0, Number(b.verba_openai_ads) || 0),
        meta_cpl_desejado: Math.max(1, Number(b.meta_cpl_desejado) || 40),
        ticket_medio_lucro: Math.max(0, Number(b.ticket_medio_lucro) || 4500),
        vendas_google_ads: Math.max(0, Number(b.vendas_google_ads) || 0),
        vendas_facebook_ads: Math.max(0, Number(b.vendas_facebook_ads) || 0),
        vendas_openai_ads: Math.max(0, Number(b.vendas_openai_ads) || 0),
        vendas_organico: Math.max(0, Number(b.vendas_organico) || 0),
        updated_at: new Date().toISOString(),
      };
      gravarNoDisco();
      void salvarVerbaRemota(s.verba);
      return res.json({ ok: true, verba: s.verba });
    } catch (err) {
      console.error('[trafego] erro em POST /api/trafego/verba:', err);
      return res.status(500).json({ ok: false, error: 'Erro ao salvar verba.' });
    }
  });

  // 5. Casa um código "ref" com o lead do CRM. Uso interno (n8n, teste manual):
  //    header x-internal-secret = INTERNAL_SYNC_SECRET; corpo {codigo, lead_id?, telefone?}.
  //    O vinculador automático abaixo faz o mesmo sozinho a cada 2 min.
  app.post('/api/trafego/vincular', async (req: Request, res: Response) => {
    const segredo = process.env.INTERNAL_SYNC_SECRET || '';
    if (!segredo) return res.status(503).json({ ok: false, error: 'INTERNAL_SYNC_SECRET não configurado' });
    if (String(req.headers['x-internal-secret'] || '') !== segredo) return res.status(401).json({ ok: false });

    const b = req.body ?? {};
    const r = await vincularCodigo(String(b.codigo || ''), { lead_id: texto(b.lead_id, 40), telefone: texto(b.telefone, 30) }, nomeCampanha);
    if (r.ok === false) {
      const m = r.motivo;
      const status = m === 'codigo_invalido' ? 400 : m === 'erro' ? 500 : m === 'crm_desligado' ? 503 : 404;
      return res.status(status).json({ ok: false, motivo: m });
    }
    aplicarVinculoNaMemoria(r.codigo.visitor_id, r.lead);
    return res.json({
      ok: true,
      lead_id: r.lead.id,
      ja_vinculado: r.jaVinculado,
      veiculo: r.codigo.veiculo_nome,
      campanha_id: r.codigo.campanha_id,
    });
  });

  void carregarVerbaRemota();
  iniciarVinculador();
}

// ---------------------------------------------------------------------------
// Persistência no Supabase (sobrevive aos deploys)
// ---------------------------------------------------------------------------

function nomeCampanha(id: string): string | null {
  return contextoMeta([{ id, demografia: false }])[id]?.nome ?? null;
}

let cacheHistorico: { ts: number; eventos: EventoJornadaVisitante[] } | null = null;

/** Memória (mais fresca) + últimos 3.000 eventos do espelho trafego_eventos. */
async function eventosComHistorico(memoria: EventoJornadaVisitante[]): Promise<EventoJornadaVisitante[]> {
  if (!crmAtivo()) return memoria;
  try {
    if (!cacheHistorico || Date.now() - cacheHistorico.ts > 60_000) {
      const linhas = (await rest('trafego_eventos?select=*&order=created_at.desc&limit=3000')) as Array<
        Record<string, any>
      > | null;
      cacheHistorico = { ts: Date.now(), eventos: (linhas || []).map(linhaParaEvento) };
    }
    const ids = new Set(memoria.map((e) => e.id));
    return [...memoria, ...cacheHistorico.eventos.filter((e) => !ids.has(e.id))];
  } catch (err) {
    console.warn('[trafego] histórico do Supabase indisponível:', (err as Error).message);
    return memoria;
  }
}

async function visitantesDoSupabase(ids: string[]): Promise<VisitanteIdentificado[]> {
  if (!crmAtivo() || ids.length === 0) return [];
  const out: VisitanteIdentificado[] = [];
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const lista = ids
        .slice(i, i + 100)
        .map((id) => `"${id.replace(/["\\]/g, '')}"`)
        .join(',');
      const linhas = (await rest(
        `trafego_visitantes?select=visitor_id,nome,telefone,idade,faixa_etaria,identificado_em,crm_lead_id,crm_status,crm_sincronizado_em&visitor_id=in.(${encodeURIComponent(lista)})`,
      )) as VisitanteIdentificado[] | null;
      out.push(...(linhas || []));
    }
  } catch (err) {
    console.warn('[trafego] visitantes do Supabase:', (err as Error).message);
  }
  return out;
}

async function carregarVerbaRemota(): Promise<void> {
  if (!crmAtivo()) return;
  try {
    const linhas = (await rest('trafego_config?select=valor&chave=eq.verba&limit=1')) as Array<{
      valor: Partial<VerbaCanaisConfig>;
    }> | null;
    const remota = linhas?.[0]?.valor;
    const s = store();
    if (remota && (!s.verba.updated_at || String(remota.updated_at || '') > s.verba.updated_at)) {
      s.verba = { ...DEFAULT_VERBA, ...remota };
      gravarNoDisco();
    }
  } catch (err) {
    console.warn('[trafego] verba do Supabase:', (err as Error).message);
  }
}

async function salvarVerbaRemota(verba: VerbaCanaisConfig): Promise<void> {
  if (!crmAtivo()) return;
  try {
    await rest('trafego_config?on_conflict=chave', {
      method: 'POST',
      body: { chave: 'verba', valor: verba, atualizado_em: new Date().toISOString() },
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
  } catch (err) {
    console.warn('[trafego] salvar verba no Supabase:', (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Vinculador automático: código com telefone (a mensagem chegou) -> lead
// ---------------------------------------------------------------------------

function aplicarVinculoNaMemoria(visitorId: string, lead: { id: string; nome: string | null; status: string | null; telefone: string }): void {
  const s = store();
  const atual = s.visitantes[visitorId];
  s.visitantes[visitorId] = {
    visitor_id: visitorId,
    nome: atual?.nome || lead.nome,
    telefone: atual?.telefone || lead.telefone || null,
    idade: atual?.idade ?? null,
    faixa_etaria: atual?.faixa_etaria ?? null,
    identificado_em: atual?.identificado_em || new Date().toISOString(),
    crm_lead_id: lead.id,
    crm_status: lead.status,
    crm_sincronizado_em: new Date().toISOString(),
  };
  agendarFlush();
}

let vinculadorRodando = false;

async function rodarVinculador(): Promise<void> {
  if (vinculadorRodando || !crmAtivo()) return;
  vinculadorRodando = true;
  try {
    for (const codigo of await codigosPendentes()) {
      const r = await vincularCodigo(codigo, {}, nomeCampanha);
      if (r.ok) {
        aplicarVinculoNaMemoria(r.codigo.visitor_id, r.lead);
        console.log(`[trafego] ref ${codigo} casado com o lead ${r.lead.id}`);
      }
    }
  } catch (err) {
    console.warn('[trafego] vinculador:', (err as Error).message);
  } finally {
    vinculadorRodando = false;
  }
}

function iniciarVinculador(): void {
  if (!crmAtivo()) return;
  const t = setInterval(() => void rodarVinculador(), 120_000);
  t.unref?.();
  setTimeout(() => void rodarVinculador(), 15_000).unref?.();
}

// ---------------------------------------------------------------------------
// Funil por campanha/anúncio/carro: cliques -> conversas -> leads -> visitas -> vendas
// ---------------------------------------------------------------------------

/** Mesma régua da fila Meta CAPI do CRM (fn_meta_capi_evento_da_etapa). */
function etapaDoStatus(status: string | null): 'venda' | 'visita' | null {
  const s = String(status || '').trim().toLowerCase();
  if (['vendido', 'closed', 'venda', 'ganho', 'venda_realizada', 'venda realizada'].includes(s)) return 'venda';
  if (
    (['scheduled', 'visited', 'agendado', 'agendamento'].includes(s) || s.includes('visita')) &&
    !s.includes('cancel') &&
    !s.includes('nao_compareceu') &&
    !s.includes('não compareceu')
  ) {
    return 'visita';
  }
  return null;
}

let cacheFunil: { ts: number; dias: number; valor: FunilWhatsApp } | null = null;

async function funilWhatsApp(dias: number): Promise<FunilWhatsApp | null> {
  if (!crmAtivo()) return null;
  if (cacheFunil && cacheFunil.dias === dias && Date.now() - cacheFunil.ts < 60_000) return cacheFunil.valor;

  const desde = new Date(Date.now() - dias * 86_400_000).toISOString();
  const codigos = ((await rest(
    `trafego_codigos?select=codigo,criado_em,origem_macro,campanha_id,anuncio_id,veiculo_nome,telefone,lead_id` +
      `&criado_em=gte.${desde}&order=criado_em.desc&limit=5000`,
  )) || []) as Array<{
    codigo: string;
    criado_em: string;
    origem_macro: string | null;
    campanha_id: string | null;
    anuncio_id: string | null;
    veiculo_nome: string | null;
    telefone: string | null;
    lead_id: string | null;
  }>;

  const leadIds = [...new Set(codigos.map((c) => c.lead_id).filter(Boolean) as string[])];
  const statusPorLead = new Map<string, string | null>();
  for (let i = 0; i < leadIds.length; i += 100) {
    const linhas = (await rest(`leads_master?select=id,status&id=in.(${leadIds.slice(i, i + 100).join(',')})`)) as Array<{
      id: string;
      status: string | null;
    }> | null;
    for (const l of linhas || []) statusPorLead.set(l.id, l.status);
  }

  const zero = () => ({ cliques: 0, conversas: 0, leads: 0, visitas: 0, vendas: 0, sem_lead_24h: 0 });
  const totais = zero();
  const porOrigem: FunilWhatsApp['por_origem'] = {};
  const porChave = new Map<string, LinhaFunil>();
  const naoCasados: FunilWhatsApp['nao_casados'] = [];
  const limite24h = Date.now() - 86_400_000;
  const contatoPorLead = new Set<string>();

  for (const c of codigos) {
    const chave = `${c.origem_macro}|${c.campanha_id}|${c.anuncio_id}|${c.veiculo_nome}`;
    let linha = porChave.get(chave);
    if (!linha) {
      linha = { origem_macro: c.origem_macro, campanha_id: c.campanha_id, anuncio_id: c.anuncio_id, veiculo_nome: c.veiculo_nome, ...zero() };
      porChave.set(chave, linha);
    }
    const origem = (porOrigem[c.origem_macro || 'organico'] ||= zero());
    const alvos = [linha, origem, totais];

    // Um lead conta uma vez só, mesmo que tenha clicado em vários carros.
    const leadNovo = c.lead_id && !contatoPorLead.has(c.lead_id);
    if (c.lead_id) contatoPorLead.add(c.lead_id);
    const etapa = leadNovo ? etapaDoStatus(statusPorLead.get(c.lead_id!) ?? null) : null;
    const semLead = !c.lead_id && new Date(c.criado_em).getTime() < limite24h;

    for (const a of alvos) {
      a.cliques++;
      if (c.telefone) a.conversas++;
      if (leadNovo) a.leads++;
      if (etapa === 'visita' || etapa === 'venda') a.visitas++;
      if (etapa === 'venda') a.vendas++;
      if (semLead) a.sem_lead_24h++;
    }
    if (semLead && naoCasados.length < 100) {
      naoCasados.push({
        codigo: c.codigo,
        criado_em: c.criado_em,
        origem_macro: c.origem_macro,
        campanha_id: c.campanha_id,
        anuncio_id: c.anuncio_id,
        veiculo_nome: c.veiculo_nome,
        conversa_chegou: Boolean(c.telefone),
      });
    }
  }

  const valor: FunilWhatsApp = {
    dias,
    totais,
    por_origem: porOrigem,
    linhas: [...porChave.values()].sort((a, b) => b.cliques - a.cliques),
    nao_casados: naoCasados,
  };
  cacheFunil = { ts: Date.now(), dias, valor };
  return valor;
}
