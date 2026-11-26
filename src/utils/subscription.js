'use strict';
const { pool } = require('./db');
const cache = require('./cache');

const TRIAL_EXPIRED_MESSAGE = 'Your 15-day free trial has ended. Contact info@impacgo.com to resume services.';

// Read on EVERY authenticated tenant request (checkSubscription), so it is
// cached per tenant for 60 s (Redis, optional). Every code path that changes a
// company's subscription calls invalidateSubscription() right after its
// UPDATE, so a suspension / reactivation / trial change applies immediately.
async function getCompanySubscription(schemaName) {
  const { value } = await cache.getOrSet(
    { tenant: schemaName, group: 'subscription', resource: 'company.subscription', ttl: cache.TTL.subscription },
    async () => {
      const { rows } = await pool.query(
        'select subscription_status, trial_ends_at from public.companies where schema_name = $1',
        [schemaName]
      );
      return rows[0] || null;
    }
  );
  return value;
}

const invalidateSubscription = (schemaName) =>
  Promise.all([
    cache.invalidate(schemaName, ['subscription']),
    cache.invalidate(cache.PLATFORM, ['platform']),
  ]);

// `company` is a row (or projection) from public.companies with `subscription_status`
// and `trial_ends_at`. Trial expiry is computed from trial_ends_at rather than only
// trusting subscription_status, so a lapsed trial is caught even before anything has
// lazily flipped the status column to 'expired'.
function isExpired(company) {
  if (!company) return false;
  if (company.subscription_status === 'expired' || company.subscription_status === 'cancelled') return true;
  return company.subscription_status === 'trialing' && new Date(company.trial_ends_at) < new Date();
}

module.exports = { getCompanySubscription, invalidateSubscription, isExpired, TRIAL_EXPIRED_MESSAGE };
