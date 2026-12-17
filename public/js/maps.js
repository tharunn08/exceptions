/* Leaflet + OpenStreetMap helpers */
(function () {
  'use strict';
  const M = {};
  window.STMap = M;

  M.create = function create(el, { center = [12.9716, 77.5946], zoom = 12, interactive = true } = {}) {
    const map = L.map(el, { zoomControl: interactive, scrollWheelZoom: interactive, dragging: interactive, attributionControl: true }).setView(center, zoom);
    // Single host per OSM's current tile guidance; the Referer (origin only) is required by their usage policy
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    setTimeout(() => map.invalidateSize(), 200);
    return map;
  };

  M.icon = (kind, glyph, extra = '') => L.divIcon({ className: '', html: `<div class="pin ${kind} ${extra}"><span>${glyph}</span></div>`, iconSize: [30, 30], iconAnchor: kind === 'agent' ? [15, 15] : [15, 30], popupAnchor: [0, -28] });
  M.homeIcon = () => M.icon('home', ST.icon('home', 14));
  M.warehouseIcon = () => M.icon('wh', ST.icon('warehouse', 14));
  M.agentIcon = (loc) => M.icon('agent', ST.icon('bike', 14), `${loc && loc.source === 'SIMULATED' ? 'sim' : ''} ${loc && loc.stale ? 'stale' : ''}`);

  M.fit = function fit(map, points, pad = 40) {
    const pts = points.filter((p) => p && p[0] != null && p[1] != null);
    if (!pts.length) return;
    if (pts.length === 1) map.setView(pts[0], 15);
    else map.fitBounds(L.latLngBounds(pts), { padding: [pad, pad], maxZoom: 16 });
  };
})();
