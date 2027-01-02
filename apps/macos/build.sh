#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
app="apps/macos/build/NEXUS Reports.app/Contents"
mkdir -p "$app/MacOS"
xcrun swiftc -module-cache-path apps/macos/build/ModuleCache -parse-as-library -target "$(uname -m)-apple-macos13.0" -O apps/macos/*.swift -o "$app/MacOS/NexusReports"
cat > "$app/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>NexusReports</string>
<key>CFBundleName</key><string>NEXUS</string>
<key>CFBundleIdentifier</key><string>app.nexuscli.reports</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
</dict></plist>
PLIST
codesign --force --sign - "apps/macos/build/NEXUS Reports.app"
