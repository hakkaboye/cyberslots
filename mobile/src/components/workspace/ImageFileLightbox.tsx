/**
 * ImageFileLightbox — 从聊天正文点击图片文件链接时直达的全屏缩放看图器。
 *
 * 复用全屏 Lightbox 底座（Portal 顶层挂载 + 双指自适应 6×..12× 缩放 + 双击 2.5×/还原 +
 * 单指平移 + 下拉关闭 + 系统返回键拦截），并在顶部浮层保留文件名、体积、
 * 「添加到对话」与「在工作区文件中查看」快捷入口，一步直达、一步返回。
 *
 * 路径解析口径与 WorkspaceFilesSheet.openDetailFile 同源：
 *  - 相对路径先走 fs.resolve 换成工作区内绝对路径（不做本端拼接）；
 *  - 再走 fs.read 读取图片 data URL；
 *  - 解析失败立即弹可读 Toast 并收起；图片超过 2MB 无 imageUrl 时展示明确体积提示。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, FolderOpen, MessageSquarePlus } from 'lucide-react';

import { FILE_CHIP_IMAGE_RE, FILE_EXT_RE } from '@shared/fileChips';
import { baseName, fmtBytes } from '@shared/format';
import { ABS_PATH_RE } from '@shared/localLinks';
import type { RemoteFileContent, RemoteFsResolveResult } from '../../rpc/protocol';
import { rpcErrorMessage } from '../../rpc/errors';
import { client, useRemoteStore } from '../../store/remoteStore';
import { translate, useT } from '../../i18n';
import { haptics } from '../../services/haptics';
import { BrandSpinner } from '../BrandSpinner';
import { Lightbox } from '../Lightbox';
import { MOBILE_IMAGE_PREVIEW_MAX_BYTES } from '../imageZoomMath';

export interface ImageFileLightboxTarget {
  sessionId: string;
  path: string;
  nonce: number;
}

export interface ImageFileLightboxProps {
  sessionId: string;
  target: ImageFileLightboxTarget | null;
  onClose: () => void;
  onAddFileRef?: (ref: { name: string; path: string }) => void;
  onOpenInWorkspace?: (resolvedPath: string) => void;
}

const ACTION_BTN_CLS =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white transition active:scale-95';
const ACTION_BTN_STYLE = { background: 'rgba(255,255,255,0.14)' } as const;
const FEEDBACK_DURATION_MS = 1600;

/**
 * 判断聊天文件引用是否为可直进全屏看图的白名单图片路径，并返回供 fs.resolve/fs.read 使用的规范路径。
 *  - 拒绝尾斜杠目录（`dir/shot.png/`、`C:\dir\shot.png\`）；
 *  - 对 `?query`（Windows 非法 URL 查询串分隔符）先取 query 前主路径再测图片扩展名，
 *    避免 `docs/notes.md?img=preview.png` 误判或 `docs/shot.png?download=1.png` 漏剥；
 *  - 对 `#` 先保护真实含 `#` 的合法图片文件名（`docs/shot#1.png`），同时拒绝
 *    `docs/a.png#notes.md` 与 `docs/notes.md#fig/shot.png` 等非图片引用，并规范剥离片段。
 */
export function resolveImageFileTargetPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\\/]$/.test(trimmed)) return null;
  const tail = (s: string): string => s.split(/[\\/]/).pop() ?? '';

  const qIdx = trimmed.indexOf('?');
  const hashIdx = trimmed.indexOf('#');
  // 纯 ?query 或纯 #fragment（如 #fig.png / ?img=a.png）不是本地图片文件
  if (qIdx === 0 || hashIdx === 0) return null;

  // 若 ? 位于 # 之前（或无 #），先剥离 URL query 参数再按主路径判定，兼容 docs/shot#1.png?v=2
  const hasQueryBeforeHash = qIdx > 0 && (hashIdx < 0 || qIdx < hashIdx);
  const basePath = hasQueryBeforeHash ? trimmed.slice(0, qIdx) : trimmed;
  if (!basePath || /[\\/]$/.test(basePath)) return null;

  const bHashIdx = basePath.indexOf('#');
  if (bHashIdx > 0) {
    // 若 ? 位于 # 之后先剥离末尾 ?query；否则保留 basePath 原样判定
    const candidate = qIdx > hashIdx && hashIdx > 0 ? basePath.slice(0, qIdx) : basePath;
    // 1. 先自左向右扫描后缀含 / 或 \ 的 #（同段文件名不可能含路径分隔符），
    //    收口 docs/C#/notes.md#fig/shot.png、docs/C#/shot.png#fig/1.png、docs/shot.png#a/b.md 等
    for (let idx = bHashIdx; idx >= 0; idx = candidate.indexOf('#', idx + 1)) {
      if (!/[\\/]/.test(candidate.slice(idx + 1))) continue;
      const prefix = candidate.slice(0, idx);
      const prefixTail = tail(prefix);
      if (FILE_EXT_RE.test(prefixTail)) {
        return FILE_CHIP_IMAGE_RE.test(prefixTail) ? prefix : null;
      }
    }
    const candTail = tail(candidate);
    // 2. 无跨段 fragment 时，原样末段若是已知非图片扩展名直接放行文件抽屉（保住 docs/a.png#notes.md[?v=2]）
    if (FILE_EXT_RE.test(candTail) && !FILE_CHIP_IMAGE_RE.test(candTail)) return null;
    // 3. 自左向右扫描全部 #：首个带已知扩展名的前缀直接决定返回值（图片剥离 fragment，非图片返回 null）
    for (let idx = bHashIdx; idx >= 0; idx = candidate.indexOf('#', idx + 1)) {
      const prefix = candidate.slice(0, idx);
      const prefixTail = tail(prefix);
      if (FILE_EXT_RE.test(prefixTail)) {
        return FILE_CHIP_IMAGE_RE.test(prefixTail) ? prefix : null;
      }
    }
    return FILE_CHIP_IMAGE_RE.test(candTail) ? candidate : null;
  }

  return FILE_CHIP_IMAGE_RE.test(tail(basePath)) ? basePath : null;
}

interface LoadState {
  key: string;
  resolvedPath: string | null;
  data: RemoteFileContent | null;
  error: string;
  done: boolean;
}

const EMPTY_LOAD: LoadState = {
  key: '',
  resolvedPath: null,
  data: null,
  error: '',
  done: false,
};

export function ImageFileLightbox({
  sessionId,
  target,
  onClose,
  onAddFileRef,
  onOpenInWorkspace,
}: ImageFileLightboxProps): JSX.Element | null {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);

  const [loadState, setLoadState] = useState<LoadState>(EMPTY_LOAD);
  const [reloadTick, setReloadTick] = useState(0);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [addedOk, setAddedOk] = useState(false);
  const noticeTimerRef = useRef<number | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 离场 180ms 过渡期间保留最后一份元信息与占位内容，避免淡出首帧顶栏横跳或内容闪空
  const lastViewRef = useRef<{
    name: string;
    path: string;
    size?: number;
    addPath: string | null;
    emptyContent: ReactNode;
  }>({ name: '', path: '', addPath: null, emptyContent: null });

  const open = target !== null && target.sessionId === sessionId;
  const targetPath = open ? target.path : '';
  const targetNonce = open ? target.nonce : 0;
  const targetKey = open ? `${sessionId}|${targetPath}|${targetNonce}` : '';

  const clearNoticeTimer = (): void => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      clearNoticeTimer();
    },
    [],
  );

  useEffect(() => {
    clearNoticeTimer();
    setNoticeText(null);
    setAddedOk(false);
    if (!open || !targetPath) return;

    let alive = true;
    const raw = targetPath;
    const key = targetKey;
    setLoadState({
      key,
      resolvedPath: ABS_PATH_RE.test(raw) ? raw : null,
      data: null,
      error: '',
      done: false,
    });

    void (async () => {
      let fullPath = raw;
      if (!ABS_PATH_RE.test(raw)) {
        try {
          const res = await client.call<RemoteFsResolveResult>('fs.resolve', { sessionId, path: raw }, 30_000);
          if (!alive) return;
          if (!res?.path) {
            showToast(translate('fileOpenNotFound', { path: raw }));
            onCloseRef.current();
            return;
          }
          fullPath = res.path;
          setLoadState((prev) => (prev.key === key ? { ...prev, resolvedPath: fullPath } : prev));
        } catch (err) {
          if (!alive) return;
          const fromData = (err as { data?: { path?: unknown } } | null)?.data?.path;
          const shown = typeof fromData === 'string' && fromData ? fromData : raw;
          showToast(rpcErrorMessage(err, translate('fileOpenUnavailable'), { path: shown }));
          onCloseRef.current();
          return;
        }
      }

      try {
        const content = await client.call<RemoteFileContent>('fs.read', { sessionId, path: fullPath }, 30_000);
        if (!alive) return;
        setLoadState({
          key,
          resolvedPath: content.path || fullPath,
          data: content,
          error: '',
          done: true,
        });
      } catch (err) {
        if (!alive) return;
        setLoadState({
          key,
          resolvedPath: fullPath,
          data: null,
          error: rpcErrorMessage(err, translate('readFileFailed'), { path: fullPath }),
          done: true,
        });
      }
    })();

    return () => {
      alive = false;
    };
  }, [open, sessionId, targetPath, targetNonce, targetKey, reloadTick, showToast]);

  // 按 targetKey 同步推导当前态：打开首帧与切换 target 首帧立即可判 loading，绝不闪空或闪旧图
  const matched = open && loadState.key === targetKey;
  const effectiveLoading = open && (!matched || !loadState.done);
  const effectiveData = matched ? loadState.data : null;
  const effectiveError = matched ? loadState.error : '';
  const effectiveResolvedPath = matched
    ? loadState.resolvedPath
    : open && target && ABS_PATH_RE.test(target.path)
      ? target.path
      : null;

  const currentPath = effectiveResolvedPath ?? (open ? target.path : '');
  const currentName = currentPath ? baseName(currentPath) : '';
  // 仅文件成功读盘后暴露「添加到对话」，与 FilePreviewView 同口径，且优先用主进程规范路径
  const liveAddPath = effectiveData ? (effectiveData.path || effectiveResolvedPath) : null;

  const handleOpenInWorkspace = (pathToOpen: string): void => {
    if (!onOpenInWorkspace || !pathToOpen) return;
    // openFileRefPreview 自身已触发 light 触感，这里不重复震动
    onOpenInWorkspace(pathToOpen);
  };

  const liveEmptyContent: ReactNode = effectiveLoading ? (
    <div className="flex items-center gap-2 text-[13px] text-white/80">
      <BrandSpinner size={16} color="var(--accent)" />
      <span>{t('reading')}</span>
    </div>
  ) : effectiveError ? (
    <div className="flex flex-col items-center gap-3 text-[13px] text-white/80">
      <span>{effectiveError}</span>
      <button
        type="button"
        onClick={() => setReloadTick((n) => n + 1)}
        className="rounded-full px-4 py-1.5 text-[12px] font-medium text-white transition active:scale-95"
        style={ACTION_BTN_STYLE}
      >
        {t('retry')}
      </button>
    </div>
  ) : effectiveData && !effectiveData.imageUrl ? (
    <div className="flex flex-col items-center gap-3 text-[13px] text-white/80">
      <span>
        {FILE_CHIP_IMAGE_RE.test(currentPath.split(/[\\/]/).pop() ?? '') &&
        effectiveData.size > MOBILE_IMAGE_PREVIEW_MAX_BYTES
          ? t('imageTooLargePreview')
          : t('binaryNoPreview')}
      </span>
      {onOpenInWorkspace && currentPath && (
        <button
          type="button"
          onClick={() => handleOpenInWorkspace(currentPath)}
          className="rounded-full px-4 py-1.5 text-[12px] font-medium text-white transition active:scale-95"
          style={ACTION_BTN_STYLE}
        >
          {t('openInWorkspaceFiles')}
        </button>
      )}
    </div>
  ) : null;

  if (open && currentPath) {
    lastViewRef.current = {
      name: currentName,
      path: currentPath,
      size: effectiveData?.size,
      addPath: liveAddPath,
      emptyContent: liveEmptyContent,
    };
  }

  const shownView = open
    ? {
        name: currentName,
        path: currentPath,
        size: effectiveData?.size,
        addPath: liveAddPath,
        emptyContent: liveEmptyContent,
      }
    : lastViewRef.current;

  const imageUrl = open ? effectiveData?.imageUrl ?? null : null;

  const handleAddToChat = (): void => {
    if (!onAddFileRef || !shownView.addPath) return;
    haptics.impact('light');
    const prevToast = useRemoteStore.getState().toast;
    const prevFilesLen = useRemoteStore.getState().draftFiles[sessionId]?.length ?? 0;
    onAddFileRef({ name: baseName(shownView.addPath), path: shownView.addPath });
    const nextToast = useRemoteStore.getState().toast;
    const nextFilesLen = useRemoteStore.getState().draftFiles[sessionId]?.length ?? 0;
    // 全局 Toast 挂在 #root z-50，会被 Portal 到 body 末尾同为 z-50 的灯箱遮挡，
    // 在灯箱内部同步展示反馈胶囊与按钮打勾态，确保用户立刻可见操作结果。
    const msg = nextToast && nextToast !== prevToast ? nextToast.message : t('addedToDraft');
    setNoticeText(msg);
    setAddedOk(nextFilesLen > prevFilesLen || !(nextToast && nextToast !== prevToast));
    clearNoticeTimer();
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNoticeText(null);
      setAddedOk(false);
    }, FEEDBACK_DURATION_MS);
  };

  const headerLeft = shownView.name ? (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="min-w-0 truncate font-mono text-[12.5px] font-medium text-white">{shownView.name}</span>
      {shownView.size !== undefined && (
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/65">{fmtBytes(shownView.size)}</span>
      )}
    </div>
  ) : null;

  const headerActions = (
    <>
      {onAddFileRef && shownView.addPath && (
        <button
          type="button"
          onClick={handleAddToChat}
          aria-label={t('addToChat')}
          className={ACTION_BTN_CLS}
          style={ACTION_BTN_STYLE}
        >
          {addedOk ? <Check size={16} /> : <MessageSquarePlus size={16} />}
        </button>
      )}
      {onOpenInWorkspace && shownView.path && (
        <button
          type="button"
          onClick={() => handleOpenInWorkspace(shownView.addPath ?? shownView.path)}
          aria-label={t('openInWorkspaceFiles')}
          className={ACTION_BTN_CLS}
          style={ACTION_BTN_STYLE}
        >
          <FolderOpen size={16} />
        </button>
      )}
    </>
  );

  const footerNotice = noticeText ? (
    <div
      data-testid="image-file-lightbox-notice"
      className="rounded-full px-3 py-1.5 text-[12px] font-medium leading-none text-white"
      style={{ background: 'rgba(0,0,0,0.68)' }}
    >
      {noticeText}
    </div>
  ) : null;

  return (
    <Lightbox
      srcs={imageUrl ? [imageUrl] : []}
      index={imageUrl ? 0 : null}
      forceOpen={open}
      emptyContent={shownView.emptyContent}
      headerLeft={headerLeft}
      headerActions={headerActions}
      footerNotice={footerNotice}
      onIndexChange={() => {}}
      onClose={onClose}
    />
  );
}
