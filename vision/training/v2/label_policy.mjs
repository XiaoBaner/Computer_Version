/**
 * 浏览器侧镜像：12 类 -> 4 个 family，未知类降权保留。
 *
 * 与 `vision/training/v2/label_policy.py` 同一套策略，常量来自
 * `vision/training/label-policy.v1.json`，映射来自 `vision/training/labels.v2.json`。
 * 两边都由测试锁住：Python 在根 `pytest` 里跑，本文件用
 * `node --test vision/training/v2/label_policy.test.mjs` 跑。
 *
 * 规则细节（与 Python 对齐，评审提出后已统一）：
 *   - 同一 label_id 重复出现只保留最高分；
 *   - 超过 max_labels 截断时优先保已知类；
 *   - 同分按 label_id 码点排序（不用 localeCompare，避免区域设置差异）；
 *   - 输出包字段白名单由 validatePayload() 强制。
 *
 * 这里不产出准确率；family 只是工程分组，不是心理结论。
 */
export const PAYLOAD_KEYS = ['schema_version', 'policy_version', 'label_version', 'status', 'volatile',
  'ttl_ms', 'labels', 'families', 'unknown', 'dropped', 'counts'];
export const LABEL_KEYS = ['label_id', 'family', 'score', 'known', 'weight'];

export function labelTableFrom(labelsDoc) {
  const table = {};
  for (const row of labelsDoc.labels) table[row.label_id] = row.family;
  return { table, families: labelsDoc.families.map((family) => family.id), label_version: labelsDoc.label_version };
}

const byScoreThenCodepoint = (a, b) => b.score - a.score
  || (a.label_id < b.label_id ? -1 : a.label_id > b.label_id ? 1 : 0);

export function applyLabelPolicy(labels, { policy, meta, sink = null }) {
  const forbidden = (policy.privacy?.forbidden_sinks ?? []).map((name) => String(name).toLowerCase());
  if (sink !== null && forbidden.includes(String(sink).trim().toLowerCase())) {
    throw new Error(`labels/confidence must not be written to a user fact sink: ${sink}`);
  }
  const weight = Number(policy.unknown.weight);
  const emission = policy.emission;
  const rows = [];
  const dropped = [];
  const seen = new Map();
  for (const item of labels ?? []) {
    const labelId = item?.label_id;
    const score = item?.score;
    if (typeof labelId !== 'string' || !labelId) { dropped.push({ label_id: labelId, reason: 'invalid_label_id' }); continue; }
    if (typeof score !== 'number' || Number.isNaN(score)) { dropped.push({ label_id: labelId, reason: 'invalid_score' }); continue; }
    const clamped = Math.min(1, Math.max(0, score));
    const known = Object.prototype.hasOwnProperty.call(meta.table, labelId);
    const effective = Number((known ? clamped : clamped * weight).toFixed(4));
    if (effective < emission.min_score) { dropped.push({ label_id: labelId, reason: 'below_min_score', score: clamped }); continue; }
    if (seen.has(labelId)) {
      const previous = seen.get(labelId);
      if (effective <= previous.score) { dropped.push({ label_id: labelId, reason: 'duplicate_label_id', score: effective }); continue; }
      dropped.push({ label_id: labelId, reason: 'duplicate_label_id', score: previous.score });
      rows.splice(rows.indexOf(previous), 1);
    }
    const row = { label_id: labelId, family: known ? meta.table[labelId] : policy.unknown.family,
                  score: effective, known, weight: known ? 1 : weight };
    seen.set(labelId, row);
    rows.push(row);
  }
  if (rows.length > emission.max_labels) {
    // 截断优先保已知类：未知类再高分也不能把已知类挤掉。
    const ranked = [...rows].sort((a, b) => (a.known === b.known ? 0 : a.known ? -1 : 1) || byScoreThenCodepoint(a, b));
    const keep = new Set(ranked.slice(0, emission.max_labels));
    for (const row of ranked.slice(emission.max_labels)) dropped.push({ label_id: row.label_id, reason: 'beyond_max_labels' });
    for (let i = rows.length - 1; i >= 0; i -= 1) if (!keep.has(rows[i])) rows.splice(i, 1);
  }
  rows.sort(byScoreThenCodepoint);

  const families = Object.fromEntries([...meta.families, policy.unknown.family].map((name) => [name, 0]));
  for (const row of rows) families[row.family] = Math.min(1, Number((families[row.family] + row.score).toFixed(4)));
  const top = rows.find((row) => row.known);
  const unknownRows = rows.filter((row) => !row.known);
  return {
    schema_version: policy.schema_version,
    policy_version: policy.policy_version,
    label_version: meta.label_version,
    status: top && top.score >= emission.min_known_score ? 'ok' : 'uncertain',
    volatile: policy.privacy.volatile === true,
    ttl_ms: Number(policy.privacy.ttl_ms),
    labels: rows,
    families,
    unknown: { count: unknownRows.length, weight, max: Number(Math.max(0, ...unknownRows.map((row) => row.score / weight)).toFixed(4)) },
    dropped,
    counts: { input: (labels ?? []).length, kept: rows.length, dropped: dropped.length },
  };
}

export function validatePayload(payload) {
  const extra = Object.keys(payload).filter((key) => !PAYLOAD_KEYS.includes(key));
  if (extra.length) throw new Error(`payload has fields outside the contract: ${extra.join(', ')}`);
  for (const row of payload.labels) {
    const rowExtra = Object.keys(row).filter((key) => !LABEL_KEYS.includes(key));
    if (rowExtra.length) throw new Error(`label row has fields outside the contract: ${rowExtra.join(', ')}`);
    if (!(row.family in payload.families)) throw new Error(`label ${row.label_id} has family ${row.family} missing from families block`);
  }
  if (payload.volatile !== true) throw new Error('payload must be volatile');
  if (!(Number(payload.ttl_ms) > 0)) throw new Error('ttl_ms must be positive');
  return true;
}
