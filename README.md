# Gallery

One app for phone and desktop: a photo and video gallery that stores media on your device and can back it up to the cloud with an email login.

## Run it

    npm install
    npm start

Open http://localhost:3000. On the same Wi-Fi, open http://YOUR-PC-IP:3000 on your phone.

## Install on a phone or desktop

Browsers only allow installing an app (and using some features) over HTTPS. Deploy this folder to any Node host
(Render, Railway, Fly.io, a VPS behind Caddy or nginx), then open the site and choose
"Add to Home screen" (Android/iOS) or the install icon in the address bar (Chrome/Edge on desktop).

## How it works

- Media you add is stored on the device in the browser's IndexedDB. It works offline.
- Sign in with email and password to back up to the server. Backup is incremental and skips duplicates.
- Restore on another device: log in, then Account, Restore from cloud.
- Optional: "Back up new photos automatically".
- Select (or long-press) for bulk favorite, backup, delete. Deleting can also remove the cloud copy.

## Settings (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| PORT | 3000 | Server port |
| DATA_DIR | ./data | Where accounts and backed-up files live. Back this folder up. |
| QUOTA_MB | 5120 | Cloud storage per user |
| MAX_FILE_MB | 1024 | Largest single file |
| SECRET | auto-generated | Signing key for login tokens |

## Notes

- A web app cannot silently read a phone's whole camera roll. Files come in through the picker (multi-select) or drag and drop.
  A native Android/iOS app (for example, wrapping this with Capacitor) is the next step if you need full camera-roll access.
- Accounts are email + password. There is no email verification or password reset yet; both need an SMTP service.
- Backups are stored unencrypted on your server's disk. Use HTTPS in production.
