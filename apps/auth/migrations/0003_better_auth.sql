-- Better Auth's schema for the auth Worker, written by scripts/migrations.ts.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
