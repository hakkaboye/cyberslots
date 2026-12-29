/**
 * raceBattleReportMarkdown — 赛马结果战报的完整复盘 Markdown 生成器（纯函数，零平台依赖）。
 *
 * 与分享图严格分工：
 *  - 图片承担「3 秒看懂谁赢了、交付链路、总耗时与费用」；
 *  - Markdown 完整承接：全量设计来源明细表、未截断交叉反驳与吸纳原文、裁判取舍、
 *    多轮审计修复台账、分阶段成本账单，以及可选的最终方案正文折叠块；
 *  - 全文直呼「Agent · 干净模型名」，杜绝 `A/B/C` 代号、「血统 / 主框架 / 定稿版本」。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  CYBERSLOTS_REPO_URL,
  type RaceBattleReportModel,
} from './raceBattleReport';

import {
  closeUnclosedFence,
  escapeUnsafeHtmlTagsBlock,
  escapeUnsafeHtmlTagsInline,
} from './raceBattleReportMarkdownBlocks';

function escapeMdCell(text: string): string {
  const escaped = escapeUnsafeHtmlTagsInline(text.replace(/\r\n|\r|\n/g, ' '));
  let withPipes = '';
  let backslashes = 0;
  for (let i = 0; i < escaped.length; i += 1) {
    const ch = escaped[i]!;
    if (ch === '\\') {
      backslashes += 1;
      withPipes += ch;
    } else if (ch === '|') {
      if (backslashes > 0) withPipes += '\\'.repeat(backslashes);
      withPipes += '\\|';
      backslashes = 0;
    } else {
      backslashes = 0;
      withPipes += ch;
    }
  }
  const trimmed = withPipes.trim();
  let tailBs = 0;
  for (let i = trimmed.length - 1; i >= 0 && trimmed[i] === '\\'; i -= 1) {
    tailBs += 1;
  }
  return tailBs % 2 === 1 ? `${trimmed}\\` : trimmed;
}

function formatInlineCodeSafe(raw: string): string {
  const safe = escapeUnsafeHtmlTagsInline(raw.replace(/[`\r\n]+/g, ' ').trim());
  return safe ? `\`${safe}\`` : '—';
}

export function buildRaceBattleReportMarkdown(model: RaceBattleReportModel): string {
  const isEn = model.lang === 'en';
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const { markdownDetails } = model;
  const lines: string[] = [];

  lines.push(`# ${escapeUnsafeHtmlTagsInline(model.title)}`);
  lines.push('');

  const metaParts: string[] = [
    `**${model.modeLabel}**`,
    `**${model.verdict.label}**`,
    ...(model.dateLabel ? [model.dateLabel] : []),
  ];
  lines.push(`> ${metaParts.join(' · ')}`);
  if (model.adoptSummary) {
    lines.push(`> ${escapeUnsafeHtmlTagsInline(model.adoptSummary)}`);
  }
  if (model.note) {
    lines.push(`> ${escapeUnsafeHtmlTagsInline(model.note)}`);
  }
  lines.push('');

  // 1. 参赛阵容与协作角色
  if (model.racers.length > 0 || model.supportRoles.length > 0) {
    lines.push(isEn ? '## Lineup' : '## 参赛阵容');
    lines.push('');
    const cols = model.telemetry.costHidden
      ? isEn
        ? ['Agent / Model', 'Role / Status', 'Time', 'Tokens']
        : ['Agent / 模型', '角色 / 状态', '用时', 'Token']
      : isEn
        ? ['Agent / Model', 'Role / Status', 'Time', 'Tokens', 'Est. Cost']
        : ['Agent / 模型', '角色 / 状态', '用时', 'Token', '估算费用'];
    lines.push(`| ${cols.join(' | ')} |`);
    lines.push(`| ${cols.map(() => '---').join(' | ')} |`);

    for (const r of model.racers) {
      const modelCell = `${r.displayIdentity}${r.effort && !r.disambiguator ? ` (${r.effort})` : ''}`;
      const row = model.telemetry.costHidden
        ? [modelCell, r.statusTag, r.durationText ?? '—', r.tokensText ?? '—']
        : [modelCell, r.statusTag, r.durationText ?? '—', r.tokensText ?? '—', r.costText ?? '—'];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }

    for (const sr of model.supportRoles) {
      const roleCell = sr.detail ? `${sr.roleLabel} · ${sr.detail}` : sr.roleLabel;
      const modelCell = `${sr.displayIdentity}${sr.effort ? ` (${sr.effort})` : ''}`;
      const row = model.telemetry.costHidden
        ? [modelCell, roleCell, '—', '—']
        : [modelCell, roleCell, '—', '—', '—'];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }
    lines.push('');

    if (markdownDetails.rawModelConfigs.length > 0) {
      lines.push('<details>');
      lines.push(`<summary>${S.rawModelsSummary}</summary>`);
      lines.push('');
      for (const entry of markdownDetails.rawModelConfigs) {
        lines.push(
          `- ${escapeUnsafeHtmlTagsInline(entry.roleLabel)} (${escapeUnsafeHtmlTagsInline(entry.engineName)}): ${formatInlineCodeSafe(entry.rawModelId)}`,
        );
      }
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  // 2. 最终方案设计来源（完整表格，不截断）
  if (markdownDetails.provenance && markdownDetails.provenance.rows.length > 0) {
    const prov = markdownDetails.provenance;
    lines.push(`## ${S.designSourcesTitle}`);
    lines.push('');
    const segLine = prov.segments
      .map(
        (seg) =>
          `**${escapeUnsafeHtmlTagsInline(markdownDetails.provenanceLabels[seg.source])}** (${seg.count} · ${seg.pct}%)`,
      )
      .join(' · ');
    lines.push(segLine);
    lines.push('');
    lines.push(`*${S.designSourcesNote}*`);
    lines.push('');

    const tableLines: string[] = [];
    const header = isEn ? ['Design Point', 'Source', 'Notes'] : ['设计点', '来源', '说明'];
    tableLines.push(`| ${header.join(' | ')} |`);
    tableLines.push(`| ${header.map(() => '---').join(' | ')} |`);
    for (const row of prov.rows) {
      tableLines.push(
        `| ${[row.point, markdownDetails.provenanceLabels[row.source], row.note || '—'].map(escapeMdCell).join(' | ')} |`,
      );
    }

    if (prov.rows.length > 8) {
      lines.push('<details>');
      lines.push(`<summary>${S.designSourcesExpand(prov.rows.length)}</summary>`);
      lines.push('');
      lines.push(...tableLines);
      lines.push('');
      lines.push('</details>');
    } else {
      lines.push(...tableLines);
    }
    lines.push('');
  }

  // 3. 交叉反驳与吸纳（完整保留原文，直呼模型名，英文使用半角标点）
  const kvSep = isEn ? ': ' : '：';
  if (markdownDetails.rebuttals.length > 0) {
    lines.push(`## ${S.rebuttalsTitle}`);
    lines.push('');
    for (const item of markdownDetails.rebuttals) {
      lines.push(
        `- **${escapeUnsafeHtmlTagsInline(S.critiqueAction(item.actorLabel, item.targetLabel))}**${kvSep}${escapeUnsafeHtmlTagsInline(item.text)}`,
      );
    }
    lines.push('');
  }

  if (markdownDetails.adopts.length > 0) {
    lines.push(`## ${S.adoptsTitle}`);
    lines.push('');
    for (const item of markdownDetails.adopts) {
      lines.push(
        `- **${escapeUnsafeHtmlTagsInline(S.adoptAction(item.actorLabel, item.targetLabel))}**${kvSep}${escapeUnsafeHtmlTagsInline(item.text)}`,
      );
    }
    lines.push('');
  }

  // 4. 裁判取舍说明
  if (markdownDetails.tradeoffs.length > 0) {
    lines.push(`## ${S.tradeoffsTitle}`);
    lines.push('');
    for (const item of markdownDetails.tradeoffs) {
      lines.push(`- ${escapeUnsafeHtmlTagsInline(item)}`);
    }
    lines.push('');
  }

  // 5. 独立审计与修复记录
  if (model.audit.ran) {
    lines.push(`## ${S.auditSectionTitle}`);
    lines.push('');
    if (model.audit.loop) {
      lines.push(`**${model.audit.loop.label}**`);
      lines.push('');
    }
    if (model.audit.votes.length > 0) {
      for (const v of model.audit.votes) {
        const st =
          v.status === 'pass'
            ? S.auditPass
            : v.status === 'fault'
              ? S.auditFault
              : v.issueCountText
                ? S.auditFailCount(v.issueCountText)
                : S.auditFailPlain;
        lines.push(
          `- ${escapeUnsafeHtmlTagsInline(v.label)} (${escapeUnsafeHtmlTagsInline(v.displayIdentity)}): **${st}**`,
        );
      }
      lines.push('');
    }
    if (model.audit.issuesHiddenByPrivacy) {
      const countText = model.audit.totalCaughtIssuesTruncated
        ? `${model.audit.totalCaughtIssues}+`
        : model.audit.totalCaughtIssues;
      lines.push(`- ${S.auditPrivacyMasked(countText)}`);
      lines.push('');
    } else if (markdownDetails.repairRounds.length > 0) {
      let emittedAnyIssue = false;
      for (const r of markdownDetails.repairRounds) {
        const headingSuffix = isEn ? ` (${r.decisionLabel})` : `（${r.decisionLabel}）`;
        lines.push(`### ${S.repairRoundTitle(r.round)}${headingSuffix}`);
        if (r.triggerIssues.length > 0) {
          emittedAnyIssue = true;
          for (const issue of r.triggerIssues) {
            lines.push(`- ${escapeUnsafeHtmlTagsInline(issue)}`);
          }
        }
        if (r.triggerIssuesTruncated) {
          lines.push(isEn ? '- *(more issues truncated in source record)*' : '- *（其余问题见原始审计记录）*');
        }
        if (r.outcomePassed === true) {
          lines.push(`- → **${S.auditPass}**`);
        } else if (r.outcomePassed === false) {
          lines.push(`- → **${S.auditFailPlain}**`);
          for (const issue of r.outcomeIssues) {
            emittedAnyIssue = true;
            lines.push(`  - ${escapeUnsafeHtmlTagsInline(issue)}`);
          }
          if (r.outcomeIssuesTruncated) {
            lines.push(
              isEn
                ? '  - *(more issues truncated in source record)*'
                : '  - *（其余问题见原始审计记录）*',
            );
          }
        }
        lines.push('');
      }
      if (!emittedAnyIssue && model.audit.topIssues.length > 0) {
        for (const issue of model.audit.topIssues) {
          lines.push(`- ${escapeUnsafeHtmlTagsInline(issue)}`);
        }
        lines.push('');
      }
    } else if (model.audit.topIssues.length > 0) {
      for (const issue of model.audit.topIssues) {
        lines.push(`- ${escapeUnsafeHtmlTagsInline(issue)}`);
      }
      lines.push('');
    }
  }

  // 6. 分阶段用时与成本账单
  lines.push(`## ${S.stageTableTitle}`);
  lines.push('');
  const summaryBits = [
    `${S.kpiDuration}: **${model.telemetry.totalDurationText}** (${S.kpiDurationSub})`,
    `${S.kpiTokens}: **${model.telemetry.totalTokensText}** (${model.telemetry.tokenBreakdownText})`,
  ];
  if (!model.telemetry.costHidden) {
    const altSuffix = model.telemetry.secondaryCostText ? ` (${model.telemetry.secondaryCostText})` : '';
    summaryBits.push(`${S.kpiCost}: **${model.telemetry.totalCostText}**${altSuffix}`);
  }
  if (model.telemetry.filesChangedCount && model.telemetry.filesChangedCount > 0) {
    summaryBits.push(
      `${S.kpiFilesChanged}: **${S.kpiFilesChangedValue(model.telemetry.filesChangedCount)}**`,
    );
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

  // 7. 可选：最终方案正文（折叠块，转义危险标签并闭合未闭合围栏防止逃逸）
  if (markdownDetails.finalPlanMarkdown) {
    lines.push('<details>');
    lines.push(`<summary>${S.finalPlanSummary}</summary>`);
    lines.push('');
    lines.push(closeUnclosedFence(escapeUnsafeHtmlTagsBlock(markdownDetails.finalPlanMarkdown)));
    lines.push('');
    lines.push('</details>');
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
