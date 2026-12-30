import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { File } from 'expo-file-system';
import { PhotoError, Target } from './media';
import { settings } from './native';

// Android can recreate the activity while the system picker is open. Retain
// the original destination and only return a recovered file to that control.
const pendingKey = 'picker:pending';

export async function pickImage(target: Target, camera: boolean, scope: string) {
  if (Platform.OS !== 'web' && !requireOptionalNativeModule('ExponentImagePicker')) {
    if (camera) throw new PhotoError('Camera unavailable. Attach a photo or continue manually.');
    const files = await File.pickFileAsync(undefined, 'image/*');
    return (Array.isArray(files) ? files[0] : files)?.uri ?? null;
  }
  const Picker = require('expo-image-picker') as typeof import('expo-image-picker');
  const android = Platform.OS === 'android';
  const { owner, room, itemId, kind, observationDate } = target;
  const slot = 'picker:' + JSON.stringify([scope, owner.unitId, owner.tenancyId, owner.inspectionId,
    room, itemId, kind, observationDate, camera]);
  if (android) {
    const pending = settings.getItem(pendingKey);
    if (pending) {
      const recovered = await Picker.getPendingResultAsync();
      if (recovered && 'assets' in recovered && recovered.assets?.[0]) {
        settings.setItem(pending, recovered.assets[0].uri);
      }
      settings.setItem(pendingKey, '');
    }
    const uri = settings.getItem(slot);
    if (uri) {
      settings.setItem(slot, '');
      return uri;
    }
  }
  if (camera && Platform.OS !== 'web' && !(await Picker.requestCameraPermissionsAsync()).granted) {
    throw new PhotoError('Camera permission denied. Attach a photo or continue manually.');
  }
  if (android) settings.setItem(pendingKey, slot);
  try {
    const launch = camera ? Picker.launchCameraAsync : Picker.launchImageLibraryAsync;
    const result = await launch({ mediaTypes: ['images'], quality: 1 });
    return result.assets?.[0]?.uri ?? null;
  } finally {
    if (android) settings.setItem(pendingKey, '');
  }
}
