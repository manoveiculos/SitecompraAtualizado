-- ---------------------------------------------------------------------------
-- Código de rastreio no WhatsApp ("ref XXXXX") — liga o clique no site à
-- conversa e ao lead no Manos CRM.
--
-- Tudo ADITIVO e idempotente:
--   1. trafego_codigos   -> 1 linha por clique em wa.me: código curto aleatório
--                           (não deriva de telefone, nome nem IP), dados do
--                           anúncio/carro e, depois, o telefone e o lead casados.
--                           Validade de 14 dias.
--   2. trafego_config    -> configuração do painel (verba) que antes só existia
--                           em data/trafego-store.json e sumia a cada deploy.
--   3. trafego_eventos.codigo_ref -> o código no próprio evento de clique.
--   4. Gatilho em wa_mensagens e wa_espelho_mensagens: quando chega mensagem
--      do cliente com "(ref XXXXX)", grava o telefone da conversa no código.
--      Não cria lead, não responde ninguém e nunca bloqueia a mensagem (erro
--      vira WARNING). O servidor do site faz o resto (casar com leads_master).
--
-- SEGURANÇA: RLS ligada e nenhuma policy — só a service_role lê/escreve.
-- ---------------------------------------------------------------------------

-- 1. CÓDIGOS ----------------------------------------------------------------

create table if not exists public.trafego_codigos (
  codigo           text        primary key,
  criado_em        timestamptz not null default now(),
  expira_em        timestamptz not null default (now() + interval '14 days'),

  visitor_id       text        not null,
  session_id       text,
  evento_id        text,

  origem_macro     text,
  sub_origem       text,
  campanha_id      text,
  conjunto_id      text,
  anuncio_id       text,
  utm              jsonb       not null default '{}'::jsonb,
  fbclid           text,
  fbc              text,
  fbp              text,

  veiculo_id       text,
  veiculo_nome     text,
  valor_veiculo    numeric,
  pagina           text,
  numero_destino   text,

  -- Preenchido quando a mensagem chega (gatilho abaixo).
  telefone         text,
  conversa_tabela  text,
  mensagem_em      timestamptz,

  -- Preenchido quando o servidor do site casa com o lead.
  lead_id          uuid,
  lead_tabela      text,
  vinculado_em     timestamptz,
  tentativas       integer     not null default 0,
  ultima_tentativa timestamptz
);

create index if not exists trafego_codigos_pendentes_idx
  on public.trafego_codigos (mensagem_em)
  where telefone is not null and vinculado_em is null;
create index if not exists trafego_codigos_visitor_idx on public.trafego_codigos (visitor_id);
create index if not exists trafego_codigos_criado_idx on public.trafego_codigos (criado_em desc);
create index if not exists trafego_codigos_lead_idx on public.trafego_codigos (lead_id) where lead_id is not null;

alter table public.trafego_codigos enable row level security;

-- 2. CONFIG -----------------------------------------------------------------

create table if not exists public.trafego_config (
  chave         text        primary key,
  valor         jsonb       not null default '{}'::jsonb,
  atualizado_em timestamptz not null default now()
);
alter table public.trafego_config enable row level security;

-- 3. CÓDIGO NO EVENTO -------------------------------------------------------

alter table public.trafego_eventos add column if not exists codigo_ref text;
create index if not exists trafego_eventos_codigo_ref_idx
  on public.trafego_eventos (codigo_ref) where codigo_ref is not null;

-- 4. GATILHO NAS MENSAGENS --------------------------------------------------
-- Alfabeto do código: sem 0/O, 1/I/L, 2/Z, 5/S, 6/G, 8/B (fáceis de confundir).

create or replace function public.fn_trafego_ref_da_mensagem()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_texto text;
  v_cod   text;
  v_tel   text;
begin
  begin
    if new.direcao is distinct from 'in' then
      return null;
    end if;

    v_texto := coalesce(new.texto, '') || ' ' || coalesce(new.legenda, '');
    v_cod := upper((regexp_match(v_texto, '\mref[\s:.#-]*([ACDEFHJKMNPRTUVWXY3479]{5})(?![A-Za-z0-9])', 'i'))[1]);
    if v_cod is null then
      return null;
    end if;

    if tg_table_name = 'wa_mensagens' then
      select telefone_key into v_tel from public.wa_conversas where id = new.conversa_id;
    else
      select telefone_key into v_tel from public.wa_espelho_conversas where id = new.conversa_id;
    end if;

    update public.trafego_codigos
       set telefone        = coalesce(telefone, v_tel),
           conversa_tabela = coalesce(conversa_tabela, tg_table_name),
           mensagem_em     = coalesce(mensagem_em, coalesce(new.criada_em, now()))
     where codigo = v_cod
       and expira_em > now();
  exception when others then
    raise warning '[trafego] fn_trafego_ref_da_mensagem (%): %', tg_table_name, sqlerrm;
  end;
  return null;
end;
$$;

drop trigger if exists trg_trafego_ref on public.wa_mensagens;
create trigger trg_trafego_ref
  after insert on public.wa_mensagens
  for each row execute function public.fn_trafego_ref_da_mensagem();

drop trigger if exists trg_trafego_ref on public.wa_espelho_mensagens;
create trigger trg_trafego_ref
  after insert on public.wa_espelho_mensagens
  for each row execute function public.fn_trafego_ref_da_mensagem();
