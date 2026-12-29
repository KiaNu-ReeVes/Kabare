CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    username text NOT NULL,
    username_key text GENERATED ALWAYS AS (lower(username)) STORED,
    display_name text NOT NULL,
    email text NOT NULL,
    email_key text GENERATED ALWAYS AS (lower(email)) STORED,
    password_salt text NOT NULL,
    password_hash text NOT NULL,
    status text NOT NULL DEFAULT 'online',
    about text NOT NULL DEFAULT '',
    avatar_color text,
    created_at timestamptz NOT NULL,
    avatar_attachment_id text,
    CONSTRAINT users_username_key_unique UNIQUE (username_key),
    CONSTRAINT users_email_key_unique UNIQUE (email_key),
    CONSTRAINT users_status_check CHECK (status IN ('online', 'idle', 'dnd', 'invisible', 'offline'))
);

CREATE TABLE IF NOT EXISTS sessions (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_expires_idx ON sessions(user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS servers (
    id text PRIMARY KEY,
    name text NOT NULL,
    owner_id text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL,
    icon text NOT NULL DEFAULT '',
    description text NOT NULL DEFAULT '',
    icon_attachment_id text
);

CREATE TABLE IF NOT EXISTS server_memberships (
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (server_id, user_id)
);
CREATE INDEX IF NOT EXISTS server_memberships_user_idx ON server_memberships(user_id, server_id);

CREATE TABLE IF NOT EXISTS server_roles (
    id text PRIMARY KEY,
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    name text NOT NULL,
    color text NOT NULL DEFAULT '',
    position integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (server_id, id)
);
CREATE INDEX IF NOT EXISTS server_roles_server_position_idx ON server_roles(server_id, position DESC);

CREATE TABLE IF NOT EXISTS role_permissions (
    role_id text NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
    permission text NOT NULL,
    PRIMARY KEY (role_id, permission)
);

CREATE TABLE IF NOT EXISTS membership_roles (
    server_id text NOT NULL,
    user_id text NOT NULL,
    role_id text NOT NULL,
    PRIMARY KEY (server_id, user_id, role_id),
    FOREIGN KEY (server_id, user_id) REFERENCES server_memberships(server_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (server_id, role_id) REFERENCES server_roles(server_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS membership_roles_role_idx ON membership_roles(server_id, role_id, user_id);

CREATE TABLE IF NOT EXISTS server_bans (
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_id text REFERENCES users(id) ON DELETE SET NULL,
    reason text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (server_id, user_id)
);

CREATE TABLE IF NOT EXISTS channels (
    id text PRIMARY KEY,
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    category_id text,
    name text NOT NULL,
    kind text NOT NULL,
    channel_type text NOT NULL DEFAULT '',
    topic text NOT NULL DEFAULT '',
    position integer NOT NULL DEFAULT 0,
    slow_mode_seconds integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL,
    UNIQUE (server_id, id),
    FOREIGN KEY (server_id, category_id) REFERENCES channels(server_id, id) ON DELETE SET NULL (category_id),
    CHECK (kind IN ('category', 'text', 'voice')),
    CHECK (slow_mode_seconds >= 0)
);
CREATE INDEX IF NOT EXISTS channels_server_kind_position_idx ON channels(server_id, kind, position, id);
CREATE INDEX IF NOT EXISTS channels_category_position_idx ON channels(server_id, category_id, position, id);
CREATE TABLE IF NOT EXISTS channel_post_activity (
    channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_post_at timestamptz NOT NULL,
    PRIMARY KEY (channel_id, user_id)
);

CREATE TABLE IF NOT EXISTS channel_permission_overrides (
    server_id text NOT NULL,
    channel_id text NOT NULL,
    role_id text NOT NULL,
    permission text NOT NULL,
    effect text NOT NULL CHECK (effect IN ('allow', 'deny')),
    PRIMARY KEY (channel_id, role_id, permission),
    FOREIGN KEY (server_id, channel_id) REFERENCES channels(server_id, id) ON DELETE CASCADE,
    FOREIGN KEY (server_id, role_id) REFERENCES server_roles(server_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS direct_messages (
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('direct', 'group')),
    name text NOT NULL DEFAULT '',
    created_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL,
    direct_key text UNIQUE
);
CREATE TABLE IF NOT EXISTS dm_memberships (
    dm_id text NOT NULL REFERENCES direct_messages(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (dm_id, user_id)
);
CREATE INDEX IF NOT EXISTS dm_memberships_user_idx ON dm_memberships(user_id, dm_id);

CREATE TABLE IF NOT EXISTS threads (
    id text PRIMARY KEY,
    parent_message_id text NOT NULL,
    channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    archived boolean NOT NULL DEFAULT false,
    created_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (parent_message_id)
);
CREATE INDEX IF NOT EXISTS threads_channel_active_idx ON threads(channel_id, created_at DESC) WHERE archived = false;

CREATE TABLE IF NOT EXISTS messages (
    id text PRIMARY KEY,
    channel_id text REFERENCES channels(id) ON DELETE CASCADE,
    dm_id text REFERENCES direct_messages(id) ON DELETE CASCADE,
    thread_id text REFERENCES threads(id) ON DELETE CASCADE,
    author_id text REFERENCES users(id) ON DELETE SET NULL,
    author_name text NOT NULL DEFAULT '',
    text text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL,
    edited_at timestamptz,
    reply_to_id text REFERENCES messages(id) ON DELETE SET NULL,
    reply_author_name text,
    reply_text text,
    pinned boolean NOT NULL DEFAULT false,
    deleted_at timestamptz,
    CHECK (num_nonnulls(channel_id, dm_id, thread_id) = 1)
);
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'threads_parent_message_id_fkey'
          AND conrelid = 'threads'::regclass
    ) THEN
        ALTER TABLE threads ADD CONSTRAINT threads_parent_message_id_fkey
            FOREIGN KEY (parent_message_id) REFERENCES messages(id) ON DELETE CASCADE;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS messages_channel_cursor_idx ON messages(channel_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_dm_cursor_idx ON messages(dm_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_thread_cursor_idx ON messages(thread_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_channel_pins_idx ON messages(channel_id, created_at DESC, id DESC) WHERE pinned = true AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_author_idx ON messages(author_id, created_at DESC);

CREATE TABLE IF NOT EXISTS message_mentions (
    message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username_snapshot text NOT NULL,
    PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS message_mentions_user_idx ON message_mentions(user_id, message_id);

CREATE TABLE IF NOT EXISTS message_reactions (
    message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS message_reactions_message_idx ON message_reactions(message_id, emoji);

CREATE TABLE IF NOT EXISTS attachments (
    id text PRIMARY KEY,
    owner_id text REFERENCES users(id) ON DELETE SET NULL,
    scope text NOT NULL,
    target_id text,
    name text NOT NULL,
    content_type text NOT NULL,
    size bigint NOT NULL CHECK (size >= 0),
    storage_key text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_owner_idx ON attachments(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS attachments_scope_target_idx ON attachments(scope, target_id);
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'users_avatar_attachment_id_fkey'
          AND conrelid = 'users'::regclass
    ) THEN
        ALTER TABLE users ADD CONSTRAINT users_avatar_attachment_id_fkey
            FOREIGN KEY (avatar_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'servers_icon_attachment_id_fkey'
          AND conrelid = 'servers'::regclass
    ) THEN
        ALTER TABLE servers ADD CONSTRAINT servers_icon_attachment_id_fkey
            FOREIGN KEY (icon_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS message_attachments (
    message_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    attachment_id text NOT NULL REFERENCES attachments(id) ON DELETE RESTRICT,
    position integer NOT NULL DEFAULT 0,
    PRIMARY KEY (message_id, attachment_id),
    UNIQUE (message_id, position)
);
CREATE INDEX IF NOT EXISTS message_attachments_attachment_idx ON message_attachments(attachment_id);

CREATE TABLE IF NOT EXISTS friendships (
    user_low_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_high_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_low_id, user_high_id),
    CHECK (user_low_id < user_high_id)
);
CREATE TABLE IF NOT EXISTS friend_requests (
    from_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (from_user_id, to_user_id),
    CHECK (from_user_id <> to_user_id)
);
CREATE INDEX IF NOT EXISTS friend_requests_inbox_idx ON friend_requests(to_user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS blocks (
    blocker_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
);
CREATE INDEX IF NOT EXISTS blocks_target_idx ON blocks(blocked_id, blocker_id);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    mention_toasts boolean NOT NULL DEFAULT true,
    call_toasts boolean NOT NULL DEFAULT true,
    desktop_notifications boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS server_notification_settings (
    server_id text NOT NULL,
    user_id text NOT NULL,
    muted_until timestamptz,
    PRIMARY KEY (server_id, user_id),
    FOREIGN KEY (server_id, user_id) REFERENCES server_memberships(server_id, user_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS channel_notification_settings (
    channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    muted_until timestamptz,
    PRIMARY KEY (channel_id, user_id)
);
CREATE TABLE IF NOT EXISTS channel_read_states (
    channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_at timestamptz,
    last_read_message_id text REFERENCES messages(id) ON DELETE SET NULL,
    PRIMARY KEY (channel_id, user_id)
);
CREATE TABLE IF NOT EXISTS dm_read_states (
    dm_id text NOT NULL REFERENCES direct_messages(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_at timestamptz,
    last_read_message_id text REFERENCES messages(id) ON DELETE SET NULL,
    PRIMARY KEY (dm_id, user_id)
);

CREATE TABLE IF NOT EXISTS server_events (
    id text PRIMARY KEY,
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    creator_id text REFERENCES users(id) ON DELETE SET NULL,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    starts_at timestamptz,
    ends_at timestamptz,
    location text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS server_events_server_start_idx ON server_events(server_id, starts_at, id);
CREATE TABLE IF NOT EXISTS event_rsvps (
    event_id text NOT NULL REFERENCES server_events(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, user_id)
);
CREATE TABLE IF NOT EXISTS invites (
    code text PRIMARY KEY,
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    creator_id text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz
);
CREATE INDEX IF NOT EXISTS invites_server_created_idx ON invites(server_id, created_at DESC);
CREATE INDEX IF NOT EXISTS invites_expiry_idx ON invites(expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS audit_logs (
    id text PRIMARY KEY,
    server_id text NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    actor_id text REFERENCES users(id) ON DELETE SET NULL,
    actor_name text NOT NULL DEFAULT '',
    action text NOT NULL,
    target_id text,
    target_name text NOT NULL DEFAULT '',
    reason text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_logs_server_cursor_idx ON audit_logs(server_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS legacy_room_messages (
    id text PRIMARY KEY,
    room text NOT NULL,
    username text NOT NULL,
    text text NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS legacy_room_messages_room_created_idx ON legacy_room_messages(room, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS data_imports (
    name text PRIMARY KEY,
    imported_at timestamptz NOT NULL DEFAULT now(),
    source_sha256 text,
    counts jsonb NOT NULL DEFAULT '{}'::jsonb
);
ALTER TABLE data_imports ADD COLUMN IF NOT EXISTS source_sha256 text;
ALTER TABLE data_imports ADD COLUMN IF NOT EXISTS counts jsonb NOT NULL DEFAULT '{}'::jsonb;
