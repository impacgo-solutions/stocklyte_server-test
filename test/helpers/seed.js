'use strict';
// Shared seeding for the DB-backed integration tests (pagination, cache).
// Seeds one tenant schema with realistic volumes; triggers are bypassed while
// seeding (session_replication_role = replica). TEST databases only.

async function seedTenant(client, schema, { products, tx, audit, users }) {
  await client.query(`set search_path to ${schema}, public`);
  await client.query('set session_replication_role = replica'); // skip audit/notify triggers while seeding
  const adminId = (await client.query(
    `insert into admin_users (id, email, full_name, role, created_at)
     values (gen_random_uuid(), $1, 'Admin', 'admin', now() - interval '1 year') returning id`,
    [`admin@${schema}.test`]
  )).rows[0].id;
  await client.query(`insert into categories (name) select 'Category ' || g from generate_series(1, 30) g`);
  await client.query(`insert into locations (name) select 'Warehouse ' || g from generate_series(1, 4) g`);
  const locs = (await client.query('select id from locations order by name')).rows.map((r) => r.id);
  const managerId = (await client.query(
    `insert into admin_users (id, email, full_name, role, location_id, created_at)
     values (gen_random_uuid(), $1, 'Manager', 'manager', $2, now() - interval '300 days') returning id`,
    [`manager@${schema}.test`, locs[0]]
  )).rows[0].id;
  // Many users share the same created_at second -> exercises the id tiebreak.
  await client.query(
    `insert into admin_users (id, email, full_name, role, location_id, created_at)
     select gen_random_uuid(), 'staff' || g || '@${schema}.test', 'Staff ' || g, 'staff', $1,
            date_trunc('day', now()) - ((g / 10) * interval '1 hour')
     from generate_series(1, $2) g`,
    [locs[0], users]
  );
  // Products: groups of 10 share an identical created_at (tiebreak test);
  // every 50th is archived.
  await client.query(
    `insert into products (name, sku, barcode, category_id, unit, low_stock_threshold, is_active, created_at)
     select 'Product ' || lpad(g::text, 6, '0'), case when g % 7 = 0 then null else 'SKU-' || g end, '890' || lpad(g::text, 10, '0'),
            (select id from categories order by name offset (g % 30) limit 1), 'pcs', 10,
            (g % 50) <> 0, timestamptz '2026-01-01' + ((g / 10) * interval '1 second')
     from generate_series(1, $1) g`,
    [products]
  );
  // Stock: every product at warehouse 1, every 2nd also at warehouse 2.
  // quantity = g % 50 -> a realistic mix of out / low / in stock.
  await client.query(
    `insert into stock (product_id, location_id, quantity)
     select p.id, $1, (row_number() over (order by p.name)) % 50 from products p`,
    [locs[0]]
  );
  await client.query(
    `insert into stock (product_id, location_id, quantity)
     select id, $1, 25 from (select id, row_number() over (order by name) rn from products) x where rn % 2 = 0`,
    [locs[1]]
  );
  // Transactions: groups of 5 share a created_at (microsecond values) over the last 120 days.
  await client.query(
    `with p as (select id, row_number() over (order by name) - 1 as rn from products)
     insert into stock_transactions (product_id, transaction_type, quantity, from_location_id, to_location_id,
                                     performed_by, created_at, expiry_date)
     select p.id,
            (array['in','out','transfer','adjustment'])[1 + g % 4],
            1 + g % 7,
            case when g % 4 in (1, 2) then $1::uuid end,
            case when g % 4 in (0, 2, 3) then (case when g % 4 = 2 then $2::uuid else $1::uuid end) end,
            $3::uuid,
            now() - ((g / 5) * interval '86 milliseconds') - interval '0.000123 seconds',
            case when g % 4 = 0 and g % 3 = 0 then current_date + (g % 200) end
     from generate_series(1, $4) g
     join p on p.rn = g % $5`,
    [locs[0], locs[1], adminId, tx, products]
  );
  await client.query(
    `insert into audit_log (table_name, record_id, action, new_data, performed_by, created_at)
     select 'products', gen_random_uuid(), (array['insert','update','delete'])[1 + g % 3],
            jsonb_build_object('n', g), $1, now() - ((g / 4) * interval '1 second')
     from generate_series(1, $2) g`,
    [adminId, audit]
  );
  await client.query(
    `insert into notifications (user_id, type, message, is_read, created_at)
     select $1, 'low_stock', 'Low stock ' || g, g % 3 <> 0, now() - (g * interval '1 minute')
     from generate_series(1, 1000) g`,
    [adminId]
  );
  // Transfers / product requests: half the product count, timestamps in
  // groups of 4 (equal-timestamp tie-break), one admin.
  const nFeed = Math.max(20, Math.floor(products / 2));
  await client.query(
    `insert into transfers (id, transfer_number, source_location_id, destination_location_id, status, reason, created_at, requested_by)
     select gen_random_uuid(), 'TR-' || g, $1, $2, (array['requested','approved','in_transit','received'])[1 + g % 4], 'seed',
            now() - ((g / 4) * interval '1 minute'), $3
     from generate_series(1, $4) g`,
    [locs[0], locs[1], adminId, nFeed]
  );
  await client.query(
    `with p as (select id, row_number() over (order by name) - 1 as rn from products)
     insert into product_requests (product_id, source_location_id, quantity, status, requested_by, created_at)
     select p.id, $1, 1 + g % 9, (array['requested','assigned','fulfilled','cancelled'])[1 + g % 4], $2,
            now() - ((g / 4) * interval '1 minute')
     from generate_series(1, $3) g join p on p.rn = g % $4`,
    [locs[0], adminId, nFeed, products]
  );
  // Racks: 1,500 per warehouse 1 (codes deliberately collide across
  // warehouses), 2 bins each on the first 500.
  await client.query(
    `insert into racks (location_id, code, name)
     select l.id, 'R-' || lpad(g::text, 4, '0'), case when g % 3 = 0 then null else 'Rack ' || g end
     from (select id from locations order by name limit 2) l, generate_series(1, $1) g`,
    [Math.min(1500, Math.max(10, Math.floor(products / 60)))]
  );
  await client.query(
    `insert into bins (rack_id, code)
     select r.id, 'B-' || b from (select id from racks order by code limit 500) r, generate_series(1, 2) b`
  );
  await client.query(
    `insert into rack_stock (rack_id, product_id, quantity)
     select (select id from racks where location_id = $1 order by code limit 1), id, 1
     from products order by name limit 2500`,
    [locs[0]]
  );
  await client.query('set session_replication_role = origin');
  await client.query('reset search_path');
  await client.query('analyze');
  return { adminId, managerId, locs };
}

module.exports = { seedTenant };
