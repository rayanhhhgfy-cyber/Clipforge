# ClipForge import backend
Free Render web service: YouTube URL -> yt-dlp -> merged MP4 stream for
https://clipforge-rayyan.vercel.app . Only YouTube video IDs, max 2h/500MB,
<=720p (<=480p over 20 min), rate limited, temp files deleted, nothing stored.
Optional env YT_COOKIES_B64 (base64 Netscape cookies) if YouTube bot-checks
the server IP. Made by Rayyan Aljamal — rayanaljamal550@gmail.com
