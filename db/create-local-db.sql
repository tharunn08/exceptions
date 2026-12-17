-- Run once as the MySQL root user (MySQL Workbench, or: mysql -u root -p < db/create-local-db.sql)
-- Use the same password here and in .env (DB_PASSWORD).
CREATE DATABASE IF NOT EXISTS shiptrack CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS shiptrack_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; -- used by `npm test` (dropped/recreated each run)
CREATE USER IF NOT EXISTS 'shiptrack'@'localhost' IDENTIFIED BY 'change_me_local';
CREATE USER IF NOT EXISTS 'shiptrack'@'127.0.0.1' IDENTIFIED BY 'change_me_local';
GRANT ALL PRIVILEGES ON shiptrack.* TO 'shiptrack'@'localhost';
GRANT ALL PRIVILEGES ON shiptrack.* TO 'shiptrack'@'127.0.0.1';
GRANT ALL PRIVILEGES ON shiptrack_test.* TO 'shiptrack'@'localhost';
GRANT ALL PRIVILEGES ON shiptrack_test.* TO 'shiptrack'@'127.0.0.1';
FLUSH PRIVILEGES;
