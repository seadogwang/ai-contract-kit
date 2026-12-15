// SQL 函数分类表（纯数据）。归类按函数名小写精确匹配，不在表内的记为 unknown 待人工归类。

export const TYPE_NAMES = new Set([
  'numeric', 'decimal', 'varchar', 'character', 'char', 'bpchar', 'text', 'int', 'integer', 'int2', 'int4', 'int8',
  'smallint', 'bigint', 'float', 'double', 'real', 'money', 'bit', 'boolean', 'bool', 'timestamp', 'timestamptz',
  'time', 'timetz', 'interval', 'date', 'json', 'jsonb', 'uuid', 'xml', 'cidr', 'inet', 'macaddr', 'macaddr8', 'bytea',
  'name', 'oid', 'serial', 'bigserial', 'smallserial', 'enum', 'set', 'binary', 'varbinary', 'nchar', 'nvarchar',
  'tinyblob', 'mediumblob', 'longblob', 'blob', 'tinytext', 'mediumtext', 'longtext', 'tsvector', 'tsquery',
  'varying', 'array', 'precision', 'unsigned', 'signed', 'zerofill',
]);
// MySQL 里同时是函数名的类型名（DATE(x)/TIME(x)/TIMESTAMP(x)），非 MySQL 方言时仍按类型名跳过。
export const MYSQL_FN_TYPES = new Set(['date', 'time', 'timestamp', 'year']);
// 仅 MySQL 方言的类型名（PG 不认识）。
export const MYSQL_ONLY_TYPES = new Set(['tinyint', 'mediumint', 'datetime', 'longblob', 'mediumtext', 'tinytext',
  'nvarchar', 'nchar', 'varbinary', 'tinyblob', 'mediumblob', 'national', 'json', 'enum', 'set', 'bool']);

// 后面可以跟左括号但不是函数调用的关键字。
export const NOT_FUNC_KEYWORDS = new Set([
  'in', 'values', 'exists', 'on', 'using', 'and', 'or', 'not', 'where', 'select', 'from', 'when', 'then', 'else', 'case',
  'as', 'by', 'group', 'order', 'partition', 'having', 'with', 'check', 'default', 'unique', 'primary', 'foreign',
  'references', 'constraint', 'index', 'table', 'insert', 'update', 'delete', 'into', 'set', 'join', 'left', 'right',
  'inner', 'outer', 'full', 'cross', 'natural', 'union', 'except', 'intersect', 'distinct', 'all', 'any', 'some', 'is',
  'like', 'ilike', 'similar', 'to', 'between', 'return', 'returning', 'create', 'alter', 'drop', 'add', 'column', 'key',
  'if', 'foreach', 'for', 'while', 'loop', 'do', 'begin', 'perform', 'execute', 'over', 'filter', 'within', 'window',
  'null', 'true', 'false', 'asc', 'desc', 'nulls', 'first', 'last', 'limit', 'offset', 'fetch', 'next', 'row', 'rows',
  'only', 'lateral', 'leading', 'trailing', 'both', 'collate', 'of', 'escape', 'at', 'zone', 'end', 'declare', 'raise',
  'exception', 'open', 'close', 'move', 'call', 'prepare', 'deallocate', 'explain', 'analyze', 'vacuum', 'grant',
  'revoke', 'comment', 'lock', 'commit', 'rollback', 'savepoint', 'release', 'deferrable', 'initially',
  'generated', 'always', 'identity', 'stored', 'virtual', 'exclude', 'trigger', 'view', 'materialized', 'sequence',
  'schema', 'role', 'type', 'domain', 'aggregate', 'operator', 'cast', 'extension', 'policy', 'rule',
  'publication', 'subscription', 'server', 'temporary', 'temp', 'unlogged', 'concurrently', 'cascade',
  'restrict', 'rename', 'owner', 'inherits', 'attach', 'detach', 'version', 'share', 'exclusive', 'mode', 'nowait',
  'skip', 'locked', 'no', 'action', 'match', 'simple', 'immediate', 'conflict', 'nothing', 'tablesample', 'buffers',
  'binary', 'freeze', 'before', 'after', 'instead', 'each', 'statement', 'transition', 'security',
  'invoker', 'definer', 'parallel', 'safe', 'unsafe', 'restricted', 'leakproof', 'immutable', 'stable', 'volatile',
  'cost', 'supported', 'handler', 'valid', 'validate', 'without', 'cluster', 'plain', 'main', 'auxiliary', 'external',
  'local', 'global', 'session', 'authorization', 'login', 'inherit', 'connection', 'also', 'signal',
  'resignal', 'elseif', 'until', 'array', 'collation', 'language', 'returns', 'tablespace', 'engine', 'unsigned',
  'zerofill', 'auto_increment', 'duplicate', 'signed', 'precision', 'varying', 'binary', 'ascii', 'unicode',
]);

// 无括号取值的 SQL 值函数。
export const VALUE_FUNCTIONS = new Set([
  'current_timestamp', 'current_date', 'current_time', 'localtime', 'localtimestamp', 'current_user', 'session_user',
  'current_role', 'current_schema', 'current_catalog', 'utc_timestamp', 'utc_date', 'utc_time',
]);

// DDL 语句里，跟在这些词后面的 ident( 是对象名/类型名而不是函数调用。
export const DDL_OBJECT_HEADS = new Set([
  'on', 'into', 'table', 'view', 'index', 'type', 'domain', 'aggregate', 'collation', 'sequence', 'schema', 'trigger',
  'policy', 'rule', 'operator', 'extension', 'statistics', 'role', 'user', 'tablespace', 'server',
  'publication', 'subscription', 'materialized', 'unlogged', 'temporary', 'temp', 'constraint', 'column', 'references',
  'unique', 'primary', 'foreign', 'key', 'language', 'handler', 'like', 'inherits', 'owner', 'with', 'tables', 'only',
  'comment', 'return', 'returns', 'by', 'function', 'procedure', 'cast', 'if', 'exists', 'name', 'to',
  'from', 'using', 'as', 'definer', 'invoker', 'body',
]);

export const DML_HEADS = new Set(['select', 'insert', 'update', 'delete', 'with', 'merge', 'table', 'values', 'replace']);
export const DDL_HEADS = new Set(['create', 'alter', 'drop', 'comment', 'truncate', 'grant', 'revoke', 'lock', 'rename']);
export const CLAUSE_KEYWORDS = new Set([
  'select', 'from', 'where', 'group', 'having', 'order', 'limit', 'offset', 'fetch', 'returning', 'set', 'values',
  'on', 'when', 'then', 'else', 'join', 'union', 'intersect', 'except', 'with', 'window', 'using', 'into',
]);
export const TABLE_HEADS = new Set(['from', 'join', 'into', 'update', 'table']);

export const FUNC_CATEGORIES = {
  aggregate: [
    'count', 'sum', 'avg', 'min', 'max', 'string_agg', 'array_agg', 'json_agg', 'jsonb_agg', 'json_object_agg',
    'jsonb_object_agg', 'bool_and', 'bool_or', 'every', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop',
    'var_samp', 'bit_and', 'bit_or', 'xmlagg', 'range_agg', 'percentile_cont', 'percentile_disc', 'mode', 'group_concat',
  ],
  window: [
    'row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile', 'lag', 'lead', 'first_value',
    'last_value', 'nth_value',
  ],
  datetime: [
    'now', 'current_timestamp', 'current_date', 'current_time', 'localtime', 'localtimestamp', 'utc_timestamp',
    'date_trunc', 'date_part', 'extract', 'to_char', 'to_date', 'to_timestamp', 'age', 'date_bin', 'make_date',
    'make_interval', 'make_time', 'make_timestamp', 'make_timestamptz', 'justify_days', 'justify_hours',
    'justify_interval', 'clock_timestamp', 'statement_timestamp', 'transaction_timestamp', 'timeofday', 'isfinite',
    'date_add', 'date_sub', 'date_subtract', 'datediff', 'date_format', 'curdate', 'curtime', 'sysdate', 'unix_timestamp',
    'from_unixtime', 'timestampdiff', 'timestampadd', 'dayofweek', 'dayofyear', 'str_to_date', 'time_format', 'weekday',
    'week', 'year', 'quarter', 'month', 'day', 'hour', 'minute', 'second', 'makedate', 'maketime', 'sec_to_time',
    'time_to_sec', 'last_day', 'addtime', 'subtime', 'adddate', 'period_add', 'period_diff', 'to_seconds',
    'date', 'time', 'timestamp', 'utc_time', 'utc_date',
  ],
  string: [
    'upper', 'lower', 'initcap', 'length', 'char_length', 'character_length', 'bit_length', 'octet_length', 'concat',
    'concat_ws', 'substring', 'substr', 'trim', 'btrim', 'ltrim', 'rtrim', 'lpad', 'rpad', 'replace', 'translate',
    'position', 'strpos', 'left', 'right', 'split_part', 'string_to_array', 'regexp_replace', 'regexp_match',
    'regexp_matches', 'regexp_count', 'regexp_like', 'regexp_substr', 'regexp_instr', 'regexp_split_to_array',
    'regexp_split_to_table', 'regexp_escape', 'starts_with', 'encode', 'decode', 'format', 'quote_ident',
    'quote_literal', 'quote_nullable', 'repeat', 'reverse', 'chr', 'ascii', 'md5', 'to_ascii', 'convert', 'convert_from',
    'convert_to', 'normalize', 'strcmp', 'find_in_set', 'field', 'instr', 'locate', 'lcase', 'ucase', 'mid',
    'substring_index', 'space', 'elt', 'to_base64', 'from_base64', 'hex', 'unhex', 'soundex', 'weight_string',
  ],
  json: [
    'row_to_json', 'json_build_object', 'jsonb_build_object', 'json_build_array', 'jsonb_build_array', 'json_object',
    'jsonb_object', 'json_array', 'jsonb_array', 'json_typeof', 'jsonb_typeof', 'json_array_length',
    'jsonb_array_length', 'json_each', 'jsonb_each', 'json_each_text', 'jsonb_each_text', 'json_array_elements',
    'jsonb_array_elements', 'json_array_elements_text', 'jsonb_array_elements_text', 'json_extract_path',
    'jsonb_extract_path', 'json_extract_path_text', 'jsonb_extract_path_text', 'json_object_keys', 'jsonb_object_keys',
    'json_populate_record', 'jsonb_populate_record', 'json_populate_recordset', 'jsonb_populate_recordset',
    'json_to_record', 'jsonb_to_record', 'json_to_recordset', 'jsonb_to_recordset', 'json_set', 'jsonb_set',
    'jsonb_insert', 'json_strip_nulls', 'jsonb_strip_nulls', 'json_pretty', 'jsonb_pretty', 'to_json', 'to_jsonb',
    'json_serialize', 'jsonb_path_exists', 'jsonb_path_match', 'jsonb_path_query', 'jsonb_path_query_array',
    'jsonb_path_query_first', 'json_extract', 'json_unquote', 'json_contains', 'json_length', 'json_keys',
    'json_overlaps', 'json_merge_patch', 'json_merge_preserve', 'json_search', 'json_value', 'json_query', 'json_table',
    'json_insert', 'json_replace', 'json_remove', 'json_type', 'json_valid', 'json_quote', 'json_depth', 'json_copy',
    'jsonb_path_query_tz', 'jsonb_path_exists_tz', 'jsonb_path_query_array_tz', 'jsonb_path_query_first_tz',
    'json_array_append', 'json_contains_path', 'json_array_insert', 'json_member_of', 'json_overlaps',
  ],
  numeric: [
    'abs', 'ceil', 'ceiling', 'floor', 'mod', 'round', 'trunc', 'div', 'power', 'pow', 'sqrt', 'cbrt', 'exp', 'ln',
    'log', 'sign', 'width', 'degrees', 'radians', 'pi', 'random', 'rand', 'setseed', 'gcd', 'lcm', 'factorial',
    'to_number', 'truncate', 'atan2', 'sin', 'cos', 'tan', 'cot', 'asin', 'acos', 'atan', 'bit_count', 'crc32',
  ],
  conditional: ['coalesce', 'nullif', 'greatest', 'least', 'ifnull', 'if', 'isnull'],
  crypto: [
    'digest', 'hmac', 'crypt', 'gen_salt', 'pgp_sym_encrypt', 'pgp_sym_decrypt', 'pgp_pub_encrypt', 'pgp_pub_decrypt',
    'encrypt', 'decrypt', 'aes_encrypt', 'aes_decrypt', 'sha1', 'sha2', 'password', 'compress', 'uncompress',
  ],
  fulltext: [
    'to_tsvector', 'to_tsquery', 'plainto_tsquery', 'phraseto_tsquery', 'websearch_to_tsquery', 'ts_rank',
    'ts_rank_cd', 'ts_headline', 'setweight', 'tsvector_to_array', 'array_to_tsvector', 'ts_delete', 'ts_filter',
    'ts_rewrite', 'numnode', 'querytree', 'strip', 'get_current_ts_config', 'ts_stat', 'ts_debug',
  ],
  sequence: ['nextval', 'currval', 'setval', 'lastval'],
  array: [
    'unnest', 'generate_series', 'generate_subscripts', 'array_to_string', 'array_length', 'array_lower',
    'array_upper', 'array_dimensions', 'array_dims', 'cardinality', 'array_position', 'array_positions', 'array_append',
    'array_prepend', 'array_cat', 'array_remove', 'array_replace', 'array_fill', 'array_reverse',
  ],
  system: [
    'pg_typeof', 'pg_advisory_lock', 'pg_advisory_xact_lock', 'pg_advisory_unlock', 'pg_advisory_unlock_all',
    'pg_try_advisory_lock', 'pg_try_advisory_xact_lock', 'pg_advisory_lock_shared', 'pg_advisory_xact_lock_shared',
    'pg_try_advisory_lock_shared', 'pg_try_advisory_xact_lock_shared', 'gen_random_uuid', 'uuid_generate_v1',
    'uuid_generate_v4', 'current_setting', 'set_config', 'current_schemas', 'current_database', 'version',
    'txid_current', 'pg_current_xact_id', 'pg_current_xact_id_if_assigned', 'pg_xact_status', 'pg_sleep',
    'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'pg_collation_actual_version',
    'pg_encoding_to_char', 'pg_char_to_encoding', 'pg_postmaster_start_time', 'pg_conf_load_time', 'pg_is_in_recovery',
    'pg_total_relation_size', 'pg_size_pretty', 'pg_database_size', 'pg_table_size', 'pg_indexes_size',
    'pg_relation_size', 'pg_column_size', 'pg_get_expr', 'pg_get_indexdef', 'pg_get_constraintdef',
    'pg_get_functiondef', 'pg_get_viewdef', 'pg_get_userbyid', 'pg_get_serial_sequence', 'to_regclass', 'to_regtype',
    'to_regnamespace', 'to_regproc', 'to_regrole', 'hash_extended', 'pg_input_is_valid', 'pg_indexam_has_property',
    'pg_index_has_property', 'pg_column_has_property', 'has_table_privilege', 'pg_opclass_has_property',
    'pg_options_to_table', 'pg_get_keywords', 'pg_backend_pid', 'pg_wal_lsn_diff', 'pg_current_wal_lsn',
    'pg_walfile_name', 'pg_size_bytes', 'inet_client_addr', 'inet_server_addr', 'inet_server_port', 'pg_blocking_pids',
    'pg_safe_snapshot_blocking_pids', 'pg_export_snapshot', 'pg_create_restore_point', 'database', 'connection_id',
    'found_rows', 'row_count', 'last_insert_id', 'benchmark', 'current_schema', 'current_schemas', 'localtimestamp',
    'localtime', 'current_time', 'current_role', 'session_user', 'current_user', 'current_catalog', 'hashtext',
    'hashtextextended', 'pg_partition_tree', 'pg_partition_ancestors', 'pg_get_triggerdef', 'format_type',
    'jsonb_exists', 'jsonb_exists_any', 'jsonb_exists_all', 'sha256', 'pg_get_partkeydef',
    'pg_get_statisticsobjdef', 'pg_get_function_arguments', 'pg_get_function_result', 'pg_get_ruledef',
    'to_regprocedure', 'to_regoper', 'to_regoperator', 'to_regcollation', 'to_regrole', 'to_regnamespace',
    'has_schema_privilege', 'has_table_privilege', 'has_column_privilege', 'has_any_column_privilege',
    'has_function_privilege', 'pgstatindex', 'pgstatindex', 'current_schema', 'current_setting',
  ],
  conversion: ['cast', 'convert', 'tonumber'],
};

const CATEGORY_OF = new Map();
for (const [cat, names] of Object.entries(FUNC_CATEGORIES)) {
  for (const n of names) if (!CATEGORY_OF.has(n)) CATEGORY_OF.set(n, cat);
}

// 返回 { category, known }；known=false 表示不在任何分类表内（需人工确认是否自定义函数或漏识别）。
export function categorizeFunction(name) {
  const cat = CATEGORY_OF.get(name);
  return cat ? { category: cat, known: true } : { category: 'unknown', known: false };
}
