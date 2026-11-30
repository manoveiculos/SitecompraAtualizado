// ---------------------------------------------------------------------------
// Vínculo "ref XXXXX" -> lead do Manos CRM.
//
// Caminho completo:
//   1. Clique em wa.me no site -> código curto na mensagem + linha em
//      trafego_codigos (anúncio, carro, visitante, fbc/fbp). Ver src/lib/refWhatsApp.ts.
//   2. A mensagem chega ao CRM (wa_mensagens / wa_espelho_mensagens) -> gatilho
//      fn_trafego_ref_da_mensagem grava o telefone da conversa no código.
//   3. Este módulo, a cada 2 min, pega os códigos com telefone e sem lead,
//      acha o lead em leads_master pelo telefone e grava nele a origem.
//      POST /api/trafego/vincular faz o mesmo sob demanda (n8n, teste manual).
//
// O que vai para o lead (leads_master):
//   - utm_params: recebe utm_*, campaign_id/adset_id/ad_id, fbclid, fbc, fbp,
//     captured_at, site_ref e site_visitor_id. Chaves que o lead já tinha
//     NÃO são sobrescritas (um lead de CTWA continua com o ctwa_clid dele).
//     A fila Meta CAPI do CRM (metaFunnelEvents.ts) lê fbclid/fbc/fbp daqui:
//     visita e venda saem com o mesmo clique original, sem o site mandar nada.
//   - details.site: código, visitante, origem, campanha, carro e o resumo da jornada.
//   - vehicle_interest: o carro do clique, só se o lead ainda não tinha um.
//   - uma nota no histórico (interactions_manos_crm), uma vez por código.
// `source` não é alterado: outras partes do CRM (distribuição, relatórios) dependem dele.
// ---------------------------------------------------------------------------

import { codigoRefValido, type EventoJornadaVisitante } from '../src/lib/trafegoInteligencia';
import { crmAtivo, formasTelefone, montarResumo, normalizarTelefone, rest, textoNotaCrm } from './trafegoCrm';

export interface CodigoRef {
  codigo: string;
  criado_em: string;
  expira_em: string;
  visitor_id: string;
  session_id: string | null;
  evento_id: string | null;
  origem_macro: string | null;
  sub_origem: string | null;
  campanha_id: string | null;
  conjunto_id: string | null;
  anuncio_id: string | null;
  utm: Record<string, string | null>;
  fbclid: string | null;
  fbc: string | null;
  fbp: string | null;
  veiculo_id: string | null;
  veiculo_nome: string | null;
  valor_veiculo: number | null;
  pagina: string | null;
  numero_destino: string | null;
  telefone?: string | null;
  lead_id?: string | null;
  vinculado_em?: string | null;
  tentativas?: number;
}

export interface LeadVinculado {
  id: string;
  nome: string | null;
  status: string | null;
  telefone: string;
}

const VALIDADE_MS = 14 * 24 * 3600 * 1000;

export function novoRegistroCodigo(dados: Omit<CodigoRef, 'criado_em' | 'expira_em'>): CodigoRef {
  const agora = Date.now();
  return {
    ...dados,
    criado_em: new Date(agora).toISOString(),
    expira_em: new Date(agora + VALIDADE_MS).toISOString(),
  };
}

/** Grava o código no Supabase. Código repetido (colisão rara) mantém o primeiro. */
export async function espelharCodigo(c: CodigoRef): Promise<void> {
  if (!crmAtivo()) return;
  try {
    await rest('trafego_codigos?on_conflict=codigo', {
      method: 'POST',
      body: {
        codigo: c.codigo,
        criado_em: c.criado_em,
        expira_em: c.expira_em,
        visitor_id: c.visitor_id,
        session_id: c.session_id,
        evento_id: c.evento_id,
        origem_macro: c.origem_macro,
        sub_origem: c.sub_origem,
        campanha_id: c.campanha_id,
        conjunto_id: c.conjunto_id,
        anuncio_id: c.anuncio_id,
        utm: c.utm,
        fbclid: c.fbclid,
        fbc: c.fbc,
        fbp: c.fbp,
        veiculo_id: c.veiculo_id,
        veiculo_nome: c.veiculo_nome,
        valor_veiculo: c.valor_veiculo,
        pagina: c.pagina,
        numero_destino: c.numero_destino,
      },
      prefer: 'resolution=ignore-duplicates,return=minimal',
    });
  } catch (err) {
    console.warn('[trafego-vinculo] espelho do código falhou:', (err as Error).message);
  }
}

/** Completa o carro de um código já gravado (o nome às vezes chega num segundo sinal do mesmo clique). */
export async function completarVeiculoDoCodigo(c: CodigoRef): Promise<void> {
  if (!crmAtivo()) return;
  try {
    await rest(`trafego_codigos?codigo=eq.${c.codigo}&vinculado_em=is.null`, {
      method: 'PATCH',
      body: { veiculo_id: c.veiculo_id, veiculo_nome: c.veiculo_nome, valor_veiculo: c.valor_veiculo },
      prefer: 'return=minimal',
    });
  } catch (err) {
    console.warn('[trafego-vinculo] completar carro do código falhou:', (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Telefone -> lead
// ---------------------------------------------------------------------------

interface LinhaLead {
  id: string;
  name: string | null;
  status: string | null;
  phone: string | null;
  utm_params: Record<string, unknown> | null;
  details: Record<string, unknown> | null;
  vehicle_interest: string | null;
}

const COLS_LEAD = 'id,name,status,phone,utm_params,details,vehicle_interest';

async function leadPorId(id: string): Promise<LinhaLead | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const linhas = (await rest(`leads_master?select=${COLS_LEAD}&id=eq.${id}&limit=1`)) as LinhaLead[] | null;
  return linhas?.[0] ?? null;
}

async function leadPorTelefone(telefone: string): Promise<LinhaLead | null> {
  const formas = formasTelefone(telefone);
  if (!formas.length) return null;
  const linhas = (await rest(
    `leads_master?select=${COLS_LEAD}&phone=in.(${formas.join(',')})&order=created_at.desc&limit=1`,
  )) as LinhaLead[] | null;
  return linhas?.[0] ?? null;
}

// ---------------------------------------------------------------------------
// Jornada do visitante (do Supabase: sobrevive aos deploys)
// ---------------------------------------------------------------------------

async function jornadaDoVisitante(visitorId: string): Promise<EventoJornadaVisitante[]> {
  const linhas = (await rest(
    `trafego_eventos?select=*&visitor_id=eq.${encodeURIComponent(visitorId)}&order=created_at.asc&limit=500`,
  )) as Array<Record<string, any>> | null;
  return (linhas || []).map(linhaParaEvento);
}

export function linhaParaEvento(l: Record<string, any>): EventoJornadaVisitante {
  return {
    ...(l as EventoJornadaVisitante),
    timestamp: l.created_at,
    atualizado_em: l.updated_at,
    valor_veiculo: l.valor_veiculo === null || l.valor_veiculo === undefined ? null : Number(l.valor_veiculo),
  };
}

// ---------------------------------------------------------------------------
// Vínculo
// ---------------------------------------------------------------------------

function semNulos(o: Record<string, unknown>): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined && v !== '') r[k] = v;
  return r;
}

export type ResultadoVinculo =
  | { ok: true; lead: LeadVinculado; codigo: CodigoRef; jaVinculado: boolean }
  | { ok: false; motivo: 'crm_desligado' | 'codigo_invalido' | 'codigo_nao_encontrado' | 'sem_telefone' | 'lead_nao_encontrado' | 'erro'; detalhe?: string };

export async function vincularCodigo(
  codigoBruto: string,
  opcoes: { lead_id?: string | null; telefone?: string | null },
  nomeCampanha: (id: string) => string | null,
): Promise<ResultadoVinculo> {
  if (!crmAtivo()) return { ok: false, motivo: 'crm_desligado' };
  const codigo = String(codigoBruto || '').trim().toUpperCase();
  if (!codigoRefValido(codigo)) return { ok: false, motivo: 'codigo_invalido' };

  try {
    const linhas = (await rest(`trafego_codigos?select=*&codigo=eq.${codigo}&limit=1`)) as CodigoRef[] | null;
    const c = linhas?.[0];
    if (!c) return { ok: false, motivo: 'codigo_nao_encontrado' };

    const telefone = normalizarTelefone(opcoes.telefone) || normalizarTelefone(c.telefone);
    const lead = opcoes.lead_id ? await leadPorId(opcoes.lead_id) : telefone ? await leadPorTelefone(telefone) : null;

    if (!lead) {
      await rest(`trafego_codigos?codigo=eq.${codigo}`, {
        method: 'PATCH',
        body: {
          tentativas: (c.tentativas || 0) + 1,
          ultima_tentativa: new Date().toISOString(),
          ...(telefone && !c.telefone ? { telefone: telefone.slice(2) } : {}),
        },
        prefer: 'return=minimal',
      });
      return { ok: false, motivo: telefone ? 'lead_nao_encontrado' : 'sem_telefone' };
    }

    const telLead = normalizarTelefone(lead.phone) || telefone || '';
    const jaVinculado = Boolean(c.vinculado_em && c.lead_id === lead.id);

    if (!jaVinculado) {
      const passos = await jornadaDoVisitante(c.visitor_id).catch(() => [] as EventoJornadaVisitante[]);
      const campanhaNome = c.campanha_id ? nomeCampanha(c.campanha_id) : null;
      const resumo = montarResumo(passos, campanhaNome);

      const utmNovo = semNulos({
        ...c.utm,
        campaign_id: c.campanha_id,
        adset_id: c.conjunto_id,
        ad_id: c.anuncio_id,
        fbclid: c.fbclid,
        fbc: c.fbc,
        fbp: c.fbp,
        captured_at: c.criado_em,
        site_ref: c.codigo,
        site_visitor_id: c.visitor_id,
        site_origem: c.origem_macro,
      });
      const site = {
        codigo: c.codigo,
        visitor_id: c.visitor_id,
        origem: c.sub_origem,
        origem_macro: c.origem_macro,
        campanha_id: c.campanha_id,
        campanha_nome: campanhaNome,
        conjunto_id: c.conjunto_id,
        anuncio_id: c.anuncio_id,
        veiculo_id: c.veiculo_id,
        veiculo_nome: c.veiculo_nome,
        valor_veiculo: c.valor_veiculo,
        pagina: c.pagina,
        clicou_em: c.criado_em,
        vinculado_em: new Date().toISOString(),
        trafego_resumo: resumo,
      };

      await rest(`leads_master?id=eq.${lead.id}`, {
        method: 'PATCH',
        body: {
          utm_params: { ...utmNovo, ...(lead.utm_params || {}) },
          details: { ...(lead.details || {}), site },
          ...(!lead.vehicle_interest && c.veiculo_nome ? { vehicle_interest: c.veiculo_nome } : {}),
        },
        prefer: 'return=minimal',
      });

      await rest('interactions_manos_crm', {
        method: 'POST',
        body: {
          lead_id: lead.id,
          type: 'note',
          notes:
            `🔗 Veio do site (ref ${c.codigo})` +
            (c.veiculo_nome ? ` • carro: ${c.veiculo_nome}` : '') +
            '\n' +
            textoNotaCrm(resumo),
          user_name: 'Rastreamento do Site',
        },
        prefer: 'return=minimal',
      }).catch((err) => console.warn('[trafego-vinculo] nota no lead falhou:', (err as Error).message));

      await rest(`trafego_codigos?codigo=eq.${codigo}`, {
        method: 'PATCH',
        body: {
          telefone: c.telefone || telLead.slice(2) || null,
          lead_id: lead.id,
          lead_tabela: 'leads_master',
          vinculado_em: new Date().toISOString(),
        },
        prefer: 'return=minimal',
      });

      await rest('trafego_visitantes?on_conflict=visitor_id', {
        method: 'POST',
        body: {
          visitor_id: c.visitor_id,
          last_seen: new Date().toISOString(),
          nome: lead.name,
          telefone: telLead || null,
          identificado_em: new Date().toISOString(),
          crm_lead_id: lead.id,
          crm_status: lead.status,
          crm_sincronizado_em: new Date().toISOString(),
        },
        prefer: 'resolution=merge-duplicates,return=minimal',
      }).catch((err) => console.warn('[trafego-vinculo] visitante falhou:', (err as Error).message));
    }

    return {
      ok: true,
      jaVinculado,
      codigo: c,
      lead: { id: lead.id, nome: lead.name, status: lead.status, telefone: telLead },
    };
  } catch (err) {
    console.warn('[trafego-vinculo] vínculo falhou:', (err as Error).message);
    return { ok: false, motivo: 'erro', detalhe: (err as Error).message };
  }
}

/** Códigos que já têm telefone (a mensagem chegou) e ainda não têm lead. */
export async function codigosPendentes(): Promise<string[]> {
  if (!crmAtivo()) return [];
  const agora = new Date().toISOString();
  const linhas = (await rest(
    `trafego_codigos?select=codigo&telefone=not.is.null&vinculado_em=is.null&expira_em=gt.${agora}` +
      `&tentativas=lt.720&order=mensagem_em.asc&limit=50`,
  )) as Array<{ codigo: string }> | null;
  return (linhas || []).map((l) => l.codigo);
}
