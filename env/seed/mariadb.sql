-- Seed data for database-dump scenarios. Runs only on first init.
USE lbtdb;

CREATE TABLE IF NOT EXISTS widgets (
  id int PRIMARY KEY,
  name varchar(64) NOT NULL,
  note varchar(255)
);

INSERT IGNORE INTO widgets (id, name, note) VALUES
  (1, 'alpha', 'first widget'),
  (2, 'bravo', 'second widget'),
  (3, 'charlie', 'third widget');
