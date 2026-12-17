-- Docker only: give the app user the test database used by `npm test`.
CREATE DATABASE IF NOT EXISTS shiptrack_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON shiptrack_test.* TO 'shiptrack'@'%';
FLUSH PRIVILEGES;
