'use strict';
const nodemailer = require('nodemailer');
const geoip = require('geoip-lite');

const mailTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT),
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASSWORD,
  },
});

function sendSignupNotification({ first_name, last_name, email, phone, organization_name, req }) {
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const geo = geoip.lookup(clientIp);
  const location = geo
    ? `${geo.city || ''}, ${geo.region || ''}, ${geo.country || ''}`.replace(/^,\s*|,\s*,/g, '')
    : 'Unknown';

  const html = `
    <h3>New stocklyte Trial Signup</h3>
    <p><b>Organization:</b> ${escapeHtml(organization_name)}</p>
    <p><b>Name:</b> ${escapeHtml(first_name)} ${escapeHtml(last_name || '')}</p>
    <p><b>Email:</b> ${escapeHtml(email)}</p>
    <p><b>Phone:</b> ${escapeHtml(phone || 'N/A')}</p>
    <p><b>IP Address:</b> ${escapeHtml(clientIp || 'Unknown')}</p>
    <p><b>Location:</b> ${escapeHtml(location)}</p>
  `;

  mailTransporter.sendMail({
    from: process.env.SMTP_USER,
    to: process.env.NOTIFY_EMAIL,
    subject: `New Trial Signup: ${organization_name}`,
    html,
  }).catch(err => console.error('❌ Signup email notification failed:', err.message));
}

// Every interpolated value in an HTML email body goes through this — user-
// controlled strings (names, org names) must never be able to inject markup.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Password reset link email. Returns the sendMail promise (callers fire-and-
// forget it so the HTTP response time doesn't reveal whether an account exists).
function sendPasswordResetEmail({ to, name, resetUrl, expiresMinutes }) {
  const safeName = escapeHtml(name || '');
  const safeUrl = escapeHtml(resetUrl);
  const html = `
    <p>Hi${safeName ? ` ${safeName}` : ''},</p>
    <p>We received a request to reset the password for your StockLyte account.</p>
    <p><a href="${safeUrl}">Reset your password</a></p>
    <p>Or copy this link into your browser:<br>${safeUrl}</p>
    <p>This link expires in ${Number(expiresMinutes) || 60} minutes and can only be used once.</p>
    <p>If you didn't request this, you can safely ignore this email — your password won't change.</p>
  `;
  const text = [
    `Hi${name ? ` ${name}` : ''},`,
    '',
    'We received a request to reset the password for your StockLyte account.',
    `Reset it here: ${resetUrl}`,
    '',
    `This link expires in ${Number(expiresMinutes) || 60} minutes and can only be used once.`,
    "If you didn't request this, you can ignore this email.",
  ].join('\n');

  return mailTransporter.sendMail({
    from: process.env.SMTP_USER,
    to,
    subject: 'Reset your StockLyte password',
    html,
    text,
  });
}

module.exports = { sendSignupNotification, sendPasswordResetEmail, escapeHtml, mailTransporter };
