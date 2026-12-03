import { join } from 'node:path';
import { StateError, withWriter } from './state-lock.mjs';

export function createTransfers(root, { read, replace, digest }) {
  const folder = (scope) => {
    if (!/^[a-f0-9]{64}$/.test(scope))
      throw new StateError(
        'invalid_session_key',
        'A provider-scoped chat fingerprint is required.'
      );
    return join(root, 'transfers', scope);
  };
  const path = (scope, id) => join(folder(scope), digest(id) + '.json');
  const same = (record, key, operation) =>
    record?.sourceKey === key &&
    record.operationId === operation.id &&
    record.generation === operation.generation;
  return {
    async claim(scope, key, operation, calls) {
      if (!scope) return;
      return withWriter(folder(scope), async () => {
        for (const call of calls) {
          const target = path(scope, call.id),
            existing = await read(target),
            inputDigest = digest({ name: call.name, args: call.args });
          if (existing && (!same(existing, key, operation) || existing.inputDigest !== inputDigest))
            throw new StateError(
              'tool_input_conflict',
              'The original tool ownership or arguments changed.'
            );
          if (!existing)
            await replace(target, {
              schemaVersion: 1,
              id: call.id,
              sourceKey: key,
              operationId: operation.id,
              generation: operation.generation,
              inputDigest,
              resultDigest: null,
              batchIds: calls.map((c) => c.id),
              handoff: null
            });
        }
      });
    },
    async record(scope, key, operation, results) {
      if (!scope) return;
      return withWriter(folder(scope), async () => {
        const plans = [];
        for (const result of results) {
          const target = path(scope, result.id),
            existing = await read(target),
            resultDigest = digest({
              id: result.id,
              content: result.content,
              isError: result.isError === true
            });
          if (!same(existing, key, operation))
            throw new StateError(
              'tool_result_mismatch',
              'The persistent tool owner does not match.'
            );
          if (existing.resultDigest && existing.resultDigest !== resultDigest)
            throw new StateError('tool_result_conflict', 'The original tool result changed.');
          plans.push({ target, record: { ...existing, resultDigest } });
        }
        for (const plan of plans) await replace(plan.target, plan.record);
      });
    },
    async authorizeQuota(scope, key, operation, receipts) {
      if (!scope || operation.nativeEvidence?.kind !== 'cli_result_error' || operation.nativeEvidence.code !== 'upstream_quota') return;
      return withWriter(folder(scope), async () => {
        for (const receipt of receipts) {
          const target = path(scope, receipt.id),
            existing = await read(target);
          if (
            !existing ||
            existing.sourceKey !== key ||
            existing.operationId !== receipt.operationId ||
            existing.generation !== receipt.generation
          )
            continue;
          if (
            existing.inputDigest !== receipt.inputDigest ||
            (existing.resultDigest && existing.resultDigest !== receipt.resultDigest)
          )
            throw new StateError('tool_result_conflict', 'The recorded handoff result changed.');
          await replace(target, {
            ...existing,
            resultDigest: receipt.resultDigest,
            handoff: {
              kind: 'confirmed_quota_terminal',
              operationId: operation.id,
              generation: operation.generation,
              observedAt: operation.nativeEvidence.observedAt
            }
          });
        }
      });
    },
    async verify(scope, key, results, calls) {
      if (!scope) return;
      const ids = new Set(results.map((r) => r.id));
      for (const result of results) {
        const record = await read(path(scope, result.id));
        if (!record) continue;
        const call = calls.find((c) => c.id === result.id);
        if (call && record.inputDigest !== digest({ name: call.name, args: call.args }))
          throw new StateError('tool_input_conflict', 'The original tool arguments changed.');
        const actual = digest({
          id: result.id,
          content: result.content,
          isError: result.isError === true
        });
        if (record.resultDigest && record.resultDigest !== actual)
          throw new StateError('tool_result_conflict', 'The original tool result changed.');
        if (
          record.sourceKey !== key &&
          (!record.handoff || !record.resultDigest || !record.batchIds.every((id) => ids.has(id)))
        )
          throw new StateError(
            'tool_result_mismatch',
            'The original owner has no confirmed handoff for this complete result batch.'
          );
      }
    }
  };
}
