create table if not exists workspace_sessions (
  id text primary key,
  root text not null,
  canonical_root text,
  root_policy_id text,
  status text not null default 'active',
  mode text not null default 'checkout',
  source_root text,
  source_canonical_root text,
  strategy text,
  source_dirty text not null default 'false',
  managed_device text,
  managed_inode text,
  base_ref text,
  base_sha text,
  managed text not null default 'false',
  created_at text not null,
  last_used_at text not null
);

create index if not exists workspace_sessions_root_idx
  on workspace_sessions(root, last_used_at desc);

create index if not exists workspace_sessions_status_idx
  on workspace_sessions(status, last_used_at desc);

create table if not exists loaded_agent_files (
  workspace_session_id text not null,
  path text not null,
  content_hash text not null,
  content text not null,
  loaded_at text not null,
  last_seen_at text not null,
  primary key (workspace_session_id, path),
  foreign key (workspace_session_id)
    references workspace_sessions(id)
    on delete cascade
);

create index if not exists loaded_agent_files_path_idx
  on loaded_agent_files(path);
