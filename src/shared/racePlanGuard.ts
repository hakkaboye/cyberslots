/**
 * racePlanGuard — 赛马方案文本纯净度检测的跨端纯规则真源（零平台依赖）。
 *
 * 从 `src/main/race/racePrompts.ts` 下沉至 `src/shared/`，供主进程方案门槛与
 * 跨端需求上下文清洗共用同一判据（D1 shared-pure）。
 */

/**
 * 引擎私有虚拟路径引用（omp 的 local:// 工件、xd:// 审批等）。
 * 只匹配指向具体工件/审批的引用；裸 scheme 提及与 `<占位符>` 示例不匹配。
 */
export const VIRTUAL_REF_RE = /\b(?:local|agent|pr|conflict|xd):\/\/[A-Za-z0-9][A-Za-z0-9._~/-]*/i;

/**
 * 整轮只读是规划角色的内部流程约束，不得成为下游实施方案的一部分；
 * 具体文件/目录的禁改要求不带这些整轮限定，不在此判据内。
 */
export const READ_ONLY_PLAN_RE =
  /本轮只读|本轮(?:只|仅)(?:做|进行)?(?:分析与)?规划|(?:严禁|禁止|不得|不要|不)修改[、，,\s]*创建[、，,\s]*或删除(?:任何)?文件|this (?:round|stage) (?:is )?read[- ]only|read[- ]only this round|analysis and planning only|do not modify, create, or delete (?:any )?files?/i;

export function hasReadOnlyPlanDirective(text: string): boolean {
  return READ_ONLY_PLAN_RE.test(text);
}

export function findVirtualArtifactRef(text: string): string | null {
  const match = VIRTUAL_REF_RE.exec(text);
  return match ? match[0] : null;
}
