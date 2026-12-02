# Voice to Text for WhatsApp

A Chrome Manifest V3 extension that adds a **Transcribe** button to voice notes on WhatsApp Web and lets you transcribe any audio file from the toolbar popup using your own Google Gemini or OpenRouter API key. OpenRouter's free audio model is a good fallback when Gemini is overloaded (OpenRouter requires a small credit balance for audio).

## Install

### From release

1. Download `voice-to-text.zip` from the [latest release](https://github.com/TajwarSaiyeed/voice-to-text/releases/latest/download/voice-to-text.zip) and unzip it.
2. Open `chrome://extensions` in Chrome, Edge, Brave, or another Chromium-based browser.
3. Turn on **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the unzipped folder containing `manifest.json`.
5. Open the extension's **Settings** page and paste your Gemini and/or OpenRouter API key.

### From source

```sh
pnpm install
pnpm build
```

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `dist/` folder.

Run type-checking with:

```sh
pnpm typecheck
```

## Get a Gemini API key

1. Visit [Google AI Studio](https://aistudio.google.com/apikey).
2. Sign in with a Google account and create an API key.
3. Open **Voice to Text** settings, paste the key, click **Test key** to verify it, and click **Save**.

## Get an OpenRouter API key

1. Sign up at [OpenRouter](https://openrouter.ai) and create a key on the [Keys page](https://openrouter.ai/settings/keys).
2. Add at least $0.50 of [credits](https://openrouter.ai/settings/credits). OpenRouter rejects every audio request, even to `:free` models, when the balance is below that (HTTP 402). Free models do not use up the credit.
3. Paste it into the **OpenRouter API key** field in settings, click **Test key**, and click **Save**.
4. Optionally set **Primary provider** to **OpenRouter**.

Free OpenRouter models have per-minute and per-day request limits. The default free model is `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, currently the only free OpenRouter model that accepts audio. Any OpenRouter model with audio input works (for example `google/gemini-3.5-flash-lite`, which is paid). Models without audio input, such as the Gemma family, fail with "No endpoints found that support input audio".

## Settings

- **Primary provider**: Gemini or OpenRouter. If it fails and the other provider has a key saved, the other one is tried automatically.
- **Gemini / OpenRouter API key**: Each stored encrypted in local browser storage. Shown only as its last 4 characters after saving.
- **Gemini model**: Defaults to `gemini-flash-lite-latest`, which is fast and handles voice notes well. Use `gemini-flash-latest` for harder audio. If the model is overloaded, the extension retries and then tries the other one.
- **Also translate to**: Optional target language (for example, `English`). Leave blank to output only the original transcript. When set, output includes the transcript, a `---` line, and the translation.
- **OpenRouter model**: Defaults to `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`. When an OpenRouter key is saved, voice notes are converted to 16 kHz mono WAV in the browser before sending, because OpenRouter models reliably accept only WAV and MP3.
- **Output mode**: Choose between **Transcript only** and **Transcript + summary**.

## Supported languages

Transcription works across any language Gemini supports. The prompt instructs the model to auto-detect the spoken language(s), transcribe verbatim in the native script without romanization, and preserve code-switching as spoken. Right-to-left scripts (such as Arabic, Urdu, and Hebrew) render with `dir="auto"`.

## Privacy and key encryption

- **Direct API calls**: Audio is sent directly from your browser to `generativelanguage.googleapis.com` or `openrouter.ai` using your own API key. OpenRouter forwards it to the model provider you choose. There is no intermediate server, telemetry, or analytics.
- **How the key is stored**:
  - On first use, `crypto.js` generates a non-extractable `AES-GCM` 256-bit `CryptoKey` via Web Crypto and stores it in IndexedDB (`vtt` / `keys`) inside the extension origin.
  - Your API key is encrypted with a random 12-byte IV and stored as `{ iv, ciphertext }` in `chrome.storage.local` under `encryptedApiKey` (Gemini) or `openRouterEncryptedApiKey` (OpenRouter). It is never stored in `chrome.storage.sync` and never exposed to `web.whatsapp.com` or content scripts.
  - The key is decrypted only inside the background service worker immediately before making an API request.
- **What this protects against**: Plaintext API key exposure in `chrome.storage.local` on disk, accidental cloud syncing through `chrome.storage.sync`, and access by websites or other browser extensions.
- **What this does not protect against**: Malware or an attacker with full access to your local OS account or browser profile directory (who can read both IndexedDB and `chrome.storage.local`, or attach a debugger to the extension).

## Troubleshooting

- **No "Transcribe" button on WhatsApp Web**: WhatsApp Web updates its DOM periodically. Update the `VOICE_NOTE_PLAY_SELECTORS` array at the top of `src/content.ts`, run `pnpm build`, and reload the extension at `chrome://extensions`.
- **Could not capture voice note audio**: Try playing the voice note once manually first, or download the voice note and drop it into the extension toolbar popup (`OGG`, `Opus`, `MP3`, `M4A`, `WAV`, `WebM`, up to 20 MB).
- **429 quota error**: You hit the Gemini API rate limit or free-tier quota. Wait briefly or check your usage in Google AI Studio. On OpenRouter, free models allow a limited number of requests per minute and per day.

## Project structure

- `src/` — TypeScript extension source (`background.ts`, `content.ts`, `inject.ts`, `popup.ts`, `options.ts`, `crypto.ts`, `messages.ts`, `audio.ts`, `base64.ts`, `dom.ts`), bundled to `dist/` with esbuild.
- `public/` — Static extension assets (`manifest.json`, HTML, CSS, icons) copied into `dist/`.
- `site/` — Project landing page.

## Release

Release zips (`voice-to-text.zip`) are built automatically by GitHub Actions on `v*` tags (see [`.github/workflows/release.yml`](.github/workflows/release.yml)). To package locally:

```sh
pnpm typecheck && pnpm build && pnpm zip
```

## License

[MIT](LICENSE) — Copyright 2026 Tajwar Saiyeed
