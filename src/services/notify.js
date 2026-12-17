'use strict';
/**
 * Centralised notifications. In-app delivery is real (DB + Socket.IO).
 * SMS / WhatsApp / e-mail are only marked SENT when a provider is configured;
 * otherwise each delivery is honestly recorded as DEMO_NOT_SENT.
 */
const config = require('../config');
const { rt } = require('../realtime');
const { maskPhone, maskEmail } = require('../lib/util');

const EXTERNAL_CHANNELS = [
  { channel: 'SMS', provider: () => config.notifications.smsProvider, dest: (c) => maskPhone(c.phone) },
  { channel: 'WHATSAPP', provider: () => config.notifications.whatsappProvider, dest: (c) => maskPhone(c.phone) },
  { channel: 'EMAIL', provider: () => config.notifications.emailProvider, dest: (c) => maskEmail(c.email) },
];

/**
 * @param t transaction helper from db.tx
 * @param n { audience, userId?, type, title, body, link?, orderId?, shipmentId?, contact?: {phone,email}, external?: bool }
 */
async function notify(t, n) {
  const res = await t.query(
    'INSERT INTO notifications (recipient_user_id, audience, type, title, body, link, order_id, shipment_id) VALUES (?,?,?,?,?,?,?,?)',
    [n.userId || null, n.audience, n.type, n.title.slice(0, 160), n.body.slice(0, 500), n.link || null, n.orderId || null, n.shipmentId || null],
  );
  const id = res.insertId;
  await t.query("INSERT INTO notification_deliveries (notification_id, channel, provider, status) VALUES (?, 'IN_APP', 'internal', 'DELIVERED_IN_APP')", [id]);
  if (n.audience === 'CUSTOMER' && n.external && n.contact) {
    for (const ch of EXTERNAL_CHANNELS) {
      const provider = ch.provider();
      // Provider adapters plug in here. Without credentials nothing is sent and we say so.
      await t.query('INSERT INTO notification_deliveries (notification_id, channel, provider, status, destination_masked, error) VALUES (?,?,?,?,?,?)',
        [id, ch.channel, provider || 'none', provider ? 'QUEUED' : 'DEMO_NOT_SENT', ch.dest(n.contact), provider ? null : 'No provider credentials configured (demo mode)']);
    }
  }
  const payload = { id, type: n.type, title: n.title, body: n.body, link: n.link || null, createdAt: new Date().toISOString() };
  t.after(() => {
    if (n.audience === 'ADMIN') rt.toOps('notification', payload);
    else rt.toUser(n.userId, 'notification', payload);
  });
  return id;
}

async function audit(t, { actor, action, entityType, entityRef, details, ip }) {
  await t.query('INSERT INTO audit_logs (actor_user_id, actor_role, action, entity_type, entity_ref, details, ip) VALUES (?,?,?,?,?,?,?)',
    [actor ? actor.id : null, actor ? actor.role : 'SYSTEM', action, entityType, String(entityRef), details ? JSON.stringify(details) : null, ip || null]);
}

module.exports = { notify, audit };
