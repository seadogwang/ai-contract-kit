// 跨表同名字段一致性检查：按列名分组比较类型/长度/精度/可空/默认；
// 金额·比例·时间·编码·标识类差异标红（HIGH），并标注 profile 提供的已确认例外。

const AMOUNT_RATE_RE = /(?:^|_)(amount|fee|price|rate|ratio|points|point|balance|score|multiplier|quota|threshold|budget|spent|paid|debt|shortfall|earned|expired|used|delta|quantity)(?:$|_)/;
const TIME_RE = /(?:_at|_time|_date|_ts|_timestamp|_until|_from)$|^(created_at|updated_at|deleted_at|birthday|effective_from|effective_to|valid_from|valid_until|expires_at|expired_at|occurred_at|as_of|window_start|window_end)$/;
const CODE_STATUS_RE = /(?:_code|_type|_status|_kind|_key|_mode|_scope|_reason|_source|_level|_category|_algorithm|_locale|_channel|_currency)$|^(status|code|kind|type|channel|locale|currency|gender|scope|direction|action|state|category)$/;
const ID_RE = /^id$|_(?:id|no|num|uuid)$/;

export function classifyColumn(name) {
  if (TIME_RE.test(name)) return 'time';
  if (ID_RE.test(name)) return 'id';
  if (CODE_STATUS_RE.test(name)) return 'code-status';
  if (AMOUNT_RATE_RE.test(name)) return 'amount-rate';
  return 'other';
}

function normDefault(d) {
  if (d === null || d === undefined) return '(none)';
  let s = String(d).trim();
  if (/^null$/i.test(s)) return '(none)';
  if (/^IDENTITY$/i.test(s)) return 'IDENTITY';
  s = s.replace(/::(character varying|varchar|text|jsonb|numeric|integer|bigint|smallint|boolean|timestamp without time zone|timestamp with time zone|date)(\([^)]*\))?/gi, '');
  s = s.replace(/^\((.*)\)$/, '$1').trim();
  if (/^now\(\)$/i.test(s) || /^current_timestamp$/i.test(s)) return 'CURRENT_TIMESTAMP';
  if (/^'(-?\d+(?:\.\d+)?)'$/.test(s)) s = s.slice(1, -1);
  return s;
}

export function analyzeColumnConsistency(schema, options = {}) {
  const knownAccepted = options.knownAccepted || {};
  const byName = new Map();
  for (const t of schema.tables) {
    for (const c of t.columns) {
      if (!byName.has(c.name)) byName.set(c.name, []);
      byName.get(c.name).push({
        table: t.name,
        type: c.type,
        base: c.typeInfo?.base || c.type.replace(/\(.*\)/, ''),
        params: (c.typeInfo?.params || []).join(','),
        displayType: c.displayType,
        notNull: c.notNull,
        default: c.default,
        normDefault: normDefault(c.default),
        addedIn: c.addedIn,
      });
    }
  }

  const groups = [];
  for (const [name, list] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    const types = [...new Set(list.map((x) => x.displayType))].sort();
    const canonTypes = [...new Set(list.map((x) => x.type))].sort();
    const bases = [...new Set(list.map((x) => x.base))];
    const nulls = [...new Set(list.map((x) => (x.notNull ? 'NOT NULL' : 'NULL')))];
    const defs = [...new Set(list.map((x) => x.normDefault))].sort();
    const typeDiff = canonTypes.length > 1;
    const familyDiff = typeDiff && bases.length > 1;
    const paramDiff = typeDiff && bases.length === 1;
    const nullDiff = nulls.length > 1;
    const defaultDiff = defs.length > 1;
    if (!typeDiff && !nullDiff && !defaultDiff) continue;

    const category = classifyColumn(name);
    const core = ['amount-rate', 'time', 'code-status', 'id'].includes(category);
    let severity = 'LOW';
    // 高风险：核心列跨类型族/跨时区差异，或金额/比例精度标度不同，或标识/编码列宽不同（可能截断）
    if (familyDiff && core) severity = 'HIGH';
    else if (paramDiff && ['amount-rate', 'code-status', 'id'].includes(category)) severity = 'HIGH';
    else if ((paramDiff && category === 'time') || familyDiff || (paramDiff && !core)) severity = 'MEDIUM';

    // 按类型分桶，方便文档一眼看出每种类型各有几张表
    const byType = new Map();
    for (const x of list) {
      if (!byType.has(x.displayType)) byType.set(x.displayType, []);
      byType.get(x.displayType).push(x.table);
    }

    groups.push({
      column: name,
      category,
      severity,
      tableCount: list.length,
      typeDiff,
      familyDiff,
      paramDiff,
      nullDiff,
      defaultDiff,
      types,
      nulls,
      defaults: defs,
      byType: [...byType.entries()].map(([type, tables]) => ({ type, count: tables.length, tables })).sort((a, b) => b.count - a.count),
      acceptedNote: knownAccepted[name] || '',
      occurrences: list,
    });
  }

  const sevRank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  groups.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || (b.typeDiff - a.typeDiff) || b.tableCount - a.tableCount || a.column.localeCompare(b.column));

  return {
    totalSharedColumns: [...byName.values()].filter((v) => v.length >= 2).length,
    inconsistentGroups: groups.length,
    highCount: groups.filter((g) => g.severity === 'HIGH').length,
    mediumCount: groups.filter((g) => g.severity === 'MEDIUM').length,
    lowCount: groups.filter((g) => g.severity === 'LOW').length,
    groups,
  };
}
