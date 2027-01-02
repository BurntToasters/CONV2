require('dotenv').config();
const { notarize } = require('@electron/notarize');
const path = require('path');
const fs = require('fs');

exports.default = async function notarizing(context) {
  const { electronPlatformName, appOutDir } = context;

  if (electronPlatformName !== 'darwin') {
    console.log('Skipping notarization: Not macOS');
    return;
  }

  const isMasOutputDir = /(^|[\\/])mas([\\/.-]|$)/i.test(appOutDir);
  if (isMasOutputDir) {
    console.log('Skipping notarization: MAS build');
    return;
  }

  const appleId = process.env.APPLE_ID;
  // CONV2 2 release VMs use the name APPLE_PASSWORD.
  const appleIdPassword =
    process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim() || process.env.APPLE_PASSWORD?.trim();
  const teamId = process.env.APPLE_TEAM_ID;
  const requireNotarization = process.env.REQUIRE_NOTARIZATION === '1';

  if (!appleId || !appleIdPassword || !teamId) {
    const missingCredentialsMessage =
      'Missing Apple credentials. Required: APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD (or APPLE_PASSWORD), APPLE_TEAM_ID';
    if (requireNotarization) {
      throw new Error(
        `Notarization required but credentials are missing. ${missingCredentialsMessage}`
      );
    }
    console.log('Skipping notarization: Missing Apple credentials');
    console.log(`  ${missingCredentialsMessage}`);
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(appOutDir, `${appName}.app`);
  if (!fs.existsSync(appPath)) {
    if (requireNotarization) {
      throw new Error(`Notarization required but app bundle not found at ${appPath}`);
    }
    console.log(`Skipping notarization: App bundle not found at ${appPath}`);
    return;
  }

  console.log(`Notarizing: ${appName}.app`);

  try {
    await notarize({
      appPath,
      appleId,
      appleIdPassword,
      teamId,
    });
    console.log('Notarization complete!');
  } catch (error) {
    console.error('Notarization failed:', error.message);
    throw error;
  }
};
