import { createContext, useContext, useMemo } from "react";
import type { ReactNode } from "react";

const DEFAULT_WEB_REMOTE_CONTROL_FEATURE_ENABLED = true;

interface WebRemoteControlFeatureValue {
  enabled: boolean;
  hostEnabled: boolean;
  canPullMobileLogs: boolean;
}

const WebRemoteControlFeatureContext = createContext<WebRemoteControlFeatureValue>({
  enabled: DEFAULT_WEB_REMOTE_CONTROL_FEATURE_ENABLED,
  hostEnabled: false,
  canPullMobileLogs: false,
});

export function WebRemoteControlFeatureProvider({
  enabled = DEFAULT_WEB_REMOTE_CONTROL_FEATURE_ENABLED,
  hostEnabled = false,
  canPullMobileLogs = false,
  children,
}: {
  enabled?: boolean;
  hostEnabled?: boolean;
  canPullMobileLogs?: boolean;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ enabled, hostEnabled, canPullMobileLogs }),
    [enabled, hostEnabled, canPullMobileLogs],
  );
  return (
    <WebRemoteControlFeatureContext.Provider value={value}>
      {children}
    </WebRemoteControlFeatureContext.Provider>
  );
}

export function useWebRemoteControlFeatureEnabled(): boolean {
  return useContext(WebRemoteControlFeatureContext).enabled;
}

export function useWebRemoteControlHostEnabled(): boolean {
  const { enabled, hostEnabled } = useContext(WebRemoteControlFeatureContext);
  return enabled && hostEnabled;
}

export function useWebRemoteControlCanPullMobileLogs(): boolean {
  return useContext(WebRemoteControlFeatureContext).canPullMobileLogs;
}
