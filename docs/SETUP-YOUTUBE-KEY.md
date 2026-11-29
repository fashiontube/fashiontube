# Create a YouTube Data API key (about 5 minutes)

`pipeline/pull_videos.py` and the site's daily update read public channel and video data through the YouTube Data API v3. The API is free and needs no billing account. The default quota is 10,000 units a day: listing channels, playlists and videos costs 1 unit per call, a search costs 100. FashionTube's scripts only use the 1-unit calls.

1. Open https://console.cloud.google.com and sign in with a Google account.
2. In the project menu at the top, choose **New project**, name it (for example `fashiontube`), create it and switch to it.
3. Go to **APIs & Services → Library**, search for `YouTube Data API v3` and click **Enable**.
4. Go to **APIs & Services → Credentials → Create credentials → API key** and copy the key.
5. Open the key to edit it. Under **API restrictions** choose **Restrict key** and tick only `YouTube Data API v3`, then save. Leave **Application restrictions** at **None**: the key is used by scripts and a server, not from a web page.
6. Put the key in an environment variable named `YOUTUBE_API_KEY`. In a POSIX shell:

   ```sh
   export YOUTUBE_API_KEY='paste-your-key-here'
   ```

   To keep it across sessions, add that line to your shell's startup file or load it from a password manager or secrets tool. For the Worker, store it as a secret instead: `cd site && npx wrangler secret put YOUTUBE_API_KEY`.
7. Test it. If the reply contains `HauteLeMode`, the key works:

   ```sh
   curl -s "https://www.googleapis.com/youtube/v3/channels?part=snippet&id=UCoEj4uRzynPXEEegNqMnJVw&key=$YOUTUBE_API_KEY" | grep '"title"'
   ```

8. Keep the key out of the repository, out of logs and out of chat. `.gitignore` already ignores `.env` and `*.key` files. If the key leaks, delete it (step 4, in the credentials list) and create a new one.

Use one Google Cloud project for both the local pipeline and the Worker: YouTube's developer policies ask for a single project per API client, so both draw on that project's daily quota.
