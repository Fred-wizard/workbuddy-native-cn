# Native session lifecycle

The bridge keeps official WorkBuddy CLI generation. Account sign-in, model catalogs and quota access remain in the existing provider. International generation authorizes the effective model against the current zero-rate catalog, including an original model restored after reload.

## Identity and ownership

The durable chat key binds provider, account UID, provider authority, tenant and the explicit client chat ID. Access-token bytes, history, model and tools are not the durable chat identity. Requests without a stable UID and explicit chat ID keep the existing nonpersistent behavior.

A native binding has its native session ID and process generation. Each submitted round also has an operation ID, attempt ID and fresh storage generation. Its private configuration snapshot contains the model, system instruction, tools, effort, thinking setting and output budget. An active tool round restores its original snapshot. A normal following user round can apply new settings and resume the native session when history permits.

Each storage handle has an unpredictable writer capability. A mutation checks operation, native session, generation and writer capability under the same cross-process guard that protects the replace. Retiring a generation preserves its pending record and immediately revokes further local writes. `await bridge.close()` waits for durable retirement and returns the same promise on repeated calls. A read-only inspection before that promise resolves may still observe the old writer; conditional recovery must not take it over. Different chat directories have independent guards.

On Windows the guard is an OS named-pipe listener derived from the real state-directory path. Node and the Magpie Bun runtime share the same pipe namespace. Process death releases the OS handle. There is no time-based lock stealing or reaper file. The non-Windows fallback uses an exclusive file and stops on an unverified or dead owner. That fallback needs operator recovery and has not been validated on a non-Windows host in this run.

## Evidence states

The existing `phase` values remain rollback barriers. Inspection adds a state derived from recorded evidence.

| State | Evidence and permitted progression |
|---|---|
| Prepared | A new owned pending record exists before the dispatch-attempt record. An inactive schema-2 round can use conditional `cancel-prepared`. |
| Possibly submitted | The dispatch attempt is recorded before writing stdin. A pipe write is not native acceptance. Interruption keeps the record for inspection. |
| Native acceptance | The current transport provides no separately correlated input acknowledgement. This evidence remains unknown. A later correlated tool request or terminal result proves its own later state. |
| Waiting for tools | Tool claims and input digests are recorded before exposing their IDs to the caller. Only the exact owned batch can return. |
| Results recorded | Canonical results and their digests have been flushed to private result files before relay delivery. Equal retransmission reuses the record. Different content conflicts. |
| Results forwarded locally | The local HTTP relay write was attempted and a timestamp recorded. Per-tool native acknowledgement remains null. |
| Native finished | A CLI `result/success` was observed for the active generation. The output snapshot and proposed checkpoint are recorded before checkpoint commit. |
| Cancellation requested | An interrupted round records the local cancellation cause. This does not prove upstream HTTP cancellation or zero usage. |
| Confirmed cancellation before tools | The bridge has ended the local round without exposing a new external tool. `cancelled.json` records this limited fact. Upstream cancellation acknowledgement remains null. |
| Confirmed failure | The CLI emitted a terminal error before any new tool or real result delivery. The round is settled as `failed_before_tools`. Imported context IDs are separate. |
| Needs reconciliation | An interrupted writer or incomplete evidence remains. Inspection reports the missing identity, configuration, result or terminal evidence. It does not erase pending. |

`submitting`, `awaiting_tools`, `tool_results_received` and `cli_finished` have an explicit transition table. Updates cannot change an active configuration snapshot or its content reference.

## Independent receipt records

Each offered call has a private receipt with its original operation, generation, native ID, chat key, tool name and arguments, plus an input digest. Result files are content-addressed and contain the exact normalized result, including significant whitespace and image parts. The digest excludes surrounding runtime messages and history. Chat `role=tool` and Messages `tool_result` normalize to the same result representation.

The bridge validates an original name and arguments when the caller still supplies that call description. If it was trimmed, the bridge uses the recorded call and owner instead of demanding full history. Reusing an ID with changed input or result content reports a conflict without forwarding it.

Historical context results are stored separately from this round's real relay deliveries. Known safe failure or cancellation releases only the corresponding historical ownership claim. Original receipt owners remain recoverable. A successful checkpoint retains both kinds of consumed IDs.

The receipt ledger is private recovery data, not telemetry. It necessarily contains tool results and original input material. Use a per-user restricted directory. POSIX file modes request owner-only access; Windows protection follows the directory ACL. Do not publish `--include-results` output. No credentials, full prompts or image bytes are added to metadata traces.

## Read-only inspection and conditional recovery

The module exposes:

```js
await bridge.inspect({auth, sessionId, includeResults: false});
await bridge.reconcile({auth, sessionId, operationId, generation, action});
```

Inspection does not create directories, reconcile records, write files or start generation. Native archive inspection labels assistant records as assistant records. Even `assistant.status=completed` does not prove the round finished. An uncorrelated archive record and all unavailable per-tool acknowledgements remain unknown.

Recovery rechecks the inspected operation and generation under the writer guard. A live foreign writer prevents takeover.

| Action | Required proof |
|---|---|
| `cancel-prepared` | An inactive schema-2 owner, no dispatch attempt, no offered tool and no real receipt. |
| `settle` | A matching confirmed terminal marker, or a recorded CLI success with an intact proposed checkpoint and output snapshot. |
| `use-recorded-results` | An inactive owner and an exact complete tool batch with verified durable results or complete caller-provided results. It does not execute tools or claim the old native process acknowledged them. |
| `replay-completed` | The completed operation and generation, plus its saved output snapshot. It does not call the model. |

`use-recorded-results` returns a minimal `replayContext` containing original call descriptions and recorded results when those inputs exist. A client with trimmed history can combine this with its current summary. Continuation of that old tool round restores its original configuration. If the original snapshot is unavailable, the bridge reports `recovery_evidence_missing`; it does not silently apply a newly requested model or permission set.

The HTTP facade optionally accepts `x-workbuddy-recovery: inspect` or `reconcile`. A reconciliation body contains `recovery: {operationId, generation, action, results?}`. The trusted provider account and header chat ID override body identity fields. Magpie may require explicit header forwarding. The local CLI does not depend on header forwarding:

```sh
node scripts/session-recovery.mjs inspect --site workbuddy-ai --key STATE_KEY --root PRIVATE_STATE_ROOT
node scripts/session-recovery.mjs reconcile --site workbuddy-ai --key STATE_KEY --root PRIVATE_STATE_ROOT --operation OPERATION_ID --generation GENERATION --action settle
```

Supply `--results PRIVATE_JSON_FILE` only when the caller has independently confirmed the results. Never run a tool again merely to reconstruct a receipt. Explicit recovery output remains private.

## Migration and rollback

Legacy `pending`, `complete`, `failed`, `cancelled` and `recovered_completed_tools` records remain readable. Matching completed records still repair a leftover pending cleanup window. New records keep the legacy pending barrier before dispatch, and retain old checkpoint fields.

Legacy IDs alone are not result evidence. A missing generation, writer identity, full configuration or payload is reported rather than invented. In particular, old tool waits with no recoverable configuration cannot continue under a new request's permissions.

Older binaries do not understand the new writer fence. Drain or retire old generations before activating a candidate or rolling back. Do not run an old writer concurrently against the same state directory. Keep backups and the independent receipts during a rollback. A rollback that cannot interpret pending must stop for reconciliation rather than delete it.

## Validation

Run `npm test`. Run `node scripts/verify-scenarios.mjs --output PRIVATE_OUTPUT` for the replayable scenario report. `--seed UINT32` reproduces the independent model sequence. Set `MAGPIE_TEST_BUN` to the installed candidate runtime to exercise Node-to-Bun storage contention.

The continuous public-CLI scenario covers long history, one external fixture action, client compaction, bridge restart, inspection, receipt recovery, a second interruption before checkpoint commit, conditional settlement, output replay, credential refresh and next-round model/tool/budget changes. The action count comes from a caller-owned append log, not from bridge tool events.

The suite also checks actual stdin image blocks, significant textual base64, both region environments, conflicting retransmissions, original configuration after live and reload continuation, and an I/O error during recovery after results were saved. Generated receipt-model commands use fixed seeds and a separate expected-results map. They are not a model of native LLM decisions.

Metadata counters distinguish client requests, local CLI input writes, exposed tool calls, durably recorded or reused results, local forwards, observed terminal frames and history imports. CLI-internal upstream HTTP requests and actual caller tool executions remain null unless independently measured. Usage and cache fields retain their provider-specific meaning.

Offline fixtures do not establish real upstream support or native acknowledgements. Installed artifact hashes, the existing zero-rate catalog and small isolated real probes are separate release gates. The main installer must preserve or drain active generations before switching provider preference.

## Explicit quota handoff

A tool offered by this bridge publishes an ownership summary in the provider-authority, tenant and client-chat transfer namespace before its ID is exposed. The summary contains source-state and operation fingerprints, batch IDs, input digest and result digest. It contains no result payload, credentials or account UID.

Only an observed CLI quota terminal with a complete intact recorded result batch can publish handoff authorization. This publication finishes before the quota error is returned to the caller. The plugin never selects a backup credential. When the caller explicitly chooses one, the new generation checks the complete batch and both input and result digests. Equal results can become historical context in the new round. Changed results or arguments conflict, including after a bridge reload. An unconfirmed live owner does not authorize a handoff.

Transfer records do not allow reading another credential's payload. Other tenants, provider authorities and chats have different transfer namespaces. Ordinary caller-provided historical imports with no known source claim remain caller assertions, not a native acknowledgement. Legacy records that predate the ownership summaries cannot acquire a fabricated handoff proof.

A missing private result blob is reported by inspection. An equal retransmission can reconstruct it from its established digest. A corrupt referenced payload remains a storage-recovery error and does not erase the fact of a previous local forward.

The controlled authentication recovery case keeps the old CLI credential during a live tool wait, returns a fixture 401 after the result is delivered, inspects the durable auth failure and result, then conditionally reuses that result with a refreshed token for the same UID and the original configuration. The external executor log stays at one action. This verifies the error/recovery contract; it does not establish real token-expiry behavior or a seamless account-refresh protocol.
# One-time compatibility for retired legacy runtimes

Legacy records may lack both a writer identity and the original configuration. They remain blocked by default. A missing snapshot must never be reconstructed from the new request. A native assistant message with `status=completed` does not establish that the whole round ended.

After independently verifying that the old CLI runtime has stopped and matching every exposed tool call to an executed result, an operator can explicitly retire this unknown generation using the local recovery command. This is a new-generation boundary, not confirmation of success, failure, cancellation or native tool acknowledgement. It does not stop existing external jobs or run any tools.

`reconcile --action retire-unknown --operation <id> --generation <legacy-fingerprint> --evidence <private-json-file>` accepts the operation and generation from `inspect`. The evidence file contains:

```json
{
  "operatorConfirmed": true,
  "writerRetired": true,
  "sourceDigest": "64 lowercase hexadecimal characters identifying the independently verified evidence snapshot",
  "calls": [
    {"id":"original-call-id","name":"original_tool","args":{},"result":{"content":[{"type":"text","text":"exact recorded result"}],"isError":false}}
  ],
  "jobIds": ["existing-job-id"],
  "contextEvidence": {"optional": "additional private observations, including previously answered questions"}
}
```

`calls` must match the legacy record's complete outstanding tool batch exactly, including arguments and normalized result payloads. A legacy submitting record without tools requires an empty array. Existing receipt digests are checked. The source digest and `writerRetired` are operator attestations backed by external observations; they are not generated proof of an upstream outcome. This intervention is unavailable through the HTTP recovery endpoint or the native bridge API and cannot apply to schema-v2 records.

The command archives the original marker, previous checkpoint, tool inputs and results, evidence fingerprint and job IDs in the private `retired-rounds` directory. It writes an archive commit before clearing the exact matching pending marker. Interrupted operations retry with the same operation, generation and evidence; a stale retry never clears a newer round. Inspection retains `retired_outcome_unknown`, `nativeOutcome=unknown` and a null acknowledgement. Result payloads remain private unless `--include-results` is requested.

The next generation uses a fresh native session ID and the new request's configuration. Verified old results are historical context only, never new relay receipts; conflicting retransmissions still fail. The bridge does not automatically replay old actions. A later model can independently propose a new tool action, so this procedure does not promise exactly-once external effects or zero duplicate upstream billing. Unresolved native actions and live job IDs must remain available for human reconciliation.

