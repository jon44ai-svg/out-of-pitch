# APK signing — read this

Every out-of-pitch APK from **v0.7.16** on is signed with the single
keystore in this directory (`outofpitch.p12`, alias `outofpitch`), so
releases update in place. Before v0.7.16, CI used an ephemeral debug
keystore per runner: every release had a different certificate and
Android refused updates ("App not installed as package conflicts with
an existing package"). **One-time fix on the phone: uninstall the old
APK once** (loses APK-local songs/models/settings; the PWA's storage
is separate), install v0.7.16, and every later version updates in place.

Signer certificate SHA-256 fingerprint:

```
F4:F0:76:B8:01:21:2C:DD:94:F7:87:EC:B4:60:04:D3:FC:B1:6B:74:EF:67:0E:E6:64:01:FA:16:29:71:EE:0F
```

## Tradeoff (deliberate, rotate when possible)

The keystore and its password (in `android/app/build.gradle`) are in
this **public** repo because the GitHub PAT used for publishing cannot
write Actions secrets (the secrets public-key endpoint returns 403).
That means **anyone can sign APKs as this app**. This is acceptable
only for personal sideloading: never trust an out-of-pitch APK from
anywhere except this repo's Releases, and never publish this app to a
store with this key.

To rotate properly later: give the PAT Actions-secrets permission (or
add secrets in the GitHub UI: `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`), generate a fresh keystore, store it only
as secrets + the master copy at `~/workspace/out-of-pitch-signing/` on
Jon's VM (chmod 600), delete this directory, and accept one more
uninstall/reinstall on the phone.
