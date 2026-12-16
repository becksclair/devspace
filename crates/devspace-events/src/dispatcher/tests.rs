use devspace_t3::InboxCursor;
use serde_json::json;
use tempfile::TempDir;
use tokio::sync::Notify;

use super::*;
use crate::{
    principal::Principal,
    subscriptions::{Subscriptions, TargetLocks},
    target::TargetPolicy,
    testing::{
        Credentials, NoPeers, Receiver, T0, advance, authority, chain, clock, grant, inbox,
        milestone, open_store, save, static_key, take_logs, thread,
    },
    webhook::WebhookClient,
};

const QUIET: Duration = Duration::from_millis(1500);

struct Fixture {
    _directory: TempDir,
    store: Arc<EventStore>,
    credentials: Arc<Credentials>,
    receiver: Arc<Receiver>,
    self_actions: Arc<Mutex<HashSet<(String, String)>>>,
    clock: Clock,
    dispatcher: Dispatcher,
}

impl Fixture {
    fn new() -> Self {
        let (directory, store) = open_store();
        let credentials = Arc::new(Credentials::default());
        let receiver = Arc::new(Receiver::default());
        let self_actions = Arc::new(Mutex::new(HashSet::new()));
        let clock = clock();
        let actions = Arc::clone(&self_actions);
        let dispatcher = Dispatcher::new(
            Arc::clone(&store),
            authority(&credentials),
            Arc::new(move |request_id: &str, key: &str| {
                actions
                    .lock()
                    .unwrap()
                    .contains(&(request_id.to_owned(), key.to_owned()))
            }),
            Arc::new(NoPeers),
            Arc::clone(&receiver) as Arc<dyn Poster>,
            Timing {
                quiet_window: QUIET,
                max_coalesce: Duration::from_secs(5),
                retry_delays: RETRY_DELAYS.to_vec(),
                recheck_delays: RECHECK_DELAYS,
            },
            Arc::clone(&clock),
        );

        Self {
            _directory: directory,
            store,
            credentials,
            receiver,
            self_actions,
            clock,
            dispatcher,
        }
    }

    fn inbox(&self, owner: Principal, url: &str) -> Webhook {
        save(&self.store, &inbox(owner, url), (self.clock)())
    }

    fn settle(&self, thread_id: &str) {
        self.dispatcher
            .on_milestone(&milestone("thread.run_settled", thread_id));
    }

    fn outcome(&self, id: &str) -> Option<Outcome> {
        self.store
            .webhook(id)
            .unwrap()?
            .last_delivery
            .map(|last| last.outcome)
    }

    fn read_until_now(&self, principal: &str, reader: &str) {
        let now_ms = (self.clock)();
        let cursor = InboxCursor {
            cursor_ms: now_ms,
            reported_keys: Vec::new(),
        };
        self.store
            .save_inbox_cursor(principal, reader, cursor, now_ms, false)
            .unwrap();
    }
}

fn secs(seconds: u64) -> Duration {
    Duration::from_secs(seconds)
}

#[tokio::test(start_paused = true)]
async fn a_burst_is_one_pointer_after_the_quiet_window() {
    let f = Fixture::new();
    let webhook = f.inbox(chain("a"), "https://hooks.example/inbox");
    for id in 0..5 {
        f.settle(&format!("thread:{id}"));
        advance(Duration::from_millis(200)).await;
    }
    assert_eq!((f.receiver.count(), f.dispatcher.pending_count()), (0, 1));

    advance(QUIET).await;
    let posts = f.receiver.take();
    assert_eq!((posts.len(), f.dispatcher.pending_count()), (1, 0));

    let post = &posts[0];
    assert_eq!(post.subscription_id, webhook.id);
    assert_eq!(post.body["eventId"], post.webhook_id.as_str());
    assert_eq!(post.body["name"], "t3.inbox_activity");
    assert_eq!(post.body["cursor"], Value::Null);
    assert_eq!(
        post.body["data"],
        json!({"kinds": ["run_settled"], "count": 5, "truncated": false, "next": "Call t3_inbox."})
    );
    let last = f.store.webhook(&webhook.id).unwrap().unwrap();
    assert_eq!(last.last_delivery.unwrap().event_id, post.webhook_id);
    assert_eq!(f.outcome(&webhook.id), Some(Outcome::Accepted));
}

#[tokio::test(start_paused = true)]
async fn a_steady_trickle_fires_at_the_cap() {
    let f = Fixture::new();
    f.inbox(chain("a"), "https://hooks.example/inbox");
    for _ in 0..8 {
        f.settle("thread:trickle");
        advance(secs(1)).await;
    }
    let posts = f.receiver.take();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].body["data"]["count"], 5);

    advance(QUIET).await;
    assert_eq!(f.receiver.count(), 1);
}

#[tokio::test(start_paused = true)]
async fn large_batches_count_what_they_do_not_list() {
    let f = Fixture::new();
    f.inbox(chain("a"), "https://hooks.example/inbox");
    for _ in 0..MAX_ENTRIES + 5 {
        f.settle("thread:a");
    }
    advance(QUIET).await;
    assert_eq!(f.receiver.take()[0].body["data"]["count"], MAX_ENTRIES + 5);
}

#[tokio::test(start_paused = true)]
async fn inbox_subscriptions_filter_by_project_and_skip_resolutions() {
    let f = Fixture::new();
    let mut scoped = inbox(chain("a"), "https://hooks.example/b");
    scoped.filter.project_ids = Some(vec!["project:b".into()]);
    save(&f.store, &scoped, T0);
    let in_b = |kind: &str| {
        let mut milestone = milestone(kind, "thread:b");
        milestone["projectId"] = json!("project:b");
        milestone
    };
    f.dispatcher.on_milestone(&in_b("thread.input_resolved"));
    f.settle("thread:other-project");
    assert_eq!(f.dispatcher.pending_count(), 0);

    f.dispatcher.on_milestone(&in_b("pr.watch_wake"));
    advance(QUIET).await;
    assert_eq!(
        f.receiver.take()[0].body["data"]["kinds"],
        json!(["pr_watch_wake"])
    );
}

#[tokio::test(start_paused = true)]
async fn subscriptions_match_project_copies_and_thread_links() {
    let f = Fixture::new();
    let mut copy = inbox(chain("copy"), "https://hooks.example/copy");
    copy.filter.project_ids = Some(vec!["project:copy".into()]);
    save(&f.store, &copy, T0);
    let here = "https://app.t3.codes/threads/server/thread%3Aa";
    let elsewhere = "https://app.t3.codes/threads/other/thread%3Aa";
    let native = "[A title](t3-thread://v2/server/thread:a)";
    for (path, link) in [("link", here), ("elsewhere", elsewhere), ("native", native)] {
        let url = format!("https://hooks.example/{path}");
        save(&f.store, &thread(chain(path), &url, &[link]), T0);
    }

    let mut settled = milestone("thread.run_settled", "thread:a");
    settled["environmentId"] = json!("server");
    f.dispatcher.on_milestone(&settled);
    advance(QUIET * 2).await;

    let mut urls: Vec<_> = f.receiver.take().into_iter().map(|post| post.url).collect();
    urls.sort();
    assert_eq!(
        urls,
        [
            "https://hooks.example/copy",
            "https://hooks.example/link",
            "https://hooks.example/native"
        ]
    );

    // This machine's milestones name none, so they are not those of a linked machine's thread.
    f.settle("thread:a");
    advance(QUIET * 2).await;
    let posts = f.receiver.take();
    assert!(!posts.is_empty());
    assert!(posts.iter().all(|post| !post.url.ends_with("elsewhere")));
}

#[tokio::test(start_paused = true)]
async fn an_answer_does_not_wake_the_owner_who_gave_it() {
    let f = Fixture::new();
    for id in ["alpha", "beta"] {
        let url = format!("https://hooks.example/{id}");
        save(&f.store, &thread(chain(id), &url, &["thread:watched"]), T0);
    }
    let mut resolved = milestone("thread.input_resolved", "thread:watched");
    resolved["requestId"] = json!("ask:1");
    f.dispatcher.on_milestone(&resolved);
    f.settle("thread:unwatched");
    // Recorded after the milestone arrived.
    f.self_actions
        .lock()
        .unwrap()
        .insert(("ask:1".into(), "oauth:alpha".into()));

    advance(QUIET).await;
    let posts = f.receiver.take();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].url, "https://hooks.example/beta");
    assert_eq!(
        posts[0].body["data"],
        json!({
            "kinds": ["input_resolved"], "count": 1, "truncated": false,
            "next": "Call t3_thread_read.", "threadIds": ["thread:watched"],
        })
    );
}

#[tokio::test(start_paused = true)]
async fn milestones_during_a_delivery_open_a_new_window() {
    let f = Fixture::new();
    f.inbox(chain("a"), "https://hooks.example/slow");
    let hold = Arc::new(Notify::new());
    *f.receiver.hold.lock().unwrap() = Some(Arc::clone(&hold));
    f.settle("thread:a");
    advance(QUIET).await;
    f.dispatcher
        .on_milestone(&milestone("thread.needs_input", "thread:b"));
    advance(secs(10)).await;
    assert_eq!(f.receiver.count(), 1);

    *f.receiver.hold.lock().unwrap() = None;
    hold.notify_one();
    advance(Duration::from_millis(1490)).await;
    assert_eq!(f.receiver.count(), 1);

    advance(Duration::from_millis(20)).await;
    let posts = f.receiver.take();
    assert_eq!(posts.len(), 2);
    assert_eq!(posts[1].body["data"]["kinds"], json!(["needs_input"]));
}

#[tokio::test(start_paused = true)]
async fn failures_retry_with_the_same_event() {
    let f = Fixture::new();
    let webhook = f.inbox(chain("a"), "https://hooks.example/retry");
    f.receiver.answer(&[Some(503), None, Some(429), Some(200)]);
    f.settle("thread:a");
    advance(QUIET).await;
    advance(Duration::from_millis(4990)).await;
    assert_eq!(f.receiver.count(), 1);

    advance(secs(156)).await;
    let posts = f.receiver.take();
    assert_eq!(posts.len(), 4);
    assert!(posts.iter().all(|post| post.body == posts[0].body));
    assert!(
        posts
            .iter()
            .all(|post| post.webhook_id == posts[0].webhook_id)
    );
    assert!(posts.is_sorted_by(|a, b| a.timestamp < b.timestamp));
    assert_eq!(f.outcome(&webhook.id), Some(Outcome::Accepted));

    f.receiver.answer(&[Some(500); 4]);
    f.settle("thread:a");
    advance(secs(400)).await;
    assert_eq!(f.receiver.take().len(), 4);
    assert_eq!(f.outcome(&webhook.id), Some(Outcome::Failed));
}

#[tokio::test(start_paused = true)]
async fn a_refused_delivery_is_dropped_and_gone_unsubscribes() {
    let f = Fixture::new();
    let webhook = f.inbox(chain("a"), "https://hooks.example/refused");
    f.receiver.answer(&[Some(400)]);
    f.settle("thread:a");
    advance(secs(400)).await;
    assert_eq!(f.receiver.take().len(), 1);
    assert_eq!(f.outcome(&webhook.id), Some(Outcome::Failed));

    f.receiver.answer(&[Some(410)]);
    f.settle("thread:a");
    advance(secs(400)).await;
    assert_eq!(f.receiver.take().len(), 1);
    assert_eq!(f.store.webhook(&webhook.id).unwrap(), None);
}

/// The TypeScript server's log lines, which existing filters match.
#[tokio::test(start_paused = true)]
async fn deliveries_are_logged_like_the_typescript_server() {
    take_logs();
    let f = Fixture::new();
    let id = f
        .inbox(chain("a"), "https://hooks.example:8443/secret-path")
        .id;
    let line = |level: &str, outcome: &str, attempt: u64| {
        json!({
            "level": level, "message": "t3_webhook_delivered", "subscriptionId": id,
            "host": "hooks.example:8443", "outcome": outcome, "attempt": attempt,
        })
    };
    let removed = |id: &str, reason: &str| {
        json!({
            "level": "INFO", "message": "t3_webhook_removed", "subscriptionId": id,
            "host": "hooks.example:8443", "reason": reason,
        })
    };

    for (answers, expected) in [
        (vec![Some(200)], line("INFO", "accepted", 1)),
        (
            vec![Some(503), None, Some(200)],
            line("INFO", "accepted", 3),
        ),
        (vec![Some(400)], line("INFO", "drop", 1)),
        (vec![Some(500); 4], line("WARN", "failed", 4)),
        (vec![Some(410)], removed(&id, "gone")),
    ] {
        f.receiver.answer(&answers);
        f.settle("thread:a");
        advance(secs(400)).await;
        assert_eq!(take_logs(), [expected]);
    }

    let mut expiring = inbox(chain("a"), "https://hooks.example:8443/secret-path");
    expiring.expires_at_ms = Some((f.clock)() + 1000);
    let expiring = save(&f.store, &expiring, (f.clock)());
    f.settle("thread:a");
    advance(secs(5)).await;
    assert_eq!(take_logs(), [removed(&expiring.id, "authorization_ended")]);
}

#[tokio::test(start_paused = true)]
async fn ended_authorization_deletes_without_sending() {
    let f = Fixture::new();
    let revoked = f.inbox(chain("revoked"), "https://hooks.example/revoked");
    let expired_key = f.inbox(static_key("old"), "https://hooks.example/key");
    let mut expiring = inbox(chain("live"), "https://hooks.example/expiring");
    expiring.expires_at_ms = Some(T0 + 1000);
    let expiring = save(&f.store, &expiring, T0);
    let kept = f.inbox(chain("live"), "https://hooks.example/kept");
    f.credentials.set("revoked", Liveness::Inactive);
    f.credentials.set("old", Liveness::Inactive);

    f.settle("thread:a");
    advance(secs(5)).await;
    let posts = f.receiver.take();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].subscription_id, kept.id);
    for gone in [revoked, expired_key, expiring] {
        assert_eq!(f.store.webhook(&gone.id).unwrap(), None);
    }
}

#[tokio::test(start_paused = true)]
async fn authorization_is_checked_again_before_each_retry() {
    let f = Fixture::new();
    let webhook = f.inbox(chain("a"), "https://hooks.example/later");
    f.receiver.answer(&[Some(503)]);
    f.settle("thread:a");
    advance(QUIET).await;
    f.credentials.set("a", Liveness::Inactive);
    advance(secs(400)).await;

    assert_eq!(f.receiver.take().len(), 1);
    assert_eq!(f.store.webhook(&webhook.id).unwrap(), None);
}

#[tokio::test(start_paused = true)]
async fn an_unanswered_check_waits_then_delivers_once() {
    let f = Fixture::new();
    let webhook = f.inbox(chain("a"), "https://hooks.example/outage");
    f.credentials.set("a", Liveness::Unknown);
    f.settle("thread:a");
    advance(secs(3600)).await;
    assert_eq!(f.receiver.count(), 0);
    assert!(f.store.webhook(&webhook.id).unwrap().is_some());

    let checks = f.credentials.checks.lock().unwrap().len();
    assert!((60..=66).contains(&checks), "one check a minute: {checks}");

    // The outage used none of the delivery's retries.
    f.receiver
        .answer(&[Some(503), Some(503), Some(503), Some(200)]);
    f.credentials.set("a", Liveness::Active);
    advance(secs(400)).await;
    assert_eq!(f.receiver.take().len(), 4);
    assert_eq!(f.outcome(&webhook.id), Some(Outcome::Accepted));
}

#[tokio::test(start_paused = true)]
async fn milestones_during_an_outage_are_delivered_after_it() {
    let f = Fixture::new();
    f.inbox(chain("a"), "https://hooks.example/outage");
    f.credentials.set("a", Liveness::Unknown);
    f.settle("thread:a");
    advance(secs(30)).await;
    f.settle("thread:b");
    advance(secs(30)).await;
    f.credentials.set("a", Liveness::Active);
    advance(secs(70)).await;

    let counts: Vec<_> = f
        .receiver
        .take()
        .iter()
        .map(|post| post.body["data"]["count"].clone())
        .collect();
    assert_eq!(counts, [json!(1), json!(1)]);
}

#[tokio::test(start_paused = true)]
async fn an_outage_ends_without_sending_when_access_did() {
    let f = Fixture::new();
    let revoked = f.inbox(chain("revoked"), "https://hooks.example/revoked");
    let mut expiring = inbox(chain("expiring"), "https://hooks.example/expiring");
    expiring.expires_at_ms = Some(T0 + 60_000);
    let expiring = save(&f.store, &expiring, T0);
    let removed = f.inbox(chain("removed"), "https://hooks.example/removed");
    for id in ["revoked", "expiring", "removed"] {
        f.credentials.set(id, Liveness::Unknown);
    }
    f.settle("thread:a");
    advance(secs(90)).await;

    f.credentials.set("revoked", Liveness::Inactive);
    f.store.delete(&removed.id).unwrap();
    f.dispatcher.cancel(&removed.id);
    f.credentials.set("expiring", Liveness::Active);
    f.credentials.set("removed", Liveness::Active);
    advance(secs(400)).await;

    assert_eq!(f.receiver.count(), 0);
    assert_eq!(f.dispatcher.pending_count(), 0);
    for webhook in [revoked, expiring, removed] {
        assert_eq!(f.store.webhook(&webhook.id).unwrap(), None);
    }
}

#[tokio::test(start_paused = true)]
async fn grants_wait_without_a_status_client_or_with_another_issuer() {
    let f = Fixture::new();
    let here = f.inbox(grant("a"), "https://hooks.example/grant");
    let elsewhere = Principal::Grant {
        issuer: "https://other.example".into(),
        grant_id: "a".into(),
    };
    let there = f.inbox(elsewhere, "https://hooks.example/grant");
    f.settle("thread:a");
    advance(secs(400)).await;

    assert_eq!(f.receiver.count(), 0);
    assert!(f.store.webhook(&here.id).unwrap().is_some());
    assert!(f.store.webhook(&there.id).unwrap().is_some());
    assert!(
        f.credentials.checks.lock().unwrap().is_empty(),
        "a grant id is never looked up as a local credential"
    );
}

#[tokio::test(start_paused = true)]
async fn a_batch_already_read_is_not_sent() {
    let f = Fixture::new();
    f.inbox(chain("a"), "https://hooks.example/reader");
    f.settle("thread:a");
    advance(Duration::from_millis(100)).await;
    f.read_until_now("oauth:a", "webhook");
    advance(QUIET).await;
    assert_eq!(f.receiver.count(), 0);

    advance(secs(1)).await;
    f.settle("thread:a");
    advance(Duration::from_millis(100)).await;
    f.read_until_now("oauth:a", "default");
    advance(QUIET).await;
    assert_eq!(f.receiver.take().len(), 1, "another reader does not count");
}

#[tokio::test(start_paused = true)]
async fn a_project_scoped_read_covers_only_its_own_scope() {
    let f = Fixture::new();
    f.inbox(chain("a"), "https://hooks.example/all");
    for (name, projects) in [
        ("a", vec!["project:a", "project:a"]),
        ("b", vec!["project:b"]),
    ] {
        let mut scoped = inbox(chain("a"), &format!("https://hooks.example/{name}"));
        scoped.filter.project_ids = Some(projects.into_iter().map(str::to_owned).collect());
        save(&f.store, &scoped, T0);
    }
    f.settle("thread:a");
    let mut other = milestone("thread.run_settled", "thread:b");
    other["projectId"] = json!("project:b");
    f.dispatcher.on_milestone(&other);
    assert_eq!(f.dispatcher.pending_count(), 3);

    advance(Duration::from_millis(100)).await;
    let (_, scope) = inbox_project_scope("oauth:a", &["project:a".into()]);
    f.read_until_now(&scope, "webhook");
    advance(QUIET).await;
    let mut urls: Vec<_> = f.receiver.take().into_iter().map(|post| post.url).collect();
    urls.sort();
    assert_eq!(
        urls,
        ["https://hooks.example/all", "https://hooks.example/b"]
    );
}

#[tokio::test(start_paused = true)]
async fn a_gap_wakes_every_subscription_and_cancel_or_close_stops_it() {
    let f = Fixture::new();
    let first = f.inbox(chain("a"), "https://hooks.example/first");
    let second = thread(chain("b"), "https://hooks.example/second", &["thread:z"]);
    save(&f.store, &second, T0);
    f.dispatcher.on_gap();
    f.dispatcher.cancel(&first.id);
    assert_eq!(f.dispatcher.pending_count(), 1);

    advance(QUIET).await;
    let posts = f.receiver.take();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].url, "https://hooks.example/second");
    assert_eq!(posts[0].body["data"]["truncated"], true);
    assert_eq!(posts[0].body["data"]["count"], 0);

    f.dispatcher.on_gap();
    f.dispatcher.close().await;
    f.settle("thread:z");
    advance(secs(10)).await;
    assert_eq!((f.receiver.count(), f.dispatcher.pending_count()), (0, 0));
}

#[tokio::test(start_paused = true)]
async fn a_held_wake_leaves_out_the_owners_answers() {
    let f = Fixture::new();
    let url = "https://hooks.example/thread";
    save(&f.store, &thread(grant("a"), url, &["thread:a"]), T0);
    let resolve = |request_id: &str| {
        let mut resolved = milestone("thread.input_resolved", "thread:a");
        resolved["requestId"] = json!(request_id);
        f.dispatcher.on_milestone(&resolved);
    };
    // Recorded after the milestone arrived, so the next check drops it.
    let answer = |request_id: &str| {
        resolve(request_id);
        let own = (request_id.to_owned(), grant("a").key());
        f.self_actions.lock().unwrap().insert(own);
    };
    f.settle("thread:a");
    answer("ask:own:fired");
    advance(secs(2)).await;
    resolve("ask:other");
    answer("ask:own:next");
    advance(secs(60)).await;

    let held = || f.store.held().unwrap().remove(0).1;
    let before = held();
    assert!(before.contains("run_settled") && before.contains("ask:other"));
    assert!(!before.contains("ask:own"), "{before}");

    // T3 remembers an answer for ten minutes, and an outage can last longer.
    f.self_actions.lock().unwrap().clear();
    advance(secs(120)).await;
    assert_eq!(held(), before);
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_held_wake_is_dropped() {
    let f = Fixture::new();
    let webhook = f.inbox(grant("a"), "https://hooks.example/a");
    f.store.hold(&webhook.id, Some("{}")).unwrap();
    f.dispatcher.restore().unwrap();

    assert!(f.store.held().unwrap().is_empty());
    assert_eq!(f.dispatcher.pending_count(), 0);
}

#[tokio::test(start_paused = true)]
async fn subscribing_again_after_the_expiry_drops_the_waiting_wake() {
    let f = Fixture::new();
    let mut new = inbox(chain("a"), "https://hooks.example/outage");
    new.expires_at_ms = Some(T0 + 100_000);
    let id = save(&f.store, &new, T0).id;
    let subscriptions = Subscriptions {
        store: Arc::clone(&f.store),
        dispatcher: f.dispatcher.clone(),
        authority: authority(&f.credentials),
        client: WebhookClient {
            policy: TargetPolicy::new("https://devspace.example", None).unwrap(),
            timeout: secs(5),
        },
        clock: Arc::clone(&f.clock),
        max_per_owner: 10,
        locks: TargetLocks::default(),
    };
    f.credentials.set("a", Liveness::Unknown);
    f.settle("thread:a");

    // Between two checks, so the expired row is still there.
    advance(secs(110)).await;
    assert_eq!(f.dispatcher.pending_count(), 1);
    f.credentials.set("a", Liveness::Active);
    let saved = subscriptions
        .subscribe(new.target, new.secret, new.origin, new.filter, None)
        .await;
    assert_eq!(saved.ok().unwrap().webhook.id, id);
    advance(secs(120)).await;
    assert_eq!(f.receiver.count(), 0);

    f.settle("thread:a");
    advance(QUIET).await;
    assert_eq!(f.receiver.count(), 1);
}
