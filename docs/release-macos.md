# macOS Release Build (manual)

There is no macOS release workflow yet. A signed and notarized Apple Silicon
DMG is built by hand on a maintainer's Mac and attached to an existing GitHub
release. Only do this when a maintainer asks for a macOS build of a release.

## Prerequisites (one-time)

1. A **Developer ID Application** certificate in the login keychain. Check with:

   ```bash
   security find-identity -v -p codesigning
   ```

2. A `notarytool` keychain profile, so no secret ever lives in the repo or in
   environment files. Create an app-specific password for the Apple ID, then:

   ```bash
   xcrun notarytool store-credentials "tandem-notary" --apple-id "<apple-id>" --team-id <TEAM_ID>
   ```

   If this fails with `HTTP status code: 403. A required agreement is missing
   or has expired`, accept the updated Apple Developer Program License
   Agreement at developer.apple.com/account and retry.

## Build

Build from the tagged source (`git checkout v<version>`, or a `main` whose
shipped files are identical to the tag), after `npm ci`:

```bash
CSC_NAME="<Developer ID name (TEAM_ID)>" APPLE_KEYCHAIN_PROFILE=tandem-notary \
  npm run build -- --mac --arm64 -c.directories.output=release-signed
```

electron-builder signs the app with hardened runtime, notarizes it and staples
the ticket. Check the log for `notarization successful`.

## Sign and notarize the DMG

electron-builder leaves the DMG itself unsigned. Sign, notarize and staple it:

```bash
DMG=release-signed/tandem-browser-<version>-arm64.dmg
codesign --sign "Developer ID Application: <name> (<TEAM_ID>)" --timestamp "$DMG"
xcrun notarytool submit "$DMG" --keychain-profile tandem-notary --wait
xcrun stapler staple "$DMG"
```

This changes the DMG after electron-builder wrote `latest-mac.yml` and the
blockmaps, so do not upload those files: their checksums no longer match.

## Verify

```bash
spctl -a -vvv -t exec "release-signed/mac-arm64/Tandem Browser.app"
spctl -a -vvv -t open --context context:primary-signature "$DMG"
```

Both must report `source=Notarized Developer ID`.

## Upload

```bash
gh release upload v<version> "$DMG"
```

Then add the DMG's SHA-256 (`shasum -a 256 "$DMG"`) to the release's
`SHA256SUMS.txt` (keep its CRLF line endings) and re-upload that file with
`--clobber`. Update the macOS download links in `README.md` and
`docs/index.html` to the new tag.

## Installing over an older build

A newly signed app gets a different code signature, so on first launch macOS
asks for access to the "Tandem Browser Safe Storage" keychain item. Enter the
Mac password and choose **Always Allow**. Never choose **Reset To Defaults**:
that discards the stored encryption key.
