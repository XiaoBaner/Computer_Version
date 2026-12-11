"""十二类标签 -> 四个工程分组，未知类降权保留，并且不允许落进用户事实库。

单一事实来源是 ``vision/training/labels.v2.json``：每个 label 自带 ``family``。
本模块只做三件事：

1. 校验标签表与策略文件一致（label_version、family 集合、映射完整）；
2. 把模型输出映射成「带 family 的弱线索」；未知 label_id 只降权保留（默认 0.5），
   绝不因为一条未知类就丢弃整包，导致整轮没有视觉输入；
3. 产出物显式标记 volatile / ttl_ms，并拒绝任何写入 memory / facts / profile /
   archive / summary 这类用户事实库的调用。

    python -m vision.training.v2.label_policy validate
    python -m vision.training.v2.label_policy apply --labels-json '[{"label_id":"happiness","score":0.7}]'
    python -m vision.training.v2.label_policy replay

这里没有任何准确率：family 是工程分组，不是心理结论。
"""
import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
TRAINING = ROOT / 'vision' / 'training'
POLICY_PATH = TRAINING / 'label-policy.v1.json'
LABELS_PATH = TRAINING / 'labels.v2.json'
FIXTURE_PATH = HERE / 'fixtures' / 'labels-v2-replay.json'

PAYLOAD_KEYS = {'schema_version', 'policy_version', 'label_version', 'status', 'volatile', 'ttl_ms',
                'labels', 'families', 'unknown', 'dropped', 'counts'}
LABEL_KEYS = {'label_id', 'family', 'score', 'known', 'weight'}


def read_json(path):
    with open(path, encoding='utf-8') as handle:
        return json.load(handle)


def load_policy(path=POLICY_PATH):
    policy = read_json(path)
    for key in ('policy_version', 'label_version', 'families', 'unknown', 'emission', 'privacy'):
        if key not in policy:
            raise ValueError(f'label policy is missing {key}')
    weight = policy['unknown']['weight']
    if not 0 < float(weight) <= 1:
        raise ValueError('unknown.weight must be in (0, 1]')
    return policy


def load_labels(path=LABELS_PATH):
    data = read_json(path)
    if data.get('schema_version') != 2:
        raise ValueError('labels.v2.json must declare schema_version 2')
    table, families = {}, []
    for row in data['families']:
        families.append(row['id'])
    for row in data['labels']:
        label_id, family = row['label_id'], row['family']
        if label_id in table:
            raise ValueError(f'duplicate label_id {label_id}')
        if family not in families:
            raise ValueError(f'label {label_id} points at unknown family {family}')
        table[label_id] = family
    return dict(table=table, families=families, label_version=data['label_version'],
                status=data.get('status'))


def validate(policy, meta):
    problems = []
    if policy['label_version'] != meta['label_version']:
        problems.append(f"label_version mismatch: policy={policy['label_version']} labels={meta['label_version']}")
    if sorted(policy['families']) != sorted(meta['families']):
        problems.append(f"family set mismatch: policy={policy['families']} labels={meta['families']}")
    unknown_family = policy['unknown']['family']
    if unknown_family in meta['families']:
        problems.append(f'unknown family {unknown_family} must not be one of the declared families')
    unused = [f for f in meta['families'] if f not in set(meta['table'].values())]
    if unused:
        problems.append(f'families without labels: {unused}')
    if problems:
        raise ValueError('; '.join(problems))
    return dict(ok=True, labels=len(meta['table']), families=len(meta['families']),
                per_family={f: sum(1 for v in meta['table'].values() if v == f) for f in meta['families']})


def _score(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if number != number:  # NaN
        return None
    return max(0.0, min(1.0, number))


def apply(labels, policy=None, meta=None, sink=None):
    """把一条或多条模型标签映射成带 family 的弱线索。

    同一 ``label_id`` 出现多次时只保留最高分（重复项进 ``dropped``）；超过
    ``max_labels`` 时优先保留已知类，其次按分数。``sink`` 只用于防御：指向
    用户事实库的写入必须在这里失败。
    """
    policy = policy or load_policy()
    meta = meta or load_labels()
    privacy = policy['privacy']
    if sink is not None and str(sink).strip().lower() in {s.lower() for s in privacy['forbidden_sinks']}:
        raise ValueError(f'labels/confidence must not be written to a user fact sink: {sink}')
    emission, unknown = policy['emission'], policy['unknown']
    weight = float(unknown['weight'])
    rows, dropped, seen = [], [], {}
    for item in labels or []:
        label_id = item.get('label_id')
        score = _score(item.get('score'))
        if not isinstance(label_id, str) or not label_id:
            dropped.append(dict(label_id=label_id, reason='invalid_label_id'))
            continue
        if score is None:
            dropped.append(dict(label_id=label_id, reason='invalid_score'))
            continue
        known = label_id in meta['table']
        family = meta['table'].get(label_id, unknown['family'])
        effective = score if known else score * weight
        if effective < emission['min_score']:
            dropped.append(dict(label_id=label_id, reason='below_min_score', score=round(score, 4)))
            continue
        if label_id in seen:
            previous = seen[label_id]
            if round(effective, 4) <= previous['score']:
                dropped.append(dict(label_id=label_id, reason='duplicate_label_id', score=round(effective, 4)))
                continue
            dropped.append(dict(label_id=label_id, reason='duplicate_label_id', score=previous['score']))
            rows.remove(previous)
        row = dict(label_id=label_id, family=family, score=round(effective, 4),
                   known=known, weight=1.0 if known else weight)
        seen[label_id] = row
        rows.append(row)
    if len(rows) > emission['max_labels']:
        # 截断优先保已知类：未知类再高分也不能把已知类挤掉。
        ranked = sorted(rows, key=lambda row: (0 if row['known'] else 1, -row['score'], row['label_id']))
        keep = {id(row) for row in ranked[:emission['max_labels']]}
        for row in ranked[emission['max_labels']:]:
            dropped.append(dict(label_id=row['label_id'], reason='beyond_max_labels'))
        rows = [row for row in rows if id(row) in keep]
    rows.sort(key=lambda row: (-row['score'], row['label_id']))

    families = {name: 0.0 for name in meta['families']}
    families[unknown['family']] = 0.0
    for row in rows:
        families[row['family']] = min(1.0, round(families[row['family']] + row['score'], 4))
    known_top = next((row for row in rows if row['known']), None)
    status = 'ok' if known_top and known_top['score'] >= emission['min_known_score'] else 'uncertain'
    unknown_rows = [row for row in rows if not row['known']]
    return dict(
        schema_version=policy['schema_version'],
        policy_version=policy['policy_version'],
        label_version=meta['label_version'],
        status=status,
        volatile=bool(privacy['volatile']),
        ttl_ms=int(privacy['ttl_ms']),
        labels=rows,
        families=families,
        unknown=dict(count=len(unknown_rows), weight=weight,
                     max=round(max((row['score'] / weight for row in unknown_rows), default=0.0), 4)),
        dropped=dropped,
        counts=dict(input=len(labels or []), kept=len(rows), dropped=len(dropped)),
    )


def validate_payload(payload):
    extra = set(payload) - PAYLOAD_KEYS
    if extra:
        raise ValueError(f'payload has fields outside the contract: {sorted(extra)}')
    for row in payload['labels']:
        extra = set(row) - LABEL_KEYS
        if extra:
            raise ValueError(f'label row has fields outside the contract: {sorted(extra)}')
        if row['family'] not in set(payload['families']):
            raise ValueError(f"label {row['label_id']} has family {row['family']} missing from families block")
    if payload['volatile'] is not True:
        raise ValueError('payload must be volatile')
    if int(payload['ttl_ms']) <= 0:
        raise ValueError('ttl_ms must be positive')
    return True


def _check(result, expect):
    problems = []
    if 'status' in expect and result['status'] != expect['status']:
        problems.append(f"status {result['status']} != {expect['status']}")
    if 'min_labels' in expect and len(result['labels']) < expect['min_labels']:
        problems.append(f"only {len(result['labels'])} labels, need {expect['min_labels']}")
    if 'family' in expect:
        top = result['labels'][0]['family'] if result['labels'] else None
        if top != expect['family']:
            problems.append(f'family {top} != {expect["family"]}')
    if 'unknown_kept' in expect:
        kept = any(not row['known'] for row in result['labels'])
        if kept != bool(expect['unknown_kept']):
            problems.append(f'unknown_kept={kept}')
    return problems


def replay(path=FIXTURE_PATH):
    fixture = read_json(path)
    policy, meta = load_policy(), load_labels()
    validate(policy, meta)
    results, failures = [], []
    for case in fixture['cases']:
        result = apply(case['labels'], policy=policy, meta=meta)
        validate_payload(result)
        problems = _check(result, case.get('expect', {}))
        results.append(dict(case_id=case['case_id'], passed=not problems, problems=problems,
                            status=result['status'],
                            labels=[dict(label_id=row['label_id'], family=row['family'], score=row['score'])
                                    for row in result['labels']]))
        if problems:
            failures.append(dict(case_id=case['case_id'], problems=problems))
    return dict(fixture=fixture.get('fixture_version'), cases=len(results), passed=not failures,
                failures=failures, results=results)


def main():
    parser = argparse.ArgumentParser(description='12 类标签 -> family 映射与未知类降权策略')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('validate', help='校验标签表与策略一致')
    apply_cmd = sub.add_parser('apply', help='对给定标签应用策略')
    apply_cmd.add_argument('--labels-json', required=True)
    replay_cmd = sub.add_parser('replay', help='跑 12 类样例回放')
    replay_cmd.add_argument('--fixture', default=str(FIXTURE_PATH))
    args = parser.parse_args()
    if args.command == 'validate':
        print(json.dumps(validate(load_policy(), load_labels()), ensure_ascii=False))
    elif args.command == 'apply':
        print(json.dumps(apply(json.loads(args.labels_json)), ensure_ascii=False))
    else:
        report = replay(Path(args.fixture))
        print(json.dumps(report, ensure_ascii=False))
        raise SystemExit(0 if report['passed'] else 1)


if __name__ == '__main__':
    main()
