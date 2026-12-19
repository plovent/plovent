require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'PloventReplay'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'Plovent'
  s.homepage       = package['homepage']
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/plovent/plovent.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  # Screenshots are WebP, through libwebp. It comes by SDWebImageWebPCoder, which expo-image already depends on:
  # libwebp's own pod defines no module, which a Swift pod can't depend on when the app builds static libraries.
  s.dependency 'SDWebImageWebPCoder'

  s.resource_bundles = { 'PloventReplay_privacy' => ['PrivacyInfo.xcprivacy'] }

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
