-- Better Auth's schema for the auth Worker, written by scripts/migrations.ts.
alter table "user" add column "projects" text;
