// Funil do WhatsApp com código "ref": de qual anúncio e de qual carro veio cada
// conversa, e quantas viraram lead, visita e venda no Manos CRM.
// Os dados vêm prontos de GET /api/trafego/resumo (campo `funil`), calculados
// no servidor a partir de trafego_codigos + status do lead em leads_master.

import React from 'react';
import { AlertTriangle, MessageCircle } from 'lucide-react';
import { formatarMoedaBRL } from '../../services/ofertasService';
import type { ContextoCampanhaMeta, FunilWhatsApp, OrigemTrafegoMacro } from '../../lib/trafegoInteligencia';

const NOME_ORIGEM: Record<string, string> = {
  facebook_ads: 'Meta Ads',
  google_ads: 'Google Ads',
  openai_ads: 'OpenAI Ads',
  organico: 'Orgânico / direto',
};

const COR_ORIGEM: Record<string, string> = {
  facebook_ads: 'text-indigo-300',
  google_ads: 'text-sky-300',
  openai_ads: 'text-emerald-300',
  organico: 'text-amber-300',
};

interface Props {
  funil: FunilWhatsApp | null;
  campanhas: Record<string, ContextoCampanhaMeta>;
  /** Verba cadastrada por canal, para custo por conversa e por venda. */
  verbaPorOrigem: Partial<Record<OrigemTrafegoMacro, number>>;
}

function pct(parte: number, todo: number): string {
  if (!todo) return '—';
  return `${Math.round((parte / todo) * 100)}%`;
}

function custo(verba: number | undefined, n: number): string {
  if (!verba || !n) return '—';
  return formatarMoedaBRL(verba / n);
}

function quando(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export default function FunilWhatsAppSecao({ funil, campanhas, verbaPorOrigem }: Props) {
  if (!funil) return null;
  const t = funil.totais;
  const nomeCampanha = (id: string | null) => (id ? campanhas[id]?.nome || `Campanha ${id}` : '—');

  const etapas = [
    { rotulo: 'Cliques no WhatsApp', valor: t.cliques, taxa: null as string | null },
    { rotulo: 'Conversas que chegaram', valor: t.conversas, taxa: pct(t.conversas, t.cliques) },
    { rotulo: 'Leads casados no CRM', valor: t.leads, taxa: pct(t.leads, t.conversas) },
    { rotulo: 'Visitas', valor: t.visitas, taxa: pct(t.visitas, t.leads) },
    { rotulo: 'Vendas', valor: t.vendas, taxa: pct(t.vendas, t.visitas) },
  ];

  return (
    <div className="bg-white/[0.025] backdrop-blur-sm border border-white/10 rounded-2xl p-6 space-y-6">
      <div>
        <span className="text-[11px] font-extrabold uppercase tracking-widest text-[#E50914]">
          Do clique à venda · últimos {funil.dias} dias
        </span>
        <h3 className="text-lg font-black text-white flex items-center gap-2">
          <MessageCircle className="w-5 h-5 text-emerald-400" />
          Conversas de WhatsApp com código de rastreio
        </h3>
        <p className="text-xs text-zinc-400 mt-1 max-w-3xl">
          Cada clique no WhatsApp leva um código curto no fim da mensagem (ex.: “ref M7K3A”). Quando a mensagem chega ao
          CRM, o código liga a conversa ao anúncio e ao carro. Visita e venda seguem o status do lead no CRM.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {etapas.map((e) => (
          <div key={e.rotulo} className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
            <div className="text-[10px] uppercase tracking-wider text-zinc-400 font-bold">{e.rotulo}</div>
            <div className="text-2xl font-black text-white tabular-nums mt-1">{e.valor}</div>
            {e.taxa && <div className="text-[11px] text-zinc-500 mt-0.5">{e.taxa} da etapa anterior</div>}
          </div>
        ))}
      </div>

      <div className="overflow-x-auto border border-white/10 rounded-xl">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="bg-white/5 text-zinc-400 uppercase text-[10px] tracking-wider border-b border-white/10">
              <th className="py-3 px-4">Canal</th>
              <th className="py-3 px-4 text-right">Cliques</th>
              <th className="py-3 px-4 text-right">Conversas</th>
              <th className="py-3 px-4 text-right">Leads</th>
              <th className="py-3 px-4 text-right">Visitas</th>
              <th className="py-3 px-4 text-right">Vendas</th>
              <th className="py-3 px-4 text-right">Sem lead após 24h</th>
              <th className="py-3 px-4 text-right">Custo / conversa</th>
              <th className="py-3 px-4 text-right">Custo / venda</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {Object.entries(funil.por_origem)
              .sort((a, b) => b[1].cliques - a[1].cliques)
              .map(([origem, o]) => {
                const verba = verbaPorOrigem[origem as OrigemTrafegoMacro];
                return (
                  <tr key={origem} className="hover:bg-white/[0.02]">
                    <td className={`py-3 px-4 font-bold ${COR_ORIGEM[origem] || 'text-white'}`}>
                      {NOME_ORIGEM[origem] || origem}
                    </td>
                    <td className="py-3 px-4 text-right tabular-nums">{o.cliques}</td>
                    <td className="py-3 px-4 text-right tabular-nums">{o.conversas}</td>
                    <td className="py-3 px-4 text-right tabular-nums">{o.leads}</td>
                    <td className="py-3 px-4 text-right tabular-nums">{o.visitas}</td>
                    <td className="py-3 px-4 text-right tabular-nums">{o.vendas}</td>
                    <td className="py-3 px-4 text-right tabular-nums text-amber-300">{o.sem_lead_24h}</td>
                    <td className="py-3 px-4 text-right tabular-nums">{custo(verba, o.conversas)}</td>
                    <td className="py-3 px-4 text-right tabular-nums">{custo(verba, o.vendas)}</td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>

      {funil.linhas.length > 0 && (
        <div className="overflow-x-auto border border-white/10 rounded-xl">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-white/5 text-zinc-400 uppercase text-[10px] tracking-wider border-b border-white/10">
                <th className="py-3 px-4">Campanha</th>
                <th className="py-3 px-4">Anúncio</th>
                <th className="py-3 px-4">Carro</th>
                <th className="py-3 px-4 text-right">Cliques</th>
                <th className="py-3 px-4 text-right">Conversas</th>
                <th className="py-3 px-4 text-right">Leads</th>
                <th className="py-3 px-4 text-right">Visitas</th>
                <th className="py-3 px-4 text-right">Vendas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {funil.linhas.slice(0, 60).map((l) => (
                <tr
                  key={`${l.origem_macro}|${l.campanha_id}|${l.anuncio_id}|${l.veiculo_nome}`}
                  className="hover:bg-white/[0.02]"
                >
                  <td className="py-3 px-4">
                    <span className={`font-bold ${COR_ORIGEM[l.origem_macro || ''] || 'text-white'}`}>
                      {l.campanha_id ? nomeCampanha(l.campanha_id) : NOME_ORIGEM[l.origem_macro || ''] || '—'}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-zinc-400">{l.anuncio_id ? campanhas[l.anuncio_id]?.nome || l.anuncio_id : '—'}</td>
                  <td className="py-3 px-4 text-white">{l.veiculo_nome || <span className="text-zinc-600">Sem carro</span>}</td>
                  <td className="py-3 px-4 text-right tabular-nums">{l.cliques}</td>
                  <td className="py-3 px-4 text-right tabular-nums">{l.conversas}</td>
                  <td className="py-3 px-4 text-right tabular-nums">{l.leads}</td>
                  <td className="py-3 px-4 text-right tabular-nums">{l.visitas}</td>
                  <td className="py-3 px-4 text-right tabular-nums">{l.vendas}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {funil.nao_casados.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-bold text-amber-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4" />
            Conversas não casadas ({t.sem_lead_24h}): clicou há mais de 24h e não há lead no CRM
          </h4>
          <p className="text-[11px] text-zinc-500">
            “Mensagem não chegou”: a pessoa abriu o WhatsApp mas não enviou, ou apagou o código. “Chegou, sem lead”: a
            conversa existe, mas nenhum lead foi criado com esse telefone.
          </p>
          <div className="overflow-x-auto border border-white/10 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-white/5 text-zinc-400 uppercase text-[10px] tracking-wider border-b border-white/10">
                  <th className="py-2 px-4">Código</th>
                  <th className="py-2 px-4">Clique</th>
                  <th className="py-2 px-4">Origem / campanha</th>
                  <th className="py-2 px-4">Carro</th>
                  <th className="py-2 px-4">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {funil.nao_casados.slice(0, 30).map((n) => (
                  <tr key={n.codigo}>
                    <td className="py-2 px-4 font-mono text-zinc-300">{n.codigo}</td>
                    <td className="py-2 px-4 text-zinc-400 tabular-nums">{quando(n.criado_em)}</td>
                    <td className="py-2 px-4">
                      {n.campanha_id ? nomeCampanha(n.campanha_id) : NOME_ORIGEM[n.origem_macro || ''] || '—'}
                    </td>
                    <td className="py-2 px-4">{n.veiculo_nome || '—'}</td>
                    <td className={`py-2 px-4 ${n.conversa_chegou ? 'text-amber-300' : 'text-zinc-500'}`}>
                      {n.conversa_chegou ? 'Chegou, sem lead' : 'Mensagem não chegou'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
