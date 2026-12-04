import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile, open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { withWriter, writerInfo, alive, StateError } from './state-lock.mjs';
import { createTransfers } from './transfers.mjs';

export const digest = (value) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]])
            )
          : v
      )
    )
    .digest('hex');
const same = (a, b) =>
  !!b?.id &&
  !!b?.sessionId &&
  a?.id === b.id &&
  a.sessionId === b.sessionId &&
  a.generation === b.generation;
const beforeTools = (o) =>
  o?.phase === 'submitting' && Array.isArray(o.receipts) && !o.receipts.length && !o.tools?.length;
const generation = (o) => o?.generation ?? (o ? 'legacy-' + digest(o) : null);
const snapshotFields = ['model', 'system', 'effort', 'maxTokens', 'thinking', 'tools'];
async function configuration(dir, operation) {
  if (!/^[a-f0-9]{64}$/.test(operation?.configurationRef ?? ''))
    throw new StateError(
      'recovery_evidence_missing',
      'The original round configuration was not recorded.'
    );
  const value = await read(join(dir, 'configurations', operation.configurationRef + '.json'));
  if (
    !value ||
    digest(value) !== operation.configurationRef ||
    typeof value.model !== 'string' ||
    typeof value.system !== 'string' ||
    !Array.isArray(value.tools)
  )
    throw new StateError(
      'recovery_evidence_missing',
      'The original round configuration could not be verified.'
    );
  return value;
}
const retirementId = (operation) => digest({ operationId: operation.id, generation: generation(operation) });
const retirementCalls = (calls) => calls.map((c) => ({ id: c.id, input: { name: c.name, args: c.args },
  result: resultValue({ ...c.result, id: c.id }) })).sort((a, b) => a.id.localeCompare(b.id));
async function retirementArchive(dir, operation) {
  if (!operation) return null;
  const id = retirementId(operation), path = join(dir, 'retired-rounds', id);
  const commit = await read(path + '.commit.json');
  if (!commit) return null;
  const archive = await read(path + '.json');
  if (!archive || digest(archive) !== commit.archiveDigest || archive.operationDigest !== digest(operation))
    throw new StateError('storage_recovery_required', 'The legacy retirement archive could not be verified.');
  return archive;
}
async function listRetired(dir, includeResults) {
  const folder = join(dir, 'retired-rounds');
  const files = await readdir(folder).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  const values = [];
  for (const file of files.filter((name) => name.endsWith('.commit.json'))) {
    const commit = await read(join(folder, file));
    const archive = await read(join(folder, file.replace('.commit.json', '.json')));
    if (!archive || digest(archive) !== commit?.archiveDigest)
      throw new StateError('storage_recovery_required', 'The legacy retirement archive could not be verified.');
    values.push({ operationId: archive.original.id, generation: generation(archive.original),
      sessionId: archive.original.sessionId, nativeOutcome: 'unknown', status: 'retired_outcome_unknown',
      nativeAcknowledgedAt: null, sourceDigest: archive.sourceDigest, retiredAt: archive.retiredAt,
      previousCheckpointDigest: archive.checkpointDigest,
      jobIds: archive.jobIds, calls: archive.calls.map((call) => ({ id: call.id,
        inputDigest: call.inputDigest, resultDigest: call.resultDigest,
        ...(includeResults ? { input: call.input, result: call.result } : {}) })) });
  }
  return values;
}
const resultValue = (r) => ({ id: r.id, content: r.content, isError: r.isError === true });
function usableCheckpoint(saved, pending, failed, cancelled, retired) {
  return pending || saved?.sessionId === cancelled?.sessionId || saved?.sessionId === failed?.sessionId ||
    retired.some((r) => r.sessionId === saved?.sessionId || (saved && r.previousCheckpointDigest === digest(saved)))
    ? null : saved;
}
async function checkResults(dir, results, calls = []) {
  const retired = (await listRetired(dir, false)).flatMap((round) => round.calls);
  for (const value of results) {
    const receipt = await read(receiptFile(dir, value.id));
    const historical = await read(join(dir, 'history-receipts', digest(value.id) + '.json'));
    const archived = retired.filter((r) => r.id === value.id);
    const call = calls.find((c) => c.id === value.id);
    const inputs = [receipt?.inputDigest, ...archived.map((r) => r.inputDigest)].filter(Boolean);
    if (call && inputs.some((hash) => hash !== digest({ name: call.name, args: call.args })))
      throw new StateError('tool_input_conflict', 'The tool ID has different original arguments.');
    const expected = [receipt?.resultDigest, historical?.resultDigest, ...archived.map((r) => r.resultDigest)].filter(Boolean);
    if (expected.some((hash) => hash !== digest(resultValue(value))))
      throw new StateError('tool_result_conflict', 'The same tool ID has a different durable result.');
  }
}
const now = () => new Date().toISOString();
const transitions = {
  submitting: new Set(['submitting', 'awaiting_tools', 'cli_finished']),
  awaiting_tools: new Set(['awaiting_tools', 'tool_results_received']),
  tool_results_received: new Set(['tool_results_received', 'awaiting_tools', 'cli_finished']),
  cli_finished: new Set(['cli_finished'])
};
function evidenceState(operation, receipts) {
  if (!operation) return null;
  if (operation.phase === 'cli_finished') return 'native_finished';
  if (!operation.owner) return 'needs_reconciliation';
  if (operation.owner?.released)
    return operation.interruption?.cause === 'cancelled'
      ? 'cancel_requested'
      : 'needs_reconciliation';
  if (operation.phase === 'awaiting_tools') return 'waiting_for_tools';
  if (operation.phase === 'tool_results_received')
    return operation.tools?.every((id) => receipts.find((r) => r.id === id)?.forwardedAt)
      ? 'results_forwarded_locally'
      : 'results_recorded';
  return operation.submission?.attemptedAt ? 'possibly_submitted' : 'prepared';
}
async function read(path, { rawCorrupt = false } = {}) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e instanceof SyntaxError && !rawCorrupt)
      throw new StateError(
        'storage_recovery_required',
        'A private state record is invalid JSON. Preserve it before recovery.'
      );
    throw e;
  }
}
async function createFile(path, value) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function replace(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  await createFile(temp, value);
  try {
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
async function putBlob(dir, kind, value) {
  const ref = digest(value);
  await mkdir(join(dir, kind), { recursive: true, mode: 0o700 });
  const path = join(dir, kind, ref + '.json');
  try {
    await createFile(path, value);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let existing;
    try {
      existing = await read(path, { rawCorrupt: true });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!existing || digest(existing) !== ref) await replace(path, value);
  }
  return ref;
}
function blobPath(dir, kind, ref) {
  if (!/^[a-f0-9]{64}$/.test(ref ?? ''))
    throw new StateError('storage_recovery_required', 'A stored content reference is invalid.');
  return join(dir, kind, ref + '.json');
}
function location(root, key) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(key))
    throw new StateError('invalid_session_key', 'A bounded local session key is required.');
  return join(root, key);
}
const receiptFile = (dir, id) => join(dir, 'receipts', digest(id) + '.json');
async function listReceipts(dir, includeResults = false) {
  let names;
  try {
    names = await readdir(join(dir, 'receipts'));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const values = [];
  for (const name of names.filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
    const receipt = await read(join(dir, 'receipts', name));
    if (!receipt) continue;
    if (receipt.resultDigest) {
      try {
        await stat(blobPath(dir, 'results', receipt.resultDigest));
        receipt.payloadStatus = 'present_unverified';
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        receipt.payloadStatus = 'missing';
      }
    }
    if (includeResults && receipt.resultDigest) {
      receipt.result = await read(blobPath(dir, 'results', receipt.resultDigest));
      if (receipt.result) receipt.payloadStatus = 'verified';
      if (receipt.result && digest(receipt.result) !== receipt.resultDigest)
        throw new StateError(
          'storage_recovery_required',
          'The durable result content failed its digest check.'
        );
    }
    if (!includeResults) delete receipt.input;
    values.push(receipt);
  }
  return values;
}
async function nativeEvidence(dir, operation) {
  if (!operation?.sessionId)
    return { status: 'unknown', reason: 'No native session ID is recorded.' };
  try {
    const files = await readdir(join(dir, 'profile', 'projects'), { recursive: true });
    const path = files.find((f) => f.endsWith(operation.sessionId + '.jsonl'));
    if (!path) return { status: 'unknown', reason: 'No matching native archive was found.' };
    const rows = (await readFile(join(dir, 'profile', 'projects', path), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const message = rows.findLast((r) => r.type === 'message' && r.role === 'assistant');
    if (!message) return { status: 'unknown', reason: 'No native assistant record was found.' };
    const error = message.providerData?.error;
    const matched =
      !!operation.nativeRequestId &&
      message.providerData?.conversationRequestId === operation.nativeRequestId;
    return {
      status: matched ? (error ? 'assistant_error_recorded' : 'assistant_recorded') : 'unknown',
      terminalStatus: 'unknown',
      archiveStatus: message.status ?? null,
      operationMatched: matched,
      errorCode: error?.code ?? null,
      networkUncertain: !!(error?.isNetworkError || error?.isStreamTimeout),
      outputDigest:
        message.status === 'completed'
          ? digest(
              message.content
                .filter((p) => p.type === 'output_text')
                .map((p) => p.text)
                .join('')
            )
          : null,
      receiptAcknowledgement: 'unknown'
    };
  } catch {
    return { status: 'unknown', reason: 'Native archive could not be verified.' };
  }
}

export function createSessionStore(root, { fault = async () => {} } = {}) {
  const transfers = createTransfers(root, { read, replace, digest });
  const inspect = async (key, { includeResults = false } = {}) => {
    const dir = location(root, key);
    let pending = await read(join(dir, 'pending.json'));
    if (await retirementArchive(dir, pending)) pending = null;
    const complete = await read(join(dir, 'complete.json')).catch((e) => {
      if (pending) return null;
      throw e;
    });
    const receipts = await listReceipts(dir, includeResults);
    const failed = await read(join(dir, 'failed.json')),
      cancelled = await read(join(dir, 'cancelled.json'));
    const recovery =
      failed?.phase === 'recovered_completed_tools' && !(await retirementArchive(dir, failed)) &&
      !failed.tools?.every((id) => complete?.receipts?.includes(id))
        ? failed
        : null;
    const retired = await listRetired(dir, includeResults);
    const checkpoint = usableCheckpoint(complete, pending, failed, cancelled, retired);
    const missingEvidence = [];
    if (pending)
      missingEvidence.push(
        'Native per-tool acknowledgement is not available unless separately recorded.'
      );
    if (pending && !pending.owner)
      missingEvidence.push(
        'The legacy writer identity is missing; its retirement must be verified before takeover.'
      );
    if ((pending || recovery) && !(pending ?? recovery).configurationRef)
      missingEvidence.push(
        'The original full configuration is missing; do not complete this round with new model or tool settings.'
      );
    return {
      schemaVersion: 2,
      inspectionConsistency:
        'Observed without writes; conditional actions recheck operation and generation.',
      key,
      phase:
        pending?.phase ??
        (recovery ? 'recovered_completed_tools' : checkpoint ? 'completed' : retired.length ? 'retired_outcome_unknown' : 'absent'),
      operation: pending
        ? {
            ...pending,
            owner: pending.owner
              ? { pid: pending.owner.pid, released: pending.owner.released }
              : null,
            generation: generation(pending)
          }
        : null,
      state: evidenceState(pending, receipts) ?? (checkpoint ? 'completed' : retired.length ? 'retired_outcome_unknown' : 'absent'),
      checkpoint: checkpoint ? { ...checkpoint, generation: generation(checkpoint) } : null,
      outcomes: {
        failed:
          failed?.phase === 'failed_before_tools'
            ? {
                operationId: failed.id,
                generation: generation(failed),
                phase: 'confirmed_failed',
                nativeEvidence: failed.nativeEvidence ?? null
              }
            : null,
        cancelled: cancelled
          ? {
              operationId: cancelled.id,
              generation: generation(cancelled),
              phase: 'confirmed_cancelled_before_tools',
              upstreamCancellationAcknowledgedAt: null
            }
          : null
      },
      recovery: recovery
        ? {
            ...recovery,
            owner: recovery.owner
              ? { pid: recovery.owner.pid, released: recovery.owner.released }
              : null,
            generation: generation(recovery)
          }
        : null,
      receipts,
      retiredRounds: retired,
      writerLock: await writerInfo(dir),
      native: await nativeEvidence(dir, pending ?? complete),
      missingEvidence,
      supportedActions: pending
        ? ['cancel-prepared', 'settle', 'use-recorded-results']
        : checkpoint?.responseRef
          ? ['replay-completed']
          : []
    };
  };
  return {
    inspect,
    verifyHandoff: (scope, key, results, calls) => transfers.verify(scope, key, results, calls),
    checkResults: (key, results, calls) => checkResults(location(root, key), results, calls),
    async reconcile(
      key,
      { operationId, expectedGeneration, generation: providedGeneration, action, results, evidence } = {}
    ) {
      const dir = location(root, key);
      if (action === 'retire-unknown') return withWriter(dir, async () => {
        const ticket = { id: operationId, generation: expectedGeneration ?? providedGeneration };
        const id = digest({ operationId, generation: ticket.generation });
        const archivePath = join(dir, 'retired-rounds', id);
        const prior = await read(archivePath + '.json');
        const pending = await read(join(dir, 'pending.json'));
        const failed = await read(join(dir, 'failed.json'));
        const target = [pending, failed?.phase === 'recovered_completed_tools' ? failed : null]
          .find((value) => value?.id === operationId && generation(value) === ticket.generation);
        const committed = await read(archivePath + '.commit.json');
        if (committed) {
          if (!prior || digest(prior) !== committed.archiveDigest)
            throw new StateError('storage_recovery_required', 'The committed legacy archive could not be verified. Preserve its records.');
          if (evidence?.operatorConfirmed !== true || evidence?.writerRetired !== true ||
              prior.sourceDigest !== evidence?.sourceDigest || !Array.isArray(evidence?.calls) ||
              digest(prior.calls.map(({ id, input, result }) => ({ id, input, result }))) !== digest(retirementCalls(evidence.calls)))
            throw new StateError('recovery_conflict', 'The committed retirement evidence changed.');
          if (target && pending === target) await unlink(join(dir, 'pending.json'));
          return { action, nativeOutcome: 'unknown', operationId, generation: ticket.generation };
        }
        if (!target) throw new StateError('recovery_conflict', 'The inspected legacy operation changed.');
        if (target.schemaVersion === 2 || target.owner || target.configurationRef)
          throw new StateError('recovery_evidence_missing', 'This intervention is only for legacy records without a writer or configuration.');
        const calls = evidence?.calls;
        const expected = target.tools ?? [];
        if (evidence?.operatorConfirmed !== true || evidence?.writerRetired !== true ||
            !/^[a-f0-9]{64}$/.test(evidence?.sourceDigest ?? '') || !Array.isArray(calls) ||
            !Array.isArray(expected) || new Set(expected).size !== expected.length ||
            calls.length !== expected.length || new Set(calls.map((c) => c.id)).size !== calls.length ||
            !expected.every((callId) => calls.some((c) => c.id === callId && typeof c.name === 'string' &&
              c.name && c.args && typeof c.args === 'object' && c.result && Array.isArray(c.result.content))))
          throw new StateError('recovery_evidence_missing', 'Explicit retirement evidence and every original tool result are required.');
        await checkResults(dir, retirementCalls(calls).map((c) => c.result), calls);
        const oldCheckpoint = await read(join(dir, 'complete.json'));
        const archive = prior ?? { schemaVersion: 1, nativeOutcome: 'unknown', nativeAcknowledgedAt: null,
          operationDigest: digest(target), original: target, sourceDigest: evidence.sourceDigest,
          checkpoint: oldCheckpoint, checkpointDigest: oldCheckpoint ? digest(oldCheckpoint) : null,
          contextEvidence: evidence.contextEvidence ?? null,
          retiredAt: now(), jobIds: Array.isArray(evidence.jobIds) ? evidence.jobIds : [],
          calls: retirementCalls(calls).map((c) => ({ ...c,
            inputDigest: digest(c.input), resultDigest: digest(c.result) })) };
        if (archive.operationDigest !== digest(target) || archive.sourceDigest !== evidence.sourceDigest ||
            digest(archive.calls.map((c) => ({ id: c.id, input: c.input, result: c.result }))) !==
            digest(retirementCalls(calls)))
          throw new StateError('recovery_conflict', 'The retirement evidence changed during recovery.');
        await mkdir(join(dir, 'retired-rounds'), { recursive: true, mode: 0o700 });
        if (!prior) await createFile(archivePath + '.json', archive);
        await fault({ point: 'retirement_after_archive', operationId });
        await replace(archivePath + '.commit.json', { archiveDigest: digest(archive) });
        await fault({ point: 'retirement_after_commit', operationId });
        if (pending === target) await unlink(join(dir, 'pending.json'));
        return { action, nativeOutcome: 'unknown', operationId, generation: ticket.generation };
      });
      if (!(await read(join(dir, 'pending.json'))) && !(await read(join(dir, 'complete.json'))))
        throw new StateError('recovery_conflict', 'The inspected operation no longer exists.');
      return withWriter(dir, async () => {
        const pending = await read(join(dir, 'pending.json')),
          complete = await read(join(dir, 'complete.json'));
        const target = pending ?? (action === 'replay-completed' ? complete : null),
          targetId = pending?.id ?? complete?.operationId;
        if (
          !target ||
          operationId !== targetId ||
          (expectedGeneration ?? providedGeneration) !== generation(target)
        )
          throw new StateError(
            'recovery_conflict',
            'The inspected operation or generation changed.'
          );
        if (action === 'replay-completed') {
          if (!usableCheckpoint(complete, pending, await read(join(dir, 'failed.json')),
              await read(join(dir, 'cancelled.json')), await listRetired(dir, false)))
            throw new StateError('recovery_evidence_missing', 'This checkpoint is outside the current recovery boundary.');
          if (!complete?.responseRef)
            throw new StateError('recovery_evidence_missing', 'No confirmed output is recorded.');
          return { action, response: await read(blobPath(dir, 'responses', complete.responseRef)) };
        }
        if (pending.owner && !pending.owner.released && alive(pending.owner.pid) !== false)
          throw new StateError(
            'native_session_busy',
            'The native generation still has a live writer.'
          );
        if (action === 'cancel-prepared') {
          if (
            pending.schemaVersion === 2 &&
            pending.owner &&
            beforeTools(pending) &&
            !pending.submission?.attemptedAt
          ) {
            await replace(join(dir, 'cancelled.json'), {
              ...pending,
              phase: 'cancelled_before_tools',
              settledAt: now(),
              reason: 'no_dispatch_attempt_record',
              upstreamCancellationAcknowledgedAt: null
            });
            await unlink(join(dir, 'pending.json'));
            return { action, phase: 'confirmed_cancelled_before_tools' };
          }
          throw new StateError(
            'recovery_evidence_missing',
            'The records do not prove this round stayed before its dispatch attempt.'
          );
        }
        if (action === 'settle') {
          const failed = await read(join(dir, 'failed.json'));
          if (
            pending.phase === 'cli_finished' &&
            pending.checkpointCandidate &&
            pending.nativeEvidence?.kind === 'cli_result_success'
          ) {
            const response = await read(
              blobPath(dir, 'responses', pending.checkpointCandidate.responseRef)
            );
            if (!response)
              throw new StateError(
                'recovery_evidence_missing',
                'The recorded native output is missing.'
              );
            await replace(join(dir, 'complete.json'), pending.checkpointCandidate);
            await unlink(join(dir, 'pending.json'));
            return { action, phase: 'completed' };
          }
          if (failed && same(pending, failed) && beforeTools(pending)) {
            await unlink(join(dir, 'pending.json'));
            return { action, phase: 'failed' };
          }
          if (beforeTools(pending) && pending.nativeEvidence?.kind === 'cli_result_error') {
            await replace(join(dir, 'failed.json'), {
              ...pending,
              phase: 'failed_before_tools',
              errorCode: pending.nativeEvidence.code,
              nativeEvidence: pending.nativeEvidence
            });
            await unlink(join(dir, 'pending.json'));
            return { action, phase: 'failed' };
          }
        }
        if (action === 'use-recorded-results') {
          if (!pending.owner)
            throw new StateError(
              'legacy_owner_unverified',
              'The legacy writer identity is missing; do not replace it without verified retirement.'
            );
          const saved = results ? [] : await listReceipts(dir, true);
          const supplied =
            results ??
            saved
              .filter(
                (r) =>
                  r.operationId === pending.id && r.generation === pending.generation && r.result
              )
              .map((r) => r.result);
          if (!(await recover(dir, pending, supplied, { operator: true, fault })))
            throw new StateError(
              'recovery_evidence_missing',
              'Every outstanding tool needs a matching durable result.'
            );
          const receipts = await listReceipts(dir, true);
          const batch = pending.tools.map((id) => receipts.find((r) => r.id === id));
          const replayContext = batch.every((r) => r?.input && r.result)
            ? {
                chat: [
                  {
                    role: 'assistant',
                    content: null,
                    tool_calls: batch.map((r) => ({
                      id: r.id,
                      type: 'function',
                      function: { name: r.input.name, arguments: JSON.stringify(r.input.args) }
                    }))
                  },
                  ...batch.map((r) => ({
                    role: 'tool',
                    tool_call_id: r.id,
                    content: r.result.content,
                    is_error: r.result.isError
                  }))
                ],
                messages: [
                  {
                    role: 'assistant',
                    content: batch.map((r) => ({
                      type: 'tool_use',
                      id: r.id,
                      name: r.input.name,
                      input: r.input.args
                    }))
                  },
                  {
                    role: 'user',
                    content: batch.map((r) => ({
                      type: 'tool_result',
                      tool_use_id: r.id,
                      content: r.result.content,
                      is_error: r.result.isError
                    }))
                  }
                ]
              }
            : null;
          return {
            action,
            phase: 'recovered_completed_tools',
            results: supplied,
            replayContext,
            missingInputIds: batch.filter((r) => !r?.input).map((r) => r?.id ?? null)
          };
        }
        throw new StateError(
          'recovery_evidence_missing',
          'The available records do not prove a safe recovery action.'
        );
      });
    },
    async open(key, { handoffScope } = {}) {
      const dir = location(root, key),
        token = randomUUID(),
        pending = join(dir, 'pending.json'),
        complete = join(dir, 'complete.json'),
        failedPath = join(dir, 'failed.json');
      return withWriter(dir, async () => {
        let inFlight = await read(pending);
        const cancelled = await read(join(dir, 'cancelled.json')),
          failed = await read(failedPath);
        const saved = await read(complete).catch((e) => {
          if (inFlight) return null;
          throw e;
        });
        if (await retirementArchive(dir, inFlight)) { await unlink(pending); inFlight = null; }
        const retired = await listRetired(dir, false);
        const committed =
          inFlight?.phase === 'cli_finished' &&
          saved?.version === 1 &&
          same(inFlight, {
            id: saved.operationId,
            sessionId: saved.sessionId,
            generation: saved.generation
          });
        const terminated =
          failed?.version === 1 &&
          failed.phase === 'failed_before_tools' &&
          beforeTools(inFlight) &&
          same(inFlight, failed);
        const recovered =
          failed?.version === 1 &&
          failed.phase === 'recovered_completed_tools' &&
          inFlight?.phase === 'awaiting_tools' &&
          same(inFlight, failed) &&
          JSON.stringify(inFlight.tools) === JSON.stringify(failed.tools);
        if (committed || terminated || recovered) {
          await unlink(pending);
          inFlight = null;
        }
        const checkpoint = usableCheckpoint(saved, inFlight, failed, cancelled, retired);
        let retiredHandle = false;
        async function owned(operation, { cleanup = false } = {}) {
          if (retiredHandle && !cleanup)
            throw new StateError('stale_generation', 'This storage handle was retired.');
          const current = await read(pending);
          if (!same(current, operation))
            throw new StateError('stale_generation', 'The round no longer owns the chat state.');
          if (!current.owner)
            throw new StateError(
              'legacy_owner_unverified',
              'The legacy writer identity is missing. Inspect and retire the old runtime before migration.'
            );
          if (current.owner.token !== token)
            throw new StateError('stale_generation', 'Another writer owns this round.');
          if (current.owner?.released && !cleanup)
            throw new StateError('stale_generation', 'This native generation was retired.');
          return current;
        }
        const recovery =
          failed?.phase === 'recovered_completed_tools' && !(await retirementArchive(dir, failed)) &&
          !failed.tools?.every((id) => saved?.receipts?.includes(id))
            ? failed
            : null;
        return {
          dir,
          inFlight,
          checkpoint,
          recovery,
          getConfiguration: (operation) => configuration(dir, operation),
          saveConfiguration: (operation, snapshot) =>
            withWriter(dir, async () => {
              await owned(operation);
              const value = Object.fromEntries(
                snapshotFields.map((k) => [k, snapshot[k] ?? (k === 'maxTokens' ? null : '')])
              );
              return putBlob(dir, 'configurations', value);
            }),
          reserve: (operation) =>
            withWriter(dir, async () => {
              if (!transitions[operation.phase])
                throw new StateError('invalid_round_transition', 'Unknown initial round phase.');
              operation.generation = randomUUID();
              operation.chatKey = key;
              operation.schemaVersion = 2;
              operation.owner = { pid: process.pid, token, released: false };
              await createFile(pending, operation);
            }),
          record: (operation) =>
            withWriter(dir, async () => {
              const current = await owned(operation);
              if (!transitions[current.phase]?.has(operation.phase))
                throw new StateError(
                  'invalid_round_transition',
                  'The round transition is not allowed.'
                );
              if (
                current.configurationRef &&
                current.configurationRef !== operation.configurationRef
              )
                throw new StateError(
                  'round_configuration_conflict',
                  'The original private configuration reference cannot change.'
                );
              if (
                current.configuration &&
                digest(current.configuration) !== digest(operation.configuration)
              )
                throw new StateError(
                  'round_configuration_conflict',
                  'An active round configuration cannot change.'
                );
              await fault({ point: 'before_pending_replace', operationId: operation.id });
              await replace(pending, operation);
            }),
          release: (operation) =>
            withWriter(dir, async () => {
              const current = await read(pending);
              if (operation && !same(current, operation)) return false;
              if (current?.owner && current.owner.token !== token) return false;
              await unlink(pending);
              return true;
            }),
          retire: (operation, reason = 'bridge_closed') => {
            retiredHandle = true;
            return withWriter(dir, async () => {
              const current = await read(pending);
              if (!same(current, operation) || current.owner?.token !== token) return false;
              await replace(pending, {
                ...current,
                owner: { ...current.owner, released: true },
                interruption: {
                  cause: reason,
                  observedAt: now(),
                  upstreamCancellationAcknowledgedAt: null
                },
                ...(operation.nativeEvidence ? { nativeEvidence: operation.nativeEvidence } : {})
              });
              return true;
            });
          },
          cancel: (operation) =>
            withWriter(dir, async () => {
              let current;
              try {
                current = await owned(operation, { cleanup: true });
              } catch (e) {
                if (e.code === 'stale_generation') return false;
                throw e;
              }
              if (!beforeTools(current)) return false;
              await replace(join(dir, 'cancelled.json'), {
                ...current,
                phase: 'cancelled_before_tools',
                settledAt: now(),
                upstreamCancellationAcknowledgedAt: null
              });
              await unlink(pending);
              return true;
            }),
          fail: (operation, errorCode) =>
            withWriter(dir, async () => {
              let current;
              try {
                current = await owned(operation, { cleanup: true });
              } catch (e) {
                if (e.code === 'stale_generation') return false;
                throw e;
              }
              if (!beforeTools(current)) return false;
              await replace(failedPath, {
                ...current,
                phase: 'failed_before_tools',
                errorCode,
                settledAt: now(),
                nativeEvidence: operation.nativeEvidence ?? null
              });
              await unlink(pending);
              return true;
            }),
          recoverTools: (operation, results) =>
            withWriter(dir, () => recover(dir, operation, results, { token, fault })),
          historical: (operation, results) =>
            withWriter(dir, async () => {
              await owned(operation);
              await mkdir(join(dir, 'history-receipts'), { recursive: true, mode: 0o700 });
              await mkdir(join(dir, 'results'), { recursive: true, mode: 0o700 });
              for (const value of results) {
                const result = resultValue(value),
                  hash = digest(result),
                  path = join(dir, 'history-receipts', digest(value.id) + '.json'),
                  prior = await read(path);
                if (prior && prior.resultDigest !== hash)
                  throw new StateError('tool_result_conflict', 'The historical result changed.');
                await putBlob(dir, 'results', result);
                if (!prior)
                  await replace(path, {
                    schemaVersion: 2,
                    chatKey: operation.chatKey,
                    kind: 'historical',
                    id: value.id,
                    resultDigest: hash,
                    observedAt: now(),
                    nativeAcknowledgedAt: null
                  });
              }
            }),
          offer: (operation, calls) =>
            withWriter(dir, async () => {
              await owned(operation);
              await mkdir(join(dir, 'receipts'), { recursive: true, mode: 0o700 });
              for (const c of calls) {
                const path = receiptFile(dir, c.id);
                if (await read(path))
                  throw new StateError('tool_result_conflict', 'The tool ID was already offered.');
                await replace(path, {
                  schemaVersion: 2,
                  chatKey: operation.chatKey,
                  input: { name: c.name, args: c.args },
                  id: c.id,
                  operationId: operation.id,
                  generation: operation.generation,
                  sessionId: operation.sessionId,
                  inputDigest: digest({ name: c.name, args: c.args }),
                  resultDigest: null,
                  offeredAt: now(),
                  recordedAt: null,
                  forwardedAt: null,
                  nativeAcknowledgedAt: null
                });
              }
              await transfers.claim(handoffScope, key, operation, calls);
            }),
          acceptResults: (operation, results) =>
            withWriter(dir, async () => {
              await owned(operation);
              const accepted = await accept(dir, operation, results);
              await transfers.record(handoffScope, key, operation, results);
              return accepted;
            }),
          quotaHandoff: (operation) =>
            withWriter(dir, async () => {
              const current = await owned(operation);
              const receipts = await listReceipts(dir, false);
              if (
                (current.tools ?? []).some((id) => !receipts.find((r) => r.id === id)?.resultDigest)
              )
                return false;
              const ids = new Set([
                ...(operation.receipts ?? []),
                ...(operation.historicalReceipts ?? [])
              ]);
              const known = receipts.filter((r) => ids.has(r.id) && r.resultDigest);
              for (const receipt of known) {
                const value = await read(blobPath(dir, 'results', receipt.resultDigest));
                if (!value || digest(value) !== receipt.resultDigest)
                  throw new StateError(
                    'recovery_evidence_missing',
                    'A handoff needs an intact recorded result payload.'
                  );
              }
              await transfers.authorizeQuota(handoffScope, key, operation, known);
              return true;
            }),
          forwarded: (operation, id, contextDigest) =>
            withWriter(dir, async () => {
              await owned(operation);
              const path = receiptFile(dir, id),
                r = await read(path);
              if (!r?.resultDigest)
                throw new StateError(
                  'recovery_evidence_missing',
                  'The result was not durably recorded.'
                );
              await replace(path, {
                ...r,
                forwardedAt: r.forwardedAt ?? now(),
                forwardedContextDigest: contextDigest ?? null
              });
            }),
          response: (operation, value) =>
            withWriter(dir, async () => {
              await owned(operation);
              return putBlob(dir, 'responses', value);
            }),
          finish: (state) =>
            withWriter(dir, async () => {
              await owned({
                id: state.operationId,
                sessionId: state.sessionId,
                generation: state.generation
              });
              await replace(complete, state);
              await unlink(pending);
            })
        };
      });
    }
  };
}

async function accept(dir, operation, results, { legacy = false } = {}) {
  if (
    !Array.isArray(results) ||
    !results.length ||
    new Set(results.map((r) => r?.id)).size !== results.length
  )
    throw new StateError('tool_result_mismatch', 'A unique nonempty result batch is required.');
  const plans = [];
  for (const value of results) {
    if (!value || typeof value.id !== 'string' || !Array.isArray(value.content))
      throw new StateError('recovery_evidence_missing', 'A complete tool result is required.');
    const result = resultValue(value),
      hash = digest(result);
    let receipt = await read(receiptFile(dir, result.id));
    if (!receipt && legacy)
      receipt = {
        schemaVersion: 2,
        chatKey: operation.chatKey,
        id: result.id,
        operationId: operation.id,
        generation: operation.generation,
        sessionId: operation.sessionId,
        inputDigest: null,
        offeredAt: null,
        nativeAcknowledgedAt: null
      };
    if (
      !receipt ||
      receipt.operationId !== operation.id ||
      receipt.generation !== operation.generation ||
      receipt.chatKey !== operation.chatKey
    )
      throw new StateError('tool_result_mismatch', 'The result does not belong to this round.');
    if (receipt.resultDigest && receipt.resultDigest !== hash)
      throw new StateError('tool_result_conflict', 'The tool ID has a different recorded result.');
    plans.push({ result, hash, receipt, path: receiptFile(dir, result.id) });
  }
  await mkdir(join(dir, 'results'), { recursive: true, mode: 0o700 });
  await mkdir(join(dir, 'receipts'), { recursive: true, mode: 0o700 });
  for (const plan of plans) {
    if (plan.receipt.resultDigest) {
      const prior = await read(blobPath(dir, 'results', plan.hash));
      if (prior && digest(prior) !== plan.hash)
        throw new StateError(
          'storage_recovery_required',
          'The recorded result payload is corrupt. Preserve it for inspection.'
        );
    }
    await putBlob(dir, 'results', plan.result);
    await replace(plan.path, {
      ...plan.receipt,
      resultDigest: plan.hash,
      recordedAt: plan.receipt.recordedAt ?? now(),
      forwardedAt: plan.receipt.forwardedAt ?? null
    });
  }
  return plans.map((p) => ({ ...p.result, newlyRecorded: !p.receipt.resultDigest }));
}
async function recover(
  dir,
  operation,
  results,
  { token, operator = false, fault = async () => {} } = {}
) {
  const current = await read(join(dir, 'pending.json')),
    ids = results.map((r) => r?.id),
    unique = new Set(ids);
  if (
    !same(current, operation) ||
    !['awaiting_tools', ...(operator ? ['tool_results_received'] : [])].includes(current.phase) ||
    !Array.isArray(current.tools) ||
    !ids.length ||
    current.tools.length !== ids.length ||
    unique.size !== ids.length ||
    new Set(current.tools).size !== ids.length ||
    !current.tools.every((id) => unique.has(id))
  )
    return false;
  if (
    current.owner &&
    current.owner.token !== token &&
    !current.owner.released &&
    alive(current.owner.pid) !== false
  )
    return false;
  if (!current.owner && !operator) return false;
  await accept(dir, current, results, { legacy: true });
  await fault({ point: 'recovery_after_result_recorded', operationId: current.id });
  await replace(join(dir, 'failed.json'), {
    ...current,
    phase: 'recovered_completed_tools',
    errorCode: 'caller_confirmed_results'
  });
  await unlink(join(dir, 'pending.json'));
  return true;
}
