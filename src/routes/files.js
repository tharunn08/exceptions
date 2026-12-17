'use strict';
/** Authorised access to proof-of-delivery images (never served from the public web root). */
const fs = require('fs');
const path = require('path');
const express = require('express');
const config = require('../config');
const db = require('../db');
const { asyncH, notFound, AppError } = require('../lib/util');

const router = express.Router();

router.get('/pod/:shipmentNumber/:kind(photo|signature)', asyncH(async (req, res) => {
  if (!req.user) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in');
  const row = await db.one(`SELECT p.photo_file, p.signature_file, p.agent_user_id, o.customer_user_id FROM proof_of_delivery p JOIN shipments s ON s.id = p.shipment_id JOIN orders o ON o.id = s.order_id WHERE s.shipment_number = ?`, [req.params.shipmentNumber]);
  if (!row) throw notFound();
  const allowed = ['ADMIN', 'SUPPORT'].includes(req.user.role) || row.customer_user_id === req.user.id || row.agent_user_id === req.user.id;
  if (!allowed) throw notFound();
  const file = req.params.kind === 'photo' ? row.photo_file : row.signature_file;
  if (!file || !/^[a-z]+-[A-Za-z0-9_-]+\.(png|jpg|webp)$/.test(file)) throw notFound();
  const full = path.join(config.uploadsDir, 'pod', file);
  if (!fs.existsSync(full)) throw notFound();
  res.set('Cache-Control', 'private, max-age=300');
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(full);
}));

module.exports = router;
