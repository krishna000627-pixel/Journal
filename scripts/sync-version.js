const fs = require('fs');
const path = require('path');

const gradlePath = path.join(process.cwd(), 'android', 'app', 'build.gradle');
const appJsonPath = path.join(process.cwd(), 'app.json');

if (!fs.existsSync(gradlePath)) {
  console.log('android/app/build.gradle not found; skipping version sync.');
  process.exit(0);
}

const gradle = fs.readFileSync(gradlePath, 'utf8');
const vcMatch = gradle.match(/\bversionCode\s+(\d+)/);
const vnMatch = gradle.match(/\bversionName\s+["']([^"']+)["']/);

const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
if (!appJson.expo.android) {
  appJson.expo.android = {};
}

if (vcMatch) {
  appJson.expo.android.versionCode = parseInt(vcMatch[1], 10);
}
if (vnMatch) {
  appJson.expo.version = vnMatch[1];
}

fs.writeFileSync(appJsonPath, JSON.stringify(appJson, null, 2) + '\n', 'utf8');
console.log(
  `Synced app.json -> version: ${appJson.expo.version}, versionCode: ${appJson.expo.android.versionCode}`
);
