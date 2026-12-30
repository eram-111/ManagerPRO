import { IndexedDbBinaryStore, IndexedDbStateStore } from './storage';

export const settings = {
  getItem: (key: string) => localStorage.getItem(key),
  setItem: (key: string, value: string) => localStorage.setItem(key, value),
};

export async function deviceStores() {
  return { stateStore: new IndexedDbStateStore(), binaryStore: new IndexedDbBinaryStore() };
}

export function listenNetwork(change: (connected: boolean) => void) {
  const refresh = () => change(navigator.onLine);
  window.addEventListener('online', refresh);
  window.addEventListener('offline', refresh);
  refresh();
  return () => {
    window.removeEventListener('online', refresh);
    window.removeEventListener('offline', refresh);
  };
}

export async function readUri(uri: string) {
  const response = await fetch(uri);
  if (!response.ok) throw new Error('Photo unavailable');
  return response.arrayBuffer();
}

export const alerts = undefined;
export async function enableAlerts() { return false; }
export function listenAlerts(_open: (unitId: string, taskId: string) => void) {
  return () => {};
}
