# Fieldcheck: offline-first inspections that don't lose work

[![CI](https://github.com/codeROCK-IZZY/fieldcheck/actions/workflows/ci.yml/badge.svg)](https://github.com/codeROCK-IZZY/fieldcheck/actions/workflows/ci.yml)

A React Native (Expo) checklist app for site inspections, made for places with no signal: plant rooms, basements, rural sites. Several inspectors can work on the same checklist offline. When their phones reconnect, everyone's work is kept. If two people answered the same question differently, the app says so instead of silently picking one.

| Offline, 3 changes waiting | Both phones back online |
|---|---|
| <img src="docs/images/offline.png" width="300" alt="Checklist offline with three changes waiting"> | <img src="docs/images/merged.png" width="300" alt="Merged checklist with a conflict notice"> |

*From a two-browser test against the real sync server. Both inspectors went offline. One marked the pipework as an issue with a note and ticked the gas valve. The other marked the pipework OK, flagged the emergency lighting and added a comment. After reconnecting, every change is there, and the one answer they disagreed on is flagged with both values.*

## Measured

500 simulated sessions per design: three inspectors, 60 edits, a network that loses 15% of requests and 15% of responses, and long offline stretches ([eval/run.ts](eval/run.ts)). The correct result is computed from every edit anyone made: each answer's final value should be its latest edit, and each comment should appear exactly once.

| Design | Latest edits lost | Comments lost | Comments duplicated | Same-answer edits flagged for review |
|---|---|---|---|---|
| **Fieldcheck** | **0** of 13,804 | **0** of 5,131 | **0** | 3,257 |
| Send the whole record, last save wins | **8,746 (63%)** | **3,414** | 0 | none |
| Field changes, but the server assigns ids (no idempotency) | 0 | 0 | **843** | 3,457 |

"Last save wins" is the most common approach: every phone uploads its copy of the record. In this simulation it threw away about two-thirds of the work, because each upload carries stale copies of everyone else's answers. Without idempotency keys, a retry after a lost response becomes a second comment.

## How it works

- **Changes, not copies** ([model.ts](src/core/model.ts)). Every edit is a small operation, "item 4's status is now Issue" or "add this comment", stamped with a hybrid logical clock. That's a timestamp that follows the wall clock but never goes backwards, even if a phone's clock does. Each answer keeps its latest operation, and comments are kept in order. Applying the same operations in any order, any number of times, gives the same checklist.
- **Conflicts are shown, not hidden.** Each operation records which version of the answer the inspector was looking at. If it was written without seeing a competing answer, both are recorded and the app lists them: "kept 'ok' (Ben), replaced 'issue' (Ana)". An edit made *after* seeing someone else's answer is not a conflict. The tests check both cases.
- **An outbox with idempotency keys** ([sync.ts](src/core/sync.ts)). Edits are applied and saved on the phone immediately and queued with their ids. Syncing sends the queue, then pulls everything new since the phone's position in the server's log. A request that fails is sent again later with the same ids, and the server drops ids it has already seen.
- **A server that doesn't need to understand the data** ([server/index.ts](src/server/index.ts)). It's an append-only log, deduplicated by id, stored as JSON lines.

```
npm install
npm run server             # sync server on :8788 (data/ops.jsonl)
npx expo start             # the app; EXPO_PUBLIC_SYNC_URL points it at the server
npm test                   # clocks, merge properties, lost responses, long offline gaps
npm run eval               # the table above
```

## Limitations

- Last-writer-wins is right for checklist answers, not for free text two people type at once. A note edited on two phones keeps one version and flags the other; it doesn't merge the sentences. (My [collab-editor-crdt](https://github.com/codeROCK-IZZY/collab-editor-crdt) project does character-level merging.)
- There are no accounts or authentication, and the checklist template is built in. A real deployment needs both before anything else.
- The server log grows forever, with no compaction or snapshots.
- Photos aren't supported. They would go through the same outbox as uploads with content hashes as ids.

## License

MIT
