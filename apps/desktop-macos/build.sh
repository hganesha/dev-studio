#!/bin/bash
# Build a relocatable Apple silicon app and a drag-install disk image, plus an optional Installer package.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
src="$root/apps/desktop-macos"
out="${MACOS_OUTPUT_DIR:-$root/dist/macos}"
case "$out" in /*) ;; *) echo 'Use an absolute MACOS_OUTPUT_DIR.' >&2; exit 1;; esac
mkdir -p "$out"
stage=$(mktemp -d "$out/.build.XXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/Dev Studio.app"
studio="$app/Contents/Resources/studio"
helper="$app/Contents/Helpers"
mode=${1:-development}
runtime=${MACOS_NODE_BIN:-$(node -p process.execPath)}
version=${MACOS_APP_VERSION:-$(node -p 'require("./package.json").version')}
[[ "$version" =~ ^[0-9]+(\.[0-9]+){1,2}$ ]] || { echo "Set a numeric MACOS_APP_VERSION." >&2; exit 1; }
[[ $(uname -sm) == 'Darwin arm64' ]] || { echo 'Build on an Apple silicon Mac.' >&2; exit 1; }
case "$mode" in
  development) signer=-; timestamps=(--timestamp=none);;
  signed|release)
    : "${DEVELOPER_ID_APPLICATION:?Select a Developer ID Application identity}"
    signer=$DEVELOPER_ID_APPLICATION
    if [[ $mode == release ]]; then
      : "${NOTARY_PROFILE:?Select a notarytool keychain profile}"
      timestamps=(--timestamp)
    else
      timestamps=(--timestamp=none)
    fi
    ;;
  *) echo 'Usage: build.sh [development|signed|release]' >&2; exit 1;;
esac
# A Homebrew node linked against cellar libraries cannot run on a clean Mac.
[[ $("$runtime" -p 'process.arch') == arm64 ]] || { echo 'Supply a self-contained darwin-arm64 Node distribution.' >&2; exit 1; }
otool -L "$runtime" | awk 'NR > 1 && $1 !~ /^\/(System\/Library|usr\/lib)\// {print "External Node library: " $1 > "/dev/stderr"; bad=1} END {exit bad}'
node_license=${MACOS_NODE_LICENSE:-$(dirname "$(dirname "$runtime")")/LICENSE}
[[ -r "$node_license" ]] || { echo 'Supply MACOS_NODE_LICENSE from the bundled Node distribution.' >&2; exit 1; }
npm run build:web
mkdir -p "$app/Contents/MacOS" "$helper" "$studio/apps/desktop-macos" "$studio/apps/studio-web"
cp "$src/Info.plist" "$app/Contents/"
plutil -replace CFBundleVersion -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
cp "$runtime" "$helper/node"
cp "$node_license" "$app/Contents/Resources/Node-LICENSE"
swiftc -swift-version 5 -O -target arm64-apple-macos14.0 "$src/MacBackend.swift" "$src/main.swift" -o "$app/Contents/MacOS/Dev Studio"
# Ship tracked runtime inputs only. Keep private profiles, Git metadata and local environment files out.
git ls-files -z -- adapters apps/control-plane packages registries fixtures package.json package-lock.json |
  rsync -a --from0 --files-from=- ./ "$studio/"
cp "$src/host.ts" "$src/backend.ts" "$studio/apps/desktop-macos/"
ditto "$root/apps/studio-web/dist" "$studio/apps/studio-web/dist"
npm --prefix "$studio" ci --omit=dev --no-audit --no-fund
prebuilds="$studio/node_modules/fs-native-extensions/prebuilds"
find "$prebuilds" -mindepth 1 -maxdepth 1 -type d ! -name darwin-arm64 -exec rm -rf {} +
rm -f "$prebuilds/darwin-arm64/fs-native-extensions.bare"
# Nested executables and the Node native module must share the release signing team.
while IFS= read -r -d '' binary; do
  if file -b "$binary" | grep -q Mach-O; then
    codesign --force --sign "$signer" --options runtime "${timestamps[@]}" "$binary"
  fi
done < <(find "$studio/node_modules" -type f \( -name '*.node' -o -name esbuild \) -print0)
codesign --force --sign "$signer" --options runtime "${timestamps[@]}" --entitlements "$src/node-entitlements.plist" "$helper/node"
codesign --force --sign "$signer" --options runtime "${timestamps[@]}" "$app"
codesign --verify --strict --deep "$app"
if [[ "$mode" != development ]]; then
  codesign -dvv "$app" 2>&1 | grep '^Authority=Developer ID Application:' >/dev/null
fi
image="Dev-Studio-$version-arm64.dmg"
mkdir "$stage/image"
ln -s /Applications "$stage/image/Applications"
mv "$app" "$stage/image/"
app="$stage/image/Dev Studio.app"
hdiutil create -quiet -fs HFS+ -format UDZO -volname "Dev Studio" -srcfolder "$stage/image" "$stage/$image"
codesign --force --sign "$signer" "${timestamps[@]}" "$stage/$image"
codesign --verify --strict "$stage/$image"

notarize() {
  xcrun notarytool submit "$1" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$1"
  xcrun stapler validate "$1"
}
if [[ "$mode" == release ]]; then
  notarize "$stage/$image"
  spctl -a -t open --context context:primary-signature -vv "$stage/$image"
fi
if [[ ${MACOS_BUILD_PKG:-0} == 1 ]]; then
  pkg="Dev-Studio-$version-arm64.pkg"
  if [[ "$mode" == development ]]; then
    productbuild --component "$app" /Applications "$stage/$pkg"
  else
    : "${DEVELOPER_ID_INSTALLER:?Select a Developer ID Installer identity}"
    productbuild --sign "$DEVELOPER_ID_INSTALLER" "${timestamps[@]}" --component "$app" /Applications "$stage/$pkg"
    pkgutil --check-signature "$stage/$pkg" | grep 'Developer ID Installer:' >/dev/null
    if [[ "$mode" == release ]]; then notarize "$stage/$pkg"; spctl -a -t install -vv "$stage/$pkg"; fi
  fi
  mv "$stage/$pkg" "$out/$pkg"
fi
# Only replace our named outputs after validation.
rm -rf "$out/Dev Studio.app"
mv "$app" "$out/Dev Studio.app"
mv "$stage/$image" "$out/$image"
echo "$out/$image"
