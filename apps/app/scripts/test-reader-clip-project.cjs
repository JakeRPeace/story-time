const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { IOSConfig } = require('expo/config-plugins');
const withReaderClip = require('../plugins/with-reader-clip.cjs');

const projectRoot = resolve(__dirname, '..');
const bundleIdentifier = 'com.alipeace.familystory';
const { getPbxproj, getBuildConfigurationsForListId, unquote } = IOSConfig.XcodeUtils;

// Execute app.config.ts in a fresh process with only synthetic flags, no dotenv.
function probeEnabled(flags) {
  const code = `
    const { exp } = require('expo/config').getConfig(process.cwd());
    process.stdout.write(JSON.stringify(Boolean(exp.ios.associatedDomains?.includes('appclips:story.peaces.lol'))));
  `;
  return JSON.parse(execFileSync(process.execPath, ['-e', code], {
    cwd: projectRoot, env: { EXPO_NO_DOTENV: '1', ...flags }, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

async function verify() {
  const enabledProbe = { EXPO_PUBLIC_READER_CLIP_PROBE: 'on' };
  const enabledClip = { EXPO_PUBLIC_READER_CLIP: 'on' };
  assert.equal(probeEnabled({}), false);
  assert.equal(probeEnabled(enabledProbe), true);
  assert.equal(probeEnabled(enabledClip), true);
  assert.equal(probeEnabled({ ...enabledClip, EAS_BUILD_PROFILE: 'testflight' }), true);
  for (const flags of [{ NODE_ENV: 'production' }, { EAS_BUILD_PROFILE: 'testflight' }]) {
    assert.throws(() => probeEnabled({ ...enabledProbe, ...flags }), /ReaderClip probe requires/);
  }
  const root = mkdtempSync(join(tmpdir(), 'reader-clip-'));
  try {
    const ios = join(root, 'ios');
    const pbx = 'HelloWorld.xcodeproj/project.pbxproj';
    mkdirSync(join(ios, 'HelloWorld.xcodeproj'), { recursive: true });
    const template = join(projectRoot, 'node_modules/expo/template.tgz');
    writeFileSync(join(ios, pbx), execFileSync('tar', ['xOf', template, 'package/ios/' + pbx]));
    const config = withReaderClip({
      version: '1.0.1', ios: { bundleIdentifier, buildNumber: '42', associatedDomains: ['applinks:story.peaces.lol'] },
    });
    assert.deepEqual(config.ios.associatedDomains, ['applinks:story.peaces.lol', 'appclips:story.peaces.lol']);
    assert.deepEqual(config.ios.entitlements['com.apple.developer.associated-appclip-app-identifiers'],
      ['$(AppIdentifierPrefix)' + bundleIdentifier + '.ReaderClip']);
    const extensions = config.extra?.eas?.build?.experimental?.ios?.appExtensions;
    assert.equal(extensions?.length, 1);
    assert.equal(extensions[0].targetName, 'ReaderClip');
    assert.equal(extensions[0].bundleIdentifier, bundleIdentifier + '.ReaderClip');
    assert.equal('com.apple.developer.on-demand-install-capable' in extensions[0].entitlements, false);
    assert.deepEqual(extensions[0].entitlements['com.apple.developer.parent-application-identifiers'],
      ['$(AppIdentifierPrefix)' + bundleIdentifier]);
    assert.deepEqual(extensions[0].entitlements['com.apple.developer.associated-domains'],
      ['appclips:story.peaces.lol']);
    const clipEntitlements = readFileSync(join(projectRoot, 'native/ReaderClip/ReaderClip.entitlements'), 'utf8');
    assert.match(clipEntitlements, /<key>com\.apple\.developer\.on-demand-install-capable<\/key>\s*<true\/>/);

    for (let run = 0; run < 2; run++) {
      const result = await config.mods.ios.xcodeproj({
        modRequest: { projectRoot, platformProjectRoot: ios, projectName: 'HelloWorld' },
        modResults: getPbxproj(root),
      });
      writeFileSync(join(ios, pbx), result.modResults.writeSync());
      assert.doesNotMatch(readFileSync(join(ios, pbx), 'utf8'), /= undefined;/);
      const project = getPbxproj(root);
      const o = project.hash.project.objects;
      const host = project.getFirstTarget().firstTarget;
      const targets = Object.entries(o.PBXNativeTarget).filter(([, t]) => t.name && unquote(t.name) === 'ReaderClip');
      assert.equal(targets.length, 1);
      const [[clipId, clip]] = targets;
      const scheme = readFileSync(join(ios, 'HelloWorld.xcodeproj/xcshareddata/xcschemes/ReaderClip.xcscheme'), 'utf8');
      assert.ok(scheme.includes('BlueprintIdentifier="' + clipId + '"'));
      assert.ok(scheme.includes('container:HelloWorld.xcodeproj'));
      assert.ok(scheme.includes('https://story.peaces.lol/invite#token=' + 'a'.repeat(64) + '"'));
      assert.equal(unquote(clip.productType), 'com.apple.product-type.application.on-demand-install-capable');
      assert.equal(unquote(o.PBXFileReference[clip.productReference].path), 'ReaderClip.app');
      assert.equal(host.dependencies.filter(d => o.PBXTargetDependency[d.value].target === clipId).length, 1);
      const copies = host.buildPhases.map(p => o.PBXCopyFilesBuildPhase[p.value]).filter(p => p?.dstPath === 'AppClips');
      assert.equal(copies.length, 1);
      assert.equal(copies[0].dstSubfolderSpec, 1);
      assert.deepEqual(copies[0].files.map(f => o.PBXBuildFile[f.value].fileRef), [clip.productReference]);
      const sources = clip.buildPhases.map(p => o.PBXSourcesBuildPhase[p.value]).filter(Boolean);
      assert.equal(sources.length, 1);
      assert.deepEqual(sources[0].files.map(f => unquote(o.PBXFileReference[o.PBXBuildFile[f.value].fileRef].path)),
        ['ReaderClip/ReaderClipApp.swift', 'ReaderClip/ReaderClipInvocation.swift', 'ReaderClip/ReaderClipKeychainPayload.swift']);
      const resources = clip.buildPhases.map(p => o.PBXResourcesBuildPhase[p.value]).filter(Boolean);
      assert.equal(resources.length, 1);
      assert.deepEqual(resources[0].files.map(f => unquote(o.PBXFileReference[o.PBXBuildFile[f.value].fileRef].path)),
        ['ReaderClip/Assets.xcassets']);
      const group = Object.values(o.PBXGroup).find(entry => entry.name === 'ReaderClip');
      assert.equal(group.path, undefined);
      assert.deepEqual(group.children.map(file => file.value), [
        ...sources[0].files.map(file => o.PBXBuildFile[file.value].fileRef),
        ...resources[0].files.map(file => o.PBXBuildFile[file.value].fileRef),
      ]);
      const configs = getBuildConfigurationsForListId(project, clip.buildConfigurationList);
      assert.equal(configs.length, 2);
      for (const [, { buildSettings: settings }] of configs) {
        assert.equal(unquote(settings.PRODUCT_BUNDLE_IDENTIFIER), bundleIdentifier + '.ReaderClip');
        assert.equal(settings.ASSETCATALOG_COMPILER_APPICON_NAME, 'AppIcon');
        assert.equal(settings.MARKETING_VERSION, '1.0.1');
        assert.equal(String(settings.CURRENT_PROJECT_VERSION), '42');
        assert.equal(settings.CODE_SIGN_ENTITLEMENTS, 'ReaderClip/ReaderClip.entitlements');
        assert.equal(settings.INFOPLIST_FILE, 'ReaderClip/Info.plist');
      }
      assert.deepEqual(
        readFileSync(join(ios, 'ReaderClip/Assets.xcassets/AppIcon.appiconset/AppIcon.png')),
        readFileSync(join(projectRoot, 'assets/images/icon.png')),
      );
      for (const file of ['ReaderClipApp.swift', 'ReaderClipInvocation.swift', 'ReaderClipKeychainPayload.swift', 'Info.plist', 'ReaderClip.entitlements']) {
        assert.deepEqual(readFileSync(join(ios, 'ReaderClip', file)), readFileSync(join(projectRoot, 'native/ReaderClip', file)));
      }
    }
    console.log('Reader Clip project generation and repeat generation passed.');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
