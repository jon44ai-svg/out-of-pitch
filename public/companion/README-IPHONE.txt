out-of-pitch companion — iPhone/iPad
iOS cannot run a localhost Node companion in the background, and an HTTPS
PWA cannot talk to a companion on another device on your Wi-Fi (mixed
content). Options:
1. Run the companion on your computer (server.mjs, Node 18+) and use the
   PWA on that same computer for YouTube fetching; songs/models sync is
   per-device, so download the song there or upload the file on the phone.
2. Use a-Shell / iSH apps to run Node/yt-dlp manually to download audio,
   then upload the file into the PWA Studio on the phone.
3. Upload music files directly in Studio — separation, pitch, models and
   export all work on iPhone with no companion at all.
