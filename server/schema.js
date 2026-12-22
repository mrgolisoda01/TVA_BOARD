/* The database tables (Postgres). Every statement is "IF NOT EXISTS", so running this again changes nothing.
   Applied by:  npm run setup-db */
'use strict';

const TABLES = ['users', 'sessions', 'uploads', 'days', 'reference', 'pjp', 'pjp_routes', 'settings', 'mail_schedules', 'upload_parts'];

const ddl = (S) => `
  CREATE TABLE IF NOT EXISTS ${S}.users (
    username text PRIMARY KEY, role text NOT NULL CHECK (role IN ('admin', 'viewer')),
    salt text NOT NULL, hash text NOT NULL, created_at text NOT NULL, updated_at text NOT NULL, last_seen text);
  CREATE UNIQUE INDEX IF NOT EXISTS users_lower ON ${S}.users (lower(username));
  CREATE TABLE IF NOT EXISTS ${S}.sessions (
    token_hash text PRIMARY KEY, username text NOT NULL, created_at text NOT NULL, expires_at bigint NOT NULL);
  CREATE INDEX IF NOT EXISTS sessions_user ON ${S}.sessions (username);

  CREATE TABLE IF NOT EXISTS ${S}.uploads (
    id serial PRIMARY KEY, kind text NOT NULL, file_name text, size bigint,
    row_count integer, dates text, warnings text, uploaded_by text, uploaded_at text NOT NULL);
  -- One row per day. "data" is that day's outlet visits, gzip-compressed; "cells" is the day boiled down for Trends.
  CREATE TABLE IF NOT EXISTS ${S}.days (
    date_key integer PRIMARY KEY, date text NOT NULL, row_count integer NOT NULL, upload_id integer,
    file_name text, uploaded_at text NOT NULL, warnings text, data bytea NOT NULL, cells bytea, cells_ref integer);

  CREATE TABLE IF NOT EXISTS ${S}.reference (
    id integer PRIMARY KEY CHECK (id = 1), file_name text, months text, outlet_count integer, data text NOT NULL,
    uploaded_at text NOT NULL, version integer NOT NULL DEFAULT 1);

  CREATE TABLE IF NOT EXISTS ${S}.pjp (
    employee text NOT NULL, month text NOT NULL, entries text NOT NULL, file_name text, updated_at text NOT NULL,
    PRIMARY KEY (employee, month));
  CREATE TABLE IF NOT EXISTS ${S}.pjp_routes (
    employee text NOT NULL, pjp_route text NOT NULL, route text NOT NULL, PRIMARY KEY (employee, pjp_route));

  CREATE TABLE IF NOT EXISTS ${S}.settings (key text PRIMARY KEY, value text, updated_at text NOT NULL);
  CREATE TABLE IF NOT EXISTS ${S}.mail_schedules (
    id serial PRIMARY KEY, name text NOT NULL, send_time text NOT NULL, report_day text NOT NULL DEFAULT 'today',
    recipients text NOT NULL DEFAULT '[]', active boolean NOT NULL DEFAULT true,
    last_status text, last_sent_at text, last_run_date text);

  -- A file being uploaded arrives in pieces; they wait here until the last one is in, then are read and removed.
  CREATE TABLE IF NOT EXISTS ${S}.upload_parts (
    upload_id text NOT NULL, n integer NOT NULL, data bytea NOT NULL, username text NOT NULL, created_at bigint NOT NULL,
    PRIMARY KEY (upload_id, n));
`;

module.exports = { ddl, TABLES };
