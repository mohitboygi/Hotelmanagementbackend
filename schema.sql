-- TableTap SaaS schema. Safe to run again and again (npm run migrate).
-- One row in "accounts" = one hotel / restaurant (a tenant).
create table if not exists accounts(
 id serial primary key, hotel_name text not null, owner_name text not null, phone text not null unique, email text not null unique,
 address text not null, pincode text not null, city text not null, state text not null, password_hash text,
 status text not null default 'pending' check(status in ('pending','active','disabled')), created_at timestamptz default now());
alter table accounts add column if not exists slug text unique;
alter table accounts add column if not exists hours text default '08:00 - 23:00';
alter table accounts add column if not exists tax_percent numeric(5,2) not null default 5;
alter table accounts add column if not exists tables int not null default 20 check(tables between 1 and 200);
alter table accounts add column if not exists plan text not null default 'Trial';
alter table accounts add column if not exists plan_renew date not null default current_date + 14;

create table if not exists menu_items(
 id serial primary key, name text not null, description text default '', price numeric(10,2) not null check(price>0),
 category text not null default 'Other', emoji text default '🍽️', veg boolean not null default true, available boolean not null default true);
alter table menu_items add column if not exists account_id int references accounts(id) on delete cascade;
alter table menu_items add column if not exists stock_url text;      -- photo the owner picked from the ready-made library
alter table menu_items add column if not exists photo_data bytea;    -- photo the owner uploaded
alter table menu_items add column if not exists photo_mime text;
alter table menu_items add column if not exists photo_v int not null default 0;
create index if not exists menu_account_idx on menu_items(account_id);

create table if not exists orders(
 id serial primary key, table_no text not null, customer_name text not null, note text default '',
 order_type text not null default 'Dine-in', pay_method text not null default 'reception', paid boolean not null default false, paid_at timestamptz,
 status text not null default 'New' check(status in ('New','Accepted','Preparing','Ready','Served','Rejected')),
 subtotal numeric(10,2) not null, tax numeric(10,2) not null, total numeric(10,2) not null,
 public_token text not null, created_at timestamptz not null default now());
alter table orders add column if not exists account_id int references accounts(id) on delete cascade;
alter table orders add column if not exists customer_phone text;
create index if not exists orders_phone_idx on orders(account_id, customer_phone);
create index if not exists orders_account_idx on orders(account_id, status, id desc);

create table if not exists order_items(
 id serial primary key, order_id int not null references orders(id) on delete cascade,
 item_id int references menu_items(id) on delete set null, name text not null, price numeric(10,2) not null, qty int not null check(qty>0));
create table if not exists ratings(order_id int primary key references orders(id) on delete cascade, stars int not null check(stars between 1 and 5), comment text default '', created_at timestamptz default now());

-- Supabase safety: RLS on with no policies, so only this backend (direct Postgres login) can touch the data.
alter table accounts enable row level security;
alter table menu_items enable row level security;
alter table orders enable row level security;
alter table order_items enable row level security;
alter table ratings enable row level security;

-- hotels created before this upgrade get a public link name too
update accounts set slug=coalesce(nullif(trim(both '-' from lower(regexp_replace(hotel_name,'[^a-zA-Z0-9]+','-','g'))),''),'hotel')||'-'||id where slug is null;
