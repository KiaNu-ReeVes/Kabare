CREATE TABLE IF NOT EXISTS platform_state (
    id smallint PRIMARY KEY CHECK (id = 1),
    state jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS legacy_room_messages (
    id text PRIMARY KEY,
    room text NOT NULL,
    username text NOT NULL,
    text text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS legacy_room_messages_room_created_idx
    ON legacy_room_messages (room, created_at DESC);

CREATE TABLE IF NOT EXISTS data_imports (
    name text PRIMARY KEY,
    imported_at timestamptz NOT NULL DEFAULT now()
);
