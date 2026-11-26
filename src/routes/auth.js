'use strict';
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { pool, withTenant } = require('../utils/db');
const { resolveSession } = require('../utils/resolveSession');
const { getCompanySubscription } = require('../utils/subscription');
const { signAccessToken, signRefreshToken, verifyRefreshToken } = require('../utils/jwt');
const { generateUniqueSchemaName, createTenantSchema } = require('../utils/tenantProvisioning');
const authenticate = require('../middleware/auth');
const { ok, fail, stripSensitive } = require('../utils/response');
const crypto = require('crypto');
const { sendSignupNotification, sendPasswordResetEmail } = require('../utils/notifyEmail');
const { isEmailTaken, registerLogin, EMAIL_TAKEN_MESSAGE } = require('../utils/userAccounts');

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 10 : 1000,
  // Only FAILED logins count, so an office of staff signing in from one IP isn't
  // blocked, while password guessing is still capped at 10 failures / 15 min.
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many attempts, please try again later' }
});

const signupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 10 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many attempts, please try again later' }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PASSWORD_RESET_REQUIRED_MESSAGE =
  'Your account needs a new password. Please use "Forgot Password?" to set one.';

// POST /auth/login
router.post('/login', authLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return fail(res, 'Email and password are required');

  const normalizedEmail = email.trim().toLowerCase();

  // Check super admin
  const { rows: saRows } = await pool.query(
    'select * from public.super_admins where email = $1 and is_active = true',
    [normalizedEmail]
  );
  if (saRows.length > 0) {
    const sa = saRows[0];
    if (!sa.password_hash) return fail(res, 'Invalid email or password', 401);
    const match = await bcrypt.compare(password, sa.password_hash);
    if (!match) return fail(res, 'Invalid email or password', 401);
    const tokenPayload = { sub: sa.id, role: 'super_admin' };
    return ok(res, {
      access_token: signAccessToken({ ...tokenPayload, email: sa.email }),
      refresh_token: signRefreshToken(tokenPayload),
      user: { id: sa.id, email: sa.email, profile: stripSensitive({ ...sa, role: 'super_admin' }) },
    });
  }

  // Check tenant user via index
  const { rows: indexRows } = await pool.query(
    'select user_id, schema_name from public.tenant_user_index where email = $1',
    [normalizedEmail]
  );
  if (indexRows.length === 0) return fail(res, 'Invalid email or password', 401);

  const { user_id, schema_name } = indexRows[0];

  const profile = await withTenant(schema_name, async (client) => {
    const { rows } = await client.query(
      // location_name: the assigned warehouse's display name (null for a
      // tenant-wide admin/viewer) — shown in the app's top bar.
      `select u.*, l.name as location_name
         from admin_users u left join locations l on l.id = u.location_id
        where u.id = $1 and u.is_active = true`,
      [user_id]
    );
    return rows[0] || null;
  });
  if (!profile) return fail(res, 'Your account is inactive. Contact your administrator.', 401);

  // Accounts created while sign-in ran through Supabase Auth have no local
  // password hash, and that old project is gone, so the old password cannot be
  // checked. bcrypt.compare would throw on a missing hash (a 500); instead tell
  // the user how to recover. /auth/forgot-password -> /auth/reset-password sets
  // a fresh hash for them.
  if (!profile.password_hash) {
    return fail(res, PASSWORD_RESET_REQUIRED_MESSAGE, 401);
  }

  const match = await bcrypt.compare(password, profile.password_hash);
  if (!match) return fail(res, 'Invalid email or password', 401);

  const subscription = await getCompanySubscription(schema_name);
  const tokenPayload = {
    sub: user_id,
    role: profile.role,
    tenant_schema: schema_name,
    location_id: profile.location_id || undefined,
  };

  return ok(res, {
    access_token: signAccessToken({ ...tokenPayload, email: profile.email }),
    refresh_token: signRefreshToken(tokenPayload),
    user: {
      id: user_id,
      email: profile.email,
      profile: stripSensitive({
        ...profile,
        subscription_status: subscription?.subscription_status || null,
        trial_ends_at: subscription?.trial_ends_at || null,
      }),
    },
  });
});

// POST /auth/logout — stateless JWTs, client discards the token
router.post('/logout', authenticate, async (_req, res) => {
  return ok(res, { message: 'Logged out successfully' });
});

// GET /auth/me
router.get('/me', authenticate, async (req, res) => {
  if (req.user.role === 'super_admin') {
    const { rows } = await pool.query('select * from public.super_admins where id = $1', [req.user.id]);
    if (rows.length === 0) return fail(res, 'Account not found', 404);
    return ok(res, stripSensitive({ ...rows[0], role: 'super_admin' }));
  }

  const profile = await withTenant(req.user.tenant_schema, async (client) => {
    const { rows } = await client.query(
      `select u.*, l.name as location_name
         from admin_users u left join locations l on l.id = u.location_id
        where u.id = $1`,
      [req.user.id]
    );
    return rows[0] || null;
  });
  if (!profile) return fail(res, 'Account not found', 404);

  const subscription = await getCompanySubscription(req.user.tenant_schema);
  return ok(res, stripSensitive({
    ...profile,
    email: req.user.email,
    subscription_status: subscription?.subscription_status || null,
    trial_ends_at: subscription?.trial_ends_at || null,
  }));
});

// POST /auth/refresh
router.post('/refresh', async (req, res) => {
  const { refresh_token } = req.body;
  if (!refresh_token) return fail(res, 'refresh_token required');

  let decoded;
  try {
    decoded = verifyRefreshToken(refresh_token);
  } catch {
    return fail(res, 'Invalid or expired refresh token', 401);
  }

  // Refresh tokens issued before the user's last password reset are revoked
  // (tenant_user_index.password_changed_at, set by /auth/reset-password).
  try {
    const { rows: pwRows } = await pool.query(
      'select password_changed_at from public.tenant_user_index where user_id = $1',
      [decoded.sub]
    );
    const changedAt = pwRows[0]?.password_changed_at;
    if (changedAt && decoded.iat && decoded.iat < Math.floor(new Date(changedAt).getTime() / 1000)) {
      return fail(res, 'Your password was changed. Please sign in again.', 401);
    }
  } catch (err) {
    return fail(res, 'Could not refresh session', 500);
  }

  let session;
  try {
    session = await resolveSession(decoded.sub);
  } catch (err) {
    return fail(res, err.message, 401);
  }

  return ok(res, {
    access_token: signAccessToken(session.tokenPayload),
    refresh_token: signRefreshToken(session.tokenPayload),
  });
});

// POST /auth/signup — self-service trial signup
router.post('/signup', signupLimiter, async (req, res) => {
  const { first_name, last_name, email, phone, organization_name, password } = req.body;

  if (!first_name || !String(first_name).trim()) return fail(res, 'first_name is required');
  if (!organization_name || !String(organization_name).trim()) return fail(res, 'organization_name is required');
  if (!email || !EMAIL_RE.test(email)) return fail(res, 'A valid email address is required');
  // Same 8..72 rule as team-member creation and /auth/reset-password.
  const pwError = validateNewPassword(password);
  if (pwError) return fail(res, pwError);

  const normalizedEmail = email.trim().toLowerCase();
  const fullName = [first_name, last_name].filter(Boolean).map((p) => String(p).trim()).join(' ');

  // Checked before provisioning a whole tenant schema, so a taken email fails fast.
  if (await isEmailTaken(normalizedEmail)) return fail(res, EMAIL_TAKEN_MESSAGE, 409);

  const schemaName = await generateUniqueSchemaName(pool, organization_name.trim());
  const userId = uuidv4();
  const passwordHash = await bcrypt.hash(password, 10);

  try {
    await createTenantSchema(schemaName);
  } catch (err) {
    return fail(res, `Failed to provision account: ${err.message}`);
  }

  let companyCreated = false;
  try {
    await pool.query(
      'insert into public.companies (name, schema_name) values ($1, $2)',
      [organization_name.trim(), schemaName]
    );
    companyCreated = true;

    const adminProfile = await withTenant(schemaName, async (client) => {
      const { rows } = await client.query(
        `insert into admin_users (id, email, full_name, phone, role, password_hash)
         values ($1, $2, $3, $4, 'admin', $5) returning *`,
        [userId, normalizedEmail, fullName, phone ? String(phone).trim() : null, passwordHash]
      );
      // Same transaction as the user row; a race on the email rolls both back and
      // the catch below removes the just-provisioned company and schema.
      await registerLogin(client, { userId, schemaName, email: normalizedEmail });
      return rows[0];
    });

    sendSignupNotification({ first_name, last_name, email: normalizedEmail, phone, organization_name, req });

    await require('../utils/cache').invalidate(require('../utils/cache').PLATFORM, ['platform']); // super-admin stats
    return ok(res, stripSensitive({ ...adminProfile, company: { name: organization_name.trim(), schema_name: schemaName } }), 201);
  } catch (err) {
    if (companyCreated) {
      await pool.query('delete from public.companies where schema_name = $1', [schemaName]).catch(() => {});
    }
    await pool.query(`drop schema if exists "${schemaName}" cascade`).catch(() => {});
    return fail(res, err.message, err.status || 400);
  }
});

// ── Forgot / reset password ──────────────────────────────────
// Tokens live in public.password_reset_tokens (migrations/026), keyed on
// public.tenant_user_index.user_id — the same email -> (user, tenant schema)
// index /auth/login uses. Only a SHA-256 hash of the token is stored; the raw
// token exists only in the emailed link. Tenant users only (super admins are
// managed out-of-band).

const RESET_TOKEN_TTL_MINUTES = 60;
// Per-account cooldown: a second request within this window is silently
// ignored (still returns the generic success) so the endpoint can't be used to
// flood someone's inbox.
const RESET_REQUEST_COOLDOWN_SECONDS = 60;
// Matches the effective signup rule (the tenant app's signup form requires 8)
// and POST /team (8). /auth/signup's own server check is a looser 6.
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 72; // bcrypt ignores bytes beyond 72
const FORGOT_PASSWORD_MESSAGE = 'If an account exists for that email, a reset link will be sent.';

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 5 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many attempts, please try again later' }
});

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// PASSWORD_RESET_REDIRECT_URL = the full URL of the tenant app's reset page,
// e.g. https://app.example.com/#/reset-password (the Flutter web app uses hash
// routing). `token` is appended as a query parameter. When unset, falls back to
// the first CORS_ORIGIN entry (the tenant web app's origin) + /#/reset-password.
function buildResetUrl(token) {
  let base = (process.env.PASSWORD_RESET_REDIRECT_URL || '').trim();
  if (!base) {
    const origin = (process.env.CORS_ORIGIN || '').split(',').map((o) => o.trim()).filter(Boolean)[0]
      || 'http://localhost:5001';
    base = `${origin.replace(/\/+$/, '')}/#/reset-password`;
  }
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${encodeURIComponent(token)}`;
}

function validateNewPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  }
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters`;
  }
  return null;
}

// POST /auth/forgot-password { email }
// Always responds with the same generic success (never reveals whether the
// email is registered). For an active tenant user, issues a single-use reset
// token valid for RESET_TOKEN_TTL_MINUTES and emails the link.
router.post('/forgot-password', forgotPasswordLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || !EMAIL_RE.test(email)) return fail(res, 'A valid email address is required');

  try {
    const { rows: indexRows } = await pool.query(
      'select user_id, schema_name from public.tenant_user_index where email = $1',
      [email]
    );
    if (indexRows.length === 0) return ok(res, { message: FORGOT_PASSWORD_MESSAGE });
    const { user_id, schema_name } = indexRows[0];

    const profile = await withTenant(schema_name, async (client) => {
      const { rows } = await client.query(
        'select id, email, full_name from admin_users where id = $1 and is_active = true',
        [user_id]
      );
      return rows[0] || null;
    });
    if (!profile) return ok(res, { message: FORGOT_PASSWORD_MESSAGE });

    const { rows: recent } = await pool.query(
      `select 1 from public.password_reset_tokens
       where user_id = $1 and created_at > now() - make_interval(secs => $2)`,
      [user_id, RESET_REQUEST_COOLDOWN_SECONDS]
    );
    if (recent.length > 0) return ok(res, { message: FORGOT_PASSWORD_MESSAGE });

    const token = crypto.randomBytes(32).toString('base64url');
    const clientIp = (req.ip || '').slice(0, 64) || null;

    // Only the newest link is ever valid: retire any older unused tokens, and
    // purge this user's long-dead rows so the table doesn't grow unbounded.
    await pool.query(
      `update public.password_reset_tokens set used_at = now()
       where user_id = $1 and used_at is null`,
      [user_id]
    );
    await pool.query(
      `delete from public.password_reset_tokens
       where user_id = $1 and expires_at < now() - interval '7 days'`,
      [user_id]
    );
    await pool.query(
      `insert into public.password_reset_tokens (user_id, schema_name, token_hash, expires_at, requested_ip)
       values ($1, $2, $3, now() + make_interval(mins => $4), $5)`,
      [user_id, schema_name, hashResetToken(token), RESET_TOKEN_TTL_MINUTES, clientIp]
    );

    const resetUrl = buildResetUrl(token);
    if (process.env.NODE_ENV !== 'production') {
      // Dev/test convenience only (SMTP is usually a placeholder locally).
      console.log(`[forgot-password] reset link for ${email}: ${resetUrl}`);
    }
    // Fire-and-forget so the response time doesn't depend on SMTP.
    sendPasswordResetEmail({
      to: profile.email || email,
      name: profile.full_name,
      resetUrl,
      expiresMinutes: RESET_TOKEN_TTL_MINUTES,
    }).catch((err) => console.error('[forgot-password] reset email failed:', err.message));

    return ok(res, { message: FORGOT_PASSWORD_MESSAGE });
  } catch (err) {
    console.error('[forgot-password] error:', err.message);
    // Still generic — an internal failure must not become an enumeration oracle.
    return ok(res, { message: FORGOT_PASSWORD_MESSAGE });
  }
});

// POST /auth/reset-password { token, password }
// Validates the token (exists, unused, unexpired), sets the new password,
// consumes the token, retires every other outstanding token for the user, and
// stamps tenant_user_index.password_changed_at so /auth/refresh rejects every
// refresh token issued before the reset (signs out other sessions once their
// short-lived access token expires).
router.post('/reset-password', forgotPasswordLimiter, async (req, res) => {
  const { token, password } = req.body || {};
  if (!token || typeof token !== 'string' || token.length > 256) {
    return fail(res, 'This reset link is invalid or has expired.', 400);
  }
  const pwError = validateNewPassword(password);
  if (pwError) return fail(res, pwError, 400);

  const INVALID = 'This reset link is invalid or has expired.';
  try {
    const tokenHash = hashResetToken(token);
    const { rows } = await pool.query(
      `select id, user_id, schema_name from public.password_reset_tokens
       where token_hash = $1 and used_at is null and expires_at > now()`,
      [tokenHash]
    );
    if (rows.length === 0) return fail(res, INVALID, 400);
    const { id: tokenId, user_id, schema_name } = rows[0];

    const passwordHash = await bcrypt.hash(password, 10);

    // One transaction: consume the token (guarded on used_at is null, so two
    // concurrent submits can't both succeed), update the password, revoke.
    const done = await withTenant(schema_name, async (client) => {
      const { rowCount: consumed } = await client.query(
        `update public.password_reset_tokens set used_at = now()
         where id = $1 and used_at is null and expires_at > now()`,
        [tokenId]
      );
      if (consumed === 0) return false;
      const { rowCount: updated } = await client.query(
        'update admin_users set password_hash = $1 where id = $2 and is_active = true',
        [passwordHash, user_id]
      );
      if (updated === 0) {
        throw Object.assign(new Error(INVALID), { status: 400 });
      }
      await client.query(
        `update public.password_reset_tokens set used_at = now()
         where user_id = $1 and used_at is null`,
        [user_id]
      );
      await client.query(
        'update public.tenant_user_index set password_changed_at = now() where user_id = $1',
        [user_id]
      );
      return true;
    });
    if (!done) return fail(res, INVALID, 400);

    return ok(res, { message: 'Your password has been reset. You can now sign in with your new password.' });
  } catch (err) {
    if (err.status === 400) return fail(res, err.message, 400);
    console.error('[reset-password] error:', err.message);
    return fail(res, 'Could not reset password. Please try again.', 500);
  }
});

module.exports = router;
