/**
 * pageSessionTestHelpers —— Step 2.1 全量测试共享工厂（仅测试文件消费，绝不在生产类引入双写兼容壳）。
 */

import type { Page } from "playwright-core";

import type { PageRuntimeSession } from "./pageRuntimeSession";
import { SessionBucket } from "./sessionBucket";

export interface TestPageSessionPair {
  bucket: SessionBucket;
  session: PageRuntimeSession;
  page: Page;
}

/** 构造干净的 `{ bucket, session, page }` 三元组并设为活动页，供所有单测统一复用。 */
export function createTestPageSession(
  page?: Page,
  opts?: {
    origin?: "browser" | "app" | "builtin";
    pageId?: string;
    pageUrl?: string;
    pageTitle?: string;
  },
): TestPageSessionPair {
  const bucket = new SessionBucket();
  bucket.origin = opts?.origin ?? "browser";
  const resolvedPage =
    page ??
    ({
      url: () => opts?.pageUrl ?? "about:blank",
      title: async () => opts?.pageTitle ?? "",
      isClosed: () => false,
    } as unknown as Page);
  const session = bucket.setActivePage(resolvedPage, opts?.pageId)!;
  if (opts?.pageUrl !== undefined) session.pageUrl = opts.pageUrl;
  if (opts?.pageTitle !== undefined) session.pageTitle = opts.pageTitle;
  return { bucket, session, page: resolvedPage };
}

/** 构造空 `SessionBucket`（无活动页场景测试专用）。 */
export function createTestSessionBucket(opts?: {
  origin?: "browser" | "app" | "builtin";
}): SessionBucket {
  const bucket = new SessionBucket();
  if (opts?.origin) bucket.origin = opts.origin;
  return bucket;
}
