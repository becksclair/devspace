create table if not exists terminal_sessions (
  id text primary key,
  workspace_session_id text not null,
  backend_session_name text not null,
  command_summary text not null,
  working_directory text not null,
  status text not null default 'active',
  cols integer not null,
  rows integer not null,
  retain_on_workspace_close text not null default 'false',
  created_at text not null,
  last_used_at text not null,
  closed_at text
);
create index if not exists terminal_sessions_workspace_idx
  on terminal_sessions(workspace_session_id, last_used_at desc);
create index if not exists terminal_sessions_status_idx
  on terminal_sessions(status, last_used_at desc);
