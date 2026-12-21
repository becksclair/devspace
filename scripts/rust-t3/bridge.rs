//! Test-only stdin adapter for src/testing/fake-t3.ts and the shared scenario checks.
use devspace_t3::{Bridge, Config, EventPosition, EventStore, InboxCursor, RecentEvent};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::BufRead;
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Store {
    cursors: Mutex<HashMap<(String, String), InboxCursor>>,
    events: Mutex<Vec<RecentEvent>>,
}

impl EventStore for Store {
    fn get_inbox_cursor(&self, owner: &str, reader: &str) -> anyhow::Result<Option<InboxCursor>> {
        Ok(self
            .cursors
            .lock()
            .unwrap()
            .get(&(owner.into(), reader.into()))
            .cloned())
    }

    fn save_inbox_cursor(
        &self,
        owner: &str,
        reader: &str,
        cursor: InboxCursor,
        _now: i64,
        _keep: bool,
    ) -> anyhow::Result<()> {
        self.cursors
            .lock()
            .unwrap()
            .insert((owner.into(), reader.into()), cursor);
        Ok(())
    }

    fn list_recent_events_page(
        &self,
        since: i64,
        until: i64,
        limit: usize,
        after: Option<EventPosition>,
        projects: Option<&[String]>,
    ) -> anyhow::Result<Vec<RecentEvent>> {
        Ok(self
            .events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                let pos = e.position;
                (since..=until).contains(&pos.ingested_at_ms)
                    && after.is_none_or(|a| {
                        (pos.ingested_at_ms, pos.row_id) > (a.ingested_at_ms, a.row_id)
                    })
                    && projects
                        .is_none_or(|ids| ids.iter().any(|id| e.milestone["projectId"] == *id))
            })
            .take(limit)
            .cloned()
            .collect())
    }
}

#[tokio::main(worker_threads = 4)]
async fn main() -> anyhow::Result<()> {
    let mut lines = std::io::stdin().lock().lines();
    let fixture: Value = serde_json::from_str(&lines.next().unwrap()?)?;
    let config = Config::parse(&fixture["config"])?;
    let store = Arc::new(Store::default());
    let bridge = Bridge::new(
        config,
        fixture["home"].as_str().unwrap().as_ref(),
        vec!["TEST_SECRET".into()],
        if fixture["events"] == true {
            Some(store.clone())
        } else {
            None
        },
    )?;
    let mut tasks = tokio::task::JoinSet::new();
    let mut cancels = HashMap::<u64, CancellationToken>::new();
    for line in lines {
        let request: Value = serde_json::from_str(&line?)?;
        if let Some(target) = request["cancel"].as_u64() {
            cancels[&target].cancel();
            continue;
        }
        let id = request["id"].as_u64().unwrap();
        let cancel = CancellationToken::new();
        cancels.insert(id, cancel.clone());
        let bridge = bridge.clone();
        let store = store.clone();
        tasks.spawn(async move {
            let result = match request["name"].as_str().unwrap() {
                "catalog" => Value::Array(bridge.tool_definitions().await),
                "linked-threads" => {
                    let args = &request["args"];
                    json!(
                        bridge
                            .linked_threads(
                                args["environmentId"].as_str().unwrap(),
                                args["since"].as_i64().unwrap()
                            )
                            .await
                            .unwrap()
                    )
                }
                "seed" => {
                    let mut events = store.events.lock().unwrap();
                    for milestone in request["args"]["events"].as_array().unwrap() {
                        let position = EventPosition {
                            ingested_at_ms: request["args"]["at"].as_i64().unwrap(),
                            row_id: events.len() as i64 + 1,
                        };
                        events.push(RecentEvent {
                            position,
                            milestone: milestone.clone(),
                        });
                    }
                    json!(true)
                }
                "refresh" => {
                    let token = bridge.get_token().await.unwrap();
                    let refreshed = futures_util::future::join_all(
                        (0..6).map(|_| bridge.refresh_rejected_token(&token)),
                    )
                    .await;
                    let current = bridge.get_token().await.unwrap();
                    json!(
                        current != token
                            && refreshed
                                .iter()
                                .all(|t| t.as_ref().is_ok_and(|v| v == &current))
                    )
                }
                name => {
                    bridge
                        .call(
                            name,
                            request["args"].clone(),
                            request["principal"].as_str().unwrap_or("default"),
                            cancel,
                        )
                        .await
                }
            };
            println!("{}", json!({"id":id,"result":result}));
        });
        while let Some(done) = tasks.try_join_next() {
            done?;
        }
    }
    tasks.join_all().await;
    bridge.close(true).await;
    Ok(())
}
