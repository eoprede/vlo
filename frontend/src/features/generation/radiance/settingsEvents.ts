const settingsChangedListeners = new Set<() => void>();
const openRuntimeSettingsListeners = new Set<() => void>();

export function notifyRadianceSettingsChanged(): void {
  for (const listener of [...settingsChangedListeners]) listener();
}

export function subscribeRadianceSettingsChanged(listener: () => void): () => void {
  settingsChangedListeners.add(listener);
  return () => {
    settingsChangedListeners.delete(listener);
  };
}

export function requestOpenRuntimeSettings(): void {
  for (const listener of [...openRuntimeSettingsListeners]) listener();
}

export function subscribeOpenRuntimeSettings(listener: () => void): () => void {
  openRuntimeSettingsListeners.add(listener);
  return () => {
    openRuntimeSettingsListeners.delete(listener);
  };
}