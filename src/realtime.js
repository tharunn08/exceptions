'use strict';
/**
 * Socket.IO hub. Rooms:
 *   user:<id>        – a signed-in user (customer / agent / ops)
 *   ops              – admin + support users
 *   order:<id>       – owner & ops watching one order (full detail)
 *   track:<orderId>  – public token page (receives only "refresh" pings, never personal data)
 *   trackv:<orderId> – public token page after phone verification (may receive live location)
 */
let io = null;

function setIo(instance) { io = instance; }
function emit(room, event, payload) { if (io) io.to(room).emit(event, payload); }

const rt = {
  toUser: (userId, event, payload) => userId && emit(`user:${userId}`, event, payload),
  toOps: (event, payload) => emit('ops', event, payload),
  shipmentChanged(orderId, payload) {
    emit(`order:${orderId}`, 'shipment:update', payload);
    emit(`track:${orderId}`, 'track:refresh', { at: new Date().toISOString() });
    emit('ops', 'shipment:update', payload);
  },
  location(orderIds, payload) {
    for (const id of orderIds) {
      emit(`order:${id}`, 'agent:location', payload);
      emit(`trackv:${id}`, 'agent:location', payload);
    }
    emit('ops', 'agent:location', payload);
  },
};

module.exports = { setIo, rt, getIo: () => io };
