import { Platform } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { Directory, File, Paths } from 'expo-file-system';
import * as Notifications from 'expo-notifications';
import { openDatabaseAsync } from 'expo-sqlite';
import store from 'expo-sqlite/kv-store';
import { NativeFileBinaryStore, SqliteStateStore } from './storage';
import { expoMoveAlerts } from './work';

export const settings = {
  getItem: (key: string) => store.getItemSync(key),
  setItem: (key: string, value: string) => store.setItemSync(key, value),
};

export async function deviceStores() {
  const directory = new Directory(Paths.document, 'evidence');
  directory.create({ idempotent: true });
  const file = (name: string) => new File(directory, name);
  return {
    stateStore: new SqliteStateStore(await openDatabaseAsync('inspections.db')),
    binaryStore: new NativeFileBinaryStore({
      async writeBytes(name, bytes) {
        const target = file(name);
        target.create({ overwrite: true });
        target.write(bytes);
      },
      async readBytes(name) {
        const target = file(name);
        return target.exists ? target.bytes() : null;
      },
      async exists(name) { return file(name).exists; },
      async remove(name) { const target = file(name); if (target.exists) target.delete(); },
    }),
  };
}

export function listenNetwork(change: (connected: boolean) => void) {
  return NetInfo.addEventListener(state => change(state.isConnected === true));
}

export async function readUri(uri: string) {
  return new File(uri).arrayBuffer();
}

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false,
  }),
});

export const alerts = expoMoveAlerts(Notifications);

export async function enableAlerts() {
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('default', {
      name: 'Move reminders', importance: Notifications.AndroidImportance.DEFAULT,
    });
  }
  return (await Notifications.requestPermissionsAsync()).granted;
}

export function listenAlerts(open: (unitId: string, taskId: string) => void) {
  const handle = (event: Notifications.NotificationResponse | null) => {
    if (!event) return;
    const { unitId, taskId } = event.notification.request.content.data;
    if (typeof unitId === 'string' && typeof taskId === 'string') open(unitId, taskId);
    Notifications.clearLastNotificationResponse();
  };
  const subscription = Notifications.addNotificationResponseReceivedListener(handle);
  handle(Notifications.getLastNotificationResponse());
  return () => subscription.remove();
}
