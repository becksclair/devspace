use super::*;

pub(super) const T3_GUIDANCE: &str = "Find threads with t3_thread_search or t3_thread_list; never ask the user for IDs. Refer to threads by title and project, and give the thread link when the user may want to open it in the T3 app. Threads you launch always run in full-access mode.";
// `t3_feedback` can send reports to T3 and stays outside the bridge's allowlist.
#[cfg(test)]
pub(super) const CAPTURED_UNBRIDGED_TOOLS: &[&str] = &["t3_project_delete", "t3_feedback"];
/// Follows [`T3_GUIDANCE`] when `t3.environments` is set.
pub(super) const FLEET_GUIDANCE: &str = "These tools cover each machine that t3_environment_links lists, and results name theirs in `machine` and `environmentId`. Pass that `environmentId` with an ID from another machine. `partial: true` means the machines in `unavailable` did not answer, so do not report their work as absent.";

/// The summary and note of a tool that covers several machines.
pub(super) fn fleet_text(spec: &Spec) -> (&'static str, String) {
    let more = match spec.name {
        "t3_environment_links" => {
            return (
                "List the machines these T3 tools can use: this one, and in `links` the linked ones. Each has `environmentId`, `label`, `status` (`reachable`, `unreachable`, `not_linked`, `expired`, `disabled`, `incompatible`, or `error`), `weight`, and its `load` now. A machine with `weight` 0 takes work only when a call names it. Linked machines are added in the T3 Code app and in DevSpace's `t3.environments` setting.",
                String::new(),
            );
        }
        "t3_thread_launch" => {
            return (
                spec.summary,
                "Without `environmentId`, a project whose repository is on several machines starts on the one with the most free CPU and memory, as in the T3 app. With it, the thread starts on that machine or not at all; `projectId` may be the project's ID on any machine. A `scratch` thread, and a launch with `attachments`, `worktreePath`, or `repositories`, stays on the project's own machine. `placement` says how the machine was chosen. If the result is lost, repeat the call with the same `clientRequestId`, `projectId`, and `environmentId`, so that it cannot start a second thread.".into(),
            );
        }
        "t3_project_list" => {
            "Projects with the same `repository` on different machines are one shared project."
        }
        "t3_thread_list" | "t3_thread_search" | "list_scheduled_tasks" => {
            "It covers every machine. `projectId` includes the project's copies on other machines; `environmentId` narrows it to one."
        }
        "t3_inbox" => {
            "It covers every machine, and `projectIds` includes each project's copies on other machines."
        }
        "orchestrator_capabilities" | "t3_project_create" | "t3_project_clone" => {
            "It uses this machine unless `environmentId` names another."
        }
        "schedule_task" => "The task belongs to the machine that has the project.",
        _ => "",
    };

    (
        spec.summary,
        format!("{} {more}", spec.note).trim().to_owned(),
    )
}

pub(super) const T3_ENVIRONMENT_REJECTED_MESSAGE: &str = "environmentId is not supported: these tools act only on the T3 Code of the machine DevSpace runs on, so a thread cannot be started or reached on another machine through them. t3_environment_links only lists linked machines. To act on this machine instead, call the tool again without environmentId.";
pub(super) const SCHEDULE_DESCRIPTION: &str = "Trigger: {type:'interval',everyMs} (everyMs at least 60000), {type:'fixed_time',timeOfDay:'HH:MM',weekdays?} (weekdays 0-6, 0 is Sunday; default every day), or {type:'once',runAt} (ISO-8601).";
pub(super) const WATCH_UNTIL_DESCRIPTION: &str = "How long T3 keeps the watching thread working on the watch. Omit it to keep the current value; a new watch starts at \"checks\". \"checks\": until the PR's checks finish. \"merged\": until the PR merges or closes or the watch is removed. The watch wakes the thread's agent either way.";
pub(super) const THREAD_LIST_SETTLED_DESCRIPTION: &str = "Filter by settled state. Defaults to false for active threads and \"all\" for archived threads. Pass true for settled threads, or \"all\" for both.";
pub(super) const THREAD_REQUIRED_TOOLS: &[&str] = &[
    "t3_pending_request",
    "t3_thread_organize",
    "t3_queue",
    "t3_thread_update",
    "watch_pull_request",
    "unwatch_pull_request",
    "link_pull_requests",
    "list_thread_pull_requests",
    "unlink_pull_requests",
    "unlink_pull_request",
    "t3_thread_configure",
    "t3_thread_transfer",
    "t3_worktree_list",
];
pub(super) const CLIENT_REQUEST_ID_TOOLS: &[&str] = &[
    "t3_thread_launch",
    "t3_thread_send",
    "t3_thread_interrupt",
    "t3_thread_update",
];
pub(super) const IDEMPOTENT_READ_TOOLS: &[&str] = &[
    "t3_project_list",
    "t3_thread_search",
    "t3_thread_list",
    "t3_thread_read",
    "t3_thread_wait",
    "list_scheduled_tasks",
    "orchestrator_capabilities",
    "list_thread_pull_requests",
    "t3_worktree_list",
    "t3_project_read",
    "t3_environment_links",
    "t3_environment_read",
];
pub(super) fn inbox_schema() -> Value {
    json!({
      "type": "object",
      "properties": {
        "since": {
          "type": "string",
          "description": "ISO-8601 time; report outcomes updated after it. Defaults to the previous inbox check, or 24 hours ago."
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20,
          "description": "Maximum `new` items (default 8)."
        },
        "projectIds": {
          "type": "array",
          "minItems": 1,
          "items": {
            "type": "string",
            "minLength": 1
          },
          "description": "Only include threads and events from these T3 project IDs. Each project set has its own cursor."
        }
      }
    })
}

/// Moves a thread between machines. Exists only with `t3.environments`, and T3's MCP server has no
/// tool for it.
pub const MOVE: &str = "t3_thread_move";
pub(super) const MOVE_SPEC: Spec = Spec {
    name: MOVE,
    title: "Move a T3 thread to another machine",
    summary: "Move a T3 Code thread to another machine, as the T3 app does. The conversation, its branch, and its uncommitted changes go along, and its agent then continues there by itself.",
    note: "Move a thread only when the user asks for it, since the continued turn uses credits. The project's repository must be on both machines. T3 refuses a thread that runs a turn: let it finish, or stop it with t3_thread_interrupt. `state` is `moved` (use the new `threadId` in `to`; the old thread only reads), `moving` (repeat the same call to follow it), or `waiting` (it moves when its turn ends). Repeating a call after a lost result is safe: T3 starts a second attempt only when the first one failed, and `earlierFailure` then says why. Do not keep repeating a move that fails.",
    ..DEFAULT
};
pub(super) fn move_schema() -> Value {
    json!({
      "type": "object",
      "properties": {
        "threadId": {
          "type": "string",
          "minLength": 1,
          "description": "The thread to move."
        },
        "toEnvironmentId": {
          "type": "string",
          "minLength": 1,
          "description": "The machine to move it to: its environmentId or name from t3_environment_links."
        },
        "projectId": {
          "type": "string",
          "minLength": 1,
          "description": "The project to put it in, when the other machine has several for the repository. An ID of the project on any machine works."
        }
      },
      "required": ["threadId", "toEnvironmentId"]
    })
}

pub(super) struct Spec {
    pub name: &'static str,
    pub title: &'static str,
    pub read_only: bool,
    pub summary: &'static str,
    pub note: &'static str,
    pub own_description: bool,
    pub rewrites: &'static [(&'static str, &'static str)],
    pub drop_pattern: Option<&'static str>,
}

macro_rules! tools {
    ($($name:literal => {
        title: $title:literal,
        read_only: $read_only:literal,
        summary: $summary:literal,
        $($key:ident: $val:expr,)*
    },)*) => {
        pub const TOOL_NAMES: &[&str] = &[$($name,)*];
        pub(super) const SPECS: &[Spec] = &[$(Spec {
            name: $name, title: $title, read_only: $read_only, summary: $summary,
            $($key: $val,)*
            ..DEFAULT
        }),*];
    };
}
const DEFAULT: Spec = Spec {
    name: "",
    title: "",
    read_only: false,
    summary: "",
    note: "",
    own_description: false,
    rewrites: &[],
    drop_pattern: None,
};
tools! {
    "t3_project_list" => {
        title: "List T3 projects",
        read_only: true,
        summary: "List T3 Code projects with their titles and folders.",
    },
    "t3_thread_search" => {
        title: "Search T3 threads",
        read_only: true,
        summary: "Search T3 Code threads by title, branch, pull request, project, then message text.",
        rewrites: &[
            ("`projectId`: one project, else yours, else all outside a thread.", "`projectId`: one project, else all projects."),
        ],
    },
    "t3_thread_list" => {
        title: "List T3 threads",
        read_only: true,
        summary: "List T3 Code threads newest first, in one project or across all projects.",
        note: "Without `projectId` it lists all projects. The default is 10 active, unsettled, non-subagent threads. Pass `archived: true` for archived threads, with `archivedAt` on each row. Page with `cursor`. Rows include `projectId` when available. A row with `movedTo` is the old copy of a thread that continues on another machine under `movedTo.threadId`; its status is out of date.",
    },
    "t3_thread_read" => {
        title: "Read a T3 thread",
        read_only: true,
        summary: "Read a T3 Code thread's messages.",
        note: "Without `afterPosition`, `beforePosition`, or `itemId` it returns the latest `limit` messages (default 6), oldest first; `olderAvailable` says whether earlier ones exist. `movedTo` on the thread means it continues on another machine under that `threadId`, and this copy is out of date.",
        rewrites: &[
            ("Newest first; older:", "Older:"),
        ],
    },
    "t3_thread_wait" => {
        title: "Wait for a T3 thread",
        read_only: true,
        summary: "Wait briefly for a T3 Code thread's run to finish.",
        note: "`timeoutMs` defaults to 20000 and is capped at 25000.",
    },
    "t3_inbox" => {
        title: "Check the T3 inbox",
        read_only: true,
        summary: "Check T3 Code for threads that need the user (agent questions, and approvals only the T3 app can grant) and threads that finished, failed, or stopped since the last check. `needsYou` lists waiting threads. If `needsYouIncomplete` is true, `uninspected` counts active threads left unchecked. `new` lists outcomes after the cursor, newest first, up to `limit`. `omitted` counts outcomes left for the next check without `since`. Both lists include the thread's `projectId` when available and its `project` display name. Optional `projectIds` restricts both lists and `recentEvents` to those projects and uses a separate cursor for that project set. For a `t3.inbox_activity` watch, use `reader: \"webhook\"` and the same project IDs as the subscription. `since` (ISO-8601) overrides the cursor for that check. The cursor defaults to the previous check or 24 hours ago. Answer questions with t3_pending_request, and settle a handled thread with t3_thread_organize action `settle`.",
    },
    "t3_thread_launch" => {
        title: "Start a T3 thread",
        read_only: false,
        summary: "Start a new T3 Code thread in a project (`projectId`) or a new scratch folder (`scratch: true`), with the task in `message`.",
        note: "The thread starts on this machine; a thread cannot be started on a linked machine from here.",
        rewrites: &[
            ("Inherits project, model, modes (cannot exceed yours). Outside a thread: `projectId` or `scratch`.", "Pass `projectId` (from t3_project_list) or `scratch: true`."),
        ],
    },
    "t3_thread_send" => {
        title: "Send to a T3 thread",
        read_only: false,
        summary: "Send a message to a T3 Code thread: start it, steer the running turn, queue a new turn, or restart.",
        rewrites: &[
            ("Message a thread whose modes are within yours; if `readOnly`, message its parent.", "Message a thread. If `readOnly` is true, message its parent using `parentThreadId`."),
        ],
    },
    "t3_thread_interrupt" => {
        title: "Interrupt a T3 thread",
        read_only: false,
        summary: "Stop a T3 Code thread's running turn.",
        rewrites: &[
            ("For a delegate, use `task_cancel`.", ""),
        ],
        drop_pattern: Some("\\btask_cancel\\b"),
    },
    "t3_pending_request" => {
        title: "Answer a T3 agent question",
        read_only: false,
        summary: "List, read, and answer the questions a T3 Code agent is waiting on. `respond` takes `answers` keyed by each question's `id` with the chosen option's `label`. Approvals are not listed and cannot be granted here.",
        rewrites: &[
            ("respond: answer one with `answers`;", "respond: answer one with `answers`, an object keyed by each question's `id` whose value is the chosen option's `label`;"),
        ],
    },
    "t3_thread_organize" => {
        title: "Organize a T3 thread",
        read_only: false,
        summary: "Settle, snooze, pin, archive, or mark a T3 Code thread unread. For `snooze`, omit `snoozedUntil` to snooze indefinitely.",
        own_description: true,
    },
    "t3_queue" => {
        title: "Manage a T3 thread's queue",
        read_only: false,
        summary: "List, read, edit, cancel, or reorder a T3 Code thread's queued messages.",
    },
    "t3_thread_update" => {
        title: "Rename a T3 thread",
        read_only: false,
        summary: "Rename a T3 Code thread (`action: \"rename\"` with `title`) or regenerate its title (`action: \"regenerate_title\"`).",
    },
    "orchestrator_capabilities" => {
        title: "List T3 models",
        read_only: true,
        summary: "List the agent providers and models T3 Code can run, with each model's options. Use `search` to find other models and `refresh: true` to recheck provider catalogs.",
        note: "Name models to the user by their `label`. A provider with `constraints` cannot run now; do not pick its models. Use a provider's `providerInstanceId` as `instanceId` and a model's `id` as `model` in t3_thread_launch or t3_thread_configure `modelSelection`.",
        own_description: true,
    },
    "t3_project_create" => {
        title: "Create a T3 project",
        read_only: false,
        summary: "Register a folder as a T3 Code project, or create a new git repository for one.",
        note: "Without `workspaceRoot`, T3 creates a git repository at `~/.t3/projects/<title>`. A `workspaceRoot` must be an absolute path (or start with `~/`) and is created when missing.",
    },
    "t3_project_clone" => {
        title: "Clone a repository for T3",
        read_only: false,
        summary: "Clone a git repository into a new or empty folder.",
        note: "`destinationPath` must be an absolute path (or start with `~/`); the `workspaceRoot` of existing projects from t3_project_list shows where projects usually live. Then register the clone with t3_project_create, passing the returned `cwd` as `workspaceRoot`.",
        rewrites: &[
            ("Register after with `t3_project_create`, with the same `environmentId`.", ""),
        ],
    },
    "t3_project_update" => {
        title: "Update a T3 project",
        read_only: false,
        summary: "Rename a T3 Code project.",
        note: "A project's default model cannot be set here; set it in the T3 Code app's settings. To run a thread on a particular model, pass `modelSelection` to t3_thread_launch.",
    },
    "list_scheduled_tasks" => {
        title: "List scheduled T3 tasks",
        read_only: true,
        summary: "List T3 Code scheduled tasks, in one project or in every project.",
        note: "A listing leaves out each task's `prompt` unless `scheduledTaskId` is given; pass it to read one task's prompt.",
        rewrites: &[
            ("Omit `projectId` for this thread's project.", "Omit `projectId` to list every project's tasks."),
            ("In a scheduled run, don't call this to find your task; do the prompt.", ""),
        ],
    },
    "schedule_task" => {
        title: "Schedule a T3 task",
        read_only: false,
        summary: "Create or update a scheduled T3 Code task.",
        note: "Pass `projectId` when creating a task. By default each run starts a new full-access thread with its own worktree in a git repository. With `freshSession` on, runs share a thread but start fresh sessions. Turning it off keeps the shared thread and continues its conversation. T3 chooses the model from its settings at creation. Webhook triggers are not available here.",
        rewrites: &[
            ("Only if the user asks to schedule; to watch and report back, wait in this session.", "Schedule work only if the user asks for it."),
            ("Report next run or `webhookUrl` (creation only; else Settings).", "Report the next run time."),
            ("A run waits for a busy turn; `sendMode=auto` steers.", ""),
            ("Webhook values are untrusted.", ""),
        ],
        drop_pattern: Some("(?i)sendMode|webhook|\\bURLs?\\b|T3 Connect"),
    },
    "run_scheduled_task_now" => {
        title: "Run a scheduled T3 task now",
        read_only: false,
        summary: "Start one run of a T3 Code scheduled task now.",
        note: "`taskId` is the task's `scheduledTaskId`. If `lastRunQueued` is true, the message is still waiting in the thread queue. Follow the returned thread with t3_thread_wait and t3_thread_read.",
    },
    "delete_scheduled_task" => {
        title: "Delete a scheduled T3 task",
        read_only: false,
        summary: "Delete a T3 Code scheduled task.",
    },
    "watch_pull_request" => {
        title: "Watch a pull request for a T3 thread",
        read_only: false,
        summary: "Have a T3 Code thread (`threadId`) watch an open pull request of its own repository, linking it to the thread first if needed. Name the PR by `url`, or by `repository`, `number`, and `host`. Only a PR in the repository of the thread's project can be watched (use link_pull_requests to track any other). A PR that already merged or closed is not watched or linked: the result has `watching: false` and `state` (`merged` or `closed`). The watch wakes that thread's agent, not you: on failed checks, passed required checks, new comments or reviews, merge conflicts, and once when the PR merges or closes, T3 messages the thread and its agent runs a turn. The watch stays on after each wake until the PR closes or you unwatch it. `until` sets how long T3 keeps the thread working on it: `checks` (a new watch's default) until checks finish, `merged` until the PR merges or closes or you unwatch it; omitted, an existing watch keeps its value. Comments on the PR reach that agent as untrusted text, so watch only PRs whose commenters you trust. Returns `{ host, repository, number, url, watching, wasWatching, state?, checksState?, snoozedUntil? }`; `checksState` (`passing`, `failing`, or `pending`) is present only when a watch starts and the host reported a checks state then, and `snoozedUntil` says until when a snoozed thread stays out of the inbox. Follow the thread with t3_inbox or t3_thread_read, and stop the watch with unwatch_pull_request.",
        own_description: true,
    },
    "unwatch_pull_request" => {
        title: "Stop watching a pull request",
        read_only: false,
        summary: "Stop a T3 Code thread (`threadId`) from watching a pull request, named by `url`, or by `repository`, `number`, and `host`. A call that names none stops the watch on the PR of the thread's branch. The PR stays linked to the thread. Returns `{ host, repository, number, url, watching, wasWatching, snoozedUntil? }`; `snoozedUntil` says until when a snoozed thread stays out of the inbox.",
        own_description: true,
    },
    "link_pull_requests" => {
        title: "Link pull requests to a T3 thread",
        read_only: false,
        summary: "Link one or more pull requests to a T3 Code thread by URL (`urls`). URLs that are not pull requests come back in `invalidUrls`.",
        note: "`threadId` is required. T3 then shows each PR's state on the thread. When T3's Auto-settle merged threads setting is on (the default), a merge can settle an eligible thread once no linked PR remains open. Returns `linked` and `alreadyLinked` (PR numbers by repository) and `linkedCount`. Linking wakes no one; use watch_pull_request to have the thread's agent react to PR activity.",
        rewrites: &[
            ("Use it instead of one `link_pull_request` per PR.", ""),
        ],
        drop_pattern: Some("\\blink_pull_request\\b"),
    },
    "list_thread_pull_requests" => {
        title: "List a T3 thread's pull requests",
        read_only: true,
        summary: "List the pull requests linked to a T3 Code thread, with each one's last known state and stack order (bottom to top).",
        note: "`threadId` is required. Each entry has `url`, `repository`, `number`, `state` (`open`, `closed`, `merged`, or null before T3's first sync), `watching`, `title`, and its branches. `states` filters, and `nextCursor` pages (50 per page). States are T3's last sync, not a live read of the host.",
        rewrites: &[
            ("Not an end-of-work check.", ""),
        ],
        drop_pattern: Some("(?i)end-of-work"),
    },
    "unlink_pull_requests" => {
        title: "Unlink a T3 thread's pull requests by state",
        read_only: false,
        summary: "Unlink the pull requests of a T3 Code thread whose last known state is in `states` (`open`, `closed`, `merged`). Pull requests with no known state stay linked.",
        note: "`threadId` is required. It unlinks every PR in those states, so check them with list_thread_pull_requests first; to unlink one PR whatever its state, use unlink_pull_request. Returns `unlinked` (PR numbers by repository and state), `unlinkedCount`, and `remaining`.",
    },
    "unlink_pull_request" => {
        title: "Unlink one pull request from a T3 thread",
        read_only: false,
        summary: "Unlink one pull request from a T3 Code thread, named by `url`, or by `repository`, `number`, and `host`. It succeeds with `wasLinked: false` when the PR was not linked.",
        note: "`threadId` is required. Use it for one PR, whatever its state and even before T3 has read that state; unlink_pull_requests clears every PR in the given states. A watch on the PR ends with its link. Returns `{ host, repository, number, wasLinked }`.",
        rewrites: &[
            ("Remove a PR link from this thread.", "Remove one PR's link from a thread, named by `url`, or by `repository`, `number`, and `host`."),
            ("Needs url or number.", "Succeeds with `wasLinked=false` when it was not linked."),
        ],
    },
    "t3_thread_configure" => {
        title: "Read or set a T3 thread's model",
        read_only: false,
        summary: "Read a T3 Code thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`.",
        note: "`threadId` is required. Without `modelSelection` it only reads and returns `{ threadId, modelSelection, runtimeMode, interactionMode }`. `modelSelection` is `{ instanceId, model, options? }`: a provider's `providerInstanceId` and a model's `id` from orchestrator_capabilities. T3 does not check the model id, so pass one that orchestrator_capabilities lists.",
    },
    "t3_thread_transfer" => {
        title: "Fork or merge a T3 thread's context",
        read_only: false,
        summary: "Fork a T3 Code thread into a new thread (`fork`), merge its context into a related thread in the same project (`merge_back` with `targetThreadId`), or list its context transfers (`status`).",
        note: "`threadId` is the source thread and is required. `fork` and `merge_back` return `targetThreadId`. A fork keeps the source's project, model, and modes and runs nothing until you message it with t3_thread_send. To start a thread without the source's history, use t3_thread_launch.",
    },
    "t3_worktree_list" => {
        title: "List a T3 thread's branches and worktrees",
        read_only: true,
        summary: "List the branches of a T3 Code thread's repository and the folder each one is checked out in.",
        note: "`threadId` is required and selects the repository. Each ref has `name`, `current` (checked out in the thread's folder), `isDefault`, and `worktreePath` when a worktree holds it. `query` filters by name; 50 refs are returned unless `limit` says otherwise, and `nextCursor` pages.",
    },
    "t3_project_read" => {
        title: "Read a T3 project",
        read_only: true,
        summary: "Read one T3 Code project's full record: its folder, git repository, default model, saved scripts, and tracked git folders.",
        note: "`projectId` comes from t3_project_list, which returns only titles and folders. Returns `{ id, title, workspaceRoot, repositoryIdentity, defaultModelSelection, scripts, trackedFolders, … }`; `repositoryIdentity` names the git remote (`provider`, `owner`, `name`) and is null when the folder has none. Credentials in a remote URL are removed.",
    },
    "t3_environment_links" => {
        title: "List machines linked to T3 Code",
        read_only: true,
        summary: "List the user's other machines linked to this T3 Code and whether each answers now. Returns this machine's `environmentId` and `links`, each with `environmentId`, `label`, and `status` (`reachable`, `unreachable`, or `expired`). It is a status check: the T3 tools here act on this machine only and take no `environmentId` (a call that passes one is rejected), and machines are linked and unlinked in the T3 Code app.",
        own_description: true,
    },
}
