'use strict';
const { pool } = require('./db');

// One email = one login on the whole platform.
//
// public.tenant_user_index maps an email to exactly one (user, tenant schema) and
// has a unique index on lower(email); /auth/login resolves tenant users through
// it. The email must also not belong to a super admin, because /auth/login checks
// public.super_admins first and a tenant user with that email could never sign in.
//
// Every route that creates a tenant user must:
//   1. call assertEmailAvailable() before doing expensive work, and
//   2. call registerLogin() with the SAME transaction client that inserts the
//      admin_users row (inside withTenant), so the user and its login entry are
//      committed together or not at all. Inserting them separately is what left
//      users who exist in a company but can never log in.

// Deliberately neutral: never reveal which company (or role) already uses an email.
const EMAIL_TAKEN_MESSAGE =
  'This email is already registered. Please use a different email address.';

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();

function emailTakenError() {
  const err = new Error(EMAIL_TAKEN_MESSAGE);
  err.status = 409;
  return err;
}

async function isEmailTaken(email, db = pool) {
  const normalized = normalizeEmail(email);
  const { rows } = await db.query(
    `select 1 from public.tenant_user_index where lower(email) = $1
     union all
     select 1 from public.super_admins where lower(email) = $1
     limit 1`,
    [normalized]
  );
  return rows.length > 0;
}

// Throws a 409 (handled by fail()) when the email is already in use anywhere.
async function assertEmailAvailable(email, db = pool) {
  if (await isEmailTaken(email, db)) throw emailTakenError();
}

// Inserts the login entry using the caller's transaction client. The unique index
// on lower(email) is the real guarantee: if two requests race past
// assertEmailAvailable(), the second fails here and its whole transaction
// (including the admin_users row) rolls back.
async function registerLogin(client, { userId, schemaName, email }) {
  try {
    await client.query(
      'insert into public.tenant_user_index (user_id, schema_name, email) values ($1, $2, $3)',
      [userId, schemaName, normalizeEmail(email)]
    );
  } catch (err) {
    if (err.code === '23505') throw emailTakenError();
    throw err;
  }
}

module.exports = {
  EMAIL_TAKEN_MESSAGE,
  normalizeEmail,
  isEmailTaken,
  assertEmailAvailable,
  registerLogin,
};
