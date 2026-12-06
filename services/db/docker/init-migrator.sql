-- Local stand-in for Neon's layout (Enterprise Spec 1): the database is owned by
-- `migrator`, a non-superuser that can create roles, as Neon's console owner
-- role can. Migrations then run with the same privileges locally and on Neon,
-- and `app_rw` is created by migration 0001, never here.
-- Runs once, when the Docker volume is first initialised.
CREATE ROLE migrator LOGIN CREATEROLE CREATEDB PASSWORD 'migrator_dev';
CREATE DATABASE mpa OWNER migrator;
\connect mpa
ALTER SCHEMA public OWNER TO migrator;
