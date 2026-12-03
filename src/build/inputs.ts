/**
 * What feeds a native iOS build by default (`app.build.cache.inputs`): git pathspec globs relative to the config.
 * The Xcode project and sources, the CocoaPods and Bundler lock files, the npm lock file (React Native and other
 * hybrid apps build pods from node_modules) and patch-package patches (which can rewrite native code).
 */
export const DEFAULT_BUILD_INPUTS: readonly string[] = ['ios/**', '**/Podfile.lock', 'Gemfile.lock', 'package-lock.json', 'patches/**'];
