-- 001 core schema: users, catalogue, inventory, orders, shipments, tracking
-- Compatible with MySQL 8.0+ and MariaDB 10.6+ (InnoDB, utf8mb4).

CREATE TABLE IF NOT EXISTS id_sequences (
  seq_key VARCHAR(32) NOT NULL PRIMARY KEY,
  last_value INT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id CHAR(26) NOT NULL,
  role ENUM('CUSTOMER','ADMIN','SUPPORT','AGENT') NOT NULL,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL,
  phone VARCHAR(20) NULL,
  password_hash VARCHAR(100) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  failed_logins INT UNSIGNED NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_email (email),
  UNIQUE KEY uq_users_public (public_id),
  KEY ix_users_role (role)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS sessions (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  csrf_token CHAR(43) NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  user_agent VARCHAR(255) NULL,
  UNIQUE KEY uq_sessions_token (token_hash),
  KEY ix_sessions_user (user_id),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS customers (
  user_id INT UNSIGNED NOT NULL PRIMARY KEY,
  default_address_line VARCHAR(255) NULL,
  default_city VARCHAR(80) NULL,
  default_state VARCHAR(80) NULL,
  default_pincode CHAR(6) NULL,
  CONSTRAINT fk_customers_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_agents (
  user_id INT UNSIGNED NOT NULL PRIMARY KEY,
  agent_code VARCHAR(20) NOT NULL,
  vehicle_type ENUM('BIKE','SCOOTER','VAN','CYCLE') NOT NULL DEFAULT 'BIKE',
  vehicle_number VARCHAR(20) NULL,
  zone VARCHAR(80) NULL,
  availability ENUM('AVAILABLE','BUSY','OFF_DUTY') NOT NULL DEFAULT 'OFF_DUTY',
  max_active_shipments TINYINT UNSIGNED NOT NULL DEFAULT 5,
  last_lat DECIMAL(10,7) NULL,
  last_lng DECIMAL(10,7) NULL,
  last_location_at DATETIME NULL,
  last_location_source ENUM('DEVICE','SIMULATED') NULL,
  UNIQUE KEY uq_agent_code (agent_code),
  CONSTRAINT fk_agents_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS categories (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(60) NOT NULL,
  name VARCHAR(80) NOT NULL,
  UNIQUE KEY uq_categories_slug (slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS products (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  sku VARCHAR(40) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  name VARCHAR(160) NOT NULL,
  category_id INT UNSIGNED NOT NULL,
  short_description VARCHAR(255) NOT NULL,
  description TEXT NOT NULL,
  price_paise INT UNSIGNED NOT NULL,
  mrp_paise INT UNSIGNED NOT NULL,
  image_path VARCHAR(255) NOT NULL,
  rating DECIMAL(2,1) NOT NULL DEFAULT 4.5,
  weight_grams INT UNSIGNED NOT NULL DEFAULT 500,
  low_stock_threshold INT UNSIGNED NOT NULL DEFAULT 5,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_products_sku (sku),
  UNIQUE KEY uq_products_slug (slug),
  KEY ix_products_category (category_id),
  CONSTRAINT fk_products_category FOREIGN KEY (category_id) REFERENCES categories(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS inventory_balances (
  product_id INT UNSIGNED NOT NULL PRIMARY KEY,
  on_hand INT NOT NULL DEFAULT 0,
  reserved INT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_inv_product FOREIGN KEY (product_id) REFERENCES products(id),
  CONSTRAINT ck_inv_nonneg CHECK (on_hand >= 0 AND reserved >= 0 AND reserved <= on_hand)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS inventory_movements (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id INT UNSIGNED NOT NULL,
  movement_type ENUM('SEED','RESERVE','RELEASE','FULFIL','ADJUST','RETURN_RESTOCK') NOT NULL,
  qty_on_hand_delta INT NOT NULL DEFAULT 0,
  qty_reserved_delta INT NOT NULL DEFAULT 0,
  reference_type VARCHAR(30) NULL,
  reference_id VARCHAR(40) NULL,
  note VARCHAR(255) NULL,
  actor_user_id INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_invmov_product (product_id, created_at),
  CONSTRAINT fk_invmov_product FOREIGN KEY (product_id) REFERENCES products(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS cart_items (
  user_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, product_id),
  CONSTRAINT fk_cart_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_cart_product FOREIGN KEY (product_id) REFERENCES products(id),
  CONSTRAINT ck_cart_qty CHECK (quantity BETWEEN 1 AND 10)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS courier_partners (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL,
  name VARCHAR(100) NOT NULL,
  kind ENUM('IN_HOUSE','EXTERNAL') NOT NULL,
  integration_mode ENUM('NONE','MOCK','LIVE') NOT NULL DEFAULT 'NONE',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  last_event_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_courier_code (code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS orders (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_number VARCHAR(20) NOT NULL,
  customer_user_id INT UNSIGNED NULL,
  source ENUM('STOREFRONT','API') NOT NULL DEFAULT 'STOREFRONT',
  external_source VARCHAR(60) NULL,
  external_reference VARCHAR(80) NULL,
  customer_name VARCHAR(120) NOT NULL,
  customer_phone VARCHAR(20) NOT NULL,
  customer_email VARCHAR(190) NOT NULL,
  address_line VARCHAR(255) NOT NULL,
  landmark VARCHAR(120) NULL,
  city VARCHAR(80) NOT NULL,
  state VARCHAR(80) NOT NULL,
  pincode CHAR(6) NOT NULL,
  delivery_instructions VARCHAR(500) NULL,
  delivery_lat DECIMAL(10,7) NULL,
  delivery_lng DECIMAL(10,7) NULL,
  location_source ENUM('GPS','MAP_PIN','MANUAL') NOT NULL DEFAULT 'MANUAL',
  location_accuracy_m INT UNSIGNED NULL,
  location_confirmed_at DATETIME NULL,
  status ENUM('PLACED','CONFIRMED','IN_FULFILMENT','PARTIALLY_DELIVERED','DELIVERED','CANCELLED','PARTIALLY_CANCELLED','RETURNED','EXCEPTION') NOT NULL DEFAULT 'PLACED',
  payment_method ENUM('COD','PREPAID_DEMO') NOT NULL,
  payment_status ENUM('COD_PENDING','COD_PARTIALLY_COLLECTED','COD_COLLECTED','DEMO_PAID','NOT_REQUIRED','VOID') NOT NULL,
  subtotal_paise INT UNSIGNED NOT NULL,
  shipping_paise INT UNSIGNED NOT NULL DEFAULT 0,
  total_paise INT UNSIGNED NOT NULL,
  idempotency_key VARCHAR(80) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_orders_number (order_number),
  UNIQUE KEY uq_orders_external (external_source, external_reference),
  UNIQUE KEY uq_orders_idem (customer_user_id, idempotency_key),
  KEY ix_orders_customer (customer_user_id, created_at),
  KEY ix_orders_status (status),
  KEY ix_orders_created (created_at),
  KEY ix_orders_phone (customer_phone),
  CONSTRAINT fk_orders_customer FOREIGN KEY (customer_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  product_name VARCHAR(160) NOT NULL,
  unit_price_paise INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  line_total_paise INT UNSIGNED NOT NULL,
  KEY ix_oi_order (order_id),
  CONSTRAINT fk_oi_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_oi_product FOREIGN KEY (product_id) REFERENCES products(id),
  CONSTRAINT ck_oi_qty CHECK (quantity >= 1)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS shipments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_number VARCHAR(20) NOT NULL,
  order_id INT UNSIGNED NOT NULL,
  direction ENUM('FORWARD','REVERSE') NOT NULL DEFAULT 'FORWARD',
  status VARCHAR(30) NOT NULL,
  -- status held before entering DELAYED / HELD_FOR_REVIEW, used to validate the resume transition
  pre_exception_status VARCHAR(30) NULL,
  fulfilment_mode ENUM('AGENT','COURIER') NOT NULL DEFAULT 'AGENT',
  courier_partner_id INT UNSIGNED NULL,
  external_tracking_number VARCHAR(60) NULL,
  carrier_status VARCHAR(60) NULL,
  last_carrier_update_at DATETIME NULL,
  pickup_name VARCHAR(120) NOT NULL,
  pickup_address VARCHAR(255) NOT NULL,
  pickup_lat DECIMAL(10,7) NOT NULL,
  pickup_lng DECIMAL(10,7) NOT NULL,
  dest_address_line VARCHAR(255) NOT NULL,
  dest_city VARCHAR(80) NOT NULL,
  dest_state VARCHAR(80) NOT NULL,
  dest_pincode CHAR(6) NOT NULL,
  dest_lat DECIMAL(10,7) NULL,
  dest_lng DECIMAL(10,7) NULL,
  dest_location_source ENUM('GPS','MAP_PIN','MANUAL') NOT NULL DEFAULT 'MANUAL',
  delivery_instructions VARCHAR(500) NULL,
  cod_amount_paise INT UNSIGNED NOT NULL DEFAULT 0,
  cod_status ENUM('NOT_APPLICABLE','PENDING','COLLECTED','NOT_COLLECTED') NOT NULL DEFAULT 'NOT_APPLICABLE',
  -- 4-digit handover code shown only to the authenticated/verified customer; agent must enter it at POD
  delivery_code CHAR(4) NULL,
  promised_by DATETIME NOT NULL,
  eta_at DATETIME NULL,
  eta_basis VARCHAR(40) NULL,
  eta_calculated_at DATETIME NULL,
  scheduled_date DATE NULL,
  last_event_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_delayed TINYINT(1) NOT NULL DEFAULT 0,
  delay_reason VARCHAR(255) NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  current_agent_user_id INT UNSIGNED NULL,
  delivered_at DATETIME NULL,
  inventory_fulfilled TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_shipments_number (shipment_number),
  UNIQUE KEY uq_shipments_ext (courier_partner_id, external_tracking_number),
  KEY ix_shipments_order (order_id),
  KEY ix_shipments_status (status),
  KEY ix_shipments_agent (current_agent_user_id, status),
  KEY ix_shipments_lastevent (last_event_at),
  KEY ix_shipments_pincode (dest_pincode),
  CONSTRAINT fk_shipments_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_shipments_courier FOREIGN KEY (courier_partner_id) REFERENCES courier_partners(id),
  CONSTRAINT fk_shipments_agent FOREIGN KEY (current_agent_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS shipment_packages (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  package_number VARCHAR(20) NOT NULL,
  shipment_id INT UNSIGNED NOT NULL,
  weight_grams INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_packages_number (package_number),
  KEY ix_packages_shipment (shipment_id),
  CONSTRAINT fk_packages_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS package_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  package_id INT UNSIGNED NOT NULL,
  order_item_id INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  UNIQUE KEY uq_pkgitem (package_id, order_item_id),
  KEY ix_pkgitem_oi (order_item_id),
  CONSTRAINT fk_pkgitem_package FOREIGN KEY (package_id) REFERENCES shipment_packages(id) ON DELETE CASCADE,
  CONSTRAINT fk_pkgitem_oi FOREIGN KEY (order_item_id) REFERENCES order_items(id),
  CONSTRAINT ck_pkgitem_qty CHECK (quantity >= 1)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS shipment_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id INT UNSIGNED NOT NULL,
  from_status VARCHAR(30) NULL,
  to_status VARCHAR(30) NOT NULL,
  event_type ENUM('STATUS','NOTE','ETA','ASSIGNMENT','LOCATION_STALE','CUSTOMER_REQUEST','CARRIER') NOT NULL DEFAULT 'STATUS',
  description VARCHAR(500) NOT NULL,
  reason_code VARCHAR(40) NULL,
  source ENUM('SYSTEM','CUSTOMER','ADMIN','AGENT','CARRIER','INTEGRATION') NOT NULL,
  actor_user_id INT UNSIGNED NULL,
  lat DECIMAL(10,7) NULL,
  lng DECIMAL(10,7) NULL,
  is_customer_visible TINYINT(1) NOT NULL DEFAULT 1,
  occurred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_events_shipment (shipment_id, occurred_at),
  KEY ix_events_status (to_status, occurred_at),
  CONSTRAINT fk_events_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS driver_assignments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id INT UNSIGNED NOT NULL,
  agent_user_id INT UNSIGNED NOT NULL,
  status ENUM('OFFERED','ACCEPTED','REJECTED','CANCELLED','COMPLETED') NOT NULL DEFAULT 'OFFERED',
  assigned_by INT UNSIGNED NOT NULL,
  reject_reason VARCHAR(255) NULL,
  -- generated column enforces at most one live (offered/accepted) assignment per shipment
  active_guard INT UNSIGNED AS (CASE WHEN status IN ('OFFERED','ACCEPTED') THEN shipment_id ELSE NULL END) STORED,
  offered_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  responded_at DATETIME NULL,
  completed_at DATETIME NULL,
  UNIQUE KEY uq_assign_active (active_guard),
  KEY ix_assign_agent (agent_user_id, status),
  KEY ix_assign_shipment (shipment_id),
  CONSTRAINT fk_assign_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id),
  CONSTRAINT fk_assign_agent FOREIGN KEY (agent_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS driver_locations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  agent_user_id INT UNSIGNED NOT NULL,
  shipment_id INT UNSIGNED NULL,
  lat DECIMAL(10,7) NOT NULL,
  lng DECIMAL(10,7) NOT NULL,
  accuracy_m INT UNSIGNED NULL,
  speed_mps DECIMAL(6,2) NULL,
  source ENUM('DEVICE','SIMULATED') NOT NULL,
  recorded_at DATETIME NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_loc_agent (agent_user_id, recorded_at),
  KEY ix_loc_shipment (shipment_id, recorded_at),
  CONSTRAINT fk_loc_agent FOREIGN KEY (agent_user_id) REFERENCES users(id),
  CONSTRAINT fk_loc_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id INT UNSIGNED NOT NULL,
  attempt_no TINYINT UNSIGNED NOT NULL,
  agent_user_id INT UNSIGNED NULL,
  outcome ENUM('DELIVERED','FAILED') NOT NULL,
  reason_code VARCHAR(40) NULL,
  reason_note VARCHAR(500) NULL,
  lat DECIMAL(10,7) NULL,
  lng DECIMAL(10,7) NULL,
  ndr_status ENUM('NONE','AWAITING_CUSTOMER','CUSTOMER_RESPONDED','ADMIN_ACTIONED','CLOSED') NOT NULL DEFAULT 'NONE',
  customer_response ENUM('REATTEMPT','RESCHEDULE','ADDRESS_CORRECTION','CANCEL_RTO') NULL,
  customer_response_note VARCHAR(500) NULL,
  customer_responded_at DATETIME NULL,
  admin_action VARCHAR(40) NULL,
  admin_actioned_at DATETIME NULL,
  attempted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_attempt (shipment_id, attempt_no),
  KEY ix_attempt_ndr (ndr_status),
  CONSTRAINT fk_attempt_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id),
  CONSTRAINT fk_attempt_agent FOREIGN KEY (agent_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS proof_of_delivery (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id INT UNSIGNED NOT NULL,
  agent_user_id INT UNSIGNED NOT NULL,
  recipient_name VARCHAR(120) NOT NULL,
  recipient_relation VARCHAR(40) NULL,
  delivery_code_verified TINYINT(1) NOT NULL DEFAULT 0,
  lat DECIMAL(10,7) NULL,
  lng DECIMAL(10,7) NULL,
  location_source ENUM('DEVICE','SIMULATED','UNAVAILABLE') NOT NULL,
  signature_file VARCHAR(120) NULL,
  photo_file VARCHAR(120) NULL,
  cod_collected_paise INT UNSIGNED NULL,
  agent_confirmed TINYINT(1) NOT NULL,
  delivered_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pod_shipment (shipment_id),
  CONSTRAINT fk_pod_shipment FOREIGN KEY (shipment_id) REFERENCES shipments(id),
  CONSTRAINT fk_pod_agent FOREIGN KEY (agent_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS tracking_tokens (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  verify_failures INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME NULL,
  UNIQUE KEY uq_token_hash (token_hash),
  KEY ix_token_order (order_id),
  CONSTRAINT fk_token_order FOREIGN KEY (order_id) REFERENCES orders(id)
) ENGINE=InnoDB;
