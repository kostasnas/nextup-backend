-- Set when Trakt refuses our refresh token (invalid_grant): the sync skips the connection
-- and the app asks the person to reconnect. Cleared on reconnect.
alter table trakt_connections add column if not exists broken_at timestamptz;
