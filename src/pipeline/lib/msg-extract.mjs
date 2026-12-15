// 消息契约静态提取器：从配置的 Java 仓快照自动抽出
//   1) Kafka topic 配置与环境覆盖（application*.yml / helm）
//   2) @KafkaListener 消费者（topic、groupId、concurrency、条件装配、ack/重试/DLQ）
//   3) Kafka 生产者（topic、分区键、可靠性模式、重试）
//   4) 关键消息信封/载荷字段（发布端写字段 ↔ 消费端读字段自动对照，含大小写与缺失差异）
//   5) 进程内 @TransactionalEventListener
import fs from 'node:fs';
import path from 'node:path';
import { exists, walk, readText, lineStarts, lineOf, toPosix, uniq } from './util.mjs';
import { lexJava } from './java-lex.mjs';

function matchClose(toks, open) {
  const pair = { '(': ')', '{': '}', '[': ']' };
  let d = 0;
  for (let i = open; i < toks.length; i++) {
    if (toks[i].k !== 'p') continue;
    if (toks[i].v === toks[open].v) d++;
    else if (toks[i].v === pair[toks[open].v]) { d--; if (d === 0) return i; }
  }
  return -1;
}

// 提取类上的 @KafkaListener、@ConditionalOnProperty、@TransactionalEventListener
export function extractListenersAndInternalEvents(javaRoots, options = {}) {
  const listeners = [];
  const internalEvents = [];
  for (const [repo, root] of Object.entries(javaRoots)) {
    const dir = path.join(root, 'src', 'main', 'java');
    let files = [];
    try { files = walk(dir).filter((f) => f.endsWith('.java')); } catch { continue; }
    for (const abs of files) {
      const text = readText(abs);
      if (!/@KafkaListener|@TransactionalEventListener/.test(text)) continue;
      const rel = toPosix(path.relative(root, abs));
      const starts = lineStarts(text);
      const className = path.basename(rel, '.java');
      const condM = /@ConditionalOnProperty\s*\(([^)]+)\)/.exec(text);
      const conditional = condM ? condM[1].replace(/\s+/g, ' ').trim() : '';

      // @KafkaListener(...)
      for (const m of text.matchAll(/@KafkaListener\s*\(/g)) {
        const line = lineOf(starts, m.index);
        // 找到括号结束
        let d = 0;
        let end = m.index + m[0].length - 1;
        for (let i = end; i < text.length; i++) {
          if (text[i] === '(') d++;
          else if (text[i] === ')') { d--; if (d === 0) { end = i; break; } }
        }
        const attrs = text.slice(m.index + m[0].length, end);
        const pick = (k) => new RegExp(`\\b${k}\\s*=\\s*"([^"]+)"`).exec(attrs)?.[1] || '';
        const after = text.slice(end + 1, end + 260);
        const methM = /\b(?:public|protected|private)?\s*void\s+([A-Za-z_]\w*)\s*\(/.exec(after);
        const topicsExpr = pick('topics');
        const canonicalTopic = resolveCanonicalTopic(topicsExpr, options);
        listeners.push({
          repo, className, method: methM?.[1] || '', file: rel, line,
          id: pick('id'),
          topicsExpr,
          topic: canonicalTopic,
          groupIdExpr: pick('groupId'),
          concurrencyExpr: pick('concurrency'),
          containerFactory: pick('containerFactory') || 'kafkaListenerContainerFactory',
          autoStartupExpr: pick('autoStartup'),
          conditional,
          manualAck: /Acknowledgment/.test(after),
        });
      }

      // @TransactionalEventListener(...)
      for (const m of text.matchAll(/@TransactionalEventListener\s*(?:\(([^)]*)\))?/g)) {
        const line = lineOf(starts, m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 220);
        const methM = /\b(?:public|protected|private)?\s*void\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/.exec(after);
        const phase = /TransactionPhase\.([A-Z_]+)/.exec(m[1] || '')?.[1] || 'AFTER_COMMIT';
        internalEvents.push({
          repo, className, method: methM?.[1] || '', eventArg: (methM?.[2] || '').trim(),
          phase, file: rel, line,
          publishesKafka: /KafkaTemplate|ProducerRecord|KafkaGateway/.test(text),
        });
      }
    }
  }
  return { listeners, internalEvents };
}

function resolveCanonicalTopic(expr, options = {}) {
  const raw = String(expr || '');
  const s = raw.toLowerCase();
  const topics = Array.isArray(options.topics) ? options.topics : [];
  for (const topic of topics) {
    if (s.includes(String(topic).toLowerCase())) return topic;
  }
  for (const [topic, patterns] of Object.entries(options.topicMatchers || {})) {
    for (const pattern of patterns || []) {
      try {
        if (new RegExp(pattern, 'i').test(raw)) return topic;
      } catch { /* ignore invalid profile patterns */ }
    }
  }
  return raw || '?';
}

// 扫配置仓的 application*.yml|yaml，抽出 topic 与 group-id 的实际配置值（跳过密码/凭证行）
export function extractTopicConfigs(javaRoots, options = {}) {
  const configs = [];
  const topicNames = Array.isArray(options.topics) ? options.topics : [];
  for (const [repo, root] of Object.entries(javaRoots)) {
    const resDir = path.join(root, 'src', 'main', 'resources');
    if (!fs.existsSync(resDir)) continue;
    const ymls = fs.readdirSync(resDir).filter((f) => /^application.*\.ya?ml$/i.test(f)).sort();
    for (const f of ymls) {
      const text = readText(path.join(resDir, f));
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (/password|secret|jaas|token|credential/i.test(raw)) continue;
        const m = /^\s*([a-z0-9_-]+)\s*:\s*([^\s#]+)/i.exec(raw);
        if (!m) continue;
        const [, key, val] = m;
        const cleanVal = val.replace(/^['"]|['"]$/g, '');
        if (topicNames.some((topic) => cleanVal.toLowerCase().startsWith(String(topic).toLowerCase()))
          || (/^(group-id|concurrency|source-topic|destination-topic)$/i.test(key) && !cleanVal.startsWith('${'))) {
          configs.push({ repo, file: `src/main/resources/${f}`, line: i + 1, key, value: cleanVal });
        }
      }
    }
  }
  return configs;
}

// 扫 Kafka 生产者类：识别目标 topic、分区键、可靠性模式、是否未接线
export function extractProducers(javaRoots, options = {}) {
  const producers = [];
  const topicNames = Array.isArray(options.topics) ? options.topics : [];
  const topicMatchers = options.topicMatchers || {};
  for (const [repo, root] of Object.entries(javaRoots)) {
    const dir = path.join(root, 'src', 'main', 'java');
    let files = [];
    try { files = walk(dir).filter((f) => f.endsWith('.java')); } catch { continue; }
    for (const abs of files) {
      const text = readText(abs);
      const rel = toPosix(path.relative(root, abs));
      const className = path.basename(rel, '.java');
      const directKafka = /\b(KafkaTemplate|ProducerRecord|KafkaGateway)\b/.test(text);
      const outboxRelay = /(OutboxPublisher|NotificationPublisher|EventPublisher|OutboxScanner|OutboxDispatcher|OutboxWriter)$/.test(className);
      if (!directKafka && !outboxRelay) continue;
      if (/@Configuration\b/.test(text) && !/@Component|@Service/.test(text)) continue;
      if (/Config$|Consumer$|Recoverer$|Controller$|Properties$|Metrics$/.test(className)) continue;

      const topics = new Set();
      for (const topic of topicNames) {
        if (text.toLowerCase().includes(String(topic).toLowerCase())) topics.add(topic);
      }
      for (const [topic, patterns] of Object.entries(topicMatchers)) {
        for (const pattern of patterns || []) {
          try {
            if (new RegExp(pattern).test(text)) topics.add(topic);
          } catch { /* ignore invalid profile patterns */ }
        }
      }
      if (!topics.size) continue;

      let reliability = 'direct-async';
      if (/Outbox|outbox|@Scheduled/.test(className) || /Outbox(?:Writer|Mapper|Publisher|Scanner|Dispatcher)/.test(text)) {
        reliability = 'outbox';
      } else if (/@TransactionalEventListener|TransactionSynchronization/.test(text)) {
        reliability = 'after-commit-no-outbox';
      } else if (/publishAndWait|\.get\s*\(/.test(text)) {
        reliability = 'direct-sync';
      }

      let partitionKey = '（未解析）';
      const partitionKeysExpr = /PartitionKeys\.\w+(?:\([^)]*\))?/.exec(text);
      const concatKey = /([A-Za-z_]\w*)\s*\+\s*":"\s*\+\s*([A-Za-z_]\w*)\s*\+\s*":"\s*\+\s*([A-Za-z_]\w*)/.exec(text);
      if (partitionKeysExpr) partitionKey = partitionKeysExpr[0];
      else if (/row\.kafkaKey\(\)/.test(text)) partitionKey = 'outbox.kafka_key（各写入方决定）';
      else if (/row\.partitionKey\(\)/.test(text)) partitionKey = 'outbox.partition_key';
      else if (concatKey) partitionKey = `${concatKey[1]}:${concatKey[2]}:${concatKey[3]}`;
      else if (/\.send\([^,]+,\s*[A-Za-z_][\w.]*/.test(text)) {
        const sendKey = /\.send\([^,]+,\s*([A-Za-z_][\w.]*)/.exec(text);
        partitionKey = sendKey[1];
      }
      else if (/record\.key\(\)/.test(text)) partitionKey = '原消息 record.key()';
      if (/envelope\.path\("messageId"\)/.test(text)) partitionKey = 'messageId（信封字段）';

      const unwired = /当前未接线|零调用方/.test(text);
      producers.push({
        repo, className, file: rel,
        topics: [...topics].sort(),
        reliability,
        partitionKey,
        unwired,
      });
    }
  }
  return producers.sort((a, b) => a.repo.localeCompare(b.repo) || a.className.localeCompare(b.className));
}

// 从单个 Java 文件抽出 JSON 字段写入集合（.put("k",...) / .set("k",...) / .putNull("k") / record 字段）
export function extractJsonWrites(absPath, opts = {}) {
  const text = readText(absPath);
  const starts = lineStarts(text);
  const { toks, strings } = lexJava(text);
  const byStart = new Map(strings.map((s) => [s.start, s]));
  const fields = new Map(); // fieldName -> { name, line, via, inferredType }
  const add = (name, line, via, inferredType = 'any') => {
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
    if (!fields.has(name)) fields.set(name, { name, line, via, inferredType });
  };

  // 1) Java record components
  if (opts.includeRecords) {
    for (const m of text.matchAll(/\brecord\s+([A-Za-z_]\w*)\s*\(([^)]+)\)/g)) {
      if (opts.recordName && m[1] !== opts.recordName) continue;
      const baseLine = lineOf(starts, m.index);
      for (const part of m[2].split(',')) {
        const pm = /([A-Za-z0-9_<>, ?]+?)\s+([A-Za-z_]\w*)\s*$/.exec(part.trim());
        if (pm) add(pm[2], baseLine, `record ${m[1]}`, javaTypeToJson(pm[1].trim()));
      }
    }
  }

  // 2) .put("k", val) / .set("k", val) / .putNull("k") / .putObject("k") / 三元键 .put(cond ? "a" : "b", val)
  const receivers = opts.receivers ? new Set(opts.receivers) : null;
  let inNestedPutObject = false;
  for (let i = 0; i + 3 < toks.length; i++) {
    if (toks[i].k === 'p' && toks[i].v === ';') { inNestedPutObject = false; continue; }
    if (toks[i].k !== 'p' || toks[i].v !== '.') continue;
    const meth = toks[i + 1];
    if (meth.k !== 'id' || !['put', 'set', 'putNull', 'putObject'].includes(meth.v)) continue;
    if (toks[i + 2].k !== 'p' || toks[i + 2].v !== '(') continue;
    if (inNestedPutObject) continue;
    if (receivers) {
      const prevId = toks[i - 1]?.k === 'id' ? toks[i - 1].v : '';
      if (prevId && !receivers.has(prevId)) continue;
    }
    const close = matchClose(toks, i + 2);
    if (close < 0) continue;
    const line = lineOf(starts, toks[i + 1].start);
    if (opts.lineRange && (line < opts.lineRange[0] || line > opts.lineRange[1])) {
      if (meth.v === 'putObject') inNestedPutObject = true;
      continue;
    }
    const arg0 = toks[i + 3];
    if (meth.v === 'putObject') {
      if (arg0.k === 'str') add(byStart.get(arg0.start)?.value || '', line, '.putObject', 'object');
      inNestedPutObject = true;
      continue;
    }
    // 找第一个顶层逗号位置，把 key 表达式和 value 表达式分开
    let comma = -1;
    let d = 0;
    for (let j = i + 3; j < close; j++) {
      if (toks[j].k === 'p') {
        if ('([{'.includes(toks[j].v)) d++;
        else if (')]}'.includes(toks[j].v)) d--;
        else if (toks[j].v === ',' && d === 0) { comma = j; break; }
      }
    }
    const keyEnd = comma > 0 ? comma : close;
    const valSnippet = comma > 0 ? text.slice(toks[comma + 1]?.start ?? 0, toks[close].start).trim() : '';
    if (arg0.k === 'str' && keyEnd === i + 4) {
      const key = byStart.get(arg0.start)?.value || '';
      add(key, line, `.${meth.v}`, inferTypeFromExpr(key, valSnippet, meth.v === 'putNull'));
    } else {
      // 三元键表达式：.put(expired ? "expiredAt" : "effectiveAt", ...)
      for (let j = i + 3; j < keyEnd; j++) {
        if (toks[j].k === 'str') {
          const key = byStart.get(toks[j].start)?.value || '';
          add(key, line, `.${meth.v}(?:)`, inferTypeFromExpr(key, valSnippet, meth.v === 'putNull'));
        }
      }
    }
  }
  return [...fields.values()];
}

// 从单个 Java 文件抽出 JSON 字段读取集合（.get("k") / .path("k") / .has("k") / text(n,"k") / required(n,"k") / copyIfPresent / putNumber 等）
export function extractJsonReads(absPath, opts = {}) {
  const text = readText(absPath);
  const starts = lineStarts(text);
  const { toks, strings } = lexJava(text);
  const byStart = new Map(strings.map((s) => [s.start, s]));
  const fields = new Map();
  const add = (name, line, via, required = false) => {
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
    const prev = fields.get(name);
    if (!prev) fields.set(name, { name, line, via, required });
    else if (required) prev.required = true;
  };

  const READ_HELPERS = new Set(['get', 'path', 'has', 'hasNonNull', 'text', 'required', 'requiredText', 'textOrNull', 'textOrPayload', 'optionalLong', 'copyIfPresent', 'putText', 'putNumber', 'putDateTimeText', 'putTextAsWritten', 'putIdAndName', 'firstText', 'textAsWritten']);
  for (let i = 0; i + 2 < toks.length; i++) {
    if (toks[i].k !== 'id' || !READ_HELPERS.has(toks[i].v)) continue;
    if (toks[i + 1].k !== 'p' || toks[i + 1].v !== '(') continue;
    const name = toks[i].v;
    const close = matchClose(toks, i + 1);
    if (close < 0) continue;
    const line = lineOf(starts, toks[i].start);
    if (opts.lineRange && (line < opts.lineRange[0] || line > opts.lineRange[1])) continue;
    // 取参数里的字符串字面量
    const argStrs = [];
    for (let j = i + 2; j < close; j++) {
      if (toks[j].k === 'str') argStrs.push(byStart.get(toks[j].start)?.value || '');
    }
    if (!argStrs.length) continue;
    const req = name === 'required' || name === 'requiredText';
    if (name === 'putIdAndName') {
      // putIdAndName(eventData, envelope, type, "groupId", "group_id", "group_name") -> 第 0 个字符串是源字段
      add(argStrs[0], line, name, false);
    } else if (['putText', 'putNumber', 'putDateTimeText', 'putTextAsWritten'].includes(name)) {
      // putNumber(eventData, "field", payload, "sourceField") -> 最后一个字符串是源字段
      add(argStrs[argStrs.length - 1], line, name, false);
    } else if (name === 'firstText') {
      for (const s of argStrs) add(s, line, name, false);
    } else {
      add(argStrs[0], line, name, req);
    }
  }
  return [...fields.values()];
}

function javaTypeToJson(t) {
  if (/^(long|int|Integer|Long|short|Short)$/.test(t)) return 'integer';
  if (/^(BigDecimal|double|Double|float|Float)$/.test(t)) return 'number';
  if (/^(boolean|Boolean)$/.test(t)) return 'boolean';
  if (/^(ObjectNode|JsonNode|Map)/.test(t)) return 'object';
  if (/^(ArrayNode|List|Set)/.test(t)) return 'array';
  return 'string';
}

function inferTypeFromExpr(key, expr, isNull) {
  if (isNull) return 'null';
  if (key === 'payload' || key === 'extraFields' || key === 'data' || /ObjectNode|Map/.test(expr)) return 'object';
  if (key === 'occurredAt' || /toEpochMilli|currentTimeMillis|resolveOccurredAt|Millis|getHour|getDayOfMonth|getValue\(|Version\b|version\b|\bcount\b/i.test(expr)) return 'integer';
  if (/^\d+\.\d+[dfDF]?$/.test(expr) || /Amount|amount|Points|points|Delta|delta|Balance|balance|Ratio|\bratio\b|Freight|freight|decimalValue|abs\(\)/.test(expr)) return 'number';
  if (/Boolean\.|^is[A-Z]|^(true|false)$/.test(key) || /Boolean\.|^(true|false)$/.test(expr)) return 'boolean';
  if (/items|Items|List\.|Array/.test(expr)) return 'array';
  return 'string';
}

// 对比发布字段列表与消费字段列表
export function diffProducerConsumerFields(produced, consumed) {
  const pMap = new Map(produced.map((f) => [f.name, f]));
  const cMap = new Map(consumed.map((f) => [f.name, f]));
  const pLower = new Map(produced.map((f) => [f.name.toLowerCase(), f]));
  const cLower = new Map(consumed.map((f) => [f.name.toLowerCase(), f]));
  const rows = [];
  const allNames = uniq([...pMap.keys(), ...cMap.keys()]);

  for (const name of allNames) {
    const p = pMap.get(name);
    const c = cMap.get(name);
    if (p && c) {
      rows.push({ field: name, produced: true, consumed: true, jsonType: p.inferredType, required: c.required, status: 'MATCHED', pVia: p.via, cVia: c.via });
    } else if (p && !c) {
      const ci = cLower.get(name.toLowerCase());
      rows.push({ field: name, produced: true, consumed: false, jsonType: p.inferredType, required: false, status: ci ? `CASE_DIFF(消费方写 ${ci.name})` : 'PRODUCED_NOT_READ', pVia: p.via, cVia: '' });
    } else if (!p && c) {
      const pi = pLower.get(name.toLowerCase());
      rows.push({ field: name, produced: false, consumed: true, jsonType: '?', required: c.required, status: pi ? `CASE_DIFF(发布方写 ${pi.name})` : (c.required ? 'READ_REQUIRED_NOT_PRODUCED' : 'READ_OPTIONAL_NOT_PRODUCED'), pVia: '', cVia: c.via });
    }
  }
  return rows;
}

// Generic helpers made available to optional message adapters.
export function methodLineRange(absPath, sigRe) {
  if (!exists(absPath)) return null;
  const text = readText(absPath);
  const m = sigRe.exec(text);
  if (!m) return null;
  const brace = text.indexOf('{', m.index);
  if (brace < 0) return null;
  let depth = 0;
  let end = brace;
  for (let i = brace; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  const starts = lineStarts(text);
  return [lineOf(starts, m.index), lineOf(starts, end)];
}

export function extractStringLiteralsInRange(absPath, startRe, endRe) {
  if (!exists(absPath)) return [];
  const text = readText(absPath);
  const sm = startRe.exec(text);
  if (!sm) return [];
  const sub = text.slice(sm.index);
  const em = endRe.exec(sub);
  const block = em ? sub.slice(0, em.index + em[0].length) : sub.slice(0, 2000);
  return uniq([...block.matchAll(/"([A-Z0-9_]+)"/g)].map((x) => x[1]));
}

export function mergeFields(lists) {
  const merged = new Map();
  for (const list of lists) {
    for (const field of list || []) {
      if (!merged.has(field.name)) merged.set(field.name, { ...field });
      else if (field.required) merged.get(field.name).required = true;
    }
  }
  return [...merged.values()];
}
