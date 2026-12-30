const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const config = getDefaultConfig(__dirname);
// Metro shares transforms between worktrees. A configured API must apply
// to all clients, including modules whose source did not change.
config.cacheVersion = JSON.stringify([
  config.cacheVersion,
  process.env.EXPO_PUBLIC_API_URL,
  process.env.EXPO_PUBLIC_BUILDING_ZONES,
  process.env.EXPO_PUBLIC_REMINDER_TIME,
]);
config.watchFolders.push(path.resolve(__dirname, '../shared'));
module.exports = config;
