use devspace_t3::EventStore as _;
use serde_json::json;

use super::*;
use crate::testing::{T0, chain, grant, inbox, open_store, save, static_key, thread};

fn event(id: &str) -> Value {
    json!({
        "id": id,
        "type": "thread.run_settled",
        "occurredAt": "2026-12-09T15:00:00.000Z",
        "projectId": "project-1",
        "threadId": format!("thread-{id}"),
    })
}

fn recent_ids(store: &EventStore, projects: Option<&[String]>) -> Vec<String> {
    store
        .list_recent_events_page(0, i64::MAX, 100, None, projects)
        .unwrap()
        .iter()
        .map(|event| event.milestone["id"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn ingest_dedupes_and_moves_the_cursor_across_restarts() {
    let (directory, store) = open_store();
    assert!(store.ingest("s", "e1.1", &event("m1"), T0).unwrap());
    assert!(!store.ingest("s", "e1.2", &event("m1"), T0 + 1).unwrap());
    assert_eq!(store.upstream_cursor("s").unwrap().as_deref(), Some("e1.2"));
    assert_eq!(store.upstream_cursor("other").unwrap(), None);

    drop(store);
    let store = EventStore::open(directory.path()).unwrap();
    assert!(!store.ingest("s", "e1.3", &event("m1"), T0 + 2).unwrap());
    assert_eq!(store.upstream_cursor("s").unwrap().as_deref(), Some("e1.3"));
    assert_eq!(recent_ids(&store, None), ["m1"]);
}

#[test]
fn a_failed_cursor_write_rolls_the_milestone_back() {
    let (_directory, store) = open_store();
    store
        .lock()
        .execute_batch(
            "create trigger fail before insert on t3_upstream_cursors
             begin select raise(abort, 'injected'); end",
        )
        .unwrap();

    assert!(store.ingest("s", "e1.1", &event("m1"), T0).is_err());
    assert!(recent_ids(&store, None).is_empty());
}

#[test]
fn one_gap_per_epoch_across_streams_and_restarts() {
    let (directory, store) = open_store();
    assert!(store.record_gap("a", "e2.0", T0).unwrap());
    assert!(!store.record_gap("b", "e2.3", T0).unwrap());
    assert!(!store.record_gap("a", "e2.5", T0).unwrap());
    assert_eq!(store.upstream_cursor("b").unwrap().as_deref(), Some("e2.3"));

    drop(store);
    let store = EventStore::open(directory.path()).unwrap();
    assert!(!store.record_gap("c", "e2.9", T0).unwrap());
    assert!(store.record_gap("c", "e3.0", T0).unwrap());
}

#[test]
fn recent_events_page_through_ties_and_project_filters() {
    let (_directory, store) = open_store();
    for id in ["z", "a", "m"] {
        store.ingest("s", "e1.1", &event(id), T0).unwrap();
    }
    let mut other = event("other");
    other["projectId"] = json!("project-2");
    store.ingest("s", "e1.2", &other, T0 + 1).unwrap();

    let first = store
        .list_recent_events_page(T0, T0, 2, None, None)
        .unwrap();
    let rest = store
        .list_recent_events_page(T0, T0, 2, Some(first[1].position), None)
        .unwrap();
    let ids: Vec<_> = first
        .iter()
        .chain(&rest)
        .map(|event| event.milestone["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["z", "a", "m"], "ties keep insertion order");
    assert_eq!(recent_ids(&store, Some(&["project-2".into()])), ["other"]);
    assert!(recent_ids(&store, Some(&[])).is_empty());
}

#[test]
fn subscribing_again_updates_in_place() {
    let (_directory, store) = open_store();
    for owner in [chain("c"), grant("g"), static_key("k")] {
        let mut new = inbox(owner.clone(), "https://hooks.example/a");
        new.origin = Origin::Mcp;
        new.filter.project_ids = Some(vec!["project-1".into()]);
        new.expires_at_ms = Some(T0 + 60_000);
        let created = store.upsert(&new, T0, 1).unwrap().unwrap();
        assert!(created.created);
        assert_eq!(created.webhook.id, new.id);
        assert!(created.webhook.target.owner == owner);

        new.id = "whk_ignored".into();
        new.secret = "rotated".into();
        new.filter = Filter::default();
        new.expires_at_ms = Some(T0 + 120_000);
        let renewed = store.upsert(&new, T0 + 10, 1).unwrap().unwrap();
        assert!(!renewed.created);
        assert!(
            renewed.webhook
                == Webhook {
                    secret: "rotated".into(),
                    filter: Filter::default(),
                    expires_at_ms: Some(T0 + 120_000),
                    ..created.webhook
                }
        );
        assert_eq!(store.webhook("whk_ignored").unwrap(), None);
    }
}

#[test]
fn owners_are_isolated_and_stored_apart() {
    let (_directory, store) = open_store();
    let url = "https://hooks.example/same";
    let owners = [
        chain("same"),
        grant("same"),
        static_key("same"),
        Principal::Grant {
            issuer: "https://other.example".into(),
            grant_id: "same".into(),
        },
    ];
    let ids: Vec<_> = owners
        .iter()
        .map(|owner| save(&store, &inbox(owner.clone(), url), T0).id)
        .collect();

    for (owner, id) in owners.iter().zip(&ids) {
        let own = store.webhooks_of(owner).unwrap();
        assert_eq!(
            own.iter().map(|webhook| &webhook.id).collect::<Vec<_>>(),
            [id]
        );
    }

    let count = |table: &str| -> i64 {
        store
            .lock()
            .query_row(&format!("select count(*) from {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    };
    assert_eq!((count("t3_webhooks"), count("t3_grant_webhooks")), (2, 2));

    assert!(store.delete(&ids[1]).unwrap());
    assert!(!store.delete(&ids[1]).unwrap());
    assert_eq!(store.active_count(T0).unwrap(), 3);
}

#[test]
fn the_limit_counts_active_subscriptions_per_owner() {
    let (_directory, store) = open_store();
    for owner in [static_key("capped"), grant("capped")] {
        let mut old = inbox(owner.clone(), "https://hooks.example/old");
        old.expires_at_ms = Some(T0 + 100);
        let new = inbox(owner, "https://hooks.example/new");

        assert!(store.upsert(&old, T0, 1).unwrap().is_some());
        assert!(store.upsert(&old, T0 + 99, 1).unwrap().is_some());
        assert!(store.upsert(&new, T0 + 99, 1).unwrap().is_none());
        assert!(store.upsert(&new, T0 + 100, 1).unwrap().is_some());
        assert!(
            store.upsert(&old, T0 + 100, 1).unwrap().is_none(),
            "renewing an expired subscription counts again"
        );
    }
}

#[test]
fn deliveries_are_recorded_for_either_table() {
    let (_directory, store) = open_store();
    for owner in [chain("c"), grant("g")] {
        let id = save(
            &store,
            &thread(owner, "https://hooks.example/a", &["t"]),
            T0,
        )
        .id;
        let delivery = LastDelivery {
            outcome: Outcome::Failed,
            event_id: "evt_1".into(),
            at_ms: T0 + 5,
        };
        store.record_delivery(&id, &delivery).unwrap();
        assert_eq!(
            store.webhook(&id).unwrap().unwrap().last_delivery,
            Some(delivery)
        );
    }
}

#[test]
fn inbox_cursors_are_kept_per_principal_and_reader() {
    let (_directory, store) = open_store();
    let save = |principal: &str, reader: &str, keys: usize, keep_all: bool| {
        let cursor = InboxCursor {
            cursor_ms: 7,
            reported_keys: (0..keys).map(|key| format!("key-{key}")).collect(),
        };
        store
            .save_inbox_cursor(principal, reader, cursor, T0, keep_all)
            .unwrap();
    };
    let keys = |principal: &str, reader: &str| {
        store
            .get_inbox_cursor(principal, reader)
            .unwrap()
            .map(|cursor| cursor.reported_keys)
    };
    save("a", "default", 1, false);
    save("a", "webhook", 520, false);
    save("b", "webhook", 520, true);

    assert_eq!(keys("a", "default").unwrap(), ["key-0"]);
    assert_eq!(keys("b", "default"), None);
    assert_eq!(keys("b", "webhook").unwrap().len(), 520);
    let capped = keys("a", "webhook").unwrap();
    assert_eq!((capped.len(), capped[0].as_str()), (500, "key-20"));
}

#[test]
fn prune_keeps_what_is_still_in_use() {
    let (_directory, store) = open_store();
    let later = T0 + RETENTION_MS + 1;
    store.ingest("s", "e1.1", &event("old"), T0).unwrap();
    store.ingest("s", "e1.2", &event("fresh"), later).unwrap();
    for (principal, at) in [("old", T0), ("fresh", later)] {
        let cursor = InboxCursor {
            cursor_ms: at,
            reported_keys: Vec::new(),
        };
        store
            .save_inbox_cursor(principal, "default", cursor, at, false)
            .unwrap();
    }
    for owner in [chain("c"), grant("g")] {
        let mut expired = inbox(owner.clone(), "https://hooks.example/expired");
        expired.expires_at_ms = Some(later);
        save(&store, &expired, T0);
        save(&store, &inbox(owner, "https://hooks.example/kept"), T0);
    }

    store.prune(later).unwrap();
    assert_eq!(recent_ids(&store, None), ["fresh"]);
    assert!(store.get_inbox_cursor("old", "default").unwrap().is_none());
    assert!(
        store
            .get_inbox_cursor("fresh", "default")
            .unwrap()
            .is_some()
    );
    assert_eq!(
        store.active_count(T0).unwrap(),
        2,
        "no expiry is never pruned"
    );
}

/// TypeScript stores `now + ttlMs` as it came, so a fractional `ttlMs` leaves a fractional expiry.
#[test]
fn a_fractional_expiry_is_read_as_whole_milliseconds() {
    let (_directory, store) = open_store();
    let id = save(&store, &inbox(chain("a"), "https://hooks.example/a"), T0).id;
    store
        .lock()
        .execute("update t3_webhooks set expires_at_ms = ?1 + 0.5", [T0 + 10])
        .unwrap();

    let active = store.active_webhooks(T0).unwrap();
    assert_eq!(active[0].id, id);
    assert_eq!(active[0].expires_at_ms, Some(T0 + 10));
}

#[test]
fn removing_an_expired_subscription_spares_one_just_renewed() {
    let (_directory, store) = open_store();
    for owner in [chain("a"), grant("a")] {
        let mut new = inbox(owner, "https://hooks.example/a");
        new.expires_at_ms = Some(T0 + 10);
        let id = save(&store, &new, T0).id;
        new.expires_at_ms = Some(T0 + 1000);
        save(&store, &new, T0 + 10);

        assert!(!store.delete_expired(&id, T0 + 10).unwrap());
        assert!(store.webhook(&id).unwrap().is_some());
        assert!(store.delete_expired(&id, T0 + 1000).unwrap());
        assert_eq!(store.webhook(&id).unwrap(), None);
    }
}
