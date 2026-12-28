/**
 * raceBattleReportMarkdown — 赛马结果战报的发帖级 Markdown 生成器（纯函数，零平台依赖）。
 *
 * 与 SVG 战报共享同一份 `RaceBattleReportModel`，确保标题编辑、隐私脱敏、隐藏费用、
 * 筛选看点、中英双语切换与图片导出口径 100% 同步，适合直接粘贴到 L站 / 掘金 / 知乎 /
 * Reddit / Show HN / GitHub PR。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  CYBERSLOTS_REPO_URL,
  type RaceBattleReportModel,
} from './raceBattleReport';

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
}

export function buildRaceBattleReportMarkdown(model: RaceBattleReportModel): string {
  const isEn = model.lang === 'en';
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const lines: string[] = [];

  lines.push(`# ${model.title}`);
  lines.push('');

  const metaParts: string[] = [
    `**${model.modeLabel}**`,
    `**${model.verdict.label}**`,
    ...(model.featureTag ? [`\`${model.featureTag.label}\``] : []),
    ...(model.dateLabel ? [model.dateLabel] : []),
  ];
  lines.push(`> ${metaParts.join(' · ')}`);
  if (model.adoptSummary) {
    lines.push(`> ${model.adoptSummary}`);
  }
  lines.push('');

  // 1. 参赛阵容
  if (model.racers.length > 0 || model.supportRoles.length > 0) {
    lines.push(isEn ? '## Lineup' : '## 参赛阵容');
    lines.push('');
    const cols = model.telemetry.costHidden
      ? isEn
        ? ['Role', 'Engine / Model', 'Time', 'Tokens', 'Status']
        : ['角色', '引擎 / 模型', '用时', 'Token', '状态']
      : isEn
        ? ['Role', 'Engine / Model', 'Time', 'Tokens', 'Est. Cost', 'Status']
        : ['角色', '引擎 / 模型', '用时', 'Token', '估算费用', '状态'];
    lines.push(`| ${cols.join(' | ')} |`);
    lines.push(`| ${cols.map(() => '---').join(' | ')} |`);

    for (const r of model.racers) {
      const roleCell = `${S.racerPrefix} ${r.letter}`;
      const modelCell = `${r.engineName} · ${r.modelName}${r.effort ? ` (${r.effort})` : ''}`;
      const statusCell = r.winnerTag ?? '—';
      const row = model.telemetry.costHidden
        ? [roleCell, modelCell, r.durationText ?? '—', r.tokensText ?? '—', statusCell]
        : [roleCell, modelCell, r.durationText ?? '—', r.tokensText ?? '—', r.costText ?? '—', statusCell];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }

    for (const sr of model.supportRoles) {
      const roleCell = sr.detail ? `${sr.roleLabel} · ${sr.detail}` : sr.roleLabel;
      const modelCell = `${sr.engineName} · ${sr.modelName}${sr.effort ? ` (${sr.effort})` : ''}`;
      const row = model.telemetry.costHidden
        ? [roleCell, modelCell, '—', '—', '—']
        : [roleCell, modelCell, '—', '—', '—', '—'];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }
    lines.push('');
  }

  // 2. 方案血统占比
  if (model.provenance && model.provenance.totalPoints > 0) {
    lines.push(`## ${S.provenanceTitle}`);
    lines.push('');
    const segLine = model.provenance.segments
      .map((seg) => `**${S.provenanceSource[seg.source]}** ${seg.pct}% (${seg.count})`)
      .join(' · ');
    lines.push(`${S.provenanceCount(model.provenance.totalPoints)}: ${segLine}`);
    lines.push('');
  }

  // 3. 对抗与决策看点
  if (model.visibleHighlights.length > 0) {
    lines.push(`## ${S.highlightsTitle}`);
    lines.push('');
    for (const hl of model.visibleHighlights) {
      lines.push(`- **[${hl.tag}]** ${hl.text}`);
    }
    lines.push('');
  }

  // 4. 独立审计与修复闭环
  if (model.audit.ran) {
    lines.push(`## ${S.auditSectionTitle}`);
    lines.push('');
    if (model.audit.timeline.length > 0) {
      const flow = model.audit.timeline
        .map((st) => (st.sublabel ? `${st.label} (${st.sublabel})` : st.label))
        .join(' → ');
      lines.push(flow);
      lines.push('');
    }
    if (model.audit.votes.length > 0) {
      const voteLine = model.audit.votes
        .map((v) => {
          const st =
            v.status === 'pass'
              ? S.auditPass
              : v.status === 'fault'
                ? S.auditFault
                : v.issueCountText
                  ? S.auditFailCount(v.issueCountText)
                  : S.auditFailPlain;
          return `${v.label}: **${st}**`;
        })
        .join(' · ');
      lines.push(`- ${voteLine}`);
    }
    if (model.audit.issuesHiddenByPrivacy) {
      const countText = model.audit.totalCaughtIssuesTruncated
        ? `${model.audit.totalCaughtIssues}+`
        : model.audit.totalCaughtIssues;
      lines.push(`- ${S.auditPrivacyMasked(countText)}`);
    } else if (model.audit.topIssues.length > 0) {
      for (const issue of model.audit.topIssues) {
        lines.push(`- ${issue}`);
      }
    }
    lines.push('');
  }

  // 5. 硬核账单
  lines.push(`## ${S.stageTableTitle}`);
  lines.push('');
  const summaryBits = [
    `${S.kpiDuration}: **${model.telemetry.totalDurationText}** (${S.kpiDurationSub})`,
    `${S.kpiTokens}: **${model.telemetry.totalTokensText}** (${model.telemetry.tokenBreakdownText})`,
  ];
  if (!model.telemetry.costHidden) {
    const altSuffix = model.telemetry.secondaryCostText?.startsWith('≈')
      ? ` (${model.telemetry.secondaryCostText})`
      : '';
    summaryBits.push(`${S.kpiCost}: **${model.telemetry.totalCostText}**${altSuffix}`);
  }
  lines.push(summaryBits.join(' · '));
  lines.push('');

  if (model.telemetry.stages.length > 0) {
    const hdr = model.telemetry.costHidden
      ? [S.colStage, S.colTime, S.colInput, S.colOutput]
      : [S.colStage, S.colTime, S.colInput, S.colOutput, S.colCost];
    lines.push(`| ${hdr.join(' | ')} |`);
    lines.push(`| ${hdr.map(() => '---').join(' | ')} |`);
    for (const st of model.telemetry.stages) {
      const row = model.telemetry.costHidden
        ? [st.label, st.durationText, st.inputTokensText, st.outputTokensText]
        : [st.label, st.durationText, st.inputTokensText, st.outputTokensText, st.costText];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push(
    isEn
      ? `*Generated by [CyberSlots](${CYBERSLOTS_REPO_URL}) — ${S.footerTagline} (${CYBERSLOTS_REPO_LABEL})*`
      : `*Generated by [CyberSlots](${CYBERSLOTS_REPO_URL}) · ${S.footerTagline}（${CYBERSLOTS_REPO_LABEL}）*`,
  );

  return lines.join('\n');
}
