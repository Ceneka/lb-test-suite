-- Seed data for database-dump scenarios. Runs only on first init.
CREATE TABLE IF NOT EXISTS widgets (
  id integer PRIMARY KEY,
  name text NOT NULL,
  note text
);

INSERT INTO widgets (id, name, note) VALUES
  (1, 'alpha', 'first widget'),
  (2, 'bravo', 'second widget'),
  (3, 'charlie', 'third widget')
ON CONFLICT (id) DO NOTHING;
