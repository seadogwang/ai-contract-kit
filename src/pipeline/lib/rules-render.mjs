// Render an optional rule catalog JSON into a human-readable Markdown document.
import { table, code } from './util.mjs';

const MODE_LABEL = {
  discipline: '通用纪律',
  script: '机器自动（脚本）',
  'ai-review': 'AI 读码沿调用链',
  'manual-sql': '人工只读 SQL',
};

function renderRule(rule) {
  const lines = [];
  lines.push(`### ${rule.id} ${rule.title || ''}`.trim());
  if (rule.what) lines.push(`- **查什么**：${rule.what}`);
  if (rule.how) lines.push(`- **怎么查**：${rule.how}`);
  if (rule.violation) lines.push(`- **什么算问题**：${rule.violation}`);
  const mode = MODE_LABEL[rule.mode] || rule.mode;
  const executor = rule.executor ? `（\`${rule.executor}\`）` : '';
  const related = Array.isArray(rule.relatedRules) && rule.relatedRules.length
    ? rule.relatedRules.join(', ')
    : '无';
  lines.push(`- **执行方式**：${mode}${executor} · **默认严重度**：${rule.severity || '未指定'} · **对应规则**：${related}`);
  if (rule.acceptedTradeoffs) lines.push(`- **已接受的取舍**：${rule.acceptedTradeoffs}`);
  lines.push('');
  return lines;
}

export function renderRulesMarkdown(doc) {
  const source = doc || {};
  const rules = Array.isArray(source.rules) ? source.rules : [];
  const lines = [];

  lines.push('# 契约扫描规则目录');
  lines.push('');
  lines.push(`> 版本：\`${source.version || '未指定'}\`${source.source ? ` · 权威来源：\`${source.source}\`` : ''}`);
  lines.push('> 本文档由规则目录 JSON 渲染生成；未配置规则目录时，扫描仍会执行内置机器检查。');
  lines.push('');

  const byMode = {};
  for (const rule of rules) byMode[rule.mode] = (byMode[rule.mode] || 0) + 1;
  const modes = source.modes && typeof source.modes === 'object' ? source.modes : {};
  const modeRows = Object.entries(modes).map(([key, desc]) => [
    MODE_LABEL[key] || key,
    byMode[key] || 0,
    desc,
  ]);
  if (modeRows.length) {
    lines.push('## 总览与执行分工');
    lines.push('');
    lines.push(table(['执行方式', '规则数', '说明'], modeRows));
    lines.push('');
  }

  const severities = source.severities && typeof source.severities === 'object' ? source.severities : {};
  if (Object.keys(severities).length) {
    lines.push('### 严重度口径');
    lines.push('');
    for (const [key, value] of Object.entries(severities)) lines.push(`- **${key}**：${value}`);
    lines.push('');
  }

  const batches = Array.isArray(source.batches) ? source.batches : [];
  if (batches.length) {
    for (const batch of batches) {
      const items = rules.filter((rule) => rule.batch === batch.id);
      lines.push('');
      lines.push(`## ${batch.id} · ${batch.name || ''}（${items.length} 条）`.replace(' · （', '（'));
      lines.push('');
      if (!items.length) {
        lines.push('本批次未配置规则。');
        lines.push('');
        continue;
      }
      lines.push(table(
        ['编号', '规则名', '执行方式', '执行器', '严重度', '对应规则'],
        items.map((rule) => [
          code(rule.id),
          rule.title || '',
          MODE_LABEL[rule.mode] || rule.mode || '',
          rule.executor ? code(rule.executor) : '—',
          rule.severity || '',
          Array.isArray(rule.relatedRules) && rule.relatedRules.length
            ? rule.relatedRules.map(code).join(' ')
            : '—',
        ]),
      ));
      lines.push('');
      for (const rule of items) lines.push(...renderRule(rule));
    }
  } else if (rules.length) {
    lines.push('## 规则清单');
    lines.push('');
    lines.push(table(
      ['编号', '规则名', '执行方式', '执行器', '严重度', '对应规则'],
      rules.map((rule) => [
        code(rule.id),
        rule.title || '',
        MODE_LABEL[rule.mode] || rule.mode || '',
        rule.executor ? code(rule.executor) : '—',
        rule.severity || '',
        Array.isArray(rule.relatedRules) && rule.relatedRules.length
          ? rule.relatedRules.map(code).join(' ')
          : '—',
      ]),
    ));
    lines.push('');
    for (const rule of rules) lines.push(...renderRule(rule));
  } else {
    lines.push('规则目录为空。');
    lines.push('');
  }

  return lines.join('\n');
}
