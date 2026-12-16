//! The durable map from public workspace IDs to a machine's own workspace IDs.

use std::{path::Path, sync::Mutex};

use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::{now_iso, open_database};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub public_workspace_id: String,
    pub machine_id: String,
    pub executor_workspace_id: String,
}

/// Shares `devspace.sqlite` and its table with the TypeScript gateway, so
/// bindings survive an upgrade and a rollback.
pub struct WorkspaceStore(Mutex<Connection>);

impl WorkspaceStore {
    pub fn open(state_dir: &Path) -> anyhow::Result<Self> {
        let db = open_database(state_dir)?;
        db.execute_batch(
            "create table if not exists public_workspace_bindings (
               public_workspace_id text primary key,
               machine_id text not null,
               executor_workspace_id text not null,
               created_at text not null,
               last_used_at text not null
             );
             create index if not exists public_workspace_bindings_machine_idx
               on public_workspace_bindings(machine_id, last_used_at desc);
             create index if not exists public_workspace_bindings_executor_idx
               on public_workspace_bindings(machine_id, executor_workspace_id, last_used_at desc);",
        )?;

        Ok(Self(Mutex::new(db)))
    }

    pub fn save(&self, binding: &Binding) -> rusqlite::Result<()> {
        let now = now_iso();
        self.db().execute(
            "insert into public_workspace_bindings
               (public_workspace_id, machine_id, executor_workspace_id, created_at, last_used_at)
             values (?1, ?2, ?3, ?4, ?4)",
            params![
                binding.public_workspace_id,
                binding.machine_id,
                binding.executor_workspace_id,
                now
            ],
        )?;
        Ok(())
    }

    pub fn get(&self, public_workspace_id: &str) -> rusqlite::Result<Option<Binding>> {
        self.db()
            .query_row(
                "select public_workspace_id, machine_id, executor_workspace_id
                 from public_workspace_bindings where public_workspace_id = ?1",
                [public_workspace_id],
                read_binding,
            )
            .optional()
    }

    pub fn find_by_executor(
        &self,
        machine_id: &str,
        executor_workspace_id: &str,
    ) -> rusqlite::Result<Option<Binding>> {
        self.db()
            .query_row(
                "select public_workspace_id, machine_id, executor_workspace_id
                 from public_workspace_bindings
                 where machine_id = ?1 and executor_workspace_id = ?2
                 order by last_used_at desc limit 1",
                [machine_id, executor_workspace_id],
                read_binding,
            )
            .optional()
    }

    pub fn touch(&self, public_workspace_id: &str) -> rusqlite::Result<()> {
        self.db().execute(
            "update public_workspace_bindings set last_used_at = ?2 where public_workspace_id = ?1",
            [public_workspace_id, &now_iso()],
        )?;
        Ok(())
    }

    pub fn delete(&self, public_workspace_id: &str) -> rusqlite::Result<()> {
        self.db().execute(
            "delete from public_workspace_bindings where public_workspace_id = ?1",
            [public_workspace_id],
        )?;
        Ok(())
    }

    pub fn delete_by_executor(
        &self,
        machine_id: &str,
        executor_workspace_id: &str,
    ) -> rusqlite::Result<()> {
        self.db().execute(
            "delete from public_workspace_bindings where machine_id = ?1 and executor_workspace_id = ?2",
            [machine_id, executor_workspace_id],
        )?;
        Ok(())
    }

    /// Fails when the database cannot answer, for the health check.
    pub fn ping(&self) -> rusqlite::Result<()> {
        self.db().query_row("select 1", [], |_| Ok(()))
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn read_binding(row: &Row<'_>) -> rusqlite::Result<Binding> {
    Ok(Binding {
        public_workspace_id: row.get(0)?,
        machine_id: row.get(1)?,
        executor_workspace_id: row.get(2)?,
    })
}
