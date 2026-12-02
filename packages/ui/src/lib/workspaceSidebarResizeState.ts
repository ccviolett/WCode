export const WORKSPACE_SIDEBAR_RESIZING_ATTR = "data-workspace-sidebar-resizing";
export const WORKSPACE_SIDEBAR_RESIZE_END_EVENT = "wcode:workspace-sidebar-resize-end";
export const WORKSPACE_SIDE_PANE_TRANSITIONING_ATTR = "data-workspace-side-pane-transitioning";
export const WORKSPACE_SIDE_PANE_TRANSITION_END_EVENT = "wcode:workspace-side-pane-transition-end";

const WORKSPACE_SIDEBAR_RESIZING_VALUE = "true";
const WORKSPACE_SHELL_SELECTOR = "[data-workspace-shell]";
const activeSidePaneTransitions = new WeakMap<HTMLElement, number>();

type WorkspaceResizeStateElement =
  | (Pick<HTMLElement, "removeAttribute" | "setAttribute"> &
      Partial<Pick<HTMLElement, "dispatchEvent">>)
  | null;

type WorkspaceResizeMeasuredElement = Pick<HTMLElement, "closest"> | null;

export function setWorkspaceSidebarResizeActive({
  active,
  panelElement,
  shellElement,
}: {
  active: boolean;
  panelElement?: WorkspaceResizeStateElement;
  shellElement: WorkspaceResizeStateElement;
}) {
  for (const element of [shellElement, panelElement]) {
    if (!element) {
      continue;
    }

    if (active) {
      element.setAttribute(WORKSPACE_SIDEBAR_RESIZING_ATTR, WORKSPACE_SIDEBAR_RESIZING_VALUE);
    } else {
      element.removeAttribute(WORKSPACE_SIDEBAR_RESIZING_ATTR);
    }
  }

  if (!active && shellElement?.dispatchEvent && typeof Event !== "undefined") {
    shellElement.dispatchEvent(new Event(WORKSPACE_SIDEBAR_RESIZE_END_EVENT));
  }
}

export function getWorkspaceSidebarResizeRootForElement(
  element: WorkspaceResizeMeasuredElement,
): HTMLElement | null {
  return element?.closest(WORKSPACE_SHELL_SELECTOR) ?? null;
}

export function isWorkspaceSidebarResizeActiveForElement(
  element: WorkspaceResizeMeasuredElement,
): boolean {
  const shellElement = getWorkspaceSidebarResizeRootForElement(element);
  return (
    shellElement?.getAttribute(WORKSPACE_SIDEBAR_RESIZING_ATTR) === WORKSPACE_SIDEBAR_RESIZING_VALUE
  );
}

/**
 * 标记右侧 Side Pane 正在执行 200ms 宽度过渡（STF08）：
 * 使用按 shell 引用计数，保证快速反向开关时旧动画 dispose 不会误清新一轮过渡状态；
 * 最后一个过渡收敛后移除标记并派发结束事件，供左侧工作流时间线与虚拟列表一次性对齐测量。
 */
export function beginWorkspaceSidePaneWidthTransition(
  element: WorkspaceResizeMeasuredElement,
): () => void {
  const shellElement = getWorkspaceSidebarResizeRootForElement(element);
  if (!shellElement) {
    return () => {};
  }

  const nextCount = (activeSidePaneTransitions.get(shellElement) ?? 0) + 1;
  activeSidePaneTransitions.set(shellElement, nextCount);
  if (nextCount === 1) {
    shellElement.setAttribute(
      WORKSPACE_SIDE_PANE_TRANSITIONING_ATTR,
      WORKSPACE_SIDEBAR_RESIZING_VALUE,
    );
  }

  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const remaining = (activeSidePaneTransitions.get(shellElement) ?? 1) - 1;
    if (remaining <= 0) {
      activeSidePaneTransitions.delete(shellElement);
      shellElement.removeAttribute(WORKSPACE_SIDE_PANE_TRANSITIONING_ATTR);
      if (typeof Event !== "undefined") {
        shellElement.dispatchEvent(new Event(WORKSPACE_SIDE_PANE_TRANSITION_END_EVENT));
      }
    } else {
      activeSidePaneTransitions.set(shellElement, remaining);
    }
  };
}

/** 工作区左侧栏拖拽或右侧 Side Pane 200ms 宽度过渡期间为真。 */
export function isWorkspaceWidthTransitionActiveForElement(
  element: WorkspaceResizeMeasuredElement,
): boolean {
  const shellElement = getWorkspaceSidebarResizeRootForElement(element);
  if (!shellElement) return false;
  return (
    shellElement.getAttribute(WORKSPACE_SIDE_PANE_TRANSITIONING_ATTR) ===
      WORKSPACE_SIDEBAR_RESIZING_VALUE ||
    shellElement.getAttribute(WORKSPACE_SIDEBAR_RESIZING_ATTR) === WORKSPACE_SIDEBAR_RESIZING_VALUE
  );
}
