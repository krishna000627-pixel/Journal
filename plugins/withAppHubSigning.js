const {
  withAppBuildGradle,
  withGradleProperties,
  withProjectBuildGradle,
} = require('expo/config-plugins');

const SIGNING_HELPERS_MARKER = '// App Hub release signing configuration';
const RELEASE_SIGNING_MARKER = '// App Hub release signingConfig';

const SIGNING_HELPERS_SNIPPET = `${SIGNING_HELPERS_MARKER}
def appHubKeystoreProps = new Properties()
def appHubKeystorePropsFile = rootProject.file("keystore.properties")
if (appHubKeystorePropsFile.exists()) {
    appHubKeystorePropsFile.withInputStream { stream ->
        appHubKeystoreProps.load(stream)
    }
}
def appHubStoreFilePath = appHubKeystoreProps.getProperty("storeFile") ?: System.getenv("KEYSTORE_FILE") ?: "release.keystore"
def appHubStoreFile = file(appHubStoreFilePath)
def appHubStorePassword = appHubKeystoreProps.getProperty("storePassword") ?: System.getenv("KEYSTORE_PASSWORD")
def appHubKeyAlias = appHubKeystoreProps.getProperty("keyAlias") ?: System.getenv("KEY_ALIAS")
def appHubKeyPassword = appHubKeystoreProps.getProperty("keyPassword") ?: System.getenv("KEY_PASSWORD")
def hasAppHubReleaseSigning = appHubStoreFile.exists() && appHubStorePassword && appHubKeyAlias && appHubKeyPassword
`;

const RELEASE_SIGNING_CONFIG_BLOCK = `        ${RELEASE_SIGNING_MARKER}
        release {
            if (hasAppHubReleaseSigning) {
                storeFile appHubStoreFile
                storePassword appHubStorePassword
                keyAlias appHubKeyAlias
                keyPassword appHubKeyPassword
            }
        }
`;

function patchAppBuildGradle(contents) {
  let updated = contents;

  if (!updated.includes(SIGNING_HELPERS_MARKER)) {
    updated = updated.replace(
      /(android\s*\{)/,
      `${SIGNING_HELPERS_SNIPPET}\n$1`
    );
  }

  if (!updated.includes(RELEASE_SIGNING_MARKER)) {
    updated = updated.replace(
      /(signingConfigs\s*\{\s*\n)/,
      `$1${RELEASE_SIGNING_CONFIG_BLOCK}`
    );
  }

  updated = updated.replace(
    /(buildTypes\s*\{[\s\S]*?\brelease\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
    '$1signingConfig hasAppHubReleaseSigning ? signingConfigs.release : signingConfigs.debug'
  );

  return updated;
}

function patchProjectBuildGradle(contents) {
  return contents.replace(
    /(minSdkVersion\s*=\s*Integer\.parseInt\(findProperty\(['"]android\.minSdkVersion['"]\)\s*\?:\s*['"])\d+(['"]\))/,
    '$126$2'
  );
}

function withAppHubSigning(config) {
  config = withGradleProperties(config, (mod) => {
    const props = mod.modResults.filter(
      (item) =>
        !(
          item.type === 'property' &&
          (item.key === 'android.minSdkVersion' || item.key === 'org.gradle.jvmargs')
        )
    );
    props.push(
      {
        type: 'property',
        key: 'android.minSdkVersion',
        value: '26',
      },
      {
        type: 'property',
        key: 'org.gradle.jvmargs',
        value: '-Xmx4096m -XX:MaxMetaspaceSize=1024m',
      }
    );
    mod.modResults = props;
    return mod;
  });

  config = withProjectBuildGradle(config, (mod) => {
    if (mod.modResults.language === 'groovy') {
      mod.modResults.contents = patchProjectBuildGradle(mod.modResults.contents);
    }
    return mod;
  });

  config = withAppBuildGradle(config, (mod) => {
    if (mod.modResults.language === 'groovy') {
      mod.modResults.contents = patchAppBuildGradle(mod.modResults.contents);
    }
    return mod;
  });

  return config;
}

module.exports = withAppHubSigning;
module.exports.patchAppBuildGradle = patchAppBuildGradle;
module.exports.patchProjectBuildGradle = patchProjectBuildGradle;
