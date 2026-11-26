-- LOCAL throwaway benchmark only (port 55432). Builds two identical tenant schemas:
--   :plain  — stock_transactions exactly as today (heap, PK id)
--   :part   — stock_transactions RANGE-partitioned monthly on created_at, PK (id, created_at)
-- Same rows (copied), same secondary indexes. psql vars: plain, part, n (rows), months.
\set ON_ERROR_STOP 1
drop schema if exists :plain cascade;
drop schema if exists :part cascade;
create schema :plain;
create schema :part;

-- Reference tables (identical in both schemas).
select format('create table %I.%I (like template.%I including all)', s, t, t)
from unnest(array[:'plain', :'part']) s,
     unnest(array['admin_users','categories','locations','products','racks','transfers','product_requests']) t
\gexec

set search_path = :plain;
insert into admin_users (id, email, full_name, role, created_at)
  select gen_random_uuid(), 'u' || g || '@bench.local', 'User ' || g, case when g = 1 then 'admin' else 'staff' end, now()
  from generate_series(1, 40) g;
insert into categories (name) select 'Category ' || g from generate_series(1, 30) g;
insert into locations (name) select 'Warehouse ' || g from generate_series(1, 8) g;
insert into products (name, sku, category_id, unit, low_stock_threshold, is_active, created_at)
  select 'Product ' || g, 'SKU-' || lpad(g::text, 6, '0'),
         (select id from categories order by name offset (g % 30) limit 1), 'pcs', 10, true, now()
  from generate_series(1, 2000) g;

-- Transactions spread evenly over :months months ending now (like production:
-- a steady ~monthly volume). Deterministic distribution of products / warehouses / users / types.
create temp table _p as select id, row_number() over (order by sku) rn from products;
create temp table _l as select id, row_number() over (order by name) rn from locations;
create temp table _u as select id, row_number() over (order by email) rn from admin_users;
create table stock_transactions (like template.stock_transactions including defaults including constraints);
alter table stock_transactions drop constraint if exists stock_transactions_transaction_type_check;
insert into stock_transactions (id, product_id, transaction_type, quantity, from_location_id, to_location_id,
                                performed_by, notes, created_at, batch_number, expiry_date)
select gen_random_uuid(),
       p.id,
       (array['in','out','transfer','adjustment','damage','in','out','in'])[1 + g % 8],
       1 + (g % 50),
       case when g % 8 in (1,2,4,6) then l1.id end,
       case when g % 8 in (0,2,3,5,7) then l2.id end,
       u.id,
       case when g % 10 = 0 then 'note ' || g end,
       now() - make_interval(secs => ((:n - g)::float8 / :n) * (:months * 30.44 * 86400)),
       case when g % 8 in (0,5,7) then 'B' || (g % 997) end,
       case when g % 8 in (0,5,7) and g % 3 = 0 then (current_date + (g % 400) - 100) end
from generate_series(1, :n) g
join _p p on p.rn = 1 + (g::bigint * 7919) % 2000
join _l l1 on l1.rn = 1 + g % 8
join _l l2 on l2.rn = 1 + (g / 8) % 8
join _u u on u.rn = 1 + g % 40;
alter table stock_transactions add constraint stock_transactions_transaction_type_check
  check (transaction_type = any (array['in','out','transfer','adjustment','damage','damage_writeoff','damage_restore']));
alter table stock_transactions add primary key (id);

-- ── Partitioned copy ─────────────────────────────────────────────────────────
set search_path = :part;
insert into admin_users select * from :plain.admin_users;
insert into categories select * from :plain.categories;
insert into locations select * from :plain.locations;
insert into products select * from :plain.products;

create table stock_transactions (like template.stock_transactions including defaults including constraints)
  partition by range (created_at);
alter table stock_transactions add primary key (id, created_at);
-- Monthly partitions covering the data + 3 future months (UTC month boundaries).
select format('create table %I.%I partition of %I.stock_transactions for values from (%L) to (%L)',
              :'part', 'stock_transactions_' || to_char(m, 'YYYY_MM'), :'part', m, m + interval '1 month')
from generate_series(date_trunc('month', (select min(created_at) from :plain.stock_transactions) at time zone 'UTC'),
                     date_trunc('month', now() at time zone 'UTC') + interval '3 months', interval '1 month') m
\gexec
insert into stock_transactions select * from :plain.stock_transactions;

-- ── Same secondary indexes on both (production set after 037/038 + redundant-index cleanup) ──
select format($f$
  create index on %1$I.stock_transactions (created_at desc, id desc);
  create index on %1$I.stock_transactions (product_id, created_at desc);
  create index on %1$I.stock_transactions (from_location_id, created_at desc);
  create index on %1$I.stock_transactions (to_location_id, created_at desc);
  create index on %1$I.stock_transactions (transaction_type, created_at desc);
  create index on %1$I.stock_transactions (performed_by);
  create index on %1$I.stock_transactions (expiry_date, product_id) where transaction_type = 'in' and expiry_date is not null;
  create index on %1$I.stock_transactions (related_request_id) where related_request_id is not null;
  create index on %1$I.stock_transactions (related_transfer_id) where related_transfer_id is not null;
$f$, s) from unnest(array[:'plain', :'part']) s
\gexec

vacuum analyze :plain.stock_transactions;
vacuum analyze :part.stock_transactions;
analyze :plain.products; analyze :part.products;
reset search_path;
select :'plain' s, count(*) from :plain.stock_transactions
union all select :'part', count(*) from :part.stock_transactions;
