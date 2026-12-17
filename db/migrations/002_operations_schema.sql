-- 002 operations: requests, NDR, returns, notifications, integrations, alerts, audit

CREATE TABLE IF NOT EXISTS customer_requests (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  request_number VARCHAR(20) NOT NULL,
  order_id INT UNSIGNED NOT NULL,
  shipment_id INT UNSIGNED NULL,
  requested_by INT UNSIGNED NULL,
  request_type ENUM('ADDRESS_CHANGE','RESCHEDULE','CANCELLATION','INSTRUCTIONS','REATTEMPT') NOT NULL,
  status ENUM('REQUESTED','APPROVED','REJECTED','COMPLETED') NOT NULL DEFAULT 'REQUESTED',
  payload JSON NOT NULL,
  requires_admin_review TINYINT(1) NOT NULL DEFAULT 0,
  courier_confirmation ENUM('NOT_REQUIRED','PENDING','CONFIRMED') NOT NULL DEFAULT 'NOT_REQUIRED',
  resolution_note VARCHAR(500) NULL,
  resolved_by INT UNSIGNED NULL,
  resolved_at DATETIME NULL,
  completed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_req_number (request_number),
  KEY ix_req_order (order_id),
  KEY ix_req_status (status, request_type),
  CONSTRAINT fk_req_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_req_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS complaints (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  complaint_number VARCHAR(20) NOT NULL,
  order_id INT UNSIGNED NOT NULL,
  shipment_id INT UNSIGNED NULL,
  raised_by INT UNSIGNED NULL,
  channel ENUM('APP','PHONE','EMAIL','CHAT') NOT NULL DEFAULT 'APP',
  category ENUM('WISMO','DELAY','DAMAGED','WRONG_ITEM','AGENT_BEHAVIOUR','REFUND','OTHER') NOT NULL,
  description VARCHAR(1000) NOT NULL,
  status ENUM('OPEN','IN_PROGRESS','RESOLVED') NOT NULL DEFAULT 'OPEN',
  resolution VARCHAR(1000) NULL,
  handled_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at DATETIME NULL,
  UNIQUE KEY uq_complaint_number (complaint_number),
  KEY ix_complaint_order (order_id),
  KEY ix_complaint_status (status),
  CONSTRAINT fk_complaint_order FOREIGN KEY (order_id) REFERENCES orders(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delay_alerts (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id INT UNSIGNED NOT NULL,
  alert_type ENUM('INACTIVITY','ETA_BREACH','PROMISE_BREACH','STALE_LOCATION','FAILED_ATTEMPT','UNASSIGNED') NOT NULL,
  message VARCHAR(500) NOT NULL,
  severity ENUM('INFO','WARNING','CRITICAL') NOT NULL DEFAULT 'WARNING',
  status ENUM('OPEN','ACKNOWLEDGED','RESOLVED') NOT NULL DEFAULT 'OPEN',
  -- generated guard: only one OPEN/ACK alert of a type per shipment
  open_guard VARCHAR(60) AS (CASE WHEN status IN ('OPEN','ACKNOWLEDGED') THEN CONCAT(shipment_id, ':', alert_type) ELSE NULL END) STORED,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  acknowledged_by INT UNSIGNED NULL,
  resolved_at DATETIME NULL,
  UNIQUE KEY uq_alert_open (open_guard),
  KEY ix_alert_status (status, created_at),
  CONSTRAINT fk_alert_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS returns (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  return_number VARCHAR(20) NOT NULL,
  order_id INT UNSIGNED NOT NULL,
  shipment_id INT UNSIGNED NOT NULL,
  requested_by INT UNSIGNED NULL,
  reason_code ENUM('DAMAGED','WRONG_ITEM','NOT_AS_DESCRIBED','SIZE_FIT','NO_LONGER_NEEDED','OTHER') NOT NULL,
  reason_note VARCHAR(500) NULL,
  status ENUM('RETURN_REQUESTED','RETURN_APPROVED','RETURN_REJECTED','REVERSE_PICKUP_ASSIGNED','PICKED_UP','IN_TRANSIT','RECEIVED_AT_WAREHOUSE','INSPECTION','REFUND_APPROVED','REFUND_REJECTED','REFUND_PROCESSED') NOT NULL DEFAULT 'RETURN_REQUESTED',
  inspection_result ENUM('PENDING','PASSED','FAILED') NOT NULL DEFAULT 'PENDING',
  inspection_note VARCHAR(500) NULL,
  admin_note VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_return_number (return_number),
  KEY ix_return_order (order_id),
  KEY ix_return_status (status),
  CONSTRAINT fk_return_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_return_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS return_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  return_id INT UNSIGNED NOT NULL,
  order_item_id INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  UNIQUE KEY uq_return_item (return_id, order_item_id),
  CONSTRAINT fk_ri_return FOREIGN KEY (return_id) REFERENCES returns(id),
  CONSTRAINT fk_ri_oi FOREIGN KEY (order_item_id) REFERENCES order_items(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS return_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  return_id INT UNSIGNED NOT NULL,
  from_status VARCHAR(30) NULL,
  to_status VARCHAR(30) NOT NULL,
  note VARCHAR(500) NULL,
  actor_user_id INT UNSIGNED NULL,
  occurred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_re_return (return_id, occurred_at),
  CONSTRAINT fk_re_return FOREIGN KEY (return_id) REFERENCES returns(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS reverse_shipments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  reverse_number VARCHAR(20) NOT NULL,
  return_id INT UNSIGNED NOT NULL,
  agent_user_id INT UNSIGNED NULL,
  status ENUM('PENDING_ASSIGNMENT','ASSIGNED','PICKED_UP','IN_TRANSIT','RECEIVED_AT_WAREHOUSE') NOT NULL DEFAULT 'PENDING_ASSIGNMENT',
  pickup_scheduled_for DATE NULL,
  picked_up_at DATETIME NULL,
  received_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_reverse_number (reverse_number),
  UNIQUE KEY uq_reverse_return (return_id),
  CONSTRAINT fk_rs_return FOREIGN KEY (return_id) REFERENCES returns(id),
  CONSTRAINT fk_rs_agent FOREIGN KEY (agent_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS refund_records (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  return_id INT UNSIGNED NOT NULL,
  amount_paise INT UNSIGNED NOT NULL,
  method ENUM('ORIGINAL_DEMO_PAYMENT','BANK_TRANSFER_OFFLINE','STORE_CREDIT_DEMO') NOT NULL,
  status ENUM('PENDING','APPROVED','REJECTED','MARKED_PROCESSED') NOT NULL DEFAULT 'PENDING',
  provider_reference VARCHAR(80) NULL,
  -- honest flag: TRUE only if a payment provider confirmed. Demo build never sets it.
  provider_confirmed TINYINT(1) NOT NULL DEFAULT 0,
  note VARCHAR(500) NULL,
  actioned_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_refund_return (return_id),
  CONSTRAINT fk_refund_return FOREIGN KEY (return_id) REFERENCES returns(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS notifications (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  recipient_user_id INT UNSIGNED NULL,
  audience ENUM('CUSTOMER','ADMIN','AGENT') NOT NULL,
  type VARCHAR(40) NOT NULL,
  title VARCHAR(160) NOT NULL,
  body VARCHAR(500) NOT NULL,
  link VARCHAR(255) NULL,
  order_id INT UNSIGNED NULL,
  shipment_id INT UNSIGNED NULL,
  is_read TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_notif_user (recipient_user_id, is_read, created_at),
  KEY ix_notif_audience (audience, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  notification_id BIGINT UNSIGNED NOT NULL,
  channel ENUM('IN_APP','EMAIL','SMS','WHATSAPP') NOT NULL,
  provider VARCHAR(40) NOT NULL,
  -- DEMO_NOT_SENT = no provider configured, message only logged. Never reported as delivered.
  status ENUM('DELIVERED_IN_APP','DEMO_NOT_SENT','QUEUED','SENT','FAILED') NOT NULL,
  destination_masked VARCHAR(80) NULL,
  error VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_nd_notification (notification_id),
  CONSTRAINT fk_nd_notification FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS integration_clients (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  source_code VARCHAR(40) NOT NULL,
  api_key_hash CHAR(64) NOT NULL,
  api_key_prefix CHAR(8) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  last_used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ic_source (source_code),
  UNIQUE KEY uq_ic_key (api_key_hash)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  integration_client_id INT UNSIGNED NOT NULL,
  url VARCHAR(255) NOT NULL,
  -- AES-256-GCM encrypted with APP_ENCRYPTION_KEY (needed to sign outbound payloads)
  secret_enc VARCHAR(255) NOT NULL,
  event_types VARCHAR(255) NOT NULL DEFAULT 'shipment.status_changed',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  last_status VARCHAR(40) NULL,
  last_attempt_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_we_client FOREIGN KEY (integration_client_id) REFERENCES integration_clients(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS integration_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  direction ENUM('INBOUND','OUTBOUND') NOT NULL,
  source VARCHAR(40) NOT NULL,
  event_type VARCHAR(60) NOT NULL,
  external_event_id VARCHAR(100) NOT NULL,
  shipment_id INT UNSIGNED NULL,
  order_id INT UNSIGNED NULL,
  payload JSON NOT NULL,
  signature_valid TINYINT(1) NULL,
  status ENUM('RECEIVED','PROCESSED','DUPLICATE','FAILED','REJECTED','REPLAYED') NOT NULL DEFAULT 'RECEIVED',
  error VARCHAR(500) NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  UNIQUE KEY uq_ie_dedupe (direction, source, external_event_id),
  KEY ix_ie_status (status, received_at),
  KEY ix_ie_source (source, received_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS courier_tracking_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  courier_partner_id INT UNSIGNED NOT NULL,
  shipment_id INT UNSIGNED NOT NULL,
  integration_event_id BIGINT UNSIGNED NULL,
  carrier_status VARCHAR(60) NOT NULL,
  normalized_status VARCHAR(30) NULL,
  location_text VARCHAR(160) NULL,
  occurred_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_cte_shipment (shipment_id, occurred_at),
  CONSTRAINT fk_cte_courier FOREIGN KEY (courier_partner_id) REFERENCES courier_partners(id),
  CONSTRAINT fk_cte_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  actor_user_id INT UNSIGNED NULL,
  actor_role VARCHAR(20) NULL,
  action VARCHAR(60) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_ref VARCHAR(40) NOT NULL,
  details JSON NULL,
  ip VARCHAR(45) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_audit_entity (entity_type, entity_ref),
  KEY ix_audit_created (created_at),
  KEY ix_audit_actor (actor_user_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(60) NOT NULL PRIMARY KEY,
  setting_value VARCHAR(255) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
