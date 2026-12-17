-- 003 Checkpoint 2: inventory ledger, suppliers, purchase orders, forecasting, risk, reconciliation,
--     automated dispatch, alerts, simulation. Additive only: no existing column or row is removed.
-- Rollback guidance: restore the pre-deploy dump, or drop the tables created below (they hold no
-- Checkpoint 1 data) and the added columns.

ALTER TABLE app_settings MODIFY setting_value TEXT NOT NULL;

ALTER TABLE products
  ADD COLUMN unit_cost_paise INT UNSIGNED NULL,
  ADD COLUMN uom VARCHAR(10) NOT NULL DEFAULT 'EA',
  ADD COLUMN barcode VARCHAR(40) NULL,
  ADD COLUMN launched_on DATE NULL,
  ADD UNIQUE KEY uq_products_barcode (barcode);

ALTER TABLE orders ADD COLUMN is_demo TINYINT(1) NOT NULL DEFAULT 0, ADD KEY ix_orders_demo (is_demo);

ALTER TABLE shipments
  ADD COLUMN priority ENUM('NORMAL','HIGH','URGENT') NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN dispatch_hold TINYINT(1) NOT NULL DEFAULT 0,
  ADD KEY ix_shipments_priority (priority, status);

CREATE TABLE IF NOT EXISTS warehouses (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(20) NOT NULL,
  name VARCHAR(120) NOT NULL,
  address VARCHAR(255) NOT NULL,
  lat DECIMAL(10,7) NOT NULL,
  lng DECIMAL(10,7) NOT NULL,
  is_primary TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_warehouse_code (code)
) ENGINE=InnoDB;

ALTER TABLE inventory_balances
  ADD COLUMN quarantined INT NOT NULL DEFAULT 0,
  ADD COLUMN last_counted_at DATETIME NULL;

-- Ledger: every movement records the before/after quantities and who/what caused it
ALTER TABLE inventory_movements
  MODIFY movement_type ENUM('SEED','RESERVE','RELEASE','FULFIL','ADJUST','RETURN_RESTOCK','RECEIPT','DAMAGE','LOSS','COUNT_ADJUST','QUARANTINE_RELEASE','WRITE_OFF') NOT NULL,
  ADD COLUMN warehouse_id INT UNSIGNED NULL,
  ADD COLUMN on_hand_before INT NULL,
  ADD COLUMN on_hand_after INT NULL,
  ADD COLUMN reserved_before INT NULL,
  ADD COLUMN reserved_after INT NULL,
  ADD COLUMN quarantined_delta INT NOT NULL DEFAULT 0,
  ADD COLUMN actor_type ENUM('USER','SYSTEM','INTEGRATION') NOT NULL DEFAULT 'SYSTEM',
  ADD COLUMN idempotency_key VARCHAR(100) NULL,
  ADD UNIQUE KEY uq_invmov_idem (idempotency_key),
  ADD KEY ix_invmov_type (movement_type, created_at);

CREATE TABLE IF NOT EXISTS suppliers (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(20) NOT NULL,
  name VARCHAR(140) NOT NULL,
  contact_name VARCHAR(120) NULL,
  email VARCHAR(190) NULL,
  phone VARCHAR(20) NULL,
  city VARCHAR(80) NULL,
  is_demo TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  notes VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_supplier_code (code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS supplier_products (
  supplier_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  unit_cost_paise INT UNSIGNED NOT NULL,
  moq INT UNSIGNED NOT NULL DEFAULT 1,
  pack_size INT UNSIGNED NOT NULL DEFAULT 1,
  lead_time_days SMALLINT UNSIGNED NOT NULL,
  max_units_per_order INT UNSIGNED NULL,
  is_preferred TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (supplier_id, product_id),
  KEY ix_sp_product (product_id),
  CONSTRAINT fk_sp_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers(id),
  CONSTRAINT fk_sp_product FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS supplier_disruptions (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  supplier_id INT UNSIGNED NOT NULL,
  extra_delay_days SMALLINT UNSIGNED NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NULL,
  reason VARCHAR(500) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_disruption_supplier (supplier_id, is_active),
  CONSTRAINT fk_disruption_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS promotion_events (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(140) NOT NULL,
  kind ENUM('PROMOTION','FESTIVAL','PRICE_CHANGE') NOT NULL DEFAULT 'PROMOTION',
  product_id INT UNSIGNED NULL,
  category_id INT UNSIGNED NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  uplift_pct SMALLINT NOT NULL,
  is_demo TINYINT(1) NOT NULL DEFAULT 0,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_promo_dates (starts_on, ends_on),
  CONSTRAINT fk_promo_product FOREIGN KEY (product_id) REFERENCES products(id),
  CONSTRAINT fk_promo_category FOREIGN KEY (category_id) REFERENCES categories(id),
  CONSTRAINT ck_promo_dates CHECK (ends_on >= starts_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  po_number VARCHAR(20) NOT NULL,
  supplier_id INT UNSIGNED NOT NULL,
  status ENUM('DRAFT','PENDING_APPROVAL','APPROVED','ORDERED','IN_TRANSIT','PARTIALLY_RECEIVED','RECEIVED','CLOSED','REJECTED','CANCELLED') NOT NULL DEFAULT 'DRAFT',
  source ENUM('MANUAL','RECOMMENDATION','COPILOT','DEMO_HISTORY') NOT NULL DEFAULT 'MANUAL',
  expedite TINYINT(1) NOT NULL DEFAULT 0,
  ordered_at DATETIME NULL,
  expected_delivery_date DATE NULL,
  actual_delivery_date DATE NULL,
  supplier_reference VARCHAR(80) NULL,
  total_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  notes VARCHAR(500) NULL,
  cancel_reason VARCHAR(500) NULL,
  is_demo TINYINT(1) NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(100) NULL,
  created_by INT UNSIGNED NULL,
  approved_by INT UNSIGNED NULL,
  approved_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_po_number (po_number),
  UNIQUE KEY uq_po_idem (idempotency_key),
  KEY ix_po_status (status, expected_delivery_date),
  KEY ix_po_supplier (supplier_id),
  CONSTRAINT fk_po_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  po_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  qty_ordered INT UNSIGNED NOT NULL,
  qty_received INT UNSIGNED NOT NULL DEFAULT 0,
  qty_damaged INT UNSIGNED NOT NULL DEFAULT 0,
  qty_rejected INT UNSIGNED NOT NULL DEFAULT 0,
  unit_cost_paise INT UNSIGNED NOT NULL,
  recommended_qty INT UNSIGNED NULL,
  UNIQUE KEY uq_poi (po_id, product_id),
  KEY ix_poi_product (product_id),
  CONSTRAINT fk_poi_po FOREIGN KEY (po_id) REFERENCES purchase_orders(id),
  CONSTRAINT fk_poi_product FOREIGN KEY (product_id) REFERENCES products(id),
  CONSTRAINT ck_poi_qty CHECK (qty_ordered >= 1)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS purchase_order_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  po_id INT UNSIGNED NOT NULL,
  from_status VARCHAR(30) NULL,
  to_status VARCHAR(30) NOT NULL,
  note VARCHAR(500) NULL,
  details JSON NULL,
  actor_user_id INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_poe_po (po_id, created_at),
  CONSTRAINT fk_poe_po FOREIGN KEY (po_id) REFERENCES purchase_orders(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS goods_receipts (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  grn_number VARCHAR(20) NOT NULL,
  po_id INT UNSIGNED NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  received_by INT UNSIGNED NULL,
  note VARCHAR(500) NULL,
  idempotency_key VARCHAR(100) NULL,
  UNIQUE KEY uq_grn_number (grn_number),
  UNIQUE KEY uq_grn_idem (idempotency_key),
  KEY ix_grn_po (po_id),
  CONSTRAINT fk_grn_po FOREIGN KEY (po_id) REFERENCES purchase_orders(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS goods_receipt_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  grn_id INT UNSIGNED NOT NULL,
  po_item_id INT UNSIGNED NOT NULL,
  qty_received INT UNSIGNED NOT NULL DEFAULT 0,
  qty_damaged INT UNSIGNED NOT NULL DEFAULT 0,
  qty_rejected INT UNSIGNED NOT NULL DEFAULT 0,
  KEY ix_gri_grn (grn_id),
  CONSTRAINT fk_gri_grn FOREIGN KEY (grn_id) REFERENCES goods_receipts(id),
  CONSTRAINT fk_gri_poi FOREIGN KEY (po_item_id) REFERENCES purchase_order_items(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS recommendation_overrides (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  entity_type VARCHAR(40) NOT NULL,
  entity_ref VARCHAR(40) NOT NULL,
  original JSON NOT NULL,
  modified JSON NOT NULL,
  reason VARCHAR(500) NOT NULL,
  actor_user_id INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_override_entity (entity_type, entity_ref)
) ENGINE=InnoDB;

-- Daily demand history. ACTUAL is rebuilt from orders; DEMO is a labelled, deterministic demonstration dataset.
CREATE TABLE IF NOT EXISTS demand_daily (
  product_id INT UNSIGNED NOT NULL,
  day DATE NOT NULL,
  source ENUM('ACTUAL','DEMO') NOT NULL,
  units INT UNSIGNED NOT NULL DEFAULT 0,
  orders INT UNSIGNED NOT NULL DEFAULT 0,
  cancelled_units INT UNSIGNED NOT NULL DEFAULT 0,
  returned_units INT UNSIGNED NOT NULL DEFAULT 0,
  stockout TINYINT(1) NOT NULL DEFAULT 0,
  promo TINYINT(1) NOT NULL DEFAULT 0,
  price_paise INT UNSIGNED NULL,
  PRIMARY KEY (product_id, day, source),
  KEY ix_dd_day (day),
  CONSTRAINT fk_dd_product FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS forecast_runs (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  trigger_source ENUM('SCHEDULE','MANUAL','EVENT','STARTUP') NOT NULL,
  status ENUM('RUNNING','COMPLETED','FAILED') NOT NULL DEFAULT 'RUNNING',
  products INT UNSIGNED NOT NULL DEFAULT 0,
  duration_ms INT UNSIGNED NULL,
  error VARCHAR(500) NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  KEY ix_fr_started (started_at)
) ENGINE=InnoDB;

-- Latest forecast per product (history of model quality lives in forecast_evaluations)
CREATE TABLE IF NOT EXISTS demand_forecasts (
  product_id INT UNSIGNED NOT NULL PRIMARY KEY,
  run_id INT UNSIGNED NOT NULL,
  generated_at DATETIME NOT NULL,
  method VARCHAR(40) NOT NULL,
  history_source ENUM('ACTUAL','DEMO','MIXED','CATEGORY','NONE') NOT NULL,
  sufficiency ENUM('NONE','LIMITED','SUFFICIENT') NOT NULL,
  history_days SMALLINT UNSIGNED NOT NULL,
  avg_daily DECIMAL(10,3) NOT NULL,
  forecast_daily DECIMAL(10,3) NOT NULL,
  sd_daily DECIMAL(10,3) NULL,
  trend_per_week DECIMAL(10,3) NULL,
  cv DECIMAL(8,3) NULL,
  h7 DECIMAL(10,2) NOT NULL, h14 DECIMAL(10,2) NOT NULL, h30 DECIMAL(10,2) NOT NULL, h60 DECIMAL(10,2) NOT NULL, h90 DECIMAL(10,2) NULL,
  h7_low DECIMAL(10,2) NULL, h7_high DECIMAL(10,2) NULL, h30_low DECIMAL(10,2) NULL, h30_high DECIMAL(10,2) NULL,
  daily_json JSON NOT NULL,
  drivers JSON NOT NULL,
  CONSTRAINT fk_df_product FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS forecast_evaluations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  run_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  method VARCHAR(40) NOT NULL,
  mae DECIMAL(10,3) NULL,
  rmse DECIMAL(10,3) NULL,
  wape DECIMAL(8,4) NULL,
  bias DECIMAL(10,3) NULL,
  points SMALLINT UNSIGNED NOT NULL,
  is_selected TINYINT(1) NOT NULL DEFAULT 0,
  is_baseline TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_fe_run (run_id, product_id),
  CONSTRAINT fk_fe_run FOREIGN KEY (run_id) REFERENCES forecast_runs(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS inventory_risk (
  product_id INT UNSIGNED NOT NULL PRIMARY KEY,
  computed_at DATETIME NOT NULL,
  risk_level ENUM('CRITICAL','HIGH','MEDIUM','HEALTHY','OVERSTOCKED','INSUFFICIENT_DATA') NOT NULL,
  risk_score TINYINT UNSIGNED NOT NULL,
  snapshot JSON NOT NULL,
  KEY ix_risk_level (risk_level),
  CONSTRAINT fk_risk_product FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS replenishment_recommendations (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id INT UNSIGNED NOT NULL,
  supplier_id INT UNSIGNED NULL,
  qty INT UNSIGNED NOT NULL,
  order_by DATE NOT NULL,
  expected_arrival DATE NULL,
  est_cost_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  urgency ENUM('CRITICAL','HIGH','MEDIUM','LOW') NOT NULL,
  expedite TINYINT(1) NOT NULL DEFAULT 0,
  reasons JSON NOT NULL,
  alternatives JSON NOT NULL,
  status ENUM('OPEN','CONVERTED','DISMISSED','SUPERSEDED') NOT NULL DEFAULT 'OPEN',
  po_id INT UNSIGNED NULL,
  open_guard INT UNSIGNED AS (CASE WHEN status = 'OPEN' THEN product_id ELSE NULL END) STORED,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rec_open (open_guard),
  KEY ix_rec_status (status, urgency),
  CONSTRAINT fk_rec_product FOREIGN KEY (product_id) REFERENCES products(id),
  CONSTRAINT fk_rec_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS inventory_counts (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  count_number VARCHAR(20) NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  recorded_qty INT NOT NULL,
  counted_qty INT NOT NULL,
  discrepancy INT NOT NULL,
  reason ENUM('CYCLE_COUNT','DAMAGED','MISSING','FOUND','OTHER') NOT NULL DEFAULT 'CYCLE_COUNT',
  method ENUM('MANUAL','BARCODE') NOT NULL DEFAULT 'MANUAL',
  note VARCHAR(500) NULL,
  status ENUM('PENDING_APPROVAL','APPROVED','REJECTED','NO_DISCREPANCY') NOT NULL,
  counted_by INT UNSIGNED NULL,
  decided_by INT UNSIGNED NULL,
  decided_at DATETIME NULL,
  decision_note VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_count_number (count_number),
  KEY ix_count_product (product_id, created_at),
  KEY ix_count_status (status),
  CONSTRAINT fk_count_product FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

-- Grouped operational alerts (inventory, procurement, supplier, dispatch)
CREATE TABLE IF NOT EXISTS ops_alerts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  category ENUM('INVENTORY','PROCUREMENT','SUPPLIER','DISPATCH','FORECAST') NOT NULL,
  alert_type VARCHAR(40) NOT NULL,
  entity_ref VARCHAR(40) NOT NULL,
  severity ENUM('CRITICAL','HIGH','MEDIUM','LOW') NOT NULL,
  title VARCHAR(160) NOT NULL,
  message VARCHAR(600) NOT NULL,
  recommended_action VARCHAR(300) NULL,
  link VARCHAR(255) NULL,
  status ENUM('OPEN','ACKNOWLEDGED','RESOLVED') NOT NULL DEFAULT 'OPEN',
  occurrences INT UNSIGNED NOT NULL DEFAULT 1,
  first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  acknowledged_by INT UNSIGNED NULL,
  resolved_at DATETIME NULL,
  open_guard VARCHAR(100) AS (CASE WHEN status IN ('OPEN','ACKNOWLEDGED') THEN CONCAT(alert_type, ':', entity_ref) ELSE NULL END) STORED,
  UNIQUE KEY uq_ops_alert_open (open_guard),
  KEY ix_ops_alert_status (status, severity, last_seen)
) ENGINE=InnoDB;

-- ---------- Automated dispatch ----------
ALTER TABLE delivery_agents
  ADD COLUMN auto_dispatch_enabled TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN is_demo TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN max_weight_grams INT UNSIGNED NULL;

CREATE TABLE IF NOT EXISTS agent_service_areas (
  agent_user_id INT UNSIGNED NOT NULL,
  pincode_prefix VARCHAR(6) NOT NULL,
  PRIMARY KEY (agent_user_id, pincode_prefix),
  CONSTRAINT fk_asa_agent FOREIGN KEY (agent_user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

ALTER TABLE driver_assignments
  ADD COLUMN assigned_mode ENUM('MANUAL','AUTO','HANDOVER') NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN expires_at DATETIME NULL,
  ADD COLUMN decision_id BIGINT UNSIGNED NULL,
  ADD COLUMN cancel_reason VARCHAR(255) NULL,
  ADD KEY ix_assign_expiry (status, expires_at);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id INT UNSIGNED NOT NULL,
  reason ENUM('NEW','REJECTED','TIMEOUT','AGENT_UNAVAILABLE','ADDRESS_CHANGED','MANUAL_RETRY','FAILED_DELIVERY','UNASSIGNED') NOT NULL DEFAULT 'NEW',
  status ENUM('QUEUED','PROCESSING','ASSIGNED','WAITING_CAPACITY','FAILED','CANCELLED') NOT NULL DEFAULT 'QUEUED',
  priority TINYINT UNSIGNED NOT NULL DEFAULT 5,
  attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  max_attempts SMALLINT UNSIGNED NOT NULL DEFAULT 5,
  next_run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_by VARCHAR(40) NULL,
  locked_at DATETIME NULL,
  last_error VARCHAR(500) NULL,
  excluded_agents JSON NULL,
  assignment_id INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  -- at most one live job per shipment: makes enqueueing idempotent
  open_guard INT UNSIGNED AS (CASE WHEN status IN ('QUEUED','PROCESSING','WAITING_CAPACITY') THEN shipment_id ELSE NULL END) STORED,
  UNIQUE KEY uq_dispatch_open (open_guard),
  KEY ix_dispatch_due (status, next_run_at, priority),
  KEY ix_dispatch_shipment (shipment_id),
  CONSTRAINT fk_dispatch_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS dispatch_decisions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  job_id BIGINT UNSIGNED NULL,
  shipment_id INT UNSIGNED NOT NULL,
  mode ENUM('AUTO','MANUAL','HANDOVER') NOT NULL,
  outcome ENUM('ASSIGNED','NO_ELIGIBLE','ERROR','SKIPPED') NOT NULL,
  chosen_agent_user_id INT UNSIGNED NULL,
  candidates JSON NULL,
  weights JSON NULL,
  explanation VARCHAR(1000) NOT NULL,
  processing_ms INT UNSIGNED NULL,
  actor_user_id INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_dd_shipment (shipment_id, created_at),
  KEY ix_dd_created (created_at),
  CONSTRAINT fk_ddec_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS simulation_scenarios (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(140) NOT NULL,
  inputs JSON NOT NULL,
  results JSON NOT NULL,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_sim_created (created_at)
) ENGINE=InnoDB;
