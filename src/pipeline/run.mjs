#!/usr/bin/env node
// 契约文档与规则扫描流水线统一入口。
// 用法：
//   node run.mjs --all [--no-fetch] [--force] [--db container/db[:user]] [--runtime podman|docker]
//   node run.mjs --step snapshot|db|messages|api|enums|lineage|rules|diff
import { runSnapshot } from './steps/10-snapshot.mjs';

const ALL_STEPS = ['snapshot', 'db', 'messages', 'api', 'enums', 'lineage', 'rules', 'diff'];

function parseArgs(argv) {
  const opts = { steps: [], noFetch: false, force: false, runtime: 'podman', db: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') opts.steps.push(...ALL_STEPS);
    else if (a === '--step' && argv[i + 1]) opts.steps.push(...argv[++i].split(',').filter(Boolean));
    else if (a === '--no-fetch') opts.noFetch = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--runtime' && argv[i + 1]) opts.runtime = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.db = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  if (!opts.steps.length && !opts.help) opts.steps.push(...ALL_STEPS);
  opts.steps = [...new Set(opts.steps)];
  return opts;
}

const VALID = new Set(ALL_STEPS);

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`用法: node run.mjs [--all | --step ${ALL_STEPS.join(',')}] [--no-fetch] [--force] [--db container/db[:user]] [--runtime podman|docker]`);
    return;
  }
  for (const s of opts.steps) {
    if (!VALID.has(s)) throw new Error(`未知步骤: ${s}（支持: ${[...VALID].join(', ')}）`);
  }

  for (const step of opts.steps) {
    const t0 = Date.now();
    if (step === 'snapshot') {
      const m = runSnapshot(opts);
      const rows = Object.entries(m.repos).map(([k, v]) =>
        `  ${k.padEnd(20)} ${v.shortSha} ${v.reused ? 'reused' : 'archived'}${v.fetched ? ' fetched' : ''}${v.fetchError ? ' [fetch-err]' : ''}${v.tarWarning ? ' [tar-warn]' : ''}`
      );
      console.log(`[snapshot] ${Date.now() - t0}ms\n${rows.join('\n')}`);
    } else if (step === 'db') {
      const { runDatabase } = await import('./steps/20-database.mjs');
      const r = runDatabase(opts);
      console.log(`[db] ${Date.now() - t0}ms  source=${r.meta.source} tables=${r.summary.tables} cols=${r.summary.columns} fks=${r.summary.foreignKeys} diffs=${r.summary.inconsistentGroups} inferred=${r.summary.inferredRelations}`);
    } else if (step === 'messages') {
      const { runMessages } = await import('./steps/30-messages.mjs');
      const r = await runMessages(opts);
      console.log(`[messages] ${Date.now() - t0}ms  topics=${r.summary.topics} listeners=${r.summary.listeners} producers=${r.summary.producers} outboxes=${r.summary.outboxes} channels=${r.summary.channels} fields=${r.summary.totalFields} caseDiff=${r.summary.caseDiffs} reqMissing=${r.summary.requiredMissing}`);
    } else if (step === 'api') {
      const { runApi } = await import('./steps/50-api.mjs');
      const r = runApi(opts);
      console.log(`[api] ${Date.now() - t0}ms  service=${r.summary.service.endpoints} mgmt=${r.summary.management.endpoints}(ann=${r.reconciliation.managementAnnotationCount}) fields=${r.summary.total.fields} A=${r.summary.total.grades.A}(${r.summary.total.gradePct.A}) B=${r.summary.total.grades.B}(${r.summary.total.gradePct.B}) C=${r.summary.total.grades.C}(${r.summary.total.gradePct.C})`);
    } else if (step === 'enums') {
      const { runEnums } = await import('./steps/40-enums.mjs');
      const r = runEnums(opts);
      console.log(`[enums] ${Date.now() - t0}ms  contract=${r.summary.contractEnums} repoEnums=${r.summary.repoEnums} sets=${r.summary.closedSets} checkDomains=${r.summary.checkDomains} front=${r.summary.frontConstants} hardcodes=${r.summary.hardcodes}`);
    } else if (step === 'lineage') {
      const { runLineage } = await import('./steps/60-lineage.mjs');
      const r = runLineage(opts);
      console.log(`[lineage] ${Date.now() - t0}ms  tables=${r.summary.tables} sqlSites=${r.summary.sqlSites} writes=${r.summary.writeSites} reads=${r.summary.readSites} entries=${r.summary.entries.http}http/${r.summary.entries.mq}mq/${r.summary.entries.scheduled}sched/${r.summary.entries.startup}startup coverage=${r.summary.siteEntryCoverage}`);
    } else if (step === 'rules') {
      const { runRules } = await import('./steps/70-rules.mjs');
      const r = await runRules(opts);
      console.log(`[rules] ${Date.now() - t0}ms  totalRules=${r.summary.totalRules} executed=${r.summary.executedTools}/${r.summary.totalTools} findings=${r.summary.totalFindings} high=${r.summary.bySeverity.HIGH || 0} med=${r.summary.bySeverity.MEDIUM || 0} low=${r.summary.bySeverity.LOW || 0}`);
    } else if (step === 'diff') {
      const { runDiff } = await import('./steps/80-diff.mjs');
      const r = runDiff(opts);
      console.log(`[diff] ${Date.now() - t0}ms  firstRun=${r.firstRun}${r.firstRun ? '' : ` snapshotChanged=${(r.summary.snapshotChanged || []).length} ${r.summary.tables} | ${r.summary.endpoints} | ${r.summary.rules}`}`);
    }
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
