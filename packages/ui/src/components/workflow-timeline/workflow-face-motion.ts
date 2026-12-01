import type { StepRunStatus } from "@/components/workflow-graph/types.js";

export type FaceState = "idle" | "waiting" | "scanning" | "content" | "sad";
export type EyeExpression = "dots" | "pill" | "happy" | "sleepy" | "focused" | "sad" | "confused";
export function faceState(status: StepRunStatus | undefined): FaceState {
  return status === "running"
    ? "scanning"
    : status === "done"
      ? "content"
      : status === "failed"
        ? "sad"
        : "waiting";
}
export const BASE_EXPRESSION: Record<FaceState, EyeExpression> = {
  idle: "pill",
  waiting: "dots",
  scanning: "pill",
  content: "happy",
  sad: "sad",
};
const SPECIAL: Record<FaceState, readonly EyeExpression[]> = {
  idle: [],
  scanning: ["focused", "confused"],
  waiting: [],
  content: [],
  sad: [],
};

/**
 * 瓦片脸动作的模块级共享观察器（Spec 001 AC-008）：
 * 根因：每张 `WorkflowAgentFace` 各自创建 `IntersectionObserver` 并向 `document` / `matchMedia`
 * 注册监听器，在 100 并发下会产生 500+ 个观察器与上千个全局监听。
 * 改为全局单例 IO + 单例 `visibilitychange` / `prefers-reduced-motion` 监听分发，
 * 并在所有脸卸载后自动摘除全局监听器，避免内存与事件分发开销。
 */
const faceVisibilityHandlers = new WeakMap<Element, (visible: boolean) => void>();
let sharedFaceObserver: IntersectionObserver | null | undefined;

function getSharedFaceObserver(): IntersectionObserver | null {
  if (sharedFaceObserver !== undefined) return sharedFaceObserver;
  if (typeof IntersectionObserver === "undefined") {
    sharedFaceObserver = null;
    return null;
  }
  sharedFaceObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      faceVisibilityHandlers.get(entry.target)?.(entry.isIntersecting);
    }
  });
  return sharedFaceObserver;
}

function observeFaceVisibility(
  element: Element,
  onVisibilityChange: (visible: boolean) => void,
): () => void {
  const observer = getSharedFaceObserver();
  if (!observer) return () => {};
  faceVisibilityHandlers.set(element, onVisibilityChange);
  observer.observe(element);
  return () => {
    faceVisibilityHandlers.delete(element);
    observer.unobserve(element);
  };
}

const environmentListeners = new Set<() => void>();
let sharedReducedMotionMedia: MediaQueryList | null = null;
let environmentListenersAttached = false;

function handleSharedEnvironmentChange(): void {
  for (const listener of environmentListeners) {
    listener();
  }
}

function isReducedMotionPreferred(): boolean {
  if (sharedReducedMotionMedia !== null) return sharedReducedMotionMedia.matches;
  return (
    typeof window !== "undefined" &&
    (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false)
  );
}

function subscribeFaceEnvironment(listener: () => void): () => void {
  environmentListeners.add(listener);
  if (!environmentListenersAttached) {
    environmentListenersAttached = true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleSharedEnvironmentChange);
    }
    if (typeof window !== "undefined") {
      sharedReducedMotionMedia = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
      sharedReducedMotionMedia?.addEventListener?.("change", handleSharedEnvironmentChange);
    }
  }
  return () => {
    environmentListeners.delete(listener);
    if (environmentListeners.size === 0 && environmentListenersAttached) {
      environmentListenersAttached = false;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleSharedEnvironmentChange);
      }
      sharedReducedMotionMedia?.removeEventListener?.("change", handleSharedEnvironmentChange);
      sharedReducedMotionMedia = null;
    }
  };
}

/** 一张脸只有一个待执行计时器；仅在表情实际切换时通知组件按需渲染对应眼型 `<g>`。 */
export function startFaceMotion(
  face: SVGSVGElement,
  state: FaceState,
  onExpressionChange?: (expression: EyeExpression) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visible = true;
  let rounds = 0;
  let lookingLeft = false;
  let previous: EyeExpression | undefined;
  let currentExpression: EyeExpression = BASE_EXPRESSION[state];
  const random = (min: number, max: number) => min + Math.random() * (max - min);
  const later = (delay: number, action: () => void) => {
    timer = setTimeout(action, delay);
  };
  const motion = (value: string) => {
    face.dataset.motion = value;
  };
  const setExpression = (expression: EyeExpression, notify = true) => {
    face.dataset.expression = expression;
    if (expression !== currentExpression) {
      currentExpression = expression;
      if (notify) onExpressionChange?.(expression);
    }
  };
  const base = (notify = true) => {
    setExpression(BASE_EXPRESSION[state], notify);
    motion("idle");
    face.style.setProperty("--wf-face-x", "0px");
    face.style.setProperty("--wf-face-y", state === "sad" ? "0.3px" : "0px");
  };
  const pause = () => {
    motion("idle");
    later(
      state === "waiting"
        ? random(1500, 3000)
        : state === "scanning"
          ? random(1000, 2000)
          : state === "sad"
            ? random(1800, 4000)
            : random(6000, 10000),
      cycle,
    );
  };
  // 闭眼时换轮廓，避免从圆眼直接跳到斜切眼；返回基础表情也使用同样的过渡。
  const morph = (expression: EyeExpression, next: () => void) => {
    motion("morph");
    later(80, () => {
      setExpression(expression);
      later(100, () => {
        motion("idle");
        next();
      });
    });
  };
  const maybeExpression = () => {
    // 设置页的空闲头像只眨眼和巡视，不借用执行状态或随机切换任务表情。
    if (state === "idle") {
      pause();
      return;
    }
    rounds++;
    const probability = state === "scanning" ? 0.45 : 0.25;
    if (rounds < 2 || Math.random() >= probability) {
      pause();
      return;
    }
    const choices = SPECIAL[state].filter((e) => e !== previous);
    // 只有一种偶发表情的结果态也要经过两轮基础动作，不能连续换脸。
    const pool = choices.length ? choices : SPECIAL[state];
    const expression = pool[Math.floor(Math.random() * pool.length)]!;
    previous = expression;
    rounds = 0;
    const hold = expression === "confused" ? random(2200, 3800) : random(800, 1800);
    morph(expression, () => later(hold, () => morph(BASE_EXPRESSION[state], pause)));
  };
  const glance = () => {
    motion("glance");
    // 平移要换到脸的另一侧；旧的 ±0.65 微移只像眼睛抖动，看不出左右驻留。
    lookingLeft = !lookingLeft;
    face.style.setProperty("--wf-face-x", lookingLeft ? "-4px" : "0px");
    later(360, maybeExpression);
  };
  function cycle() {
    if (state === "waiting") {
      motion("dots-wave");
      later(900, pause);
      return;
    }
    if (state === "sad") {
      const floats = Math.random() < 0.5 ? 1 : 2;
      face.style.setProperty("--wf-face-floats", String(floats));
      motion("float");
      later(floats * 600, () => {
        if (Math.random() >= 0.4) {
          pause();
          return;
        }
        morph("focused", () => {
          const shakes = 3 + Math.floor(Math.random() * 3);
          face.style.setProperty("--wf-face-shakes", String(shakes));
          motion("shake");
          later(shakes * 90, () => {
            motion("idle");
            later(random(500, 1000), () => morph("sad", pause));
          });
        });
      });
      return;
    }
    if (state === "content") {
      const hops = Math.random() < 0.5 ? 2 : 3;
      face.style.setProperty("--wf-face-hops", String(hops));
      motion("hop");
      later(hops * 240, () => {
        setExpression("pill");
        motion("idle");
        later(250, () => {
          const duration = random(260, 320);
          face.style.setProperty("--wf-face-blinks", "1");
          face.style.setProperty("--wf-face-blink-time", `${duration}ms`);
          motion("blink");
          later(duration, () => {
            setExpression("happy");
            pause();
          });
        });
      });
    } else {
      const blinks = Math.random() < 0.5 ? 2 : 3;
      const duration = state === "scanning" ? random(200, 260) : random(260, 320);
      face.style.setProperty("--wf-face-blinks", String(blinks));
      face.style.setProperty("--wf-face-blink-time", `${duration}ms`);
      motion("blink");
      later(duration * blinks, glance);
    }
  }
  const restart = () => {
    clearTimeout(timer);
    timer = undefined;
    rounds = 0;
    lookingLeft = false;
    base();
    if (!document.hidden && !isReducedMotionPreferred() && visible) {
      later(random(1200, 2800), cycle);
    }
  };
  const stopObservingVisibility = observeFaceVisibility(face, (nextVisible) => {
    if (nextVisible !== visible) {
      visible = nextVisible;
      restart();
    }
  });
  const unsubscribeEnvironment = subscribeFaceEnvironment(restart);
  restart();
  return () => {
    clearTimeout(timer);
    stopObservingVisibility();
    unsubscribeEnvironment();
    // 清理阶段不触发 React setState，仅复原 DOM 属性。
    base(false);
  };
}
