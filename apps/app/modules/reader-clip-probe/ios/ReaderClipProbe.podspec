Pod::Spec.new do |s|
  s.name = 'ReaderClipProbe'
  s.version = '1.0.0'
  s.summary = 'Development-only App Clip installation checks'
  s.author = 'Storytime'
  s.homepage = 'https://expo.dev'
  s.license = { :type => 'MIT' }
  s.platforms = { :ios => '16.4' }
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'Security'
  s.swift_version = '5.9'
  s.source_files = '**/*.swift'
end
