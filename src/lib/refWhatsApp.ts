// ---------------------------------------------------------------------------
// Código de rastreio no WhatsApp ("ref XXXXX").
//
// O clique em wa.me não devolve o número da pessoa. Para ligar a conversa ao
// anúncio e ao carro, cada clique ganha um código curto ALEATÓRIO, posto no fim
// da mensagem pré-preenchida:
//   "Olá! Vi o anúncio do Kicks por R$ 99.900. Ainda está disponível? (ref M7K3A)"
// O mesmo código vai ao servidor (whatsapp_click) com visitante, anúncio e
// carro. Quando a mensagem chega ao CRM, um gatilho no banco acha o código e o
// servidor casa a conversa com o lead (server/trafegoVinculo.ts).
//
// O código não deriva de telefone, nome nem IP: sozinho, não identifica ninguém.
//
// Um único listener (fase de captura) cobre todos os links wa.me do SPA, e
// `window.open` é envolvido para os botões que abrem o WhatsApp por script.
// O listener de captura no document roda antes dos onClick do React, então o
// href já está reescrito quando o navegador segue o link.
// ---------------------------------------------------------------------------

import { enviarJornada } from './jornada';
import { lerCookieNavegador, idDoVisitante } from './visitante';
import { ALFABETO_REF, TAMANHO_REF } from './trafegoInteligencia';

const JANELA_DEDUP_MS = 5000;
const RE_REF_NO_FIM = /\s*\(ref [A-Za-z0-9]{4,6}\)\s*$/i;

interface VeiculoClique {
  id: string | null;
  nome: string | null;
  preco: number | null;
}

let ultimo: { chave: string; codigo: string; ts: number } | null = null;

export function gerarCodigoRef(): string {
  const bytes = new Uint8Array(TAMANHO_REF);
  try {
    crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let s = '';
  for (const b of bytes) s += ALFABETO_REF.charAt(b % ALFABETO_REF.length);
  return s;
}

function ehLinkWhatsApp(u: URL): boolean {
  const host = u.hostname.replace(/^www\./, '');
  return host === 'wa.me' || host === 'api.whatsapp.com';
}

/** Painéis internos abrem conversa COM o cliente: lá o código não entra. */
function paginaInterna(): boolean {
  const p = window.location.pathname;
  return p.includes('admin') || p.includes('leads-manos') || p.includes('radar-manos') || p.includes('painel');
}

function numeroDestino(u: URL): string | null {
  const d = (u.hostname.replace(/^www\./, '') === 'wa.me' ? u.pathname : u.searchParams.get('phone') || '').replace(/\D/g, '');
  return d || null;
}

/** Carro do clique: data-attributes do link, senão a URL /estoque/<slug>-<id>. */
function veiculoDoClique(link?: Element | null): VeiculoClique | null {
  const el = link?.closest?.('[data-vid]');
  if (el) {
    const preco = Number(el.getAttribute('data-vprice'));
    return {
      id: el.getAttribute('data-vid'),
      nome: el.getAttribute('data-vname'),
      preco: Number.isFinite(preco) && preco > 0 ? preco : null,
    };
  }
  const m = window.location.pathname.match(/^\/(?:estoque|veiculo|ofertas)\/[^/]*?-(\d{5,})\/?$/);
  return m ? { id: m[1], nome: null, preco: null } : null;
}

function fbclidAtual(): string | null {
  try {
    const daUrl = new URLSearchParams(window.location.search).get('fbclid');
    if (daUrl) return daUrl;
    const guardado = JSON.parse(sessionStorage.getItem('manos_fbclid_v1') || 'null');
    return guardado?.id || null;
  } catch {
    return null;
  }
}

function enviarClique(codigo: string, veiculo: VeiculoClique | null, destino: string | null): void {
  enviarJornada({
    event_id: `wa_${codigo}`,
    acao: 'whatsapp_click',
    codigo_ref: codigo,
    detalhe: `Clicou no WhatsApp (ref ${codigo})`,
    veiculo_id: veiculo?.id ?? null,
    veiculo_nome: veiculo?.nome ?? null,
    valor_veiculo: veiculo?.preco ?? null,
    numero_destino: destino,
    fbclid: fbclidAtual(),
    fbc: lerCookieNavegador('_fbc'),
    fbp: lerCookieNavegador('_fbp'),
  });
}

/**
 * Devolve o link do WhatsApp com "(ref XXXXX)" no fim da mensagem e registra o
 * clique. Cliques repetidos do mesmo visitante no mesmo carro em menos de 5s
 * reaproveitam o código e não geram outro evento.
 */
export function linkComRef(href: string, link?: Element | null): string {
  let u: URL;
  try {
    u = new URL(href, window.location.href);
  } catch {
    return href;
  }
  if (!ehLinkWhatsApp(u) || paginaInterna()) return href;

  const veiculo = veiculoDoClique(link);
  const destino = numeroDestino(u);
  const chave = `${idDoVisitante()}|${veiculo?.id || window.location.pathname}|${destino || ''}`;
  const agora = Date.now();

  let codigo: string;
  if (ultimo && ultimo.chave === chave && agora - ultimo.ts < JANELA_DEDUP_MS) {
    codigo = ultimo.codigo;
  } else {
    codigo = gerarCodigoRef();
    ultimo = { chave, codigo, ts: agora };
    enviarClique(codigo, veiculo, destino);
  }

  const texto = (u.searchParams.get('text') || '').replace(RE_REF_NO_FIM, '');
  const novoTexto = `${texto || 'Olá!'} (ref ${codigo})`;
  u.searchParams.delete('text');
  const resto = u.searchParams.toString();
  // encodeURIComponent (espaço = %20): o "+" do URLSearchParams nem sempre vira espaço no WhatsApp.
  return `${u.origin}${u.pathname}?${resto ? `${resto}&` : ''}text=${encodeURIComponent(novoTexto)}`;
}

let instalado = false;

export function instalarRefWhatsApp(): void {
  if (instalado || typeof window === 'undefined') return;
  instalado = true;

  document.addEventListener(
    'click',
    (ev) => {
      try {
        const a = (ev.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
        if (!a) return;
        const h = a.getAttribute('href') || '';
        if (!h.includes('wa.me') && !h.includes('api.whatsapp.com')) return;
        a.setAttribute('href', linkComRef(a.href, a));
      } catch {
        /* nunca impede o clique */
      }
    },
    true,
  );

  const abrirOriginal = window.open.bind(window);
  window.open = ((url?: string | URL, ...resto: unknown[]) => {
    try {
      if (url !== undefined) {
        const s = String(url);
        if (s.includes('wa.me') || s.includes('api.whatsapp.com')) {
          return (abrirOriginal as (...a: unknown[]) => Window | null)(linkComRef(s), ...resto);
        }
      }
    } catch {
      /* segue com o link original */
    }
    return (abrirOriginal as (...a: unknown[]) => Window | null)(url, ...resto);
  }) as typeof window.open;
}
