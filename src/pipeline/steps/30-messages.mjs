// 步骤 30：产出契约文档②《跨仓消息、队列与 Webhook 契约》（02-messages.json + 02-messages.md）。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SNAPSHOT_DIR, OUT_DIR, JAVA_REPOS, ROLES, SCAN_CONFIG, resolveProfilePath } from '../config.mjs';
import { readJson, readText, writeJson, writeText, exists, table, code, uniq, lineStarts, lineOf } from '../lib/util.mjs';
import {
  extractListenersAndInternalEvents,
  extractTopicConfigs,
  extractProducers,
  extractJsonWrites,
  diffProducerConsumerFields,
  methodLineRange,
  extractStringLiteralsInRange,
  mergeFields,
} from '../lib/msg-extract.mjs';

// Optional adapter interface:
//   scan.messages.adapter = "./my-message-adapter.mjs"
//   export default async function buildMessageContracts(ctx) {
//     return { channels, notificationRouting, webhook?, extraMarkdown? };
//   }
// ctx = { javaSnaps, config, helpers: { extractJsonWrites, diffProducerConsumerFields,
//         methodLineRange, extractStringLiteralsInRange, mergeFields } }
// notificationRouting shape: { topic, primary:{label,types}, secondary:{label,types},
//                              skip?:{label,types}, triggers?:{label,types} }
async function loadMessageAdapter(messagesConfig) {
  const adapterPath = messagesConfig.adapter ? resolveProfilePath(messagesConfig.adapter) : null;
  if (!adapterPath) return null;
  const mod = await import(pathToFileURL(adapterPath).href);
  const build = mod.buildMessageContracts || mod.default;
  if (typeof build !== 'function') throw new Error('消息 adapter 必须导出 buildMessageContracts 或 default 函数');
  return build;
}

// 抽出 Webhook 出站契约（信封字段、签名头、重试参数）。完全由 scan.messages.webhook 驱动。
function extractWebhookContract(backendSnap, webhookConfig) {
  if (!webhookConfig || !backendSnap) return null;
  const files = webhookConfig.files || {};
  const envFile = files.envelope ? path.join(backendSnap, files.envelope) : null;
  const sigFile = files.signature ? path.join(backendSnap, files.signature) : null;
  const svcFile = files.service ? path.join(backendSnap, files.service) : null;

  const envelopeFields = envFile && exists(envFile) ? extractJsonWrites(envFile, { receivers: webhookConfig.envelopeReceivers || ['envelope'] }) : [];
  const dataFields = envFile && exists(envFile) ? extractJsonWrites(envFile, { receivers: webhookConfig.dataReceivers || ['data'] }) : [];
  if (envFile && exists(envFile)) {
    const t = readText(envFile);
    const starts = lineStarts(t);
    for (const m of t.matchAll(/copyIfPresent\s*\(\s*payload\s*,\s*data\s*,\s*"([^"]+)"\s*\)/g)) {
      if (!dataFields.some((x) => x.name === m[1])) {
        dataFields.push({ name: m[1], line: lineOf(starts, m.index), via: 'copyIfPresent', inferredType: 'any (可选透传)' });
      }
    }
  }
  const headers = [];
  if (sigFile && exists(sigFile)) {
    const t = readText(sigFile);
    for (const m of t.matchAll(/headers\.put\("([^"]+)",\s*/g)) {
      let i = m.index + m[0].length;
      let depth = 1;
      let inStr = false;
      for (; i < t.length && depth > 0; i++) {
        const ch = t[i];
        if (ch === '"' && t[i - 1] !== '\\') inStr = !inStr;
        else if (!inStr && ch === '(') depth++;
        else if (!inStr && ch === ')') depth--;
      }
      headers.push({ header: m[1], expr: t.slice(m.index + m[0].length, i - 1).trim() });
    }
  }
  const retry = {};
  if (svcFile && exists(svcFile)) {
    const t = readText(svcFile);
    for (const m of t.matchAll(/@Value\("\$\{([^:}]+):([^}]+)\}"\)/g)) retry[m[1]] = m[2];
  }
  return {
    sourceTopic: webhookConfig.sourceTopic || '',
    consumerGroup: webhookConfig.consumerGroup || '',
    enabledProperty: webhookConfig.enabledProperty || '',
    algorithm: webhookConfig.algorithm || '',
    envelopeFields,
    dataFields,
    headers,
    retry,
    securityNotes: Array.isArray(webhookConfig.securityNotes) ? webhookConfig.securityNotes : [],
    files: { envelope: files.envelope || '', signature: files.signature || '', service: files.service || '' },
  };
}

function normalizeRetryPolicy(value) {
  const map = {};
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (entry?.topic) map[entry.topic] = entry.text ?? entry.value ?? '';
    }
  } else if (value && typeof value === 'object') {
    for (const [topic, text] of Object.entries(value)) map[topic] = String(text ?? '');
  }
  return map;
}

function renderRouting(routing) {
  if (!routing?.primary || !routing?.secondary) return [];
  const title = routing.title || '通知类型路由对照';
  const primaryLabel = routing.primary.label || 'primary';
  const secondaryLabel = routing.secondary.label || 'secondary';
  const skip = routing.skip;
  const triggers = routing.triggers;
  const headers = ['类型', primaryLabel, secondaryLabel];
  if (skip) headers.push(skip.label || 'skip');
  if (triggers) headers.push(triggers.label || 'triggers');
  headers.push('说明');
  const primary = new Set(routing.primary.types || []);
  const secondary = new Set(routing.secondary.types || []);
  const skipSet = new Set(skip?.types || []);
  const triggerSet = new Set(triggers?.types || []);
  const types = uniq([...primary, ...secondary, ...skipSet, ...triggerSet]).sort();
  const rows = types.map((type) => {
    const row = [code(type), primary.has(type) ? '是' : '否', secondary.has(type) ? '是' : '否'];
    if (skip) row.push(skipSet.has(type) ? '是' : '否');
    if (triggers) row.push(triggerSet.has(type) ? '是' : '否');
    let note = '';
    if (primary.has(type) && !secondary.has(type) && !skipSet.has(type)) note = '主路由识别但次路由未收录';
    else if (secondary.has(type) && !primary.has(type)) note = '仅次路由识别';
    else if (skipSet.has(type)) note = '显式跳过';
    else if (triggerSet.has(type)) note = '触发映射';
    row.push(note);
    return row;
  });
  return ['', `### ${title}`, '', table(headers, rows)];
}

function renderMarkdown(data, manifest) {
  const { meta, summary, topics, listeners, producers, topicConfigs, outboxes, channels, notificationRouting, webhook, internalEvents, extraMarkdown, notices } = data;
  const messagesConfig = SCAN_CONFIG.messages || {};
  const lines = [];
  const shas = JAVA_REPOS.map((r) => `\`${r}@${manifest?.repos?.[r]?.shortSha || '?'}\``).join(' · ');

  lines.push('# 02 · 跨仓消息、队列与 Webhook 契约');
  lines.push('');
  lines.push(`> 生成时间：${meta.generatedAt} · 快照：${shas}`);
  if (messagesConfig.notes && typeof messagesConfig.notes === 'object') {
    for (const note of Array.isArray(messagesConfig.notes) ? messagesConfig.notes : []) lines.push(`> ${note}`);
  }
  lines.push('');
  for (const notice of notices || []) lines.push(`> ⚠️ ${notice}`);
  if (notices?.length) lines.push('');
  lines.push('## 总览指标');
  lines.push('');
  lines.push(table(
    ['指标', '数量', '说明'],
    [
      ['Kafka Topic', summary.topics, topics.map((t) => t.topic).join(', ') || '未配置'],
      ['@KafkaListener 消费者', summary.listeners, listeners.map((l) => `${l.repo}:${l.className}`).join(' · ')],
      ['Kafka 生产者类', summary.producers, `含 ${producers.filter((p) => p.unwired).length} 个未接线类`],
      ['Outbox 表', summary.outboxes, '详见第 2 节'],
      ['字段对照链路', summary.channels, `共提取 ${summary.totalFields} 个字段；大小写不符 ${summary.caseDiffs} · 必读未发 ${summary.requiredMissing} · 发布未读 ${summary.producedNotRead}`],
      ['进程内 @TransactionalEventListener', summary.internalEvents, `其中无 Outbox 直接发 Kafka：${internalEvents.filter((e) => e.publishesKafka).length} 处`],
    ],
  ));
  lines.push('');

  lines.push('## 1. Kafka Topic 总览');
  lines.push('');
  lines.push(table(
    ['Topic', '生产方', '消费方（消费组）', '分区键', '可靠性', '重试与死信'],
    topics.map((t) => [
      code(t.topic),
      t.producers.length ? t.producers.map((p) => `${p.repo}:${p.className}${p.unwired ? '(未接线)' : ''}`).join('；') : '—',
      t.consumers.length ? t.consumers.map((c) => `${c.repo}:${c.className} (${c.groupIdExpr})`).join('；') : '无（外部消费或运维手工处理）',
      t.partitionKeys.join(' ； ') || '—',
      t.reliabilities.join(' / ') || '—',
      t.retryAndDlq || '—',
    ]),
  ));
  lines.push('');

  lines.push('### 1.1 `@KafkaListener` 消费者配置明细');
  lines.push('');
  lines.push(table(
    ['仓库', '类.方法', 'Topic', 'GroupId 表达式', '并发', 'ACK', '条件装配 / 工厂', '位置'],
    listeners.map((l) => [
      l.repo, code(`${l.className}.${l.method}`), code(l.topic), code(l.groupIdExpr),
      code(l.concurrencyExpr || 'default'), l.manualAck ? 'MANUAL' : 'AUTO',
      [l.conditional, l.containerFactory !== 'kafkaListenerContainerFactory' ? `factory=${l.containerFactory}` : ''].filter(Boolean).join('；') || '默认',
      `${l.file}:${l.line}`,
    ]),
  ));
  lines.push('');

  lines.push('### 1.2 Kafka 生产者清单');
  lines.push('');
  lines.push(table(
    ['仓库', '类', '目标 Topic', '可靠性模式', '分区键', '备注'],
    producers.map((p) => [
      p.repo, code(p.className), p.topics.map(code).join(', '),
      p.reliability === 'after-commit-no-outbox' ? '🟠 after-commit（无 outbox）' : p.reliability,
      code(p.partitionKey),
      p.unwired ? '⚠️ 当前未接线（零调用方）' : p.file,
    ]),
  ));
  lines.push('');

  lines.push('### 1.3 配置文件中的 Topic 与 GroupId 实配（`application*.yml`）');
  lines.push('');
  lines.push(table(
    ['仓库', '配置文件:行', '配置键', '配置值'],
    topicConfigs.map((c) => [c.repo, `${c.file}:${c.line}`, code(c.key), code(c.value)]),
  ));
  lines.push('');

  lines.push(`## 2. Outbox 表清单（${outboxes.length} 张）`);
  lines.push('');
  lines.push(table(
    ['表名', '列数', '主键', '定位与投递链路'],
    outboxes.map((o) => [code(o.table), o.columnCount ?? '?', o.pk?.length ? code(o.pk.join(', ')) : '—', o.role || '']),
  ));
  lines.push('');

  lines.push('## 3. 消息结构与发布 ↔ 订阅字段对照');
  lines.push('');
  const statusBadge = (s) => {
    if (s === 'MATCHED') return '一致';
    if (s.startsWith('CASE_DIFF')) return `🔴 ${s}`;
    if (s === 'READ_REQUIRED_NOT_PRODUCED') return '🔴 消费方必读但发布方未显式写';
    if (s === 'READ_OPTIONAL_NOT_PRODUCED') return '🟡 消费方选读/回退';
    if (s === 'PRODUCED_NOT_READ') return '⚪ 发布但静态未读（透传/动态脚本/日志）';
    if (s === 'EXTERNAL_CONSUMER') return '外部消费';
    return s;
  };
  if (!channels.length) {
    lines.push(messagesConfig.adapter
      ? '已配置消息 adapter，但未返回任何渠道定义。'
      : '渠道字段对照需要配置 scan.messages.adapter；当前仅输出通用的 topic/消费者/生产者信息。');
    lines.push('');
  }
  for (let idx = 0; idx < channels.length; idx++) {
    const ch = channels[idx];
    lines.push(`### 3.${idx + 1} ${ch.title || ch.id || ''}`);
    lines.push('');
    if (ch.topic) lines.push(`- **Topic**：\`${ch.topic}\``);
    if (ch.producerLabel) lines.push(`- **发布方**：${ch.producerLabel}`);
    if (ch.consumerLabel) lines.push(`- **消费方**：${ch.consumerLabel}`);
    if (ch.caseRule) lines.push(`- **大小写口径**：${ch.caseRule}`);
    for (const n of ch.notes || []) lines.push(`- ${n}`);
    lines.push('');
    lines.push(table(
      ['字段名', 'JSON 类型（推断）', '发布方写', '消费方读', '消费必填', '对照状态'],
      (ch.fields || []).map((r) => [
        code(r.field), r.jsonType, r.produced ? `是 (${r.pVia})` : '否',
        r.consumed ? `是 (${r.cVia})` : '否', r.required ? '必填' : '可选',
        statusBadge(r.status),
      ]),
    ));
    lines.push('');
  }

  lines.push(...renderRouting(notificationRouting));
  if (extraMarkdown && typeof extraMarkdown === 'string') {
    lines.push('');
    lines.push(extraMarkdown.trim());
  }

  if (webhook) {
    lines.push('');
    lines.push('## 4. 出站 HTTP Webhook 契约');
    lines.push('');
    if (webhook.sourceTopic) lines.push(`- **上游来源**：消费 \`${webhook.sourceTopic}\`${webhook.consumerGroup ? `（消费组 \`${webhook.consumerGroup}\`）` : ''}${webhook.enabledProperty ? `，开关 \`${webhook.enabledProperty}\`` : ''}`);
    if (webhook.algorithm) lines.push(`- **签名算法**：${webhook.algorithm}`);
    lines.push(`- **重试参数**：${Object.entries(webhook.retry || {}).map(([k, v]) => `\`${k}=${v}\``).join(' · ') || '未从源码提取到'}`);
    for (const note of webhook.securityNotes || []) lines.push(`- ${note}`);
    lines.push('');
    lines.push(`### 4.1 出站请求头（${webhook.headers.length} 个）`);
    lines.push('');
    lines.push(table(['请求头', '构造表达式'], webhook.headers.map((h) => [code(h.header), code(h.expr)])));
    lines.push('');
    lines.push('### 4.2 出站归一信封与 `data` 字段');
    lines.push('');
    const envelopeFile = webhook.files?.envelope ? path.basename(webhook.files.envelope) : 'envelope';
    lines.push(table(
      ['层级', '字段名', '推断类型', '源码行'],
      [
        ...webhook.envelopeFields.map((x) => ['顶层信封', code(x.name), x.inferredType, `${envelopeFile}:${x.line}`]),
        ...webhook.dataFields.map((x) => ['data', code(x.name), x.inferredType, `${envelopeFile}:${x.line}`]),
      ],
    ));
  }

  lines.push('');
  lines.push('## 5. 进程内 `@TransactionalEventListener` 事件（无 Outbox 直发核查）');
  lines.push('');
  lines.push(table(
    ['仓库', '类.方法', '阶段', '参数', '直接发 Kafka（无持久 Outbox）', '位置'],
    internalEvents.map((e) => [
      e.repo, code(`${e.className}.${e.method}`), e.phase, code(e.eventArg),
      e.publishesKafka ? '🟠 是（进程崩溃/发送失败无持久重试）' : '否',
      `${e.file}:${e.line}`,
    ]),
  ));

  return `${lines.join('\n')}\n`;
}

export async function runMessages() {
  const manifest = readJson(path.join(OUT_DIR, 'manifest.json'));
  const dbJson = readJson(path.join(OUT_DIR, '01-database.json'));
  const tableMap = new Map((dbJson?.schema?.tables || []).map((t) => [t.name, t]));
  const javaSnaps = Object.fromEntries(JAVA_REPOS.map((r) => [r, path.join(SNAPSHOT_DIR, r)]));
  const messagesConfig = SCAN_CONFIG.messages || {};
  const notices = [];

  const options = {
    topics: Array.isArray(messagesConfig.topics) ? messagesConfig.topics : [],
    topicMatchers: messagesConfig.topicMatchers || {},
  };
  const { listeners, internalEvents } = extractListenersAndInternalEvents(javaSnaps, options);
  const topicConfigs = extractTopicConfigs(javaSnaps, options);
  const producers = extractProducers(javaSnaps, options);

  let channels = [];
  let notificationRouting = null;
  let extraMarkdown = '';
  let adapterWebhook;
  let adapter = null;
  try {
    adapter = await loadMessageAdapter(messagesConfig);
  } catch (error) {
    notices.push(`消息 adapter 加载失败：${error?.message || String(error)}`);
  }
  if (adapter) {
    try {
      const result = await adapter({
        javaSnaps,
        config: messagesConfig,
        helpers: {
          extractJsonWrites,
          diffProducerConsumerFields,
          methodLineRange,
          extractStringLiteralsInRange,
          mergeFields,
        },
      });
      channels = Array.isArray(result?.channels) ? result.channels : [];
      notificationRouting = result?.notificationRouting || null;
      extraMarkdown = typeof result?.extraMarkdown === 'string' ? result.extraMarkdown : '';
      adapterWebhook = result?.webhook;
    } catch (error) {
      notices.push(`消息 adapter 执行失败：${error?.message || String(error)}`);
    }
  }

  const retryPolicy = normalizeRetryPolicy(messagesConfig.retryPolicy);
  const observedTopics = [
    ...producers.flatMap((p) => p.topics),
    ...listeners.map((l) => l.topic).filter((t) => t && t !== '?'),
  ];
  const topicNames = uniq([...options.topics, ...observedTopics]);
  const topics = topicNames.map((topic) => {
    const ps = producers.filter((p) => p.topics.includes(topic));
    const cs = listeners.filter((l) => l.topic === topic);
    return {
      topic,
      producers: ps,
      consumers: cs,
      partitionKeys: uniq(ps.map((p) => p.partitionKey)),
      reliabilities: uniq(ps.map((p) => p.reliability)),
      retryAndDlq: retryPolicy[topic] || '',
    };
  });

  const configuredOutboxes = Array.isArray(messagesConfig.outboxes) ? messagesConfig.outboxes : [];
  const outboxes = configuredOutboxes.map((item) => {
    const spec = typeof item === 'string' ? { table: item, role: '' } : item || {};
    const t = tableMap.get(spec.table);
    return { ...spec, existsInSchema: !!t, columnCount: t?.columns?.length ?? null, pk: t?.pk || [] };
  });

  const backendRepo = ROLES.backend || null;
  const backendSnap = backendRepo ? path.join(SNAPSHOT_DIR, backendRepo) : null;
  const webhook = adapterWebhook !== undefined
    ? adapterWebhook
    : extractWebhookContract(backendSnap, messagesConfig.webhook);

  const allFields = channels.flatMap((c) => c.fields || []);
  const summary = {
    topics: topics.length,
    listeners: listeners.length,
    producers: producers.length,
    outboxes: outboxes.length,
    channels: channels.length,
    totalFields: allFields.length,
    caseDiffs: allFields.filter((f) => String(f.status || '').startsWith('CASE_DIFF')).length,
    requiredMissing: allFields.filter((f) => f.status === 'READ_REQUIRED_NOT_PRODUCED').length,
    producedNotRead: allFields.filter((f) => f.status === 'PRODUCED_NOT_READ').length,
    internalEvents: internalEvents.length,
  };

  const result = {
    meta: { generatedAt: new Date().toISOString() },
    summary,
    topics,
    listeners,
    producers,
    topicConfigs,
    outboxes,
    channels,
    notificationRouting,
    webhook,
    internalEvents,
    extraMarkdown,
    notices,
  };

  writeJson(path.join(OUT_DIR, '02-messages.json'), result);
  writeText(path.join(OUT_DIR, '02-messages.md'), renderMarkdown(result, manifest));
  return result;
}
