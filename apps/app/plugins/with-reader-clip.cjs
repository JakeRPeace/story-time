const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { IOSConfig, withXcodeProject } = require('expo/config-plugins');

const name = 'ReaderClip';
const sources = ['ReaderClipApp.swift', 'ReaderClipInvocation.swift', 'ReaderClipKeychainPayload.swift'];
const productType = 'com.apple.product-type.application.on-demand-install-capable';
const { getBuildConfigurationsForListId, unquote } = IOSConfig.XcodeUtils;

function writeClipAssets(projectRoot, targetDir) {
  const assetsDir = join(targetDir, 'Assets.xcassets');
  const iconDir = join(assetsDir, 'AppIcon.appiconset');
  mkdirSync(iconDir, { recursive: true });
  writeFileSync(
    join(assetsDir, 'Contents.json'),
    JSON.stringify({ info: { author: 'xcode', version: 1 } }, null, 2) + '\n',
  );
  writeFileSync(
    join(iconDir, 'Contents.json'),
    JSON.stringify({
      images: [
        {
          filename: 'AppIcon.png',
          idiom: 'universal',
          platform: 'ios',
          size: '1024x1024',
        },
      ],
      info: { author: 'xcode', version: 1 },
    }, null, 2) + '\n',
  );
  copyFileSync(join(projectRoot, 'assets', 'images', 'icon.png'), join(iconDir, 'AppIcon.png'));
}

function addClip(project, bundleId, version, buildNumber) {
  const objects = project.hash.project.objects;
  const existing = Object.entries(objects.PBXNativeTarget).find(([, t]) => t.name && unquote(t.name) === name);
  if (existing) {
    if (unquote(existing[1].productType) !== productType) throw new Error('Conflicting ReaderClip target');
    const host = project.getFirstTarget();
    const hostConfigs = getBuildConfigurationsForListId(project, host.firstTarget.buildConfigurationList);
    for (const [, config] of getBuildConfigurationsForListId(project, existing[1].buildConfigurationList)) {
      const parent = hostConfigs.find(([, c]) => c.name === config.name)[1].buildSettings;
      config.buildSettings.CURRENT_PROJECT_VERSION = String(buildNumber || parent.CURRENT_PROJECT_VERSION || '1');
      config.buildSettings.MARKETING_VERSION = String(version || parent.MARKETING_VERSION || '1.0.0');
    }
    return existing[0];
  }
  // node-xcode only wires the dependency if these sections already exist.
  objects.PBXContainerItemProxy ??= {};
  objects.PBXTargetDependency ??= {};
  const host = project.getFirstTarget();
  // Start with the application file type (.app), then specialize the target.
  const clip = project.addTarget(name, 'application', name, bundleId);
  clip.pbxNativeTarget.productType = '"' + productType + '"';
  // node-xcode serializes undefined fields literally, including file types.
  const productRef = objects.PBXFileReference[clip.pbxNativeTarget.productReference];
  delete productRef.fileEncoding;
  delete productRef.lastKnownFileType;
  const hostConfigs = getBuildConfigurationsForListId(project, host.firstTarget.buildConfigurationList);
  for (const [, config] of getBuildConfigurationsForListId(project, clip.pbxNativeTarget.buildConfigurationList)) {
    const parent = hostConfigs.find(([, c]) => c.name === config.name)[1].buildSettings;
    Object.assign(config.buildSettings, {
      ASSETCATALOG_COMPILER_APPICON_NAME: 'AppIcon',
      CODE_SIGN_ENTITLEMENTS: 'ReaderClip/ReaderClip.entitlements',
      CODE_SIGN_STYLE: 'Automatic',
      CURRENT_PROJECT_VERSION: String(buildNumber || parent.CURRENT_PROJECT_VERSION || '1'),
      DEVELOPMENT_TEAM: parent.DEVELOPMENT_TEAM || 'T2TFJL5T26',
      INFOPLIST_FILE: 'ReaderClip/Info.plist',
      IPHONEOS_DEPLOYMENT_TARGET: parent.IPHONEOS_DEPLOYMENT_TARGET || '16.4',
      MARKETING_VERSION: String(version || parent.MARKETING_VERSION || '1.0.0'),
      SDKROOT: 'iphoneos',
      SWIFT_VERSION: '5.0',
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: config.name === 'Debug' ? 'DEBUG' : '""',
      TARGETED_DEVICE_FAMILY: parent.TARGETED_DEVICE_FAMILY || '1',
    });
  }

  const sourcePhase = project.addBuildPhase(sources.map(file => name + '/' + file),
    'PBXSourcesBuildPhase', 'Sources', clip.uuid).buildPhase;
  const group = project.addPbxGroup([], name);
  // References already include ReaderClip/ relative to the project root.
  delete group.pbxGroup.path;
  project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
  for (const { value } of sourcePhase.files) {
    const ref = objects.PBXBuildFile[value].fileRef;
    delete objects.PBXFileReference[ref].explicitFileType;
    group.pbxGroup.children.push({ value: ref, comment: objects.PBXFileReference[ref + '_comment'] });
  }
  project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', clip.uuid);
  const resourcePhase = project.addBuildPhase([name + '/Assets.xcassets'],
    'PBXResourcesBuildPhase', 'Resources', clip.uuid).buildPhase;
  for (const { value } of resourcePhase.files) {
    const ref = objects.PBXBuildFile[value].fileRef;
    delete objects.PBXFileReference[ref].explicitFileType;
    delete objects.PBXFileReference[ref].fileEncoding;
    objects.PBXFileReference[ref].lastKnownFileType = 'folder.assetcatalog';
    group.pbxGroup.children.push({ value: ref, comment: objects.PBXFileReference[ref + '_comment'] });
  }

  const embed = project.addBuildPhase([], 'PBXCopyFilesBuildPhase', 'Embed App Clips',
    host.uuid, 'application', 'AppClips').buildPhase;
  const [productId, product] = Object.entries(objects.PBXBuildFile)
    .find(([, entry]) => entry.fileRef === clip.pbxNativeTarget.productReference);
  product.settings = { ATTRIBUTES: ['RemoveHeadersOnCopy'] };
  embed.files.push({ value: productId, comment: 'ReaderClip.app in Embed App Clips' });
  return clip.uuid;
}

module.exports = function withReaderClip(config) {
  if (config.ios.bundleIdentifier !== 'com.alipeace.familystory') {
    throw new Error('ReaderClip parent identifier must match its entitlements');
  }
  const bundleId = config.ios.bundleIdentifier + '.ReaderClip';
  config.ios.associatedDomains = [...new Set([...(config.ios.associatedDomains || []), 'appclips:story.peaces.lol'])];
  config.ios.entitlements = {
    ...config.ios.entitlements,
    'com.apple.developer.associated-appclip-app-identifiers': ['$(AppIdentifierPrefix)' + bundleId],
  };
  const existingExtensions = config.extra?.eas?.build?.experimental?.ios?.appExtensions || [];
  config.extra = {
    ...config.extra,
    eas: {
      ...config.extra?.eas,
      build: {
        ...config.extra?.eas?.build,
        experimental: {
          ...config.extra?.eas?.build?.experimental,
          ios: {
            ...config.extra?.eas?.build?.experimental?.ios,
            appExtensions: [
              ...existingExtensions.filter(ext => ext.targetName !== name),
              {
                targetName: name,
                bundleIdentifier: bundleId,
                entitlements: {
                  // EAS detects App Clips from parent-application-identifiers; passing
                  // on-demand-install-capable here makes eas-cli patch invalid capability
                  // ONDEMANDINSTALL_EXTENSIONS (native ReaderClip.entitlements keeps it).
                  'com.apple.developer.parent-application-identifiers': [
                    '$(AppIdentifierPrefix)' + config.ios.bundleIdentifier,
                  ],
                  'com.apple.developer.associated-domains': ['appclips:story.peaces.lol'],
                },
              },
            ],
          },
        },
      },
    },
  };
  return withXcodeProject(config, mod => {
    const { projectRoot, platformProjectRoot } = mod.modRequest;
    const targetDir = join(platformProjectRoot, name);
    mkdirSync(targetDir, { recursive: true });
    for (const file of [...sources, 'Info.plist', 'ReaderClip.entitlements']) {
      copyFileSync(join(projectRoot, 'native', name, file), join(targetDir, file));
    }
    writeClipAssets(projectRoot, targetDir);
    const id = addClip(mod.modResults, bundleId, config.version, config.ios.buildNumber);
    const project = mod.modRequest.projectName;
    const schemes = join(platformProjectRoot, project + '.xcodeproj', 'xcshareddata', 'xcschemes');
    mkdirSync(schemes, { recursive: true });
    const template = readFileSync(join(projectRoot, 'native', name, 'ReaderClip.xcscheme'), 'utf8');
    writeFileSync(join(schemes, 'ReaderClip.xcscheme'),
      template.replaceAll('__TARGET__', id).replaceAll('__PROJECT__', project));
    return mod;
  });
};
